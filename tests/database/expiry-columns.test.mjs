// tests/database/expiry-columns.test.mjs
//
// Roadmap R6.3 (docs/DISAPPEARING_MESSAGES_DESIGN.md): the expires_at
// columns on direct_messages and group_messages and the new
// conversation_timers table. Additive only — covered here on real
// database files in scratch directories:
//   (a) a fresh database gets columns, table and the partial expiry
//       indexes straight from the table definitions, with expires_at
//       defaulting to NULL (= never expires)
//   (b) a legacy database (no expires_at anywhere) migrates via
//       runMigrations: columns appear, every pre-existing row stays
//       NULL, and the rest of ensureSchema still works on top
//   (c) running the migration path twice is idempotent
//   (d) conversation_timers constraints hold: ttl_ms >= 0, kind
//       CHECK, composite PK, and updated_by does NOT cascade on user
//       deletion (a participant leaving must not erase the other's
//       timer — see the table file's comment)
//   (e) integrity_check / foreign_key_check stay clean throughout

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));

import { ensureSchema } from '../../database/schema.js';
import { runMigrations } from '../../database/migrations.js';

const tmpDirs = [];

function freshDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-expiry-'));
    tmpDirs.push(dir);
    const db = new Database(path.join(dir, 'test.db'));
    db.pragma('foreign_keys = ON');
    return db;
}

