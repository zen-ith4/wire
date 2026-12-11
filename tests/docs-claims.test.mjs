// Docs that cannot drift: every citation in docs/SECURITY_CLAIMS.md must still
// resolve. The format is one line, either:
//   - `path/to/code.js` — symbol `name`
//   - `path/to/test.test.mjs` — test `exact title`
// A cited file, symbol or test title that no longer exists fails this test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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

// A docs/ path that no longer exists is a dangling reference. A line that says
// the path lives in tag docs-archive-2026-12 is allowed, because the file is
// still readable with `git show docs-archive-2026-12:<path>`.
const DOC_PATH = /docs\/[A-Za-z0-9_./-]+\.(?:markdown|json|ya?ml|scss|html|mjs|cjs|txt|md|js|sh|css)(?![A-Za-z0-9])/g;
const TEXT_FILE = /\.(?:md|markdown|js|mjs|cjs|jsx|ts|tsx|sh|bash|txt|json|ya?ml|html|css|scss)$/i;

test('every docs/ path in the repo exists or is marked as living in the tag', () => {
    const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
        .split('\n')
        .filter((file) => file && TEXT_FILE.test(file));
    const stale = [];

    for (const file of files) {
        const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
        if (source.includes('\0')) continue;
        const lines = source.split(/\r?\n/);

        lines.forEach((line, index) => {
            const context = lines.slice(Math.max(0, index - 1), index + 2).join(' ');
            if (context.includes('docs-archive-2026-12')) return;

            DOC_PATH.lastIndex = 0;
            let match;
            while ((match = DOC_PATH.exec(line))) {
                const candidate = match[0].replace(/[.,;:)]+$/, '');
                if (!fs.existsSync(path.join(ROOT, candidate))) {
                    stale.push(`${file}:${index + 1}: ${candidate}`);
                }
            }
        });
    }

    assert.deepEqual(stale, [],
        `docs/ paths that do not exist (mark tag copies with docs-archive-2026-12):\n${stale.join('\n')}`);
});
