// Docs that cannot drift: every citation in docs/SECURITY_CLAIMS.md must still
// resolve. The format is one line, either:
//   - `path/to/code.js` — symbol `name`
//   - `path/to/test.test.mjs` — test `exact title`
// A cited file, symbol or test title that no longer exists fails this test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOC = path.join(ROOT, 'docs/SECURITY_CLAIMS.md');
const CITATION = /^- `([^`]+)` — (symbol|test) `([^`]+)`$/;

function citations(markdown) {
    const out = [];
    for (const line of markdown.split(/\r?\n/)) {
        const match = line.match(CITATION);
        if (match) out.push({ file: match[1], kind: match[2], value: match[3] });
    }
    return out;
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('every citation in docs/SECURITY_CLAIMS.md resolves', () => {
    const found = citations(fs.readFileSync(DOC, 'utf8'));
    assert.ok(found.length >= 20, `expected at least 20 citations, found ${found.length}`);

    const stale = [];
    for (const citation of found) {
        const absolute = path.join(ROOT, citation.file);
        if (!fs.existsSync(absolute)) {
            stale.push(`${citation.file}: file does not exist`);
            continue;
        }
        const source = fs.readFileSync(absolute, 'utf8');
        if (citation.kind === 'symbol') {
            const symbol = new RegExp(`\\b${escapeRegExp(citation.value)}\\b`);
            if (!symbol.test(source)) {
                stale.push(`${citation.file}: symbol \`${citation.value}\` does not exist`);
            }
        } else {
            // Test titles are JS string literals; an apostrophe may be escaped
            // in the source (`server\'s`). Match the whole quoted title so a
            // renamed title that merely starts with the old one still fails.
            const spellings = [citation.value, citation.value.replace(/'/g, "\\'")];
            const found = spellings.some((spelling) =>
                new RegExp(`(['"])${escapeRegExp(spelling)}\\1`).test(source));
            if (!found) {
                stale.push(`${citation.file}: test title \`${citation.value}\` does not exist`);
            }
        }
    }

    assert.deepEqual(stale, [], `stale citations:\n${stale.join('\n')}`);
});
