// Test runner for `npm test`.
//
// Runs every tests/**/*.test.mjs except the ones listed in
// tests/EXCLUDED_NOT_APPLICABLE.json (each with a documented reason). Node's
// own --test glob cannot express "all but these", and the exclusions must stay
// a visible, reviewable list rather than an implicit filename trick.
//
//   node scripts/run-tests.mjs                 # everything not excluded
//   node scripts/run-tests.mjs tests/groups    # only that directory
//   node scripts/run-tests.mjs --excluded      # ONLY the excluded ones (expected to fail)
//   node scripts/run-tests.mjs --browser       # browser files only (see below)
//   node scripts/run-tests.mjs --no-browser    # everything else
//   node scripts/run-tests.mjs --browser --shard 2/4  # one deterministic shard
//
// --browser is name-based (`*-browser.test.mjs`) plus the explicit extras in
// BROWSER_EXTRA_TESTS: files that drive the real browser harness but do not end
// in `-browser.test.mjs`. Keep that list in sync with the harness; the sharding
// test asserts every entry exists and is classified as browser.
//
// --shard i/n splits the sorted, filtered file list deterministically with
// `index % n === i - 1`, so the union of all n shards is the full list and no
// file appears twice. `npm test` with no flags behaves exactly as before.
//
// CSP_ENFORCE=true comes from tests/test.env (the CSP tests assert the
// ENFORCED header).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSER_SUFFIX = /-browser\.test\.mjs$/;

// These launch the real Chromium harness (directly or through newUserPage /
// _two-origin-env) but are not named `*-browser.test.mjs`.
export const BROWSER_EXTRA_TESTS = Object.freeze([
    'tests/acceptance-no-plaintext.test.mjs',
    'tests/dm-v2-vanishing-row.test.mjs',
    'tests/dm-v2-wire-browser-paths.test.mjs',
    'tests/dm-v3-sender-live.test.mjs',
    'tests/remote-mode-exit.test.mjs',
    'tests/remote-two-origin-groups-drive.test.mjs',
    'tests/remote-two-origin-legacy-media.test.mjs',
    'tests/remote-two-origin-media.test.mjs',
    'tests/remote-two-origin-scoping.test.mjs',
    'tests/remote-two-origin-session-dm.test.mjs',
    'tests/remote-two-origin-transport-sw.test.mjs',
]);

export function walkTestFiles(dir = path.join(ROOT, 'tests'), out = []) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walkTestFiles(p, out);
        else if (ent.name.endsWith('.test.mjs')) out.push(path.relative(ROOT, p).split(path.sep).join('/'));
    }
    return out.sort();
}

export function isBrowserTest(file) {
    return BROWSER_SUFFIX.test(file) || BROWSER_EXTRA_TESTS.includes(file);
}

export function parseShard(value) {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(value));
    if (!match) throw new Error(`--shard expects i/n with positive integers, got: ${value}`);
    const index = Number(match[1]);
    const total = Number(match[2]);
    if (index > total) throw new Error(`--shard index must be <= total, got: ${value}`);
    return { index, total };
}

export function parseArgs(args) {
    const parsed = {
        onlyExcluded: false,
        browser: false,
        noBrowser: false,
        shard: null,
        dirArg: null,
    };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--excluded') parsed.onlyExcluded = true;
        else if (arg === '--browser') parsed.browser = true;
        else if (arg === '--no-browser') parsed.noBrowser = true;
        else if (arg === '--shard') {
            if (i + 1 >= args.length) throw new Error('--shard requires a value i/n');
            parsed.shard = parseShard(args[++i]);
        } else if (arg.startsWith('--shard=')) {
            parsed.shard = parseShard(arg.slice('--shard='.length));
        } else if (arg.startsWith('--')) {
            throw new Error(`unknown option: ${arg}`);
        } else {
            if (parsed.dirArg !== null) throw new Error(`unexpected extra argument: ${arg}`);
            parsed.dirArg = arg;
        }
    }
    if (parsed.browser && parsed.noBrowser) throw new Error('--browser and --no-browser are mutually exclusive');
    return parsed;
}

export function shardFiles(files, index, total) {
    return files.filter((_, i) => i % total === index - 1);
}

