// Roadmap 13.2a: scheme-3 startup guard.
//
// A database that predates scheme 3 (old users shape, missing CHECKs, or a
// row with auth_scheme other than 3) must make the real server refuse to
// start: non-zero exit, the fatal line from server.js, and the operator
// message "this database predates scheme 3; copy it, then reset it". The
// database is left untouched (no backup, no migration, no seed, no sidecars
// left behind). A fresh database and a current scheme-3 schema boot normally.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { FIXTURE_DB, assertFixtureUntouched } from '../credentials/_fixture.mjs';
import { makeServerDirs, serverEnv, startRealServer } from '../_acceptance-harness.mjs';
import { ensureSchema } from '../../database/schema.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));

const GUARD_TEXT = 'this database predates scheme 3; copy it, then reset it';
const SECRET_ENV = {
    JWT_SECRET: 'j'.repeat(48),
    KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
    TOTP_ENC_KEY: 't'.repeat(48),
};

const tempDirs = [];
test.after(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    assertFixtureUntouched();
});

function scratchDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-scheme3-guard-'));
    tempDirs.push(dir);
    return dir;
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sidecars(file) {
    return ['-wal', '-shm', '-journal']
        .map((ext) => file + ext)
        .filter((p) => fs.existsSync(p));
}

function spawnRefused(dbPath, dir) {
    const dirs = makeServerDirs(dir);
    const env = serverEnv({
        dirs,
        port: 39999,
        nodeEnv: 'test',
        extraEnv: { ...SECRET_ENV, DB_PATH: dbPath, BCRYPT_ROUNDS: '4' },
    });
    return spawnSync(process.execPath, ['server.js'], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
        timeout: 30000,
    });
}

function assertRefused(dbPath, dir, detailPattern) {
    const hashBefore = sha256File(dbPath);
    const sidecarsBefore = sidecars(dbPath);

    const run = spawnRefused(dbPath, dir);
    const output = `${run.stdout || ''}\n${run.stderr || ''}`;

    assert.equal(run.error, undefined, `server spawn failed: ${run.error}`);
    assert.equal(run.signal, null, `server was killed by ${run.signal}:\n${output}`);
    assert.notEqual(run.status, 0, `server must refuse this database:\n${output}`);
    assert.equal(run.status, 1, `server must exit 1:\n${output}`);
    assert.match(output, /Failed to start server:/);
    assert.ok(output.includes(GUARD_TEXT), `fatal output must include ${JSON.stringify(GUARD_TEXT)}:\n${output}`);
    assert.match(output, detailPattern);

    assert.equal(sha256File(dbPath), hashBefore, 'refused database bytes must be unchanged');
    assert.deepEqual(sidecars(dbPath), sidecarsBefore, 'refused database must not gain or lose sidecars');
}

test('guard: a copied pre-scheme-3 legacy database is refused, untouched, before any backup/seed', () => {
    const dir = scratchDir();
    const dbPath = path.join(dir, 'old.db');
    fs.copyFileSync(FIXTURE_DB, dbPath);
    assert.equal(sha256File(dbPath), sha256File(FIXTURE_DB));

    assertRefused(dbPath, dir, /missing users\.auth_scheme|missing users\.secret_key_enabled/);

    // No F12 / DM backup, seeded rows or migration tables appeared in the scratch dir.
    const backups = fs.readdirSync(dir).filter((name) => /backup|\.bak/i.test(name));
    assert.deepEqual(backups, [], 'a refused database must not be backed up');
});

