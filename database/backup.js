// database/backup.js
//
// Safety nets for the one-way schema migrations. Before the FIRST schema
// upgrade of an existing database (users table present, `auth_scheme` column
// not yet there) the whole database is copied with SQLite's `VACUUM INTO`, which
// produces a consistent snapshot even while the file is in WAL mode. The same
// snapshot is taken before roadmap 05 drops users.dm_e2ee_min_version: note
// the F12 trigger above does NOT cover that drop, because every database that
// already went through F12 has `auth_scheme` and asks for no F12 backup. The
// drop gets its own decision — the column exists AND no other object
// references it, i.e. the drop will actually run in this boot (the shared
// scan in database/dmMinVersion.js, the same one migrations.js uses) — and
// its own target name (`data.db.pre-dm-min-version-drop.<UTC timestamp>`).
// When the drop will be skipped, no backup is taken at all.
//
//   data.db  ->  data.db.pre-f12.<UTC timestamp>
//
// The upgrade is NOT allowed to continue if the backup cannot be written: the
// error propagates and the server refuses to start. Rollback = stop the new
// build, restore this file, start the previous build (users who migrated after
// the backup lose those changes, and their v2 identities are unreadable by the
// old code, so restore the backup rather than the live file).

const fs = require('fs');
const { dmMinVersionDropWillRun } = require('./dmMinVersion');

/*
 * Backups are unencrypted VACUUM INTO copies of the whole database —
 * password hashes and all row content included. VACUUM INTO creates them
 * with the process umask (typically 0644, world-readable), so a chmod
 * after the fact leaves a window where the file exists world-readable.
 * Close that window: run the VACUUM under a temporary umask of 077 so the
 * file is created 0600 in the first place (POSIX only; the previous umask
 * is restored in a finally block), and keep the chmod afterwards as a
 * fallback. Best effort: a chmod failure must never block the migration
 * the backup protects, and on Windows there is no mode-bit equivalent.
 */
function vacuumIntoRestricted(db, target) {
  if (process.platform === 'win32') {
    db.prepare('VACUUM INTO ?').run(target);
    return;
  }
  const previousUmask = process.umask(0o077);
  try {
    db.prepare('VACUUM INTO ?').run(target);
  } finally {
    process.umask(previousUmask);
  }
}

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
  vacuumIntoRestricted(db, target);
  restrictBackupPermissions(target);

  const rows = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  console.log(`[db] pre-migration backup written: ${target} (${rows} users)`);

  return target;
}

function needsDmMinVersionDrop(db) {
  // True only when this boot will actually drop the column: it exists and
  // no other trigger/view/index references it (shared scan with
  // migrations.js). A skipped drop takes no backup — and therefore cannot
  // accumulate one per boot.
  return dmMinVersionDropWillRun(db);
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

  const target = `${dbPath}.pre-dm-min-version-drop.${timestamp(now)}`;

  if (fs.existsSync(target)) {
    throw new Error(`[db] backup target already exists, refusing to migrate: ${target}`);
  }

  vacuumIntoRestricted(db, target);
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
