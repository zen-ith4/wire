// ROADMAP 13.2b guard: the Secret Key primitives are now used by the two
// 13.2b modules only; the app UI is still not wired (13.3).
//
// This test scans production code under public/, controllers/, services/,
// routes/, electron-client/ and utils/ and fails if:
//   1. anything other than public/js/crypto/secret-key-service.js or
//      public/js/crypto/recovery-service.js imports/loads
//      public/js/crypto/secret-key.js;
//   2. any production file imports/loads secret-key-service.js (it is a
//      service-layer module only; 13.3 wires the UI).
//
// There is no exception for the two allowed importers in rule 1: the clean
// scan passing proves their imports are recognised and allowed, while a
// planted import in any other copied production file is caught. tests/ is
// not scanned. Positive controls copy the scan input to temp directories and
// assert the scanner catches both kinds of planted import.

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

const PRIMITIVE_FILE = 'public/js/crypto/secret-key.js';
const SERVICE_FILE = 'public/js/crypto/secret-key-service.js';
const ALLOWED_PRIMITIVE_IMPORTERS = new Set([
    SERVICE_FILE,
    'public/js/crypto/recovery-service.js',
    'public/js/core/secret-key-login.js',
]);

// A static/dynamic import, require, re-export, or HTML module script that
// resolves to the target module. The SW manifest only lists paths as data and
// does not match any of these forms. `[^'"]*` allows relative paths such as
// '../crypto/secret-key-service.js'.
function importPatterns(filename) {
    const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return [
        new RegExp(`\\bimport\\s+(?:[^'"]*?\\s+from\\s+)?['"][^'"]*${escaped}['"]`, 's'),
        new RegExp(`\\bexport\\s+[^'"]*?\\s+from\\s+['"][^'"]*${escaped}['"]`, 's'),
        new RegExp(`\\b(?:require|import)\\s*\\(\\s*['"][^'"]*${escaped}['"]\\s*\\)`, 's'),
        new RegExp(`\\bsrc\\s*=\\s*['"][^'"]*${escaped}['"]`, 's'),
    ];
}

const PRIMITIVE_IMPORT_PATTERNS = importPatterns('secret-key.js');
const SERVICE_IMPORT_PATTERNS = importPatterns('secret-key-service.js');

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
 * an empty list means the 13.2b import guard holds.
 */
function scanProductionCode(root) {
    const violations = [];
    for (const file of collectProductionFiles(root)) {
        const source = fs.readFileSync(path.join(root, ...file.split('/')), 'utf8');

        // electron-client/public is a verbatim mirror of public/ (generated
        // by electron-client/scripts/copy-public.js); treat it identically.
        const normalizedFile = file.replace(/^electron-client\/public\//, 'public/');
        if (!ALLOWED_PRIMITIVE_IMPORTERS.has(normalizedFile) && PRIMITIVE_IMPORT_PATTERNS.some((pattern) => pattern.test(source))) {
            violations.push({
                file,
                kind: 'primitive-import',
                detail: 'only secret-key-service.js and recovery-service.js may import secret-key.js in 13.2b',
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
        if (SERVICE_IMPORT_PATTERNS.some((pattern) => pattern.test(source))) {
            violations.push({
                file,
                kind: 'service-import',
                detail: 'secret-key-service.js must not be imported by any production file until 13.3 wires the UI',
            });
        }
    }
    return violations;
}

/** Copy the exact scan input into a fresh temp root. */
function copyProductionTree() {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-secret-key-guard-'));
    for (const file of collectProductionFiles(ROOT)) {
        const target = path.join(tempRoot, ...file.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(ROOT, ...file.split('/')), target);
    }
    return tempRoot;
}

test('unused guard: only the 13.2b modules import secret-key.js and nothing imports secret-key-service.js', () => {
    const files = collectProductionFiles(ROOT);
    assert.ok(files.length > 100, `expected to scan the production tree, got ${files.length} files`);
    assert.ok(files.includes(PRIMITIVE_FILE));
    assert.ok(files.includes(SERVICE_FILE));
    assert.ok(files.includes('public/js/crypto/credentials.js'));
    assert.ok(files.includes('utils/credentials.js'));
    assert.deepEqual(scanProductionCode(ROOT), []);
});

test('unused guard: the Secret Key primitive module is documented as not wired into the app UI before 13.3', () => {
    const secretKeySource = fs.readFileSync(path.join(ROOT, PRIMITIVE_FILE), 'utf8');
    assert.match(secretKeySource, /NOT WIRED INTO THE APP[\s\S]*13\.2/);
});

test('unused guard positive controls: a planted primitive import and a planted service import are both detected', () => {
    const tempRoot = copyProductionTree();
    try {
        assert.deepEqual(scanProductionCode(tempRoot), [], 'the temp copy starts clean');

        // 1. A production file outside the two allowed importers plants a
        //    direct import of the primitive module.
        const plantedPrimitiveFile = 'public/js/crypto/account-kdf.js';
        const primitivePath = path.join(tempRoot, ...plantedPrimitiveFile.split('/'));
        const originalPrimitive = fs.readFileSync(primitivePath, 'utf8');
        fs.writeFileSync(
            primitivePath,
            `${originalPrimitive}\n// planted by the guard test\nimport { parseSecretKey } from './secret-key.js';\n`
        );

        let violations = scanProductionCode(tempRoot);
        assert.equal(violations.length, 1, JSON.stringify(violations));
        assert.deepEqual(
            { file: violations[0].file, kind: violations[0].kind },
            { file: plantedPrimitiveFile, kind: 'primitive-import' }
        );

        // Restore, then 2. a production file plants an import of the service
        //    module (UI wiring must not exist until 13.3).
        fs.writeFileSync(primitivePath, originalPrimitive);
        const plantedServiceFile = 'public/js/core/auth.js';
        const servicePath = path.join(tempRoot, ...plantedServiceFile.split('/'));
        const originalService = fs.readFileSync(servicePath, 'utf8');
        fs.writeFileSync(
            servicePath,
            `${originalService}\n// planted by the guard test\nimport { enableSecretKey } from '../crypto/secret-key-service.js';\n`
        );

        violations = scanProductionCode(tempRoot);
        assert.equal(violations.length, 1, JSON.stringify(violations));
        assert.deepEqual(
            { file: violations[0].file, kind: violations[0].kind },
            { file: plantedServiceFile, kind: 'service-import' }
        );
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