test('guard: a users table without auth_scheme / secret_key_enabled is refused', () => {
    const dir = scratchDir();
    const dbPath = path.join(dir, 'old.db');
    const db = new Database(dbPath);
    db.exec(`
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            auth_scheme INTEGER NOT NULL DEFAULT 2
        );
        INSERT INTO users (username, password_hash, auth_scheme) VALUES ('old', 'x', 2);
    `);
    db.close();

    assertRefused(dbPath, dir, /missing users\.secret_key_enabled/);

    // Still readable afterwards: the old row and shape are intact.
    const check = new Database(dbPath, { readonly: true });
    try {
        assert.equal(check.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
        assert.equal(check.prepare("SELECT auth_scheme FROM users WHERE username = 'old'").get().auth_scheme, 2);
    } finally {
        check.close();
    }
});

test('guard: scheme-3 columns without the stored CHECK constraints are refused', () => {
    const dir = scratchDir();
    const dbPath = path.join(dir, 'nocheck.db');
    const db = new Database(dbPath);
    db.exec(`
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            auth_scheme INTEGER NOT NULL DEFAULT 3,
            secret_key_enabled INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO users (username, password_hash) VALUES ('u', 'x');
    `);
    db.close();

    assertRefused(dbPath, dir, /missing auth_scheme = 3 CHECK/);

    const check = new Database(dbPath, { readonly: true });
    try {
        assert.equal(check.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
    } finally {
        check.close();
    }
});

test('guard: a scheme-3 shape carrying an auth_scheme <> 3 row is refused', () => {
    const dir = scratchDir();
    const dbPath = path.join(dir, 'legacyrow.db');
    const db = new Database(dbPath);
    db.exec(`
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            auth_scheme INTEGER NOT NULL DEFAULT 3 CHECK (auth_scheme = 3),
            secret_key_enabled INTEGER NOT NULL DEFAULT 0 CHECK (secret_key_enabled IN (0, 1))
        );
        INSERT INTO users (username, password_hash) VALUES ('new', 'x');
    `);
    // A legacy row can only exist if older code bypassed the CHECK; emulate
    // that on this connection so the row-level guard is exercised on its own.
    db.pragma('ignore_check_constraints = ON');
    db.prepare(
        'INSERT INTO users (username, password_hash, auth_scheme) VALUES (?, ?, 1)'
    ).run('legacy', 'x');
    db.close();

    assertRefused(dbPath, dir, /contains a value other than 3/);

    const check = new Database(dbPath, { readonly: true });
    try {
        assert.equal(check.prepare('SELECT COUNT(*) AS n FROM users').get().n, 2);
        assert.equal(check.prepare("SELECT auth_scheme FROM users WHERE username = 'legacy'").get().auth_scheme, 1);
    } finally {
        check.close();
    }
});

test('guard: a fresh database (no users table yet) boots normally', async () => {
    const srv = await startRealServer({ extraEnv: { ...SECRET_ENV } });
    try {
        const version = await fetch(`${srv.origin}/api/version`);
        assert.equal(version.status, 200, 'fresh server answers /api/version');

        const kdf = await fetch(`${srv.origin}/api/auth/kdf-params?username=nobody`);
        assert.equal(kdf.status, 200);
        const body = await kdf.json();
        assert.equal(body.scheme, 3, 'fresh server serves scheme 3 fake params');
        assert.match(body.salt, /^[A-Za-z0-9+/]{22}==$/);
        assert.equal(body.iterations, 600000);
    } finally {
        await srv.stop();
    }
});

test('guard: a database with the current scheme-3 schema boots normally', async () => {
    const work = scratchDir();
    const dirs = makeServerDirs(work);
    const dbPath = path.join(dirs.db, 'wire.db');
    assert.equal(dbPath, path.join(work, 'db', 'wire.db'));

    const db = new Database(dbPath);
    ensureSchema(db);
    const usersSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql;
    assert.match(usersSql, /CHECK\s*\(\s*auth_scheme\s*=\s*3\s*\)/i);
    assert.match(usersSql, /CHECK\s*\(\s*secret_key_enabled\s+IN\s*\(\s*0\s*,\s*1\s*\)\s*\)/i);
    db.close();

    const srv = await startRealServer({ work, extraEnv: { ...SECRET_ENV } });
    try {
        const version = await fetch(`${srv.origin}/api/version`);
        assert.equal(version.status, 200, 'current-schema server answers /api/version');
    } finally {
        await srv.stop();
    }
});
