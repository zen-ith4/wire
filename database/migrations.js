const { ensureCredentialSchema } = require('./credentialSchema');
const groupsTableSql = require('./tables/groups.tabels');
const totpTablesSql = require('./tables/totp.tabels');
const {
  DM_MIN_VERSION_DROP_TRIGGERS,
  hasDmMinVersionColumn,
  dmMinVersionReferences,
} = require('./dmMinVersion');

const VALID_COLUMNS = {
  users: {
    email: "email TEXT",
    email_verified: "email_verified INTEGER NOT NULL DEFAULT 0",
    email_2fa_enabled: "email_2fa_enabled INTEGER NOT NULL DEFAULT 0",
    totp_enabled: "totp_enabled INTEGER NOT NULL DEFAULT 0",
    is_active: "is_active INTEGER NOT NULL DEFAULT 1",

    bio: "bio TEXT",
    avatar_path: "avatar_path TEXT",
    banner_path: "banner_path TEXT",
    accent_color: "accent_color TEXT DEFAULT NULL",

    // Presence & read-receipt privacy (see services/user.service.js and
    // config/socket.js). Both default to enabled so existing accounts
    // keep today's behavior after upgrading.
    show_last_seen: "show_last_seen INTEGER NOT NULL DEFAULT 1",
    send_read_receipts: "send_read_receipts INTEGER NOT NULL DEFAULT 1",

    // Persisted so "Last seen" survives a server restart / the user
    // simply never having connected since upgrading. Online/offline
    // itself stays in-memory only (services/presence.service.js) —
    // this is only the timestamp of their last disconnect.
    last_seen_at: "last_seen_at TEXT DEFAULT NULL",

    // Roadmap 13.2a: one live login scheme (3), enforced by CHECK and by the
    // startup guard in database/schemeGuard.js. Older databases are refused
    // before this migration can run; fresh databases get the same shape from
    // database/tables/users.tabels.js.
    auth_scheme: "auth_scheme INTEGER NOT NULL DEFAULT 3 CHECK (auth_scheme = 3)",
    // Reserved for the Secret Key feature (13.2b/13.3); unused in 13.2a beyond
    // the 0 default.
    secret_key_enabled: "secret_key_enabled INTEGER NOT NULL DEFAULT 0 CHECK (secret_key_enabled IN (0, 1))",
    kdf_salt: "kdf_salt TEXT",
    kdf_iterations: "kdf_iterations INTEGER",
    must_change_password: "must_change_password INTEGER NOT NULL DEFAULT 0",

    // Session revocation (utils/jwt.js). Bumped on password change; every
    // session-token check compares the token's `tv` claim against it.
    token_version: "token_version INTEGER NOT NULL DEFAULT 0"
  },

  folders: {
    owner_id: "owner_id INTEGER"
  },

  group_members: {
    // Set (CURRENT_TIMESTAMP, same format as joined_at) whenever a member's
    // role changes. Auto-succession ranks admins by
    // COALESCE(role_changed_at, joined_at). NULL = role never changed.
    role_changed_at: "role_changed_at TEXT"
  },

  // Roadmap R6.9 (docs/GROUP_INVITES_DESIGN.md): group descriptions.
  // Additive; NULL on every pre-existing group ("no description"), and the
  // client shows a placeholder rather than an error.
  groups: {
    description: "description TEXT"
  },

  messages: {
    attachment_path: "attachment_path TEXT",
    attachment_name: "attachment_name TEXT",
    attachment_size: "attachment_size INTEGER",
    attachment_mime: "attachment_mime TEXT",
    attachment_width: "attachment_width INTEGER",
    attachment_height: "attachment_height INTEGER",
    reply_to_id: "reply_to_id INTEGER",
    is_voice_message: "is_voice_message INTEGER NOT NULL DEFAULT 0"
  },

  // Roadmap 07.2 review follow-up: the failure window start (see
  // database/tables/totp.tabels.js and services/totp.service.js). Added to
  // existing databases that already had the branch's guard table.
  totp_login_guard: {
    window_started_ms: "window_started_ms INTEGER NOT NULL DEFAULT 0"
  },

  direct_messages: {
    reply_to_id: "reply_to_id INTEGER",
    is_voice_message: "is_voice_message INTEGER NOT NULL DEFAULT 0",
    attachment_width: "attachment_width INTEGER",
    attachment_height: "attachment_height INTEGER",

    // End-to-end encrypted DM attachments (see dm.controller.js).
    // NULL for every pre-existing (legacy plaintext) attachment row.
    attachment_meta: "attachment_meta TEXT",
    attachment_iv: "attachment_iv TEXT",

    // Read-receipt ("seen tick") visible to the SENDER. Distinct from
    // read_at (below): read_at is the recipient's own read/unread
    // state and is always set when they open the conversation;
    // seen_at is only ever set alongside it when the recipient had
    // "Send Read Receipts" enabled at that moment, so disabling the
    // setting can never retroactively hide or reveal anything (see
    // dm.service.js's markRead).
    seen_at: "seen_at TEXT DEFAULT NULL",

    // Set only when the sender edits a text DM after sending it (see
    // dm.service.js's updateDmMessageContent). Null for every message
    // that has never been edited, including all pre-existing rows —
    // no backfill needed since NULL is exactly "never edited".
    edited_at: "edited_at TEXT DEFAULT NULL",

    // Roadmap R6.3 (docs/DISAPPEARING_MESSAGES_DESIGN.md): expiry
    // timestamp stamped by the server at insert when the conversation
    // has an active timer (conversation_timers table). NULL on every
    // pre-existing row — which is exactly "never expires", so no
    // backfill is needed either.
    expires_at: "expires_at INTEGER"
  },

  group_messages: {
    // Same semantics as direct_messages.expires_at (R6.3): server-
    // stamped expiry from the conversation timer; NULL = never expires
    // for every pre-existing row.
    expires_at: "expires_at INTEGER"
  },

  // Roadmap R6.7 (docs/SAVED_MESSAGES_DESIGN.md): gates messaging
  // yourself (Saved messages as an encrypted self-conversation).
  // Default ON, matching a fresh database; flipping it off restores
  // the permanent self-send refusal without a code deploy.
  server_settings: {
    saved_messages_enabled: "saved_messages_enabled INTEGER NOT NULL DEFAULT 1"
  }
};


