// ROADMAP 13.1 guard: the new Secret Key primitives are unused until
// 13.2/13.3 wire them into the app.
//
// This test scans production code under public/, controllers/, services/,
// routes/, electron-client/ and utils/ and fails if anything:
//   1. imports (or script-src loads) public/js/crypto/secret-key.js, or
//   2. references deriveCredentialsV3 or deriveCredentialsNodeV3.
//
// The two files that DEFINE the additive V3 derivations are exempt only
// from the name scan for their own function:
//   - public/js/crypto/credentials.js defines deriveCredentialsV3
//   - utils/credentials.js defines deriveCredentialsNodeV3
// Both are still scanned for imports of secret-key.js, so the browser
// derivation module can never start importing it silently. tests/ is not
// scanned. The positive control copies the scan input to a temp directory,
// plants an import plus both references in one copied production file, and
// asserts the scanner catches all three.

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

// Each additive derivation may appear only in the file that defines it.
const REFERENCE_RULES = [
    {
        name: 'deriveCredentialsV3',
        definer: 'public/js/crypto/credentials.js',
    },
    {
        name: 'deriveCredentialsNodeV3',
        definer: 'utils/credentials.js',
    },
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
 * an empty list means the unused-until-13.2/13.3 guard holds.
 */
function scanProductionCode(root) {
    const violations = [];
    for (const file of collectProductionFiles(root)) {
        const source = fs.readFileSync(path.join(root, ...file.split('/')), 'utf8');

        if (SECRET_KEY_IMPORT_PATTERNS.some((pattern) => pattern.test(source))) {
            violations.push({
                file,
                kind: 'import',
                detail: 'imports or loads secret-key.js before ROADMAP 13.2/13.3',
            });
        }

        for (const rule of REFERENCE_RULES) {
            // electron-client/public is a verbatim mirror of public/; the
            // definer exemption applies to the mirrored copy too.
            const normalized = file.replace(/^electron-client\/public\//, 'public/');
            if (normalized === rule.definer) continue;
            if (new RegExp(`\\b${rule.name}\\b`).test(source)) {
                violations.push({
                    file,
                    kind: 'reference',
                    detail: `${rule.name} is defined only in ${rule.definer} until ROADMAP 13.2/13.3`,
                });
            }
        }
    }
    return violations;
}

test('unused guard: production code does not import secret-key.js or call the scheme-3 derivations yet', () => {
    const files = collectProductionFiles(ROOT);
    assert.ok(files.length > 100, `expected to scan the production tree, got ${files.length} files`);
    assert.ok(files.includes('public/js/crypto/secret-key.js'));
    assert.ok(files.includes('public/js/crypto/credentials.js'));
    assert.ok(files.includes('utils/credentials.js'));
    assert.deepEqual(scanProductionCode(ROOT), []);
});

test('unused guard: the new primitives are documented as unused until 13.2/13.3', () => {
    const secretKeySource = fs.readFileSync(path.join(ROOT, 'public/js/crypto/secret-key.js'), 'utf8');
    const browserCredentialsSource = fs.readFileSync(path.join(ROOT, 'public/js/crypto/credentials.js'), 'utf8');
    const nodeCredentialsSource = fs.readFileSync(path.join(ROOT, 'utils/credentials.js'), 'utf8');

    assert.match(secretKeySource, /NOT WIRED INTO THE APP[\s\S]*13\.2\/13\.3/);
    assert.match(browserCredentialsSource, /NOT called by production code[\s\S]*13\.2/);
    assert.match(nodeCredentialsSource, /NOT[\s\S]*called by production code yet/);
});

test('unused guard positive control: a planted import and both references in a temp copy are all detected', () => {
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
            "import { parseSecretKey } from './secret-key.js';\n" +
            'export const planted = { deriveCredentialsV3, deriveCredentialsNodeV3 };\n'
        );

        const violations = scanProductionCode(tempRoot);
        const found = new Set(violations.map((v) => `${v.file}|${v.kind}|${v.detail}`));
        assert.equal(violations.length, 3, JSON.stringify(violations));
        assert.ok(
            [...found].some((entry) => entry.startsWith(`${plantedFile}|import|`)),
            'planted import of secret-key.js must be detected'
        );
        assert.ok(
            [...found].some((entry) => entry.includes('deriveCredentialsV3 is defined only')),
            'planted deriveCredentialsV3 reference must be detected'
        );
        assert.ok(
            [...found].some((entry) => entry.includes('deriveCredentialsNodeV3 is defined only')),
            'planted deriveCredentialsNodeV3 reference must be detected'
        );
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
