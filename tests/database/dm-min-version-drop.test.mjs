// tests/database/dm-min-version-drop.test.mjs
//
// Roadmap 05 commit 2: users.dm_e2ee_min_version and its two ratchet
// triggers are dropped by runMigrations (database/migrations.js
// dropDmE2eeMinVersionColumn), because the DM version floor is dead: every
// client speaks v2 and the server refuses v1 outright.
//
// Covered here, on real database files in a scratch directory:
//   (a) a fresh database never has the column or the triggers
//   (b) the committed legacy fixture migrates and keeps its user rows
//   (c) a database built with the PREVIOUS schema (column + both triggers,
//       exactly as `github/main` at eb29e3f created them) loses the column
//       and both triggers, keeps every user row and other column, passes
//       integrity_check and foreign_key_check — and the pre-drop backup
//       (database/backup.js backupBeforeDmMinVersionDrop) is taken BEFORE
//       the drop, while the old F12 backup correctly stays out of it
//   (d) running the migration twice is idempotent
//   (e) when some other object references the column, the drop is skipped
//       with a warning and nothing else changes
//   (f) a forced failure inside the drop transaction rolls back: column,
//       triggers and rows are all still there afterwards
// plus: an environment still setting DM_E2EE_DEFAULT_MIN_VERSION boots
// (one "obsolete and ignored" line) instead of refusing to start.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { Database, FIXTURE_DB, tmpDir, cleanupTmp, assertFixtureUntouched } from '../credentials/_fixture.mjs';
import { ensureSchema } from '../../database/schema.js';
import { runMigrations, dropDmE2eeMinVersionColumn } from '../../database/migrations.js';
import { backupBeforeDmMinVersionDrop, backupBeforeCredentialMigration } from '../../database/backup.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

after(() => {
    cleanupTmp();
    assertFixtureUntouched();
});

// The eb29e3f shape of the users table: the CREATE TABLE from
// database/tables/users.tabels.js plus VALID_COLUMNS additions that
// runMigrations had already applied by then (auth_scheme included, so the
// F12 credential migration has already happened), the floor column, and
// the two ratchet triggers verbatim from eb29e3f's migrations.js.
const PREV_SCHEMA_DDL = `
CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    email TEXT UNIQUE,
    password_hash TEXT NOT NULL,
    email_verified INTEGER NOT NULL DEFAULT 0,
    email_2fa_enabled INTEGER NOT NULL DEFAULT 0,
    is_admin INTEGER NOT NULL DEFAULT 0,
    bio TEXT DEFAULT NULL,
    avatar_path TEXT DEFAULT NULL,
    banner_path TEXT DEFAULT NULL,
    accent_color TEXT DEFAULT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    auth_scheme INTEGER NOT NULL DEFAULT 1,
    dm_e2ee_min_version INTEGER NOT NULL DEFAULT 1
);

CREATE TRIGGER trg_users_dm_e2ee_min_version_upd
BEFORE UPDATE OF dm_e2ee_min_version ON users
WHEN NEW.dm_e2ee_min_version IS NULL
  OR typeof(NEW.dm_e2ee_min_version) <> 'integer'
  OR NEW.dm_e2ee_min_version NOT IN (1,2)
  OR NEW.dm_e2ee_min_version < OLD.dm_e2ee_min_version
BEGIN SELECT RAISE(ABORT, 'dm_e2ee_min_version: invalid or lowering'); END;

CREATE TRIGGER trg_users_dm_e2ee_min_version_ins
BEFORE INSERT ON users
WHEN NEW.dm_e2ee_min_version IS NULL
  OR typeof(NEW.dm_e2ee_min_version) <> 'integer'
  OR NEW.dm_e2ee_min_version NOT IN (1,2)
BEGIN SELECT RAISE(ABORT, 'dm_e2ee_min_version: invalid'); END;
`;