export function selectTestFiles({
    allFiles,
    excluded = [],
    onlyExcluded = false,
    browser = false,
    noBrowser = false,
    dirArg = null,
    shard = null,
}) {
    const excludedSet = new Set(excluded.map((e) => e.file));
    let files = [...allFiles].sort();
    if (dirArg) files = files.filter((f) => f.startsWith(dirArg.replace(/\/?$/, '/')));
    files = onlyExcluded
        ? files.filter((f) => excludedSet.has(f))
        : files.filter((f) => !excludedSet.has(f));
    if (browser) files = files.filter(isBrowserTest);
    else if (noBrowser) files = files.filter((f) => !isBrowserTest(f));
    if (shard) files = shardFiles(files, shard.index, shard.total);
    return files;
}

function main() {
    const args = process.argv.slice(2);
    let options;
    try {
        options = parseArgs(args);
    } catch (err) {
        console.error(err.message);
        process.exit(2);
    }

    const { excluded } = JSON.parse(
        fs.readFileSync(path.join(ROOT, 'tests/EXCLUDED_NOT_APPLICABLE.json'), 'utf8')
    );
    const allFiles = walkTestFiles();
    for (const e of excluded) {
        if (!allFiles.includes(e.file)) {
            console.error(`EXCLUDED_NOT_APPLICABLE.json lists a file that does not exist: ${e.file}`);
            process.exit(2);
        }
    }
    for (const file of BROWSER_EXTRA_TESTS) {
        if (!allFiles.includes(file)) {
            console.error(`BROWSER_EXTRA_TESTS lists a file that does not exist: ${file}`);
            process.exit(2);
        }
    }

    const files = selectTestFiles({ allFiles, excluded, ...options });
    if (!options.onlyExcluded && excluded.length) {
        console.log(`# excluded as not applicable to this tree (${excluded.length}): ${excluded.map((e) => e.file).join(', ')}`);
    }
    if (options.browser || options.noBrowser || options.shard) {
        const scope = options.browser ? 'browser' : options.noBrowser ? 'non-browser' : 'all';
        const shard = options.shard ? ` shard ${options.shard.index}/${options.shard.total}` : '';
        console.log(`# ${scope}${shard}: ${files.length} files`);
    }
    if (!files.length) {
        console.error('no test files selected');
        process.exit(2);
    }

    // --test-concurrency=1: the browser-test files under tests/ each launch the
    // project's single @sparticuz/chromium binary (tests/_acceptance-harness.mjs and
    // tests/groups/group-e2e-browser.test.mjs) and drive heavy full-page flows. Node's
    // test runner launches test FILES IN PARALLEL by default, so two of them spawn that
    // shared binary at the same time: the exec races with ETXTBSY ("executable file
    // busy"), and the combined Chromium load exhausts memory/CPU. Either surfaces as a
    // flaky failure that depends only on which file happens to win the race - e.g.
    // tests/groups/group-attachment-browser.test.mjs:276 ("3 a hostile relay serves
    // file A under message B") passes on its own but fails when run together with
    // tests/groups/group-e2e-browser.test.mjs. Running files sequentially removes both
    // the binary race and the contention, and means each file fully tears its browsers
    // down before the next starts, so it passes in either order. The non-browser tests
    // are far faster than a browser launch, so serialising the whole run costs little.
    const r = spawnSync(
        process.execPath,
        ['--experimental-test-module-mocks', '--env-file=tests/test.env', '--test-concurrency=1', '--test', ...files],
        // --env-file never overrides an already-set variable, so an ambient
        // NODE_ENV=production would trip the production guards in
        // config/constants.js (ALLOWED_SUBNET / SETUP_COMPLETED) for every
        // test that imports it. Pin development here so `npm test` is
        // hermetic regardless of the caller's environment.
        {
            cwd: ROOT, stdio: 'inherit',
            env: {
                ...process.env,
                NODE_ENV: 'development',
                // Browser tests resolve @sparticuz/chromium via
                // CHROMIUM_DIR (default /tmp/browser-check); point it at
                // this repo's node_modules when the caller did not set it.
                CHROMIUM_DIR: process.env.CHROMIUM_DIR || path.join(ROOT, 'node_modules'),
            },
        }
    );
    process.exit(r.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
