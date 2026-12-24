// tests/invites-cli.test.mjs
//
// End-to-end tests for the registration-invite admin CLI commands (Roadmap
// 07.3):
//
//   invite create [--label <label>] [--max-uses <n>] [--expires <iso>]
//   invite list
//   invite revoke <id>
//   registration-mode get
//   registration-mode set <open|invite|closed>
//
// Every test spawns the REAL scripts/admin-cli.mjs (same spawn + env + temp
// DB + raw better-sqlite3 seeding pattern as
// tests/delete-user-admin-cli.test.mjs) against a fresh temp database, so the
// CLI's own argument parsing, exit codes, stdout text and database writes are
// what is checked. Nothing ever touches the repository's data.db.
//
// Pinned here, because they are security claims of the feature:
//   - the plaintext invite code is printed exactly once and stored nowhere
//     (only its SHA-256 hex digest is in invites.code_hash);
//   - `invite list` can never recover a code;
//   - every CLI change is audited with admin_id = NULL and details_json that
//     does not contain the code;
//   - a database with no admin account yet refuses `invite create` instead of
//     creating an invite with a bogus owner.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { tmpDir, cleanupTmp, Database, ROOT } from './credentials/_fixture.mjs';

const CLI = path.join(ROOT, 'scripts', 'admin-cli.mjs');
const ADMIN_USERNAME = 'cliadmin';

after(() => cleanupTmp());

function cliEnv(dir, dbPath) {
    const env = {
        ...process.env,
        DB_PATH: dbPath,
        NODE_ENV: 'development',
        // Independent, >=32-char secrets: config/constants.js refuses to load
        // without usable KDF_FAKE_SALT_SECRET and TOTP_ENC_KEY in every mode.
        JWT_SECRET: 'j'.repeat(48),
        KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
        TOTP_ENC_KEY: 't'.repeat(48),
        EMAIL_VERIFICATION_SECRET: 'e'.repeat(48),
        SETUP_COMPLETED: 'true',
        EMAIL_ENABLED: 'false',
        USER_DATA_ROOT: path.join(dir, 'user-data'),
        CHAT_UPLOAD_DIR: path.join(dir, 'chat'),
        DM_UPLOAD_DIR: path.join(dir, 'dm'),
        GROUP_UPLOAD_DIR: path.join(dir, 'group'),
        AVATAR_DIR: path.join(dir, 'avatars'),
        BANNER_DIR: path.join(dir, 'banners'),
        TMPDIR: path.join(dir, 'tmp'),
        // Never let a default admin be seeded into these temp DBs: the
        // zero-user test depends on an empty users table.
        DEFAULT_ADMIN_USER: '',
        DEFAULT_ADMIN_PASS: '',
        // Hermetic TLS dir: utils/tlsSetup.js falls back to ROOT/tls, and a
        // developer machine that has local self-signed certs there would make
        // `invite create` demand --origin and fail these tests for reasons
        // that have nothing to do with the invite code paths.
        WIRE_TLS_DIR: path.join(dir, 'tls'),
    };

    for (const v of ['USER_DATA_ROOT', 'CHAT_UPLOAD_DIR', 'DM_UPLOAD_DIR', 'GROUP_UPLOAD_DIR', 'AVATAR_DIR', 'BANNER_DIR', 'TMPDIR']) {
        fs.mkdirSync(env[v], { recursive: true });
    }

    return env;
}

function runCli(ctx, args) {
    return spawnSync(process.execPath, [CLI, ...args], {
        cwd: ROOT,
        env: ctx.env,
        encoding: 'utf8',
        timeout: 60000,
    });
}

/** A fresh temp dir + DB path + CLI env. */
function newCtx() {
    const dir = tmpDir('wire-invites-cli-');
    const dbPath = path.join(dir, 'data.db');
    return { dir, dbPath, env: cliEnv(dir, dbPath) };
}

/** Creates the schema via the CLI itself, then (optionally) seeds one admin row. */
function setupDb({ withAdmin = false } = {}) {
    const ctx = newCtx();

    // The CLI creates/upgrades the schema on every invocation; this first run
    // also proves the CLI opens the temp DB, not the repo data.db.
    const init = runCli(ctx, ['list-users']);
    assert.equal(init.status, 0, `CLI schema init failed: ${init.stdout} ${init.stderr}`);

    if (withAdmin) {
        const db = new Database(ctx.dbPath);
        try {
            const r = db.prepare(`
                INSERT INTO users (username, password_hash, is_admin, auth_scheme, kdf_salt, kdf_iterations, is_active, token_version)
                VALUES (?, 'hash', 1, 3, 'salt', 600000, 1, 0)
            `).run(ADMIN_USERNAME);
            ctx.adminId = Number(r.lastInsertRowid);
        } finally {
            db.close();
        }
    }

    return ctx;
}

function query(dbPath, fn) {
    const db = new Database(dbPath, { readonly: true });
    try {
        return fn(db);
    } finally {
        db.close();
    }
}

function inviteRows(dbPath) {
    return query(dbPath, (db) => db.prepare('SELECT * FROM invites ORDER BY id').all());
}

