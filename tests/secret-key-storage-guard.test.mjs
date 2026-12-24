// ROADMAP 13.3a guard: the bundled Secret Key storage layer is DARK.
//
// 13.3a ships electron-client/secret-keys.js, the three `identity:*-secret-key`
// IPC channels, main.js wiring and the preload bridge. It intentionally adds
// no UI and does not touch public/. 13.3 is what wires the renderer UI to
// `electronAPI.storeSecretKey` / `getSecretKey` / `clearSecretKey`.
//
// This test scans every text file under public/ and fails if any Secret Key
// storage IPC channel name or preload API method name is referenced there.
// Positive controls copy the exact scan input to a temp directory, confirm
// the copy is clean, plant all six tokens in a copied renderer file and
// confirm the scanner reports both kinds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CHANNEL_TOKENS = [
    'identity:store-secret-key',
    'identity:get-secret-key',
    'identity:clear-secret-key',
];
const PRELOAD_API_TOKENS = ['storeSecretKey', 'getSecretKey', 'clearSecretKey'];
const TOKENS = [
    ...CHANNEL_TOKENS.map((token) => ({ token, kind: 'channel' })),
    ...PRELOAD_API_TOKENS.map((token) => ({ token, kind: 'preload-api' })),
];

// Binary assets that are not source text; skipping them avoids decoding
// arbitrary bytes while still scanning every renderer script, stylesheet,
// HTML document, JSON manifest and text file.
const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm',
    '.pdf', '.zip', '.gz', '.wasm',
]);
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', '.cache']);

// 13.3b adds the login-surface caller module. It is the ONLY renderer file
// allowed to reference the bundled Secret Key storage IPC/preload methods.
const ALLOWED_SECRET_KEY_CALLER_FILES = new Set([
    'public/js/core/secret-key-login.js',
]);

function walkPublic(root, relativeDir, out) {
    const absDir = path.join(root, relativeDir);
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const relative = path.join(relativeDir, entry.name);
        if (entry.isDirectory()) {
            walkPublic(root, relative, out);
        } else if (entry.isFile() && !BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
            out.push(relative.split(path.sep).join('/'));
        }
    }
}

/** All scanned text files under public/, relative POSIX paths, sorted. */
function collectPublicTextFiles(root) {
    const found = [];
    walkPublic(root, 'public', found);
    return found.sort();
}

/**
 * Scan public/ for Secret Key storage IPC and preload tokens.
 * Returns a list of {file, token, kind}; an empty list means 13.3a stayed
 * dark in the renderer.
 */
function scanPublicTree(root) {
    const findings = [];
    for (const file of collectPublicTextFiles(root)) {
        if (ALLOWED_SECRET_KEY_CALLER_FILES.has(file)) continue;

        let source;
        try {
            source = fs.readFileSync(path.join(root, ...file.split('/')), 'utf8');
        } catch {
            continue;
        }
        for (const { token, kind } of TOKENS) {
            if (source.includes(token)) findings.push({ file, token, kind });
        }
    }
    return findings;
}

/** Copy the exact scan input into a fresh temp root. */
function copyPublicTree() {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-secret-key-storage-guard-'));
    for (const file of collectPublicTextFiles(ROOT)) {
        const target = path.join(tempRoot, ...file.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(ROOT, ...file.split('/')), target);
    }
    return tempRoot;
}

test('secret key storage guard: public/ has no Secret Key storage IPC or preload API tokens (13.3a is dark)', () => {
    const files = collectPublicTextFiles(ROOT);
    assert.ok(files.length > 100, `expected to scan renderer files, got ${files.length}`);
    assert.ok(files.includes('public/js/core/auth.js'));
    assert.ok(files.includes('public/index.html'));
    assert.deepEqual(scanPublicTree(ROOT), []);
});

test('secret key storage guard positive controls: planted channel and preload API tokens are detected', () => {
    const tempRoot = copyPublicTree();
    try {
        assert.deepEqual(scanPublicTree(tempRoot), [], 'the temp copy starts clean');

        const plantedFile = 'public/js/core/auth.js';
        const plantedPath = path.join(tempRoot, ...plantedFile.split('/'));
        const original = fs.readFileSync(plantedPath, 'utf8');
        fs.writeFileSync(
            plantedPath,
            `${original}\n// planted by the guard test\n` +
                `const plantedSecretKeys = [${TOKENS.map(({ token }) => `'${token}'`).join(', ')}];\n`
        );

        const findings = scanPublicTree(tempRoot);
        assert.deepEqual(
            findings,
            TOKENS.map(({ token, kind }) => ({ file: plantedFile, token, kind }))
        );
        assert.ok(findings.some((finding) => finding.kind === 'channel'));
        assert.ok(findings.some((finding) => finding.kind === 'preload-api'));
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
