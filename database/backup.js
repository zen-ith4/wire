// database/backup.js
//
// Safety nets for the one-way schema migrations. Before the FIRST schema
// upgrade of an existing database (users table present, `auth_scheme` column
// not yet there) the whole database is copied with SQLite's `VACUUM INTO`, which
// produces a consistent snapshot even while the file is in WAL mode. The same
// snapshot is taken before roadmap 05 drops users.dm_e2ee_min_version: note
// the F12 trigger above does NOT cover that drop, because every database that
// already went through F12 has `auth_scheme` and asks for no F12 backup. The
// drop gets its own decision (`needsDmMinVersionDrop`) and its own target
// name (`data.db.pre-dm-min-version-drop.<UTC timestamp>`).
//
//   data.db  ->  data.db.pre-f12.<UTC timestamp>
//
// The upgrade is NOT allowed to continue if the backup cannot be written: the
// error propagates and the server refuses to start. Rollback = stop the new
// build, restore this file, start the previous build (users who migrated after
// the backup lose those changes, and their v2 identities are unreadable by the
// old code, so restore the backup rather than the live file).

const fs = require('fs');
const path = require('path');

/*
 * Backups are unencrypted VACUUM INTO copies of the whole database —
 * password hashes and all row content included. VACUUM INTO creates them
 * with the process umask (typically 0644, world-readable). Restrict each
 * one to owner-only (0600) immediately after creation. Best effort and
 * POSIX-only: on Windows there is no mode-bit equivalent to set here, and
 * a chmod failure must never block the migration the backup protects.
 */
function restrictBackupPermissions(target) {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(target, 0o600);
  } catch (err) {
    console.warn(`[db] WARNING: could not chmod 0600 backup ${target}: ${err.message}`);
  }
}

function timestamp(d = new Date()) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function needsCredentialMigration(db) {
  const hasUsers = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'"
  ).get();

  if (!hasUsers) return false; // fresh database: nothing to protect

  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);

  return !cols.includes('auth_scheme');
}

/**
 * @param {import('better-sqlite3').Database} db an OPEN connection to the database
 * @param {string} dbPath its file path (':memory:' / '' are skipped)
 * @returns {string|null} path of the backup, or null when none was needed
 */
function backupBeforeCredentialMigration(db, dbPath, now = new Date()) {
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return null;
  if (!needsCredentialMigration(db)) return null;

  const target = `${dbPath}.pre-f12.${timestamp(now)}`;

  if (fs.existsSync(target)) {
    throw new Error(`[db] backup target already exists, refusing to migrate: ${target}`);
  }

  // VACUUM INTO cannot run inside a transaction; callers invoke this before ensureSchema().
  db.prepare('VACUUM INTO ?').run(target);
  restrictBackupPermissions(target);

  const rows = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  console.log(`[db] pre-migration backup written: ${target} (${rows} users)`);

  return target;
}

function needsDmMinVersionDrop(db) {
  const hasUsers = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'"
  ).get();

  if (!hasUsers) return false; // fresh database: the column never exists

  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);

  return cols.includes('dm_e2ee_min_version');
}

/**
 * Same contract as backupBeforeCredentialMigration: call BEFORE the schema
 * upgrade runs (config/database.js invokes it before ensureSchema, outside
 * any transaction, because VACUUM INTO cannot run inside one). The upgrade
 * is NOT allowed to continue if the backup cannot be written.
 *
 * @param {import('better-sqlite3').Database} db an OPEN connection to the database
 * @param {string} dbPath its file path (':memory:' / '' are skipped)
 * @returns {string|null} path of the backup, or null when none was needed
 */
function backupBeforeDmMinVersionDrop(db, dbPath, now = new Date()) {
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return null;
  if (!needsDmMinVersionDrop(db)) return null;

  // Once per database state: if the drop was skipped on an earlier boot
  // (some other object still references the column, see migrations.js),
  // the column is still here on the next boot — but a pre-drop backup
  // from that same state already exists next to the database, so do not
  // mint a fresh copy on every boot. Deleting the old backups manually
  // re-arms exactly one new backup on the next boot.
  const prefix = `${path.basename(dbPath)}.pre-dm-min-version-drop.`;
  const alreadyBackedUp = fs.readdirSync(path.dirname(dbPath) || '.')
    .some((name) => name.startsWith(prefix));
  if (alreadyBackedUp) return null;

  const target = `${dbPath}.pre-dm-min-version-drop.${timestamp(now)}`;

  if (fs.existsSync(target)) {
    throw new Error(`[db] backup target already exists, refusing to migrate: ${target}`);
  }

  db.prepare('VACUUM INTO ?').run(target);
  restrictBackupPermissions(target);

  const rows = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  console.log(`[db] pre-migration backup written: ${target} (${rows} users)`);

  return target;
}

module.exports = {
  backupBeforeCredentialMigration,
  needsCredentialMigration,
  backupBeforeDmMinVersionDrop,
  needsDmMinVersionDrop,
};
