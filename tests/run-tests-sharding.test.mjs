// Tests for scripts/run-tests.mjs browser classification, sharding and flag
// parsing. The runner itself is imported as a module (its main() is guarded),
// so these assertions use exactly the lists the real runner uses.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    BROWSER_EXTRA_TESTS,
    isBrowserTest,
    parseArgs,
    parseShard,
    selectTestFiles,
    shardFiles,
    walkTestFiles,
} from '../scripts/run-tests.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALL = walkTestFiles();

test('shards partition the sorted full file list for several shard counts', () => {
    assert.ok(ALL.length > 0, 'expected at least one test file');
    assert.deepEqual(ALL, [...ALL].sort(), 'walkTestFiles must return sorted paths');

    for (const n of [1, 2, 3, 4, 5, 7, 10]) {
        const shards = Array.from({ length: n }, (_, i) => shardFiles(ALL, i + 1, n));
        const union = shards.flat();
        const unique = new Set(union);

        assert.equal(unique.size, union.length, `shards overlap for n=${n}`);
        assert.equal(union.length, ALL.length, `shards lose files for n=${n}`);
        assert.deepEqual([...union].sort(), ALL, `shard union differs from full list for n=${n}`);
        for (const shard of shards) {
            assert.deepEqual(shard, [...shard].sort(), `shard ${n} must stay sorted`);
        }
        const sizes = shards.map((s) => s.length);
        assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1,
            `shards unbalanced for n=${n}: ${sizes.join(',')}`);
        assert.deepEqual(shardFiles(ALL, 1, n), shards[0], 'shard split must be deterministic');
    }
});

test('--browser and --no-browser partition every test file with no overlap', () => {
    const browser = ALL.filter(isBrowserTest);
    const nonBrowser = ALL.filter((f) => !isBrowserTest(f));
    const union = [...browser, ...nonBrowser].sort();

    assert.ok(browser.length > 0, 'expected at least one browser test file');
    assert.ok(nonBrowser.length > 0, 'expected at least one non-browser test file');
    assert.equal(new Set(union).size, ALL.length, 'browser/non-browser lists overlap');
    assert.deepEqual(union, ALL, 'browser and non-browser lists must cover the full list');
    assert.equal(browser.length + nonBrowser.length, ALL.length);
});