function columnsOf(db, table = 'users') {
    return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function triggerNames(db) {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%dm_e2ee%' ORDER BY name")
        .all().map((r) => r.name);
}

function assertHealthy(db) {
    assert.deepEqual(db.pragma('integrity_check').map((r) => r.integrity_check), ['ok'], 'integrity_check must be ok');
    assert.deepEqual(db.pragma('foreign_key_check'), [], 'foreign_key_check must be empty');
}

/** A scratch database file carrying the previous schema and three users. */
function prevSchemaDb() {
    const dir = tmpDir();
    const dbPath = path.join(dir, 'prev.db');
    const db = new Database(dbPath, { readonly: false });
    db.pragma('foreign_keys = ON');
    db.exec(PREV_SCHEMA_DDL);
    const insert = db.prepare(
        'INSERT INTO users (username, email, password_hash, is_admin, auth_scheme, dm_e2ee_min_version) VALUES (?, ?, ?, ?, ?, ?)'
    );
    insert.run('oldadmin', 'admin@x.invalid', 'hash-a', 1, 2, 2);
    insert.run('oldone', null, 'hash-b', 0, 2, 1);
    insert.run('oldtwo', 'two@x.invalid', 'hash-c', 0, 1, 2);
    return { db, dbPath, dir };
}

const USER_COLS = 'id, username, email, password_hash, is_admin, auth_scheme';

test('(a) fresh database: no floor column, no ratchet triggers', () => {
    const dir = tmpDir();
    const db = new Database(path.join(dir, 'fresh.db'), { readonly: false });
    ensureSchema(db);
    assert.ok(!columnsOf(db).includes('dm_e2ee_min_version'), 'fresh users table must not have the floor column');
    assert.deepEqual(triggerNames(db), [], 'fresh database must have no ratchet triggers');
    assert.equal(dropDmE2eeMinVersionColumn(db), false, 'the drop is a no-op without the column');
    assertHealthy(db);
    db.close();
});

test('(b) legacy fixture copy migrates and keeps its user rows', () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, 'legacy.db');
    fs.copyFileSync(FIXTURE_DB, dbPath);
    for (const suf of ['-wal', '-shm']) {
        if (fs.existsSync(FIXTURE_DB + suf)) fs.copyFileSync(FIXTURE_DB + suf, dbPath + suf);
    }
    const before = new Database(dbPath, { readonly: true });
    const beforeRows = before.prepare('SELECT id, username FROM users ORDER BY id').all();
    before.close();

    const db = new Database(dbPath, { readonly: false });
    ensureSchema(db);
    assert.ok(!columnsOf(db).includes('dm_e2ee_min_version'), 'floor column must be gone after migration');
    assert.deepEqual(triggerNames(db), []);
    assert.ok(beforeRows.length > 0, 'fixture has users to preserve');
    assert.deepEqual(
        db.prepare('SELECT id, username FROM users ORDER BY id').all(),
        beforeRows,
        'every fixture user row survives'
    );
    assertHealthy(db);
    db.close();
});

test('(c) previous-schema database: backup first, then column and triggers dropped, rows intact', () => {
    const { db, dbPath } = prevSchemaDb();
    const beforeRows = db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all();
    assert.ok(columnsOf(db).includes('dm_e2ee_min_version'));
    assert.deepEqual(triggerNames(db), ['trg_users_dm_e2ee_min_version_ins', 'trg_users_dm_e2ee_min_version_upd']);

    // The F12 backup must NOT claim this database (auth_scheme exists) —
    // that gap is exactly why the drop has its own backup. The drop backup
    // fires, and its file still contains the column and the users, i.e. it
    // was taken BEFORE the drop.
    assert.equal(backupBeforeCredentialMigration(db, dbPath), null, 'F12 backup does not cover an already-migrated database');
    const backupPath = backupBeforeDmMinVersionDrop(db, dbPath);
    assert.ok(backupPath && fs.existsSync(backupPath), `pre-drop backup written: ${backupPath}`);
    const backup = new Database(backupPath, { readonly: true });
    assert.ok(columnsOf(backup).includes('dm_e2ee_min_version'), 'the backup predates the drop: column still present');
    assert.deepEqual(backup.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all(), beforeRows);
    backup.close();

    ensureSchema(db);

    assert.ok(!columnsOf(db).includes('dm_e2ee_min_version'), 'column dropped');
    assert.deepEqual(triggerNames(db), [], 'both ratchet triggers dropped');
    assert.deepEqual(
        db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all(),
        beforeRows,
        'all user rows and their other columns intact'
    );
    assertHealthy(db);
    db.close();
});

test('(d) the migration is idempotent: running it twice changes nothing the second time', () => {
    const { db } = prevSchemaDb();
    ensureSchema(db);
    const schemaAfterFirst = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    const rowsAfterFirst = db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all();

    runMigrations(db);
    runMigrations(db);
    assert.equal(dropDmE2eeMinVersionColumn(db), false, 'second drop reports nothing to do');

    assert.deepEqual(db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(), schemaAfterFirst);
    assert.deepEqual(db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all(), rowsAfterFirst);
    assertHealthy(db);
    db.close();
});

test('(e) another object referencing the column: drop skipped with warning, schema else intact', () => {
    const { db } = prevSchemaDb();
    db.exec('CREATE VIEW v_dm_floor AS SELECT id, dm_e2ee_min_version FROM users');

    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    let dropped;
    try {
        dropped = dropDmE2eeMinVersionColumn(db);
    } finally {
        console.warn = origWarn;
    }

    assert.equal(dropped, false, 'drop skipped while a view references the column');
    assert.ok(warns.some((w) => w.includes('not dropping users.dm_e2ee_min_version')), `warning logged: ${warns.join(' | ')}`);
    assert.ok(columnsOf(db).includes('dm_e2ee_min_version'), 'column still present');
    assert.deepEqual(triggerNames(db), ['trg_users_dm_e2ee_min_version_ins', 'trg_users_dm_e2ee_min_version_upd'], 'triggers untouched');
    assertHealthy(db);

    // Once the referencing view is gone the drop proceeds normally.
    db.exec('DROP VIEW v_dm_floor');
    assert.equal(dropDmE2eeMinVersionColumn(db), true);
    assert.ok(!columnsOf(db).includes('dm_e2ee_min_version'));
    assert.deepEqual(triggerNames(db), []);
    assertHealthy(db);
    db.close();
});