/*
 * The site has exactly one admin (users.is_admin = 1). Older databases may
 * have several. Keep the oldest admin and demote the rest to normal users, so
 * the unique index in indexes.js can be created. This is logged loudly
 * because it changes who holds the role.
 */
function enforceSingleAdmin(db) {
  const admins = db
    .prepare('SELECT id, username FROM users WHERE is_admin = 1 ORDER BY id')
    .all();

  if (admins.length <= 1) {
    return;
  }

  const [keep, ...demoted] = admins;

  db.prepare('UPDATE users SET is_admin = 0 WHERE is_admin = 1 AND id <> ?')
    .run(keep.id);

  console.warn(
    `⚠️  Found ${admins.length} admin accounts; the site allows exactly one. ` +
      `Kept "${keep.username}" (id ${keep.id}) as admin. ` +
      `Demoted to normal users: ${demoted.map(a => `"${a.username}" (id ${a.id})`).join(', ')}.`
  );
}

function runMigrations(db) {
  for (const [table, columns] of Object.entries(VALID_COLUMNS)) {
    const existing = new Set(
      db.prepare(`PRAGMA table_info(${table})`)
        .all()
        .map(column => column.name)
    );

    // Tables are created by ensureSchema/indexes DDL with their current shape;
    // this pass only brings pre-existing tables up to date. Some callers run
    // runMigrations() on older databases before ensureSchema (e.g. migration
    // tests), where a newer table may not exist yet — nothing to alter then.
    if (existing.size === 0) {
      continue;
    }

    for (const [column, ddl] of Object.entries(columns)) {
      if (!existing.has(column)) {
        db.exec(
          `ALTER TABLE ${table} ADD COLUMN ${ddl}`
        );
      }
    }
  }

  /*
   * Existing databases may have users with NULL email.
   *
   * SQLite UNIQUE allows multiple NULL values, so this index
   * keeps real email addresses unique without affecting
   * existing accounts that have no email.
   */
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
    ON users(email)
    WHERE email IS NOT NULL
  `);

  migrateMessageReactionsToAllowGroup(db);

  // Must run before createIndexes(), which adds the one-admin unique index.
  enforceSingleAdmin(db);

  ensureCredentialSchema(db);

  // Roadmap 07.2 review follow-up: databases created from an earlier build of
  // this branch have totp_challenges with a sequential `id` handed to clients
  // and no token hash. Rebuild it (same one-transaction pattern as the other
  // migrations here); the rows are ephemeral (10-minute login challenges), so
  // they are discarded rather than copied.
  migrateTotpChallengesToTokenHash(db);

  // Roadmap 05 commit 2: the DM version floor is dead (v1 is refused by
  // controllers/dm.controller.js and every recipient accepts v2), so drop
  // the column and its ratchet triggers from existing databases. Fresh
  // databases never had the column and skip this. See
  // dropDmE2eeMinVersionColumn below.
  dropDmE2eeMinVersionColumn(db);

  // Multi-session tracking: upgrade path for databases created before
  // the sessions table existed (both main and this branch's shape have
  // no such table). CREATE TABLE IF NOT EXISTS makes this a no-op on
  // fresh databases (tables/index.js already created it) and an
  // idempotent create on upgrades. Kept here — not only in the table
  // file — so runMigrations() alone (migration tests, pre-ensureSchema
  // callers) also brings an old database up to date.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        device_label TEXT NOT NULL DEFAULT '',
        client_kind TEXT NOT NULL DEFAULT 'unknown'
            CHECK (client_kind IN ('web', 'electron', 'android', 'unknown')),
        FOREIGN KEY (user_id)
            REFERENCES users(id)
            ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id
    ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
    ON sessions(expires_at);
  `);
}