/** Runs `invite create` (plus extra args), asserts success, returns the code. */
function createInvite(ctx, extraArgs = []) {
    const run = runCli(ctx, ['invite', 'create', ...extraArgs]);
    assert.equal(run.status, 0, `invite create failed (${run.status}): ${run.stdout} ${run.stderr}`);
    const match = run.stdout.match(/code: ([A-Za-z0-9_-]{43})/);
    assert.ok(match, `invite create must print the one-time code: ${run.stdout}`);
    return { run, code: match[1] };
}

// ------------------------------------------------------------------ create

test('invite create: prints one code/link and stores only the SHA-256 hash', () => {
    const ctx = setupDb({ withAdmin: true });

    const { run, code } = createInvite(ctx);

    // The one-time code is 32 random bytes as 43 base64url characters.
    assert.match(code, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(run.stdout.includes('link: '), `stdout must print a link: ${run.stdout}`);
    assert.ok(
        run.stdout.includes(`#invite=${code}`),
        `the printed link must carry #invite=<code>: ${run.stdout}`
    );
    assert.match(run.stdout, /only its SHA-256 hash is stored/);

    const rows = inviteRows(ctx.dbPath);
    assert.equal(rows.length, 1, 'exactly one invite row was created');
    const row = rows[0];

    assert.equal(
        row.code_hash,
        crypto.createHash('sha256').update(code, 'utf8').digest('hex'),
        'code_hash is the SHA-256 hex digest of the printed code'
    );
    assert.equal(row.max_uses, 1, 'default max_uses is 1');
    assert.equal(row.uses, 0, 'a new invite has not been used');
    assert.equal(row.created_by, ctx.adminId, 'created_by is the seeded admin id');
});

test('invite create: --max-uses, --label and --expires are stored on the row', () => {
    const ctx = setupDb({ withAdmin: true });
    const iso = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    createInvite(ctx, ['--max-uses', '3', '--label', 'batch one', '--expires', iso]);

    const rows = inviteRows(ctx.dbPath);
    assert.equal(rows.length, 1);
    const row = rows[0];

    assert.equal(row.max_uses, 3);
    assert.equal(row.label, 'batch one');
    assert.equal(row.expires_at, Date.parse(iso), 'expires_at is the parsed ISO timestamp in epoch ms');
});

test('invite plaintext code is stored nowhere and cannot be recovered by invite list', () => {
    const ctx = setupDb({ withAdmin: true });
    const { code } = createInvite(ctx);

    const rows = inviteRows(ctx.dbPath);
    assert.equal(rows.length, 1);
    const row = rows[0];

    // SELECT * really is every column of the row: none may equal or contain
    // the plaintext code.
    for (const field of Object.keys(row)) {
        const value = row[field];
        if (value === null) continue;
        const text = String(value);
        assert.notEqual(text, code, `invites.${field} must not equal the plaintext code`);
        assert.equal(
            text.includes(code),
            false,
            `invites.${field} must not contain the plaintext code (${field}=${text})`
        );
    }

    const list = runCli(ctx, ['invite', 'list']);
    assert.equal(list.status, 0, `invite list failed: ${list.stderr}`);
    assert.equal(list.stdout.includes(code), false, `invite list must never print the code: ${list.stdout}`);
    assert.ok(list.stdout.includes(`#${row.id}`), `invite list must show the invite id: ${list.stdout}`);
    assert.match(list.stdout, /Codes are not recoverable/);
});

// ------------------------------------------------------------------ revoke

test('invite revoke <id>: succeeds, sets revoked_at and reports it', () => {
    const ctx = setupDb({ withAdmin: true });
    createInvite(ctx);
    const [invite] = inviteRows(ctx.dbPath);

    const run = runCli(ctx, ['invite', 'revoke', String(invite.id)]);
    assert.equal(run.status, 0, `invite revoke failed: ${run.stdout} ${run.stderr}`);
    assert.ok(
        run.stdout.includes(`Revoked invite #${invite.id}`),
        `revoke must name the invite: ${run.stdout}`
    );

    const [after] = inviteRows(ctx.dbPath);
    assert.ok(Number.isInteger(after.revoked_at), `revoked_at must be an integer, got ${after.revoked_at}`);
    assert.ok(after.revoked_at > 0, `revoked_at must be positive, got ${after.revoked_at}`);
});

test('invite revoke: a second revoke fails with "already revoked" and changes nothing', () => {
    const ctx = setupDb({ withAdmin: true });
    createInvite(ctx);
    const [invite] = inviteRows(ctx.dbPath);

    assert.equal(runCli(ctx, ['invite', 'revoke', String(invite.id)]).status, 0);
    const [firstRevoke] = inviteRows(ctx.dbPath);

    const again = runCli(ctx, ['invite', 'revoke', String(invite.id)]);
    assert.notEqual(again.status, 0, 'revoking twice must fail');
    assert.match(again.stderr, /already revoked/i, `stderr: ${again.stderr}`);

    const [secondRevoke] = inviteRows(ctx.dbPath);
    assert.equal(secondRevoke.revoked_at, firstRevoke.revoked_at, 'the first revocation timestamp is kept');
});

test('invite revoke: unknown and non-numeric ids fail', () => {
    const ctx = setupDb({ withAdmin: true });

    const unknown = runCli(ctx, ['invite', 'revoke', '999999']);
    assert.notEqual(unknown.status, 0, 'a nonexistent invite id must fail');
    assert.match(unknown.stderr, /not found/i, `stderr: ${unknown.stderr}`);

    const nonNumeric = runCli(ctx, ['invite', 'revoke', 'abc']);
    assert.notEqual(nonNumeric.status, 0, 'a non-numeric invite id must fail');
    assert.match(nonNumeric.stderr, /numeric invite id/i, `stderr: ${nonNumeric.stderr}`);

    assert.equal(inviteRows(ctx.dbPath).length, 0, 'failed revokes must not create rows');
});

// --------------------------------------------------------- registration mode

test('registration-mode get: a fresh database defaults to open', () => {
    const ctx = setupDb();

    const get = runCli(ctx, ['registration-mode', 'get']);
    assert.equal(get.status, 0, `registration-mode get failed: ${get.stderr}`);
    assert.match(get.stdout, /registration_mode: open/);
    assert.match(get.stdout, /allowed: open, invite, closed/);

    const row = query(ctx.dbPath, (db) => db.prepare('SELECT registration_mode FROM server_settings WHERE id = 1').get());
    assert.ok(row, 'reading the mode creates the singleton row');
    assert.equal(row.registration_mode, 'open');
});

test('registration-mode set invite: prints open -> invite, persists it, and get reports it', () => {
    const ctx = setupDb();

    const set = runCli(ctx, ['registration-mode', 'set', 'invite']);
    assert.equal(set.status, 0, `registration-mode set failed: ${set.stderr}`);
    assert.match(set.stdout, /registration_mode: open -> invite/);

    const get = runCli(ctx, ['registration-mode', 'get']);
    assert.equal(get.status, 0);
    assert.match(get.stdout, /registration_mode: invite/);

    const row = query(ctx.dbPath, (db) => db.prepare('SELECT registration_mode FROM server_settings WHERE id = 1').get());
    assert.equal(row.registration_mode, 'invite', 'the settings row holds the new mode');
});

test('registration-mode set bogus: fails and leaves the mode unchanged', () => {
    const ctx = setupDb();
    assert.equal(runCli(ctx, ['registration-mode', 'set', 'invite']).status, 0);

    const bogus = runCli(ctx, ['registration-mode', 'set', 'bogus']);
    assert.notEqual(bogus.status, 0, 'an unsupported mode must be refused');
    assert.match(bogus.stderr, /Invalid registration mode/i, `stderr: ${bogus.stderr}`);

    const row = query(ctx.dbPath, (db) => db.prepare('SELECT registration_mode FROM server_settings WHERE id = 1').get());
    assert.equal(row.registration_mode, 'invite', 'a refused set must not change the mode');
});

// -------------------------------------------------------------- audit trail

test('admin_audit_log: invite create/revoke and registration-mode set are CLI rows without the code', () => {
    const ctx = setupDb({ withAdmin: true });
    const { code } = createInvite(ctx);
    const [invite] = inviteRows(ctx.dbPath);

    const revoke = runCli(ctx, ['invite', 'revoke', String(invite.id)]);
    assert.equal(revoke.status, 0, `revoke failed: ${revoke.stderr}`);

    const mode = runCli(ctx, ['registration-mode', 'set', 'closed']);
    assert.equal(mode.status, 0, `registration-mode set failed: ${mode.stderr}`);

    const audits = query(ctx.dbPath, (db) => db.prepare(`
        SELECT admin_id, action, details_json
        FROM admin_audit_log
        WHERE action IN ('invite_create', 'invite_revoke', 'registration_mode_set')
        ORDER BY id
    `).all());

    assert.deepEqual(
        audits.map((a) => a.action).sort(),
        ['invite_create', 'invite_revoke', 'registration_mode_set'],
        'all three CLI actions wrote an audit row'
    );

    for (const audit of audits) {
        assert.equal(audit.admin_id, null, `${audit.action} from the CLI must have admin_id NULL`);
        assert.ok(audit.details_json, `${audit.action} must carry details_json`);
        assert.equal(
            audit.details_json.includes(code),
            false,
            `${audit.action} details_json must not contain the invite code: ${audit.details_json}`
        );
    }
});

// ----------------------------------------------------------------- no admin

test('invite create on a database with no admin account refuses and creates no invite', () => {
    const ctx = setupDb();

    const run = runCli(ctx, ['invite', 'create']);
    assert.notEqual(run.status, 0, 'invite create must fail when no admin exists');
    assert.ok(
        `${run.stdout}${run.stderr}`.includes('No admin account exists yet'),
        `output must explain that no admin exists: ${run.stdout} ${run.stderr}`
    );

    const users = query(ctx.dbPath, (db) => db.prepare('SELECT COUNT(*) AS n FROM users').get().n);
    assert.equal(users, 0, 'the temp database still has no users');
    assert.equal(inviteRows(ctx.dbPath).length, 0, 'no invite row was created');
});