test('(f) a forced failure inside the drop rolls the transaction back', () => {
    const { db } = prevSchemaDb();
    const beforeRows = db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all();

    // query_only makes every write fail, so the DROP TRIGGER inside the
    // drop transaction throws mid-migration. The transaction must roll
    // back and leave the old schema (column, both triggers, all rows)
    // exactly as it was.
    db.pragma('query_only = ON');
    assert.throws(() => dropDmE2eeMinVersionColumn(db), /readonly|query_only|attempt to write/i);
    db.pragma('query_only = OFF');

    assert.ok(columnsOf(db).includes('dm_e2ee_min_version'), 'column survived the rolled-back drop');
    assert.deepEqual(triggerNames(db), ['trg_users_dm_e2ee_min_version_ins', 'trg_users_dm_e2ee_min_version_upd'], 'both triggers survived');
    assert.deepEqual(db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all(), beforeRows, 'rows untouched');
    assert.equal(db.prepare('SELECT dm_e2ee_min_version FROM users WHERE username = ?').get('oldone').dm_e2ee_min_version, 1);
    assertHealthy(db);
    db.close();
});

test('(g) backup only when the drop will run: skipped boots create none, the drop boot creates one fresh backup', () => {
    const { db, dbPath, dir } = prevSchemaDb();
    const backupsInDir = () => fs.readdirSync(dir).filter((n) => n.includes('.pre-dm-min-version-drop.'));
    db.exec('CREATE VIEW v_dm_floor AS SELECT id, dm_e2ee_min_version FROM users');

    // Boot 1: the drop will be skipped (view references the column), so no
    // backup is taken — and running the boot sequence again still takes
    // none (no accumulation across boots).
    assert.equal(backupBeforeDmMinVersionDrop(db, dbPath), null, 'skipped drop: no backup');
    ensureSchema(db);
    assert.ok(columnsOf(db).includes('dm_e2ee_min_version'), 'column survived the skipped boot');
    assert.deepEqual(backupsInDir(), [], 'no backup file after the skipped boot');
    assert.equal(backupBeforeDmMinVersionDrop(db, dbPath), null, 'second skipped boot: still no backup');
    assert.deepEqual(backupsInDir(), [], 'still no backup files (nothing accumulated)');

    // Rows change after the skipped boot; then the reference goes away.
    db.prepare("INSERT INTO users (username, password_hash, dm_e2ee_min_version) VALUES ('latecomer', 'hash-d', 2)").run();
    db.exec('DROP VIEW v_dm_floor');

    // Boot 2 (the drop boot): exactly one backup, taken now — it contains
    // the column and the row added after the skipped boot (fresh, not stale).
    const backupPath = backupBeforeDmMinVersionDrop(db, dbPath);
    assert.ok(backupPath && fs.existsSync(backupPath), 'drop boot takes its backup');
    const backup = new Database(backupPath, { readonly: true });
    assert.ok(columnsOf(backup).includes('dm_e2ee_min_version'), 'backup predates the drop');
    assert.ok(backup.prepare("SELECT id FROM users WHERE username = 'latecomer'").get(), 'backup contains the row added after the skipped boot');
    backup.close();

    ensureSchema(db);
    assert.ok(!columnsOf(db).includes('dm_e2ee_min_version'), 'column dropped on the drop boot');
    assert.deepEqual(backupsInDir(), [path.basename(backupPath)], 'exactly one pre-drop backup exists');
    assertHealthy(db);
    db.close();
});

test('obsolete DM_E2EE_DEFAULT_MIN_VERSION no longer refuses startup', () => {
    const run = spawnSync(process.execPath, ['-e', "require('./config/constants.js'); console.log('constants-loaded')"], {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
            PATH: process.env.PATH || '',
            SystemRoot: process.env.SystemRoot || '',
            JWT_SECRET: 'x'.repeat(48),
            KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
            TOTP_ENC_KEY: 't'.repeat(48),
            DM_E2EE_DEFAULT_MIN_VERSION: 'banana',
        },
    });
    assert.equal(run.status, 0, `constants load must succeed, got ${run.status}: ${run.stderr} ${run.stdout}`);
    assert.match(run.stderr + run.stdout, /DM_E2EE_DEFAULT_MIN_VERSION is obsolete and ignored/);
    assert.match(run.stdout, /constants-loaded/);
});
