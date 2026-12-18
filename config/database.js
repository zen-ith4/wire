const Database = require('better-sqlite3');
const constants = require('./constants');

const { ensureSchema } = require('../database/schema');
const { seedDatabase } = require('../database/seed');
const { backupBeforeCredentialMigration, backupBeforeDmMinVersionDrop } = require('../database/backup');
const { assertScheme3Database } = require('../database/schemeGuard');

let db = null;

function initDatabase() {
  if (db) return db;

  db = new Database(constants.DB_PATH);

  // Roadmap 13.2a: refuse a pre-scheme-3 database BEFORE any pragma, backup,
  // migration or seed, so it is left untouched. There is no automatic repair;
  // the operator must copy and reset it.
  try {
    assertScheme3Database(db);
  } catch (error) {
    try {
      db.close();
    } catch {
      // ignore close failure; the startup error below is what matters
    }
    db = null;
    throw error;
  }

  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  // Overwrite deleted/updated content with zeros instead of leaving it in free
  // pages. This is set on every connection before any statement runs, because
  // the pragma is per-connection: a DELETE on a connection opened without it
  // leaves the old bytes behind. It reduces forensic traces inside the main
  // database file; it does NOT erase the -wal file, backups, filesystem
  // journals or SSD remapped blocks. See "Data at rest" in docs/PROD_CHECKS.md.
  db.pragma('secure_delete = ON');

  // better-sqlite3 defaults busy_timeout to 5000ms already, but that
  // default was only ever implicit — nothing in this codebase stated
  // it, so there was no documented, intentional value to tune as
  // write concurrency grows. Setting it explicitly doesn't change
  // current behavior (same 5s value, WAL mode untouched), it just
  // makes the timeout a real, documented setting instead of "whatever
  // the driver happens to default to".
  //
  // What busy_timeout actually does: if a writer finds the database
  // locked by another writer, SQLite retries for up to this many ms
  // before giving up and throwing SQLITE_BUSY. WAL mode already lets
  // readers proceed without blocking on a writer, so this timeout
  // only ever matters for writer-vs-writer contention (e.g. two
  // concurrent chat sends). 5s is a reasonable default for a chat/
  // file app: long enough to ride out a brief burst of concurrent
  // writes without surfacing a user-facing error, short enough that
  // a genuinely stuck request doesn't hang the caller indefinitely.
  db.pragma('busy_timeout = 5000');

  // F12: snapshot an existing database BEFORE its first credential-scheme upgrade.
  // Throws (server refuses to start) if the backup cannot be written.
  backupBeforeCredentialMigration(db, constants.DB_PATH);

  // Roadmap 05: same snapshot BEFORE users.dm_e2ee_min_version is dropped.
  // The F12 backup above does not cover this: it only fires when
  // `auth_scheme` is missing, so an already-F12 database (the normal case)
  // would otherwise drop the column with no pre-upgrade copy. Must stay
  // before ensureSchema, which is where the drop runs.
  backupBeforeDmMinVersionDrop(db, constants.DB_PATH);

  ensureSchema(db);

  // Roadmap 07.1: anchor the effective clock from persisted last_seen
  // (docs/CLOCK_MODEL.md). After ensureSchema so server_clock exists;
  // before any request can be served. Never refuses to boot.
  const { initClock } = require('../utils/clock');
  initClock(db);

  seedDatabase(db);

  // require بعد از آماده شدن db
  const { createMissingDrives } = require('../services/drive.service');

  createMissingDrives(db);

  return db;
}

function getDb() {
  if (!db) {
    throw new Error(
      'Database not initialized. Call initDatabase() first.'
    );
  }

  return db;
}

module.exports = {
  initDatabase,
  getDb
};