/*
 * One-time, idempotent removal of users.dm_e2ee_min_version and its two
 * triggers. Order matters: SQLite refuses to drop a column that a trigger
 * references, so the triggers go first, all in ONE transaction — if any
 * step fails the transaction rolls back and the old schema stays intact.
 * When called from runMigrations inside ensureSchema's transaction this
 * nests as a savepoint, which is still all-or-nothing. If some other
 * object still references the column, the drop is skipped with a warning
 * (schema unchanged) rather than failing the boot migration.
 *
 * Returns true when the column was dropped, false when it was absent or
 * the drop was skipped.
 */
function dropDmE2eeMinVersionColumn(db) {
  if (!hasDmMinVersionColumn(db)) return false;

  const refs = dmMinVersionReferences(db);
  if (refs.length > 0) {
    console.warn(
      '[db] WARNING: not dropping users.dm_e2ee_min_version: still referenced by ' +
      refs.map((r) => `${r.type} ${r.name}`).join(', ') +
      '; leaving the schema unchanged'
    );
    return false;
  }

  db.transaction(() => {
    for (const trigger of DM_MIN_VERSION_DROP_TRIGGERS) {
      db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
    }
    db.exec('ALTER TABLE users DROP COLUMN dm_e2ee_min_version');
  })();

  console.log('[db] dropped obsolete users.dm_e2ee_min_version column (and its triggers)');
  return true;
}

/*
 * One-time, idempotent rebuild of totp_challenges for databases created from
 * an earlier build of roadmap 07.2: the old shape stored the client-visible
 * challenge as this table's AUTOINCREMENT id, which is guessable from the
 * sequential user-id space. The current shape stores only a SHA-256 hash of a
 * 256-bit random token (services/totp.service.js hashChallengeToken).
 *
 * Detected from the stored CREATE TABLE SQL, so it is a no-op for fresh
 * databases and for databases already migrated. Rows are necessarily
 * discarded: an old id cannot be converted into a token hash, and these rows
 * are login challenges that live 10 minutes. All of it runs in one
 * transaction; runMigrations already runs inside ensureSchema's transaction,
 * so this nests as a savepoint. No backup is taken: the table holds no user
 * data, secrets, or recovery codes — only ephemeral challenge counters.
 *
 * Returns true when the table was rebuilt, false when it was already current.
 */
