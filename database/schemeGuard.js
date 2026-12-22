'use strict';

/**
 * Roadmap 13.2a startup guard: one live account scheme (3), no migration.
 *
 * A database created before scheme 3 (or one that never had the scheme-3
 * CHECK constraints) must NOT be opened, backed up, migrated, seeded or
 * served. initDatabase() calls assertScheme3Database(db) immediately after
 * `new Database(DB_PATH)` and before any pragma, backup or ensureSchema, so a
 * refused database is left byte-for-byte untouched.
 *
 * A fresh database (no `users` table yet) passes: ensureSchema will create the
 * scheme-3 shape. A database that already has `users` passes only when:
 *   - `auth_scheme` and `secret_key_enabled` columns both exist,
 *   - both CHECK constraints are present in the stored table SQL, and
 *   - no row has auth_scheme other than 3.
 * There is deliberately no repair path. The caller must copy the old database
 * and reset it.
 */

const SCHEME_GUARD_MESSAGE =
  'this database predates scheme 3; copy it, then reset it';

const AUTH_SCHEME_CHECK = /CHECK\s*\(\s*auth_scheme\s*=\s*3\s*\)/i;
const SECRET_KEY_ENABLED_CHECK =
  /CHECK\s*\(\s*secret_key_enabled\s+IN\s*\(\s*0\s*,\s*1\s*\)\s*\)/i;

class Scheme3DatabaseError extends Error {
  constructor(detail) {
    super(`${SCHEME_GUARD_MESSAGE} (${detail})`);
    this.name = 'Scheme3DatabaseError';
    this.code = 'SCHEME3_DATABASE_REQUIRED';
  }
}

function assertScheme3Database(db) {
  const table = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = 'users'")
    .get();

  if (!table) {
    return;
  }

  const sql = String(table.sql || '');

  const columns = new Set(
    db
      .prepare('PRAGMA table_info(users)')
      .all()
      .map((column) => column.name)
  );

  if (!columns.has('auth_scheme')) {
    throw new Scheme3DatabaseError('missing users.auth_scheme');
  }

  if (!columns.has('secret_key_enabled')) {
    throw new Scheme3DatabaseError('missing users.secret_key_enabled');
  }

  if (!AUTH_SCHEME_CHECK.test(sql)) {
    throw new Scheme3DatabaseError('missing auth_scheme = 3 CHECK');
  }

  if (!SECRET_KEY_ENABLED_CHECK.test(sql)) {
    throw new Scheme3DatabaseError('missing secret_key_enabled CHECK');
  }

  const legacyRow = db
    .prepare('SELECT 1 AS x FROM users WHERE auth_scheme <> 3 OR auth_scheme IS NULL LIMIT 1')
    .get();

  if (legacyRow) {
    throw new Scheme3DatabaseError('users.auth_scheme contains a value other than 3');
  }
}

module.exports = {
  assertScheme3Database,
  Scheme3DatabaseError,
  SCHEME_GUARD_MESSAGE,
};
