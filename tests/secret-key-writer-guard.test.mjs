// tests/secret-key-writer-guard.test.mjs
//
// ROADMAP 13.2c writer-inventory guard. Scans production server code for
// every direct SQL statement that INSERTs/UPDATEs/DELETEs `recovery_keys` or
// writes `secret_key_enabled`, and fails unless the writer is in the explicit
// allowlist below (file + enclosing function + operation + expected count +
// one-line reason). A new writer fails until a human inventories it; adding a
// second writer inside an already-allowlisted function changes the count and
// also fails.
//
// Scope: production server JS (.js/.mjs/.cjs) under server.js, config/,
// controllers/, database/, middleware/, routes/, services/, sockets/, utils/
// and scripts/. tests/, public/ and electron-client/ are not scanned (they
// are not the server's production SQL surface). Schema DDL/triggers in
// database/credentialSchema.js are not application writers; they are the
// database-level guard itself. Indirect FK cascades (deleting a users row
// cascades to recovery_keys) are schema behaviour covered by the state-machine
// test, not a direct statement against recovery_keys.
//
// SQL classification:
//   * recovery_keys: INSERT [OR ...] INTO recovery_keys, UPDATE [OR ...]
//     recovery_keys, DELETE FROM recovery_keys.
//   * secret_key_enabled: an explicit `secret_key_enabled = ...` assignment in
//     an UPDATE users SET clause (before WHERE/RETURNING, SQL comments
//     stripped), or an INSERT/REPLACE INTO users whose column list names
//     secret_key_enabled.
// Attribution is the last named function before the statement; a statement
// inside an anonymous callback therefore belongs to its enclosing named
// function. A writer whose owner the heuristic cannot name can use a
// `// secret-key-writer-owner: <function>` marker on the preceding line.
//
// Positive control: the test copies production code to a temp directory,
// confirms the clean copy passes, plants a rogue writer (all five classified
// forms: INSERT/UPDATE/DELETE recovery_keys, UPDATE/INSERT users) and confirms
// it is reported as unallowlisted, then puts a second
// writer inside an allowlisted function and confirms the count mismatch is
// reported.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir, cleanupTmp, assertFixtureUntouched } from './credentials/_fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCAN_TARGETS = [
    'server.js',
    'config',
    'controllers',
    'database',
    'middleware',
    'routes',
    'services',
    'sockets',
    'utils',
    'scripts',
];

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', '.cache']);

const FUNC_RE = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()|^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm;
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do']);
const OWNER_MARKER_RE = /^\s*(?:\/\/|\/\*)\s*secret-key-writer-owner:\s*([A-Za-z_$][\w$]*)\s*(?:\*\/)?\s*$/;

// A direct write statement against recovery_keys. Table identifiers in this
// codebase are unquoted; the operation is normalised to INSERT/UPDATE/DELETE.
const RECOVERY_KEYS_WRITE_RE = /\b(INSERT\s+(?:OR\s+[A-Za-z]+\s+)?INTO|UPDATE(?:\s+OR\s+[A-Za-z]+)?|DELETE\s+FROM)\s+recovery_keys\b/gi;

// UPDATE users SET ... (optional schema / quoting not needed in this codebase).
const UPDATE_USERS_SET_RE = /\bUPDATE\s+(?:OR\s+[A-Za-z]+\s+)?(?:[A-Za-z_]\w*\.)?users\s+SET\b/gi;
const INSERT_USERS_RE = /\b(INSERT\s+(?:OR\s+[A-Za-z]+\s+)?INTO|REPLACE\s+INTO)\s+(?:[A-Za-z_]\w*\.)?users\s*\(([\s\S]*?)\)/gi;
const FLAG_ASSIGN_RE = /\bsecret_key_enabled\s*=/i;

