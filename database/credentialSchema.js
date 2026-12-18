// database/credentialSchema.js
//
// F12 (login scheme) schema pieces that are not plain `ADD COLUMN`s:
// the migration-ticket, key-rotation and (roadmap 11.2) recovery-key tables,
// and the triggers that make the invariants hold even if a controller has a
// bug. Everything is idempotent (IF NOT EXISTS) and runs inside
// ensureSchema()'s transaction.
//
// users.auth_scheme: 1 = legacy (password_hash = bcrypt(raw password)),
//                    2 = bcrypt(authKey), the server never sees the password.
// New columns themselves are declared in database/migrations.js (VALID_COLUMNS).

const MIN_KDF_ITERATIONS = 600000;

function ensureCredentialSchema(db) {
  db.exec(`
    -- One active single-use ticket per user, issued only by a successful
    -- legacy login (after email verification / 2FA). Only the SHA-256 is stored.
    CREATE TABLE IF NOT EXISTS auth_migration_tickets (
      user_id INTEGER PRIMARY KEY,
      ticket_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Roadmap 11.2: the Recovery Key enrolment record. ONE row per user
    -- (user_id is the primary key): the wrapped identity container record
    -- (version/iv/ciphertext, exactly as the client produced it), the
    -- identity public key the record is bound to, and the SHA-256 hex of
    -- the 32-byte recoveryAuthKey (the codebase hash style for stored
    -- auth material). NO secret column: the Recovery Key itself and the
    -- wrap key are never stored or sent. The record is deleted in the
    -- same transaction as an identity-key rotation (me.controller.js),
    -- stays valid across a password change (the identity public key and
    -- the recovery auth hash do not depend on the password), and is
    -- removed by ON DELETE CASCADE with the user.
    --
    -- Format bounds enforced by CHECKs (the service re-validates strictly
    -- before writing): version is the only defined format (1); iv is
    -- base64 of 12 bytes (16 chars); ciphertext is base64 of at most 1024
    -- decoded bytes (1368 chars) — a v1 container holding one X25519
    -- PKCS#8 (48 bytes) is 77 bytes on the wire, so 1024 leaves generous
    -- headroom without letting the column grow unbounded; public_key is
    -- base64 of 32 bytes (44 chars); recovery_auth_hash is lowercase hex
    -- SHA-256 (64 chars).
    --
    -- Like auth_migration_tickets above, this table lives here rather
    -- than in database/tables/ so that runMigrations() alone on an older
    -- database (the path several tests and upgrades take) creates it
    -- before the triggers below reference it.
    CREATE TABLE IF NOT EXISTS recovery_keys (
      user_id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL CHECK (version = 1),
      iv TEXT NOT NULL CHECK (length(iv) = 16),
      ciphertext TEXT NOT NULL CHECK (length(ciphertext) >= 24 AND length(ciphertext) <= 1368),
      public_key TEXT NOT NULL CHECK (length(public_key) = 44),
      recovery_auth_hash TEXT NOT NULL CHECK (
        length(recovery_auth_hash) = 64
        AND recovery_auth_hash NOT GLOB '*[^0-9a-f]*'
      ),
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Roadmap 11.3: the user's own security-event log (services/
    -- securityEvents.service.js). Purpose: let a person SEE security-relevant
    -- actions on their own account (the "last recovery / last password
    -- change" lines, plus a one-time "someone recovered your account"
    -- notice at login). Deliberately the smallest possible row:
    --
    --   * kind: an allowlisted identifier written only by the server
    --     (the service rejects anything else). The CHECK constrains the
    --     SHAPE (lowercase letters, digits and underscore, 1..40 chars)
    --     only; the allowlist lives in the service, as specified, so adding
    --     a kind is a code change, not a schema change.
    --   * created_at: bound from the EFFECTIVE clock (utils/clock.js) by
    --     the service — no DEFAULT, so a raw-clock timestamp cannot leak in.
    --   * NO IP, NO user agent, NO free text: a log the account holder can
    --     read must not become a tracking store, and every value here is
    --     server-controlled.
    --
    -- Writes happen ONLY inside the transaction that performs the action
    -- itself, so an event exists exactly when its action committed. The
    -- per-kind cap (last 20, pruned in the same transaction) lives in the
    -- service. Rows cascade away with the user.
    CREATE TABLE IF NOT EXISTS user_security_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (
        length(kind) >= 1
        AND length(kind) <= 40
        AND kind NOT GLOB '*[^a-z0-9_]*'
      ),
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_user_security_events_user
    ON user_security_events(user_id, id);

    -- Roadmap 11.3: per-user state for the Recovery Key recovery LOGIN
    -- (services/recoveryLogin.service.js). One row per user, created only
    -- after the caller presented the correct recoveryAuthKey output for
    -- that account, and deleted when the flow completes (or by account
    -- deletion via the FK cascade). It holds:
    --
    --   * the SECOND-FACTOR challenge (step 2): only the SHA-256 of a
    --     256-bit opaque token (TOTP path), or the numeric id of the
    --     existing email_2fa_codes row (email path), plus method and
    --     effective-clock expiry. One live challenge per user.
    --   * the TICKET (step 3): only the SHA-256 of a 256-bit opaque token,
    --     its expiry and used_at. One live ticket per user, single use,
    --     issued only after the key (and second factor when present)
    --     verified. The client turns it into a completed recovery in ONE
    --     request/transaction.
    --   * the RECOVERY guard counters (same semantics as
    --     totp_login_guard, services/totp.service.js, but a SEPARATE
    --     namespace so recovery attempts can never lock out normal login
    --     and vice versa): fails, locked_until_ms, window_started_ms.
    --   * recovery_auth_hash: the SHA-256 hex this flow was verified
    --     against, so completion can CAS-delete exactly that record (a
    --     Replace during the flow must not delete the NEWER record) and
    --     the used key stops working atomically.
    --
    -- Only hashes are stored — never the Recovery Key, an auth output, a
    -- challenge token, a ticket or a code. CHECKs pair each hash with its
    -- expiry so a half-written row cannot exist. All times are the
    -- EFFECTIVE clock (utils/clock.js), in epoch ms like the TOTP tables.
    CREATE TABLE IF NOT EXISTS recovery_attempts (
      user_id INTEGER PRIMARY KEY,
      challenge_hash TEXT CHECK (
        challenge_hash IS NULL OR (
          length(challenge_hash) = 64
          AND challenge_hash NOT GLOB '*[^0-9a-f]*'
        )
      ),
      challenge_method TEXT CHECK (
        challenge_method IS NULL OR challenge_method IN ('totp', 'email')
      ),
      challenge_expires_at_ms INTEGER,
      email_challenge_id INTEGER,
      ticket_hash TEXT CHECK (
        ticket_hash IS NULL OR (
          length(ticket_hash) = 64
          AND ticket_hash NOT GLOB '*[^0-9a-f]*'
        )
      ),
      ticket_expires_at_ms INTEGER,
      ticket_used_at_ms INTEGER,
      recovery_auth_hash TEXT CHECK (
        recovery_auth_hash IS NULL OR (
          length(recovery_auth_hash) = 64
          AND recovery_auth_hash NOT GLOB '*[^0-9a-f]*'
        )
      ),
      guard_fails INTEGER NOT NULL DEFAULT 0 CHECK (guard_fails >= 0),
      guard_locked_until_ms INTEGER NOT NULL DEFAULT 0 CHECK (guard_locked_until_ms >= 0),
      guard_window_started_ms INTEGER NOT NULL DEFAULT 0 CHECK (guard_window_started_ms >= 0),
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      -- A challenge is either absent or complete (hash + method + expiry).
      CHECK (
        (challenge_hash IS NULL AND challenge_method IS NULL AND challenge_expires_at_ms IS NULL AND email_challenge_id IS NULL)
        OR (challenge_hash IS NOT NULL AND challenge_method = 'totp' AND challenge_expires_at_ms > 0 AND email_challenge_id IS NULL)
        OR (challenge_hash IS NULL AND challenge_method = 'email' AND challenge_expires_at_ms > 0 AND email_challenge_id > 0)
      ),
      -- A ticket is either absent or complete (hash + expiry).
      CHECK (
        (ticket_hash IS NULL AND ticket_expires_at_ms IS NULL AND ticket_used_at_ms IS NULL)
        OR (ticket_hash IS NOT NULL AND ticket_expires_at_ms > 0)
      )
    );

    CREATE INDEX IF NOT EXISTS idx_recovery_attempts_challenge
    ON recovery_attempts(challenge_hash);

    CREATE INDEX IF NOT EXISTS idx_recovery_attempts_ticket
    ON recovery_attempts(ticket_hash);

    CREATE INDEX IF NOT EXISTS idx_recovery_attempts_email
    ON recovery_attempts(email_challenge_id);

    -- Audit log of explicit identity key rotations (the public key is write-once
    -- otherwise).
    CREATE TABLE IF NOT EXISTS identity_key_rotations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      old_public_key TEXT NOT NULL,
      new_public_key TEXT NOT NULL,
      at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_identity_key_rotations_user
    ON identity_key_rotations(user_id);

    -- Anti-downgrade: the scheme only ever goes up.
    CREATE TRIGGER IF NOT EXISTS trg_users_auth_scheme_monotonic
    BEFORE UPDATE OF auth_scheme ON users
    WHEN NEW.auth_scheme < OLD.auth_scheme
    BEGIN
      SELECT RAISE(ABORT, 'auth_scheme downgrade refused');
    END;

    -- A scheme-2 account must always carry its KDF parameters, at or above the floor.
    CREATE TRIGGER IF NOT EXISTS trg_users_scheme2_params_insert
    BEFORE INSERT ON users
    WHEN NEW.auth_scheme = 2 AND (
      NEW.kdf_salt IS NULL OR NEW.kdf_iterations IS NULL OR NEW.kdf_iterations < ${MIN_KDF_ITERATIONS}
    )
    BEGIN
      SELECT RAISE(ABORT, 'scheme 2 requires kdf_salt and kdf_iterations >= ${MIN_KDF_ITERATIONS}');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_users_scheme2_params_update
    BEFORE UPDATE OF auth_scheme, kdf_salt, kdf_iterations ON users
    WHEN NEW.auth_scheme = 2 AND (
      NEW.kdf_salt IS NULL OR NEW.kdf_iterations IS NULL OR NEW.kdf_iterations < ${MIN_KDF_ITERATIONS}
    )
    BEGIN
      SELECT RAISE(ABORT, 'scheme 2 requires kdf_salt and kdf_iterations >= ${MIN_KDF_ITERATIONS}');
    END;

    -- The identity record format never goes backwards either (v2 -> v1).
    CREATE TRIGGER IF NOT EXISTS trg_identity_keys_version_monotonic
    BEFORE UPDATE OF version ON identity_keys
    WHEN NEW.version < OLD.version
    BEGIN
      SELECT RAISE(ABORT, 'identity version downgrade refused');
    END;

    -- The recovery record format never goes backwards either (defence in
    -- depth behind the version = 1 CHECK above, same style as identity).
    CREATE TRIGGER IF NOT EXISTS trg_recovery_keys_version_monotonic
    BEFORE UPDATE OF version ON recovery_keys
    WHEN NEW.version < OLD.version
    BEGIN
      SELECT RAISE(ABORT, 'recovery record version downgrade refused');
    END;

    -- A recovery record is bound to the account's CURRENT identity public
    -- key. Replacing the record (new Recovery Key, same identity) keeps the
    -- same public key. Roadmap 11.4: identity rotation atomically moves the
    -- record to the NEW identity public key in the same transaction, after
    -- identity_keys has already been updated. The trigger therefore allows
    -- a public_key change only when NEW.public_key is already the account's
    -- current identity public key; every other change is still refused.
    -- DROP + CREATE (not IF NOT EXISTS) so databases that already have the
    -- 11.2 trigger pick up this rule on their next start.
    DROP TRIGGER IF EXISTS trg_recovery_keys_public_key_write_once;
    CREATE TRIGGER trg_recovery_keys_public_key_write_once
    BEFORE UPDATE OF public_key ON recovery_keys
    WHEN NEW.public_key <> OLD.public_key
      AND NOT EXISTS (
        SELECT 1 FROM identity_keys
        WHERE user_id = NEW.user_id AND public_key = NEW.public_key
      )
    BEGIN
      SELECT RAISE(ABORT, 'recovery_keys.public_key is write-once');
    END;
  `);
}

module.exports = { ensureCredentialSchema, MIN_KDF_ITERATIONS };
