// Docs that cannot drift: every constant repeated in a doc must still match the
// code. docs/facts.json lists, for each fact, the code file, a regex with exactly
// one capture group, and the docs that must contain the captured text. A stale
// doc fails here and the failure names the doc and the new value.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FACTS = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/facts.json'), 'utf8'));

test('every fact in docs/facts.json matches the code and every doc that repeats it', () => {
    assert.ok(Array.isArray(FACTS.facts) && FACTS.facts.length >= 5,
        'docs/facts.json must list at least 5 facts');
    const stale = [];

    for (const entry of FACTS.facts) {
        const codePath = path.join(ROOT, entry.code);
        if (!fs.existsSync(codePath)) {
            stale.push(`${entry.fact}: code file ${entry.code} does not exist`);
            continue;
        }
        const code = fs.readFileSync(codePath, 'utf8');
        const match = code.match(new RegExp(entry.regex));
        if (!match) {
            stale.push(`${entry.fact}: regex /${entry.regex}/ did not match ${entry.code}`);
            continue;
        }
        if (match.length !== 2) {
            stale.push(`${entry.fact}: regex /${entry.regex}/ must have exactly one capture group`);
            continue;
        }
        const value = match[1];

        for (const doc of entry.docs) {
            const docPath = path.join(ROOT, doc);
            if (!fs.existsSync(docPath)) {
                stale.push(`${entry.fact}: doc ${doc} does not exist`);
                continue;
            }
            if (!fs.readFileSync(docPath, 'utf8').includes(value)) {
                stale.push(`${entry.fact}: ${doc} is stale, code now says \`${value}\``);
            }
        }
    }

    assert.deepEqual(stale, [], `stale facts:\n${stale.join('\n')}`);
});