function columnsOf(db, table) {
    return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function expiresIndexes(db) {
    return db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%expires%' ORDER BY name")
        .all()
        .map((r) => r.name);
}

function assertHealthy(db) {
    assert.deepEqual(db.pragma('integrity_check').map((r) => r.integrity_check), ['ok'], 'integrity_check must be ok');
    assert.deepEqual(db.pragma('foreign_key_check'), [], 'foreign_key_check must be empty');
}

test.after(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('(a) fresh database: expires_at on both message tables, timers table, partial indexes', () => {
    const db = freshDb();
    ensureSchema(db);

    assert.ok(columnsOf(db, 'direct_messages').includes('expires_at'), 'direct_messages.expires_at present');
    assert.ok(columnsOf(db, 'group_messages').includes('expires_at'), 'group_messages.expires_at present');
    assert.ok(columnsOf(db, 'conversation_timers').length > 0, 'conversation_timers table exists');
    assert.deepEqual(expiresIndexes(db), ['idx_dm_expires_at', 'idx_group_messages_expires_at'], 'both partial indexes created');

    // NULL is the default and means "never expires" — a plain insert
    // without the column must leave it NULL, not 0 and not a throw.
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (1, ?, ?)').run('alice', 'h');
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (2, ?, ?)').run('bob', 'h');
    db.prepare('INSERT INTO groups (id, name) VALUES (1, ?)').run('a group');
    db.prepare('INSERT INTO direct_messages (sender_id, recipient_id, content) VALUES (1, 2, ?)').run('hello');
    db.prepare('INSERT INTO group_messages (group_id, sender_id, content) VALUES (1, 1, ?)').run('envelope');

    assert.equal(db.prepare('SELECT expires_at FROM direct_messages WHERE id = 1').get().expires_at, null);
    assert.equal(db.prepare('SELECT expires_at FROM group_messages WHERE id = 1').get().expires_at, null);
    assertHealthy(db);
    db.close();
});

test('(b) legacy database boots: expires_at added, existing rows stay NULL, timers table appears', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-expiry-legacy-'));
    tmpDirs.push(dir);
    const db = new Database(path.join(dir, 'legacy.db'));
    db.pragma('foreign_keys = ON');

    // The pre-R6.3 shape: users plus both message tables with their
    // full current column set MINUS expires_at, and no
    // conversation_timers. This is the real upgrade path —
    // ensureSchema (which runs runMigrations internally) is what the
    // server boots with, exactly as
    // tests/database/dm-min-version-drop exercises it. The message
    // tables must carry every column earlier migrations produced
    // (edited_at, reply_to_id, attachment_iv, ...) because structural
    // migrations read them; only R6.3's expires_at is absent.
    db.exec(`
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            is_admin INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE direct_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sender_id INTEGER NOT NULL,
            recipient_id INTEGER NOT NULL,
            content TEXT NOT NULL DEFAULT '' CHECK(length(content) <= 2000),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            read_at TEXT,
            attachment_path TEXT,
            attachment_name TEXT,
            attachment_size INTEGER,
            attachment_mime TEXT,
            attachment_width INTEGER,
            attachment_height INTEGER,
            attachment_meta TEXT,
            attachment_iv TEXT,
            is_voice_message INTEGER NOT NULL DEFAULT 0,
            reply_to_id INTEGER,
            edited_at TEXT DEFAULT NULL,
            FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (recipient_id) REFERENCES users(id) ON DELETE CASCADE,
            CHECK (length(content) > 0 OR attachment_path IS NOT NULL)
        );
        CREATE TABLE group_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL,
            sender_id INTEGER NOT NULL,
            content TEXT NOT NULL DEFAULT '' CHECK(length(content) <= 90000),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            attachment_path TEXT,
            attachment_name TEXT,
            attachment_size INTEGER,
            attachment_mime TEXT,
            attachment_width INTEGER,
            attachment_height INTEGER,
            attachment_iv TEXT,
            is_voice_message INTEGER NOT NULL DEFAULT 0,
            reply_to_id INTEGER,
            FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
            CHECK (length(content) > 0 OR attachment_path IS NOT NULL)
        );
        CREATE TABLE groups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL CHECK(length(name) > 0 AND length(name) <= 100),
            avatar_path TEXT,
            created_by INTEGER,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
    `);
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (1, ?, ?)').run('legacy', 'h');
    db.prepare('INSERT INTO groups (id, name) VALUES (1, ?)').run('old group');
    db.prepare('INSERT INTO direct_messages (sender_id, recipient_id, content) VALUES (1, 1, ?)').run('old dm');
    db.prepare('INSERT INTO group_messages (group_id, sender_id, content) VALUES (1, 1, ?)').run('envelope');

    ensureSchema(db);

    assert.ok(columnsOf(db, 'direct_messages').includes('expires_at'), 'column added to direct_messages');
    assert.ok(columnsOf(db, 'group_messages').includes('expires_at'), 'column added to group_messages');
    assert.ok(columnsOf(db, 'conversation_timers').length > 0, 'timers table created for the upgraded database');
    assert.equal(db.prepare('SELECT expires_at FROM direct_messages WHERE id = 1').get().expires_at, null, 'legacy DM row never expires');
    assert.equal(db.prepare('SELECT expires_at FROM group_messages WHERE id = 1').get().expires_at, null, 'legacy group row never expires');
    assert.deepEqual(expiresIndexes(db), ['idx_dm_expires_at', 'idx_group_messages_expires_at']);
    assertHealthy(db);

    // A second boot changes nothing.
    ensureSchema(db);
    assert.deepEqual(expiresIndexes(db), ['idx_dm_expires_at', 'idx_group_messages_expires_at']);
    assertHealthy(db);
    db.close();
});

test('(c) idempotent: ensureSchema + runMigrations twice changes nothing the second time', () => {
    const db = freshDb();
    ensureSchema(db);
    const schemaAfterFirst = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();

    ensureSchema(db);
    runMigrations(db);
    runMigrations(db);
    ensureSchema(db);

    assert.deepEqual(
        db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
        schemaAfterFirst,
        'schema objects unchanged across repeated boots'
    );
    assertHealthy(db);
    db.close();
});

test('(d) conversation_timers constraints and no updated_by cascade', () => {
    const db = freshDb();
    ensureSchema(db);

    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (1, ?, ?)').run('setter', 'h');
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (2, ?, ?)').run('other', 'h');

    const insert = db.prepare(
        'INSERT INTO conversation_timers (conversation_kind, conversation_id, ttl_ms, updated_by, updated_at_ms) VALUES (?, ?, ?, ?, ?)'
    );
    insert.run('dm', 7, 3_600_000, 1, 1_700_000_000_000);
    insert.run('group', 3, 0, 1, 1_700_000_000_100); // 0 = off

    assert.equal(db.prepare("SELECT ttl_ms FROM conversation_timers WHERE conversation_kind = 'dm' AND conversation_id = 7").get().ttl_ms, 3_600_000);

    // Composite PK rejects a second row for the same conversation.
    assert.throws(() => insert.run('dm', 7, 8_640_000, 2, 0), /UNIQUE|PRIMARY|constraint/i, 'PK is (kind, conversation_id)');

    // CHECK (ttl_ms >= 0) rejects negative timers.
    assert.throws(() => insert.run('dm', 8, -1, 1, 0), /CHECK|constraint/i, 'negative ttl_ms rejected');

    // The kind CHECK rejects anything else.
    assert.throws(() => insert.run('channel', 1, 1000, 1, 0), /CHECK|constraint/i, 'unknown conversation kind rejected');

    // updated_by has NO FK: deleting the user must not delete anyone's
    // timer setting (see the table file's comment).
    db.prepare('DELETE FROM users WHERE id = 1').run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_timers").get().n, 2, 'timers survive the updater deletion');

    assertHealthy(db);
    db.close();
});