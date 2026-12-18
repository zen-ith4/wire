// ROADMAP 13.1/13.2a guard: the Secret Key primitives are unused until
// 13.2b/13.3 wire them into the app. Scheme 3 itself is now live for
// every account (with the all-zero slot), so only the Secret Key format
// module remains unwired.
//
// This test scans production code under public/, controllers/, services/,
// routes/, electron-client/ and utils/ and fails if anything:
//   1. imports (or script-src loads) public/js/crypto/secret-key.js.
//
// The two derivation modules are still scanned, so the browser derivation
// module can never start importing secret-key.js silently. tests/ is not
// scanned. The positive control copies the scan input to a temp directory,
// plants an import in one copied production file, and asserts the
// scanner catches it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCAN_ROOTS = ['public', 'controllers', 'services', 'routes', 'electron-client', 'utils'];
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.htm', '.json', '.ts', '.tsx', '.jsx']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', '.cache']);

// A static/dynamic import, require, re-export, or HTML module script that
// resolves to secret-key.js. The SW manifest only lists the path as data and
// does not match any of these forms.
const SECRET_KEY_IMPORT_PATTERNS = [
    /\bimport\s+(?:[^'"]*?\s+from\s+)?['"][^'"]*secret-key\.js['"]/s,
    /\bexport\s+[^'"]*?\s+from\s+['"][^'"]*secret-key\.js['"]/s,
    /\b(?:require|import)\s*\(\s*['"][^'"]*secret-key\.js['"]\s*\)/s,
    /\bsrc\s*=\s*['"][^'"]*secret-key\.js['"]/s,
];

function walk(root, relativeDir, out) {
    const absDir = path.join(root, relativeDir);
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const relative = path.join(relativeDir, entry.name);
        if (entry.isDirectory()) {
            walk(root, relative, out);
        } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name))) {
            out.push(relative);
        }
    }
}

/** All scanned production files, relative POSIX paths, sorted. */
function collectProductionFiles(root) {
    const found = [];
    for (const area of SCAN_ROOTS) walk(root, area, found);
    return found
        .map((relative) => relative.split(path.sep).join('/'))
        .sort();
}

/**
 * Scan a production tree. Returns a list of {file, kind, detail} violations;
 * an empty list means the unused-until-13.2b/13.3 guard holds.
 */
function scanProductionCode(root) {
    const violations = [];
    for (const file of collectProductionFiles(root)) {
        const source = fs.readFileSync(path.join(root, ...file.split('/')), 'utf8');

        if (SECRET_KEY_IMPORT_PATTERNS.some((pattern) => pattern.test(source))) {
            violations.push({
                file,
                kind: 'import',
                detail: 'imports or loads secret-key.js before ROADMAP 13.2b/13.3',
            });
        }
    }
    return violations;
}

test('unused guard: production code does not import secret-key.js yet', () => {
    const files = collectProductionFiles(ROOT);
    assert.ok(files.length > 100, `expected to scan the production tree, got ${files.length} files`);
    assert.ok(files.includes('public/js/crypto/secret-key.js'));
    assert.ok(files.includes('public/js/crypto/credentials.js'));
    assert.ok(files.includes('utils/credentials.js'));
    assert.deepEqual(scanProductionCode(ROOT), []);
});

test('unused guard: the Secret Key primitive module is documented as unused until 13.2b/13.3', () => {
    const secretKeySource = fs.readFileSync(path.join(ROOT, 'public/js/crypto/secret-key.js'), 'utf8');
    assert.match(secretKeySource, /NOT WIRED INTO THE APP[\s\S]*13\.2/);
});

test('unused guard positive control: a planted import in a temp copy is detected', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-secret-key-guard-'));
    try {
        // Copy the exact scan input, verify the copy is clean, then plant a
        // reference in one copied production file.
        for (const file of collectProductionFiles(ROOT)) {
            const target = path.join(tempRoot, ...file.split('/'));
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.copyFileSync(path.join(ROOT, ...file.split('/')), target);
        }
        assert.deepEqual(scanProductionCode(tempRoot), [], 'the temp copy starts clean');

        const plantedFile = 'public/js/crypto/account-kdf.js';
        fs.appendFileSync(
            path.join(tempRoot, ...plantedFile.split('/')),
            '\n// planted by the guard test\n' +
            "import { parseSecretKey } from './secret-key.js';\n"
        );

        const violations = scanProductionCode(tempRoot);
        assert.equal(violations.length, 1, JSON.stringify(violations));
        assert.ok(
            violations.some((v) => v.file === plantedFile && v.kind === 'import'),
            'planted import of secret-key.js must be detected'
        );
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