function migrateTotpChallengesToTokenHash(db) {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master
    WHERE type = 'table' AND name = 'totp_challenges'
  `).get();

  if (!row || row.sql.includes('token_hash')) return false;

  db.transaction(() => {
    db.exec('DROP TABLE totp_challenges');
    // Re-runs the whole totp DDL string: CREATE TABLE IF NOT EXISTS makes the
    // other three statements no-ops, and this recreates totp_challenges plus
    // any indexes it defines.
    db.exec(totpTablesSql);
  })();

  console.log('[db] rebuilt totp_challenges with hashed challenge tokens (ephemeral rows discarded)');
  return true;
}

/*
 * message_reactions.message_type's CHECK constraint originally only
 * allowed ('chat', 'dm') — group reactions (Phase 3) need 'group'
 * added too. SQLite has no ALTER TABLE for CHECK constraints, so an
 * existing database needs the standard SQLite rebuild: create a new
 * table with the constraint we actually want, copy every row across
 * unchanged, drop the old table, rename the new one into place.
 *
 * Detected (rather than tracked via a version number this codebase
 * doesn't otherwise keep) by reading the table's own stored CREATE
 * TABLE SQL back from sqlite_master and checking whether 'group' is
 * already part of it — idempotent, and correct for both "never
 * migrated" and "already migrated" without any extra state.
 */
function migrateMessageReactionsToAllowGroup(db) {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master
    WHERE type = 'table' AND name = 'message_reactions'
  `).get();

  // Fresh install: tables/messageReactions.tabels.js already created
  // it with 'group' included — nothing to migrate.
  if (!row || row.sql.includes("'group'")) return;

  const transaction = db.transaction(() => {
    db.exec(`
      CREATE TABLE message_reactions_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,

        message_type TEXT NOT NULL CHECK(message_type IN ('chat', 'dm', 'group')),
        message_id INTEGER NOT NULL,

        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji TEXT NOT NULL,

        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

        UNIQUE(message_type, message_id, user_id, emoji)
      );

      INSERT INTO message_reactions_new
        SELECT id, message_type, message_id, user_id, emoji, created_at
        FROM message_reactions;

      DROP TABLE message_reactions;

      ALTER TABLE message_reactions_new RENAME TO message_reactions;

      CREATE INDEX IF NOT EXISTS idx_message_reactions_lookup
      ON message_reactions(message_type, message_id);
    `);
  });

  transaction();
}


/*
 * groups.created_by used to be NOT NULL ... ON DELETE CASCADE, so deleting
 * the creator's account deleted the whole group even after ownership had
 * moved to someone else. It is now nullable with ON DELETE SET NULL (see
 * tables/groups.tabels.js). SQLite cannot alter a FOREIGN KEY, so an
 * existing database needs the table rebuilt.
 *
 * MUST be called OUTSIDE any transaction (database/schema.js does): the
 * foreign_keys pragma is a no-op inside one, and with foreign keys ON,
 * DROP TABLE groups would run an implicit DELETE that cascades into
 * group_members / group_messages / group_key_distributions and wipe them.
 * Idempotent: detects the old shape from the stored CREATE TABLE sql.
 */
function migrateGroupsCreatedByNullable(db) {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'groups'
  `).get();

  // Fresh install (table not created yet / already the new shape).
  if (!row || !/created_by\s+INTEGER\s+NOT\s+NULL/i.test(row.sql)) return;

  const createNew = groupsTableSql.replace(
    'CREATE TABLE IF NOT EXISTS groups (',
    'CREATE TABLE groups_new ('
  );
  if (createNew === groupsTableSql) {
    throw new Error('migrateGroupsCreatedByNullable: could not derive groups_new DDL');
  }

  const foreignKeysWereOn = db.pragma('foreign_keys', { simple: true }) === 1;
  db.pragma('foreign_keys = OFF');

  try {
    const oldSeq = db.prepare(`
      SELECT seq FROM sqlite_sequence WHERE name = 'groups'
    `).get();

    db.transaction(() => {
      db.exec(createNew);

      db.exec(`
        INSERT INTO groups_new (id, name, avatar_path, created_by, created_at)
        SELECT id, name, avatar_path, created_by, created_at FROM groups
      `);

      db.exec('DROP TABLE groups');
      db.exec('ALTER TABLE groups_new RENAME TO groups');

      // Keep AUTOINCREMENT from ever reusing the id of a deleted group.
      if (oldSeq) {
        const cur = db.prepare(`
          SELECT seq FROM sqlite_sequence WHERE name = 'groups'
        `).get();
        if (cur) {
          db.prepare(`UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'groups'`)
            .run(oldSeq.seq);
        } else {
          db.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES ('groups', ?)`)
            .run(oldSeq.seq);
        }
      }

      const violations = db.pragma('foreign_key_check');
      if (violations.length > 0) {
        throw new Error(
          `migrateGroupsCreatedByNullable: foreign_key_check found ${violations.length} violation(s)`
        );
      }
    })();
  } finally {
    if (foreignKeysWereOn) db.pragma('foreign_keys = ON');
  }
}


module.exports = {
  migrateGroupsCreatedByNullable,
  runMigrations,
  dropDmE2eeMinVersionColumn,
  migrateTotpChallengesToTokenHash,
  dmMinVersionReferences
};
