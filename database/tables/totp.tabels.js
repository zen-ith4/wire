module.exports = `
CREATE TABLE IF NOT EXISTS totp_secrets (
    user_id INTEGER PRIMARY KEY,

    enc_secret TEXT NOT NULL DEFAULT '',
    pending_enc_secret TEXT,
    pending_expires_at_ms INTEGER,
    pending_attempts INTEGER NOT NULL DEFAULT 0,
    last_accepted_step INTEGER,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS totp_recovery_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    user_id INTEGER NOT NULL,

    code_hash TEXT NOT NULL UNIQUE,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    used_at TEXT,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_totp_recovery_codes_user_id
ON totp_recovery_codes(user_id);

-- Login challenges. The id handed to the client is an opaque random token
-- (32 bytes, base64url); only its SHA-256 hash is stored here, so a database
-- read cannot mint a valid challenge. UNIQUE(user_id) keeps the existing
-- one-live-challenge-per-user rule. The numeric row id stays internal and is
-- never sent to clients.
CREATE TABLE IF NOT EXISTS totp_challenges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    user_id INTEGER NOT NULL UNIQUE,
    token_hash TEXT NOT NULL UNIQUE,

    attempts INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

-- Per-account TOTP failure guard, shared by the login challenge path and the
-- authenticated disable/regenerate path. locked_until_ms is the end of a
-- lockout (0 = not locked). window_started_ms is the start of the current
-- failure window: failures older than TOTP_LOCKOUT_MS are forgotten, so one
-- failure after a window/lockout has passed starts a fresh count instead of
-- instantly re-locking.
CREATE TABLE IF NOT EXISTS totp_login_guard (
    user_id INTEGER PRIMARY KEY,

    fails INTEGER NOT NULL DEFAULT 0,
    locked_until_ms INTEGER NOT NULL DEFAULT 0,
    window_started_ms INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);
`;