test('browser classification includes named browser tests and known extras', () => {
    const named = ALL.filter((f) => /-browser\.test\.mjs$/.test(f));
    assert.ok(named.length >= 30, `expected the existing *-browser.test.mjs files, found ${named.length}`);
    assert.ok(named.every(isBrowserTest), 'every *-browser.test.mjs file must be browser-classified');

    for (const file of BROWSER_EXTRA_TESTS) {
        assert.ok(ALL.includes(file), `BROWSER_EXTRA_TESTS entry does not exist: ${file}`);
        assert.equal(isBrowserTest(file), true, `extra is not browser-classified: ${file}`);
        assert.doesNotMatch(file, /-browser\.test\.mjs$/, `extra should not be name-matched: ${file}`);
    }

    // Every extra must still show evidence of driving the real browser harness,
    // so stale entries are caught instead of silently splitting the suite.
    for (const file of BROWSER_EXTRA_TESTS) {
        const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
        assert.match(source, /newUserPage|launchBrowser\(|launchChromium\(|from ['"]\.\/_two-origin-env\.mjs['"]/,
            `${file} no longer looks like a browser test; remove it from BROWSER_EXTRA_TESTS`);
    }
});

test('--browser and --no-browser selections are exact complements and shard cleanly', () => {
    const browser = selectTestFiles({ allFiles: ALL, browser: true });
    const nonBrowser = selectTestFiles({ allFiles: ALL, noBrowser: true });

    assert.deepEqual(browser, ALL.filter(isBrowserTest));
    assert.deepEqual(nonBrowser, ALL.filter((f) => !isBrowserTest(f)));
    assert.deepEqual([...browser, ...nonBrowser].sort(), ALL);

    for (const n of [1, 2, 3, 4]) {
        const shards = Array.from({ length: n }, (_, i) => selectTestFiles({
            allFiles: ALL,
            browser: true,
            shard: { index: i + 1, total: n },
        }));
        assert.deepEqual(shards.flat().sort(), browser, `browser shards must cover browser set for n=${n}`);
        assert.equal(new Set(shards.flat()).size, browser.length, `browser shards overlap for n=${n}`);
    }
});

test('flag parsing preserves the no-flag default and validates new flags', () => {
    assert.deepEqual(parseArgs([]), {
        onlyExcluded: false,
        browser: false,
        noBrowser: false,
        shard: null,
        dirArg: null,
    });
    assert.deepEqual(parseArgs(['tests/groups']), {
        onlyExcluded: false,
        browser: false,
        noBrowser: false,
        shard: null,
        dirArg: 'tests/groups',
    });
    assert.deepEqual(parseArgs(['--excluded']), {
        onlyExcluded: true,
        browser: false,
        noBrowser: false,
        shard: null,
        dirArg: null,
    });
    assert.deepEqual(parseArgs(['--browser', '--shard', '2/4']), {
        onlyExcluded: false,
        browser: true,
        noBrowser: false,
        shard: { index: 2, total: 4 },
        dirArg: null,
    });
    assert.deepEqual(parseArgs(['--no-browser', '--shard=3/4', 'tests/groups']), {
        onlyExcluded: false,
        browser: false,
        noBrowser: true,
        shard: { index: 3, total: 4 },
        dirArg: 'tests/groups',
    });

    assert.throws(() => parseArgs(['--browser', '--no-browser']), /mutually exclusive/);
    assert.throws(() => parseArgs(['--shard']), /requires a value/);
    assert.throws(() => parseArgs(['--shard', '0/4']), /positive integers/);
    assert.throws(() => parseArgs(['--shard', '5/4']), /index must be <= total/);
    assert.throws(() => parseArgs(['--shard', '1/0']), /positive integers/);
    assert.throws(() => parseArgs(['--shard', 'one/four']), /positive integers/);
    assert.throws(() => parseArgs(['--nope']), /unknown option/);
    assert.doesNotThrow(() => parseShard('4/4'));
});

test('directory, exclusion and shard filters compose in a stable order', () => {
    const allFiles = [
        'tests/a.test.mjs',
        'tests/groups/g1-browser.test.mjs',
        'tests/groups/g2.test.mjs',
        'tests/groups/g3.test.mjs',
        'tests/x-browser.test.mjs',
        'tests/z.test.mjs',
    ];
    const excluded = [{ file: 'tests/groups/g2.test.mjs', reason: 'synthetic' }];

    const inGroups = selectTestFiles({ allFiles, excluded, dirArg: 'tests/groups' });
    assert.deepEqual(inGroups, [
        'tests/groups/g1-browser.test.mjs',
        'tests/groups/g3.test.mjs',
    ]);
    const groupBrowser = selectTestFiles({ allFiles, excluded, dirArg: 'tests/groups', browser: true });
    assert.deepEqual(groupBrowser, ['tests/groups/g1-browser.test.mjs']);
    const excludedOnly = selectTestFiles({ allFiles, excluded, onlyExcluded: true });
    assert.deepEqual(excludedOnly, ['tests/groups/g2.test.mjs']);

    const shard1 = selectTestFiles({ allFiles, excluded, shard: { index: 1, total: 2 } });
    const shard2 = selectTestFiles({ allFiles, excluded, shard: { index: 2, total: 2 } });
    assert.deepEqual([...shard1, ...shard2].sort(), [
        'tests/a.test.mjs',
        'tests/groups/g1-browser.test.mjs',
        'tests/groups/g3.test.mjs',
        'tests/x-browser.test.mjs',
        'tests/z.test.mjs',
    ]);
});
