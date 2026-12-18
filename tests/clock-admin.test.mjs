// tests/clock-admin.test.mjs
//
// Roadmap 07.1 admin surfaces: `clock status` / `clock reset-last-seen`
// CLI (the only way last_seen moves backwards; audit-logged) and the
// read-only GET /api/admin/clock endpoint behind the admin panel block.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { assertFixtureUntouched, cleanupTmp, Database, tmpDir } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import { scheme3Credentials, KDF_ITERATIONS } from './helpers/scheme3.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { hashPassword } = require(path.join(ROOT, 'utils/password.js'));

const tmpDirs = [];
after(async () => {
    cleanupTmp();
    assertFixtureUntouched();
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function cliEnv(dbPath, dir) {
    return {
        ...process.env,
        DB_PATH: dbPath,
        NODE_ENV: 'development',
        JWT_SECRET: 'c'.repeat(48),
        KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
        TOTP_ENC_KEY: 't'.repeat(48),
        EMAIL_VERIFICATION_SECRET: 'e'.repeat(48),
        USER_DATA_ROOT: path.join(dir, 'user-data'),
        CHAT_UPLOAD_DIR: path.join(dir, 'chat'),
        DM_UPLOAD_DIR: path.join(dir, 'dm'),
        GROUP_UPLOAD_DIR: path.join(dir, 'group'),
        AVATAR_DIR: path.join(dir, 'avatars'),
        BANNER_DIR: path.join(dir, 'banners'),
        TMPDIR: dir,
        DEFAULT_ADMIN_USER: '',
        DEFAULT_ADMIN_PASS: '',
        SETUP_COMPLETED: 'true',
        EMAIL_ENABLED: 'false',
    };
}

function runCli(dbPath, dir, args) {
    return spawnSync(process.execPath, [path.join(ROOT, 'scripts/admin-cli.mjs'), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120000,
        env: cliEnv(dbPath, dir),
    });
}

function freshClockDb() {
    const dir = tmpDir();
    tmpDirs.push(dir);
    const dbPath = path.join(dir, 'clock.db');
    const db = new Database(dbPath, { readonly: false });
    db.close();
    return { dbPath, dir };
}

test('admin CLI: clock status prints raw/effective/last_seen/behind/ahead', () => {
    const { dbPath, dir } = freshClockDb();
    const run = runCli(dbPath, dir, ['clock', 'status']);
    assert.equal(run.status, 0, `status must succeed: ${run.stderr} ${run.stdout}`);
    for (const label of ['raw:', 'effective:', 'last_seen:', 'behind_by_ms:', 'ahead_by_ms:']) {
        assert.ok(run.stdout.includes(label), `status output must contain ${label}: ${run.stdout}`);
    }
});

test('admin CLI: reset-last-seen requires --yes, moves last_seen backwards only then, and is audit-logged', () => {
    const { dbPath, dir } = freshClockDb();

    // Establish a last_seen via a status run (initDatabase anchors+persist).
    assert.equal(runCli(dbPath, dir, ['clock', 'status']).status, 0);
    const readLastSeen = () => {
        const db = new Database(dbPath, { readonly: true });
        try {
            const row = db.prepare('SELECT last_seen FROM server_clock WHERE id = 1').get();
            return row ? row.last_seen : null;
        } finally { db.close(); }
    };
    const before = readLastSeen();
    assert.ok(before > Date.parse('2021-01-01T00:00:00.000Z'), `last_seen established: ${before}`);

    const target = Date.parse('2020-01-01T00:00:00.000Z');
    const refused = runCli(dbPath, dir, ['clock', 'reset-last-seen', '--to', '2020-01-01T00:00:00.000Z']);
    assert.notEqual(refused.status, 0, 'reset without --yes must refuse');
    const afterRefused = readLastSeen();
    assert.notEqual(afterRefused, target, 'refused reset must not move last_seen to the target');
    assert.ok(afterRefused >= before, 'startup flush may advance last_seen by elapsed ms, never backwards');

    const run = runCli(dbPath, dir, ['clock', 'reset-last-seen', '--to', '2020-01-01T00:00:00.000Z', '--yes']);
    assert.equal(run.status, 0, `reset must succeed: ${run.stderr} ${run.stdout}`);
    assert.equal(readLastSeen(), target, 'last_seen moved backwards only via the explicit reset');

    const db = new Database(dbPath, { readonly: true });
    try {
        const audit = db.prepare("SELECT action, details_json FROM admin_audit_log WHERE action = 'clock_reset_last_seen' ORDER BY id DESC LIMIT 1").get();
        assert.ok(audit, 'reset is audit-logged');
        const details = JSON.parse(audit.details_json);
        assert.equal(details.to_last_seen, target);
        assert.equal(details.source, 'cli');
    } finally { db.close(); }
});

test('GET /api/admin/clock: admin gets the clock block shape; non-admin is refused', async () => {
    const { dbPath, dir } = freshClockDb();
    const adminCred = scheme3Credentials('admin-account-password');
    // Seed a scheme-3 admin user directly into the fresh DB before booting,
    // so no separate DB connection is needed during the test.
    {
        const db = new Database(dbPath, { readonly: false });
        const { ensureSchema } = require('../database/schema.js');
        ensureSchema(db);
        const passwordHash = await hashPassword(adminCred.authKey);
        db.prepare(
            `INSERT INTO users (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations, is_admin, is_active, token_version)
             VALUES (?, ?, ?, 3, ?, ?, 1, 1, 0)`
        ).run('clockadmin', 'clockadmin@x.invalid', passwordHash, adminCred.salt, adminCred.iterations);
        db.close();
    }
    const srv = await bootServer(dbPath, dir, {});
    try {
        const admin = await srv.call('POST', '/api/auth/login', { body: { username: 'clockadmin', auth_key: adminCred.authKey } });
        assert.equal(admin.status, 200, `admin login: ${admin.status} ${JSON.stringify(admin.body)}`);

        const aliceC = scheme3Credentials('alice-account-password');
        await srv.call('POST', '/api/auth/register', {
            body: { username: 'alice', email: 'alice@x.invalid', auth_key: aliceC.authKey, kdf_salt: aliceC.salt, kdf_iterations: KDF_ITERATIONS },
        });
        const alice = await srv.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: aliceC.authKey } });
        assert.equal(alice.status, 200, `alice login: ${alice.status} ${JSON.stringify(alice.body)}`);

        const ok = await srv.call('GET', '/api/admin/clock', { token: admin.body.token });
        assert.equal(ok.status, 200, `admin clock status: ${ok.status} ${JSON.stringify(ok.body)}`);
        for (const key of ['raw_ms', 'raw_iso', 'effective_ms', 'effective_iso', 'last_seen_ms', 'last_seen_iso', 'behind_ms', 'ahead_ms']) {
            assert.ok(key in ok.body, `response carries ${key}`);
        }
        assert.equal(typeof ok.body.raw_ms, 'number');
        assert.ok(ok.body.effective_ms >= ok.body.last_seen_ms, 'effective is never behind last_seen');

        const denied = await srv.call('GET', '/api/admin/clock', { token: alice.body.token });
        assert.equal(denied.status, 403, `non-admin must be refused: ${denied.status}`);
    } finally {
        await srv.stop().catch(() => {});
    }
});