const ALLOWLIST = [
    {
        file: 'controllers/me.controller.js',
        function: 'rotateIdentityKey',
        operation: 'UPDATE recovery_keys',
        count: 1,
        reason: 'Identity rotation replaces the Recovery Key record in the same transaction as the identity swap (11.4/13.2c invariant).',
    },
    {
        file: 'controllers/me.controller.js',
        function: 'rotateIdentityKey',
        operation: 'INSERT recovery_keys',
        count: 1,
        reason: 'Identity rotation installs the caller-supplied new Recovery Key bound to the new identity public key in that transaction.',
    },
    {
        file: 'services/recoveryKey.service.js',
        function: 'upsertRecoveryKey',
        operation: 'INSERT recovery_keys',
        count: 1,
        reason: 'The single Recovery Key set/replace upsert (INSERT ... ON CONFLICT DO UPDATE) inside its transaction.',
    },
    {
        file: 'services/recoveryKey.service.js',
        function: 'deleteRecoveryKeyRow',
        operation: 'DELETE recovery_keys',
        count: 1,
        reason: 'The single Recovery Key row delete; its caller refuses while secret_key_enabled = 1 inside the same transaction (13.2b).',
    },
    {
        file: 'services/recoveryLogin.service.js',
        function: 'completeRecovery',
        operation: 'UPDATE recovery_keys',
        count: 1,
        reason: 'Forced-new-key recovery completion CAS-replaces the Recovery Key record in the same transaction as credentials/identity (13.2b).',
    },
    {
        file: 'services/secretKey.service.js',
        function: 'changeSecretKey',
        operation: 'UPDATE users.secret_key_enabled',
        count: 1,
        reason: 'The single CAS users UPDATE that flips/holds secret_key_enabled for enable/rotate/disable (13.2b/13.2c).',
    },
];

function walk(root, rel, out) {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs)) return;
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
        if (TEXT_EXTENSIONS.has(path.extname(abs))) out.push(rel);
        return;
    }
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const next = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(root, next, out);
        else if (TEXT_EXTENSIONS.has(path.extname(entry.name))) out.push(next);
    }
}

function productionFiles(root) {
    const out = [];
    for (const target of SCAN_TARGETS) walk(root, target, out);
    return [...new Set(out)].sort();
}

function enclosingFunction(source, pos) {
    let best = '(top-level)';
    FUNC_RE.lastIndex = 0;
    const head = source.slice(0, pos);
    let m;
    while ((m = FUNC_RE.exec(head)) !== null) {
        const name = m[1] || m[2] || m[3];
        if (name && !KEYWORDS.has(name)) best = name;
    }
    return best;
}

function explicitOwner(source, pos) {
    const lineStart = source.lastIndexOf('\n', pos - 1) + 1;
    const beforeLine = source.slice(0, lineStart).replace(/\r?\n$/, '');
    const prevLine = beforeLine.slice(beforeLine.lastIndexOf('\n') + 1);
    const m = OWNER_MARKER_RE.exec(prevLine);
    return m ? m[1] : null;
}

function ownerOf(source, pos) {
    return explicitOwner(source, pos) ?? enclosingFunction(source, pos);
}

