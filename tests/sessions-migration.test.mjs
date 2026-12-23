// tests/sessions-migration.test.mjs
//
// Multi-session data model: the sessions table must appear on fresh
// databases (database/tables/sessions.tabels.js via ensureSchema) and
// on upgrade from a pre-sessions database (idempotent CREATE TABLE IF
// NOT EXISTS in database/migrations.js runMigrations). Both `main` and
// this branch's pre-sessions shape lack the table, so one upgrade
// test covers both.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Database = require('better-sqlite3');
const { runMigrations } = require(path.join(ROOT, 'database/migrations.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-sessions-migration-'));

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function preSessionsDb(name) {
  const db = new Database(path.join(tmp, name));
  db.pragma('foreign_keys = ON');
  // Minimal pre-sessions users table: enough for runMigrations' guards.
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      token_version INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO users (username, password_hash) VALUES ('alice', 'x');
    -- ensureCredentialSchema installs triggers referencing identity_keys;
    -- a real pre-sessions database always has it.
    CREATE TABLE identity_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      encrypted_private_key TEXT NOT NULL,
      kdf TEXT NOT NULL,
      kdf_params TEXT NOT NULL,
      salt TEXT NOT NULL,
      iv TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  return db;
}

test('runMigrations creates sessions on a pre-sessions database', () => {
  const db = preSessionsDb('upgrade.db');
  runMigrations(db);
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get();
  assert.ok(row, 'sessions table must exist after migration');
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sessions_user_id'").get();
  assert.ok(idx, 'idx_sessions_user_id must exist');

  // Insert a row, re-run (idempotent), row preserved.
  db.prepare(`INSERT INTO sessions (id, user_id, created_at, last_seen_at, expires_at, device_label, client_kind)
    VALUES ('sid1', 1, 10, 10, 20, 'Browser on OS', 'web')`).run();
  runMigrations(db);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 1);
  db.close();
});

test('sessions row rejects bad client_kind and cascades with user delete', () => {
  const db = preSessionsDb('cascade.db');
  runMigrations(db);
  assert.throws(() =>
    db.prepare(`INSERT INTO sessions (id, user_id, created_at, last_seen_at, expires_at, client_kind)
      VALUES ('bad', 1, 1, 1, 2, 'carrier-pigeon')`).run());
  db.prepare(`INSERT INTO sessions (id, user_id, created_at, last_seen_at, expires_at)
    VALUES ('ok', 1, 1, 1, 2)`).run();
  db.prepare('DELETE FROM users WHERE id = 1').run();
  assert.equal(db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 0);
  db.close();
});
