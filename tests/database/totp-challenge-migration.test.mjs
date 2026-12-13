// tests/database/totp-challenge-migration.test.mjs
//
// Roadmap 07.2 review follow-up: challenge ids became opaque 256-bit tokens
// stored only as SHA-256 hashes (database/tables/totp.tabels.js), and the
// per-account guard gained a failure-window start. Databases created by an
// earlier build of this branch have the OLD totp_challenges shape (the
// client-visible id = the AUTOINCREMENT row id, no token hash).
//
// Covered here:
//   (a) the old shape is detected and rebuilt: token_hash present, stale
//       ephemeral challenge rows discarded, one-live-challenge-per-user
//       enforced by UNIQUE(user_id)
//   (b) totp_login_guard keeps its failure counts and gains
//       window_started_ms (default 0)
//   (c) the migration is idempotent; a fresh database already has the new
//       shape and is left alone
//   (d) totp_secrets / totp_recovery_codes rows are untouched

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Database, FIXTURE_DB, tmpDir, cleanupTmp, assertFixtureUntouched } from '../credentials/_fixture.mjs';
import { ensureSchema } from '../../database/schema.js';
import { migrateTotpChallengesToTokenHash } from '../../database/migrations.js';

after(() => {
    cleanupTmp();
    assertFixtureUntouched();
});

// The PRE-review shape of the TOTP tables, exactly as the first build of
// roadmap 07.2 created them.
const OLD_TOTP_DDL = `
DROP TABLE IF EXISTS totp_challenges;
CREATE TABLE totp_challenges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX idx_totp_challenges_user_id ON totp_challenges(user_id);

DROP TABLE IF EXISTS totp_login_guard;
CREATE TABLE totp_login_guard (
    user_id INTEGER PRIMARY KEY,
    fails INTEGER NOT NULL DEFAULT 0,
    locked_until_ms INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

test('pre-review totp_challenges is rebuilt and the guard gains window_started_ms', () => {
    const dir = tmpDir('wire-totp-mig-');
    const dbPath = path.join(dir, 'data.db');
    fs.copyFileSync(FIXTURE_DB, dbPath);

    let userId;
    {
        const db = new Database(dbPath);
        db.pragma('foreign_keys = ON');
        // Simulate an old-branch database: old challenge/guard shape, one
        // stale ephemeral challenge and an existing guard count.
        db.exec(OLD_TOTP_DDL);
        // The legacy fixture has no totp tables; their CREATE IF NOT EXISTS
        // DDL runs during ensureSchema, so create the other two by hand with
        // rows we can prove survive.
        db.exec(`
            CREATE TABLE IF NOT EXISTS totp_secrets (
                user_id INTEGER PRIMARY KEY,
                enc_secret TEXT NOT NULL DEFAULT '',
                pending_enc_secret TEXT,
                pending_expires_at_ms INTEGER,
                pending_attempts INTEGER NOT NULL DEFAULT 0,
                last_accepted_step INTEGER,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS totp_recovery_codes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                code_hash TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                used_at TEXT,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );
        `);
        userId = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get().id;
        db.prepare('INSERT INTO totp_challenges (user_id, attempts, created_at_ms, expires_at_ms) VALUES (?, 2, 1, 2)').run(userId);
        db.prepare('INSERT INTO totp_login_guard (user_id, fails, locked_until_ms) VALUES (?, 3, 0)').run(userId);
        db.prepare("INSERT INTO totp_secrets (user_id, enc_secret, last_accepted_step) VALUES (?, 'v1.a.b.c', 42)").run(userId);
        db.prepare("INSERT INTO totp_recovery_codes (user_id, code_hash) VALUES (?, 'hash-keep-me')").run(userId);
        db.close();
    }

    {
        const db = new Database(dbPath);
        db.pragma('foreign_keys = ON');
        ensureSchema(db);

        const challengeCols = db.prepare('PRAGMA table_info(totp_challenges)').all().map((c) => c.name);
        assert.ok(challengeCols.includes('token_hash'), `token_hash missing: ${challengeCols.join(',')}`);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM totp_challenges').get().n, 0, 'ephemeral challenge rows are discarded');

        // One live challenge per user is enforced structurally.
        db.prepare("INSERT INTO totp_challenges (user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, 'h1', 1, 2)").run(userId);
        assert.throws(
            () => db.prepare("INSERT INTO totp_challenges (user_id, token_hash, created_at_ms, expires_at_ms) VALUES (?, 'h2', 1, 2)").run(userId),
            /UNIQUE/,
            'UNIQUE(user_id) keeps one live challenge per user'
        );

        const guardCols = db.prepare('PRAGMA table_info(totp_login_guard)').all().map((c) => c.name);
        assert.ok(guardCols.includes('window_started_ms'), `window_started_ms missing: ${guardCols.join(',')}`);
        const guard = db.prepare('SELECT * FROM totp_login_guard WHERE user_id = ?').get(userId);
        assert.equal(guard.fails, 3, 'existing failure count is preserved');
        assert.equal(guard.locked_until_ms, 0);
        assert.equal(guard.window_started_ms, 0, 'old rows start with no window');

        const secret = db.prepare('SELECT * FROM totp_secrets WHERE user_id = ?').get(userId);
        assert.equal(secret.enc_secret, 'v1.a.b.c');
        assert.equal(secret.last_accepted_step, 42);
        const recovery = db.prepare('SELECT * FROM totp_recovery_codes WHERE user_id = ?').get(userId);
        assert.equal(recovery.code_hash, 'hash-keep-me');

        db.close();
    }

    {
        // Idempotent, and a fresh database is never rebuilt.
        const db = new Database(dbPath);
        db.pragma('foreign_keys = ON');
        assert.equal(migrateTotpChallengesToTokenHash(db), false, 'already-current table is left alone');
        ensureSchema(db);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'totp_challenges'").get().n, 1);
        db.close();
    }

    {
        // Fresh database: new shape from the DDL, migration is a no-op.
        const freshPath = path.join(dir, 'fresh.db');
        const db = new Database(freshPath);
        db.pragma('foreign_keys = ON');
        ensureSchema(db);
        const cols = db.prepare('PRAGMA table_info(totp_challenges)').all().map((c) => c.name);
        assert.ok(cols.includes('token_hash'));
        assert.equal(migrateTotpChallengesToTokenHash(db), false);
        db.close();
    }
});