function stripSqlComments(sql) {
    return sql
        .replace(/--[^\n]*/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/**
 * Whether an UPDATE users SET statement assigns secret_key_enabled. The SET
 * clause ends at WHERE/RETURNING (so a CAS predicate `AND secret_key_enabled
 * = ?` in WHERE is not a write); if neither appears, it ends at the SQL
 * string boundary or a semicolon.
 */
function updateUsersWritesFlag(source, startAfterSet) {
    const rest = source.slice(startAfterSet, startAfterSet + 4000);
    const where = rest.search(/\b(?:WHERE|RETURNING)\b/i);
    let clause;
    if (where !== -1) {
        clause = rest.slice(0, where);
    } else {
        const quote = rest.search(/[`'";]/);
        clause = quote === -1 ? rest : rest.slice(0, quote);
    }
    return FLAG_ASSIGN_RE.test(stripSqlComments(clause));
}

/**
 * Scan a production root. Returns a Map keyed by
 * `file|function|operation` -> count (sorted deterministically).
 */
function scanWriters(root = ROOT) {
    const found = new Map();
    const add = (file, fn, operation) => {
        const key = `${file}|${fn}|${operation}`;
        found.set(key, (found.get(key) || 0) + 1);
    };

    for (const file of productionFiles(root)) {
        const source = fs.readFileSync(path.join(root, ...file.split('/')), 'utf8');

        RECOVERY_KEYS_WRITE_RE.lastIndex = 0;
        let m;
        while ((m = RECOVERY_KEYS_WRITE_RE.exec(source)) !== null) {
            const verb = m[1].split(/\s+/)[0].toUpperCase();
            const operation = `${verb} recovery_keys`;
            add(file, ownerOf(source, m.index), operation);
        }

        UPDATE_USERS_SET_RE.lastIndex = 0;
        while ((m = UPDATE_USERS_SET_RE.exec(source)) !== null) {
            const afterSet = m.index + m[0].length;
            if (updateUsersWritesFlag(source, afterSet)) {
                add(file, ownerOf(source, m.index), 'UPDATE users.secret_key_enabled');
            }
        }

        INSERT_USERS_RE.lastIndex = 0;
        while ((m = INSERT_USERS_RE.exec(source)) !== null) {
            if (/\bsecret_key_enabled\b/i.test(m[2])) {
                const verb = m[1].split(/\s+/)[0].toUpperCase() === 'REPLACE' ? 'REPLACE' : 'INSERT';
                add(file, ownerOf(source, m.index), `${verb} users.secret_key_enabled`);
            }
        }
    }

    return new Map([...found.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function allowlistProblems(found, allowlist) {
    const problems = [];
    const entries = new Map();
    for (const entry of allowlist) {
        const key = `${entry.file}|${entry.function}|${entry.operation}`;
        if (entries.has(key)) problems.push(`DUPLICATE ALLOWLIST ENTRY: ${key}`);
        entries.set(key, entry);
        if (!entry.file || !entry.function || !entry.operation) {
            problems.push(`INCOMPLETE ALLOWLIST ENTRY: ${JSON.stringify(entry)}`);
        }
        if (!Number.isInteger(entry.count) || entry.count < 1) {
            problems.push(`INVALID ALLOWLIST COUNT: ${key} count=${entry.count}`);
        }
        if (typeof entry.reason !== 'string' || entry.reason.trim().length < 12) {
            problems.push(`MISSING ALLOWLIST REASON: ${key}`);
        }
    }

    for (const [key, count] of found) {
        const entry = entries.get(key);
        if (!entry) {
            problems.push(`NEW WRITER (not allowlisted): ${key} (${count} statement${count === 1 ? '' : 's'}) — add file+function+operation+count+reason after review`);
        } else if (entry.count !== count) {
            problems.push(`COUNT CHANGED for ${key}: allowlist expects ${entry.count}, found ${count}`);
        }
    }
    for (const key of entries.keys()) {
        if (!found.has(key)) problems.push(`STALE ALLOWLIST ENTRY (no matching statement): ${key}`);
    }
    return problems;
}

function copyProductionTo(dest) {
    for (const target of SCAN_TARGETS) {
        const src = path.join(ROOT, target);
        if (!fs.existsSync(src)) continue;
        fs.cpSync(src, path.join(dest, target), { recursive: true });
    }
}

after(() => {
    cleanupTmp();
    assertFixtureUntouched();
});

test('secret-key writer guard: allowlist entries are explicit (file + function + operation + count + reason)', () => {
    const keys = new Set();
    for (const entry of ALLOWLIST) {
        assert.ok(entry.file, 'every allowlist entry needs a file');
        assert.ok(entry.function, 'every allowlist entry needs a function');
        assert.ok(entry.operation, 'every allowlist entry needs an operation');
        assert.ok(Number.isInteger(entry.count) && entry.count >= 1, 'every allowlist entry needs a positive expected count');
        assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length >= 12, 'every allowlist entry needs a reason');
        const key = `${entry.file}|${entry.function}|${entry.operation}`;
        assert.equal(keys.has(key), false, `duplicate allowlist key ${key}`);
        keys.add(key);
    }
});

test('secret-key writer guard: production writer inventory matches the allowlist exactly', () => {
    const found = scanWriters(ROOT);
    const problems = allowlistProblems(found, ALLOWLIST);
    assert.deepEqual(problems, [], `unapproved/out-of-date Secret Key writers:\n${problems.join('\n')}`);
    assert.deepEqual(
        Object.fromEntries(found),
        Object.fromEntries(ALLOWLIST.map((entry) => [
            `${entry.file}|${entry.function}|${entry.operation}`,
            entry.count,
        ])),
        'found writer inventory must equal the approved allowlist'
    );
});

test('secret-key writer guard: positive control — a planted writer fails the allowlist and a count change inside an allowed function fails too', () => {
    const tmp = tmpDir('wire-writer-guard-');
    copyProductionTo(tmp);

    // Baseline: the same scanner over the temp copy sees only the approved
    // inventory (proves temp paths and allowlist keys line up).
    assert.deepEqual(allowlistProblems(scanWriters(tmp), ALLOWLIST), []);

    // Plant a rogue named function exercising every classified writer form.
    const servicePath = path.join(tmp, 'services', 'recoveryKey.service.js');
    const serviceOriginal = fs.readFileSync(servicePath, 'utf8');
    fs.writeFileSync(servicePath, `${serviceOriginal}

function plantedRogueWriter(db, userId) {
  db.prepare('INSERT INTO recovery_keys (user_id) VALUES (?)').run(userId);
  db.prepare('UPDATE recovery_keys SET version = 1 WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM recovery_keys WHERE user_id = ?').run(userId);
  db.prepare('UPDATE users SET secret_key_enabled = 1 WHERE id = ?').run(userId);
  db.prepare('INSERT INTO users (username, secret_key_enabled) VALUES (?, 1)').run('planted');
}
`);
    const plantedFound = scanWriters(tmp);
    const plantedProblems = allowlistProblems(plantedFound, ALLOWLIST);
    for (const operation of [
        'INSERT recovery_keys',
        'UPDATE recovery_keys',
        'DELETE recovery_keys',
        'UPDATE users.secret_key_enabled',
        'INSERT users.secret_key_enabled',
    ]) {
        const key = `services/recoveryKey.service.js|plantedRogueWriter|${operation}`;
        assert.equal(plantedFound.get(key), 1, `scanner must find planted ${operation}`);
        assert.ok(
            plantedProblems.some((line) => line.startsWith('NEW WRITER (not allowlisted):') && line.includes(key)),
            `allowlist check must reject planted ${key}: ${plantedProblems.join('\n')}`
        );
    }
    fs.writeFileSync(servicePath, serviceOriginal);

    // Add a second UPDATE recovery_keys inside an allowlisted function:
    // the key is known but its expected count must change, so it fails.
    const mePath = path.join(tmp, 'controllers', 'me.controller.js');
    const meOriginal = fs.readFileSync(mePath, 'utf8');
    const marker = 'async function rotateIdentityKey(req, res) {';
    assert.ok(meOriginal.includes(marker), 'test fixture anchor must exist in me.controller.js');
    fs.writeFileSync(mePath, meOriginal.replace(
        marker,
        `${marker}
  try { getDb().prepare('UPDATE recovery_keys SET version = version WHERE user_id = ?').run(req?.user?.id); } catch {} // planted extra writer`
    ));
    const duplicateKey = 'controllers/me.controller.js|rotateIdentityKey|UPDATE recovery_keys';
    const changedFound = scanWriters(tmp);
    assert.equal(changedFound.get(duplicateKey), 2, 'scanner must count both UPDATE recovery_keys statements in rotateIdentityKey');
    const changedProblems = allowlistProblems(changedFound, ALLOWLIST);
    assert.ok(
        changedProblems.some((line) => line.includes(`COUNT CHANGED for ${duplicateKey}`) && line.includes('expects 1, found 2')),
        `allowlist check must reject a count change: ${changedProblems.join('\n')}`
    );
    fs.writeFileSync(mePath, meOriginal);

    // Clean copy scans clean again.
    assert.deepEqual(allowlistProblems(scanWriters(tmp), ALLOWLIST), []);
});
