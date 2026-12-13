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

CREATE TABLE IF NOT EXISTS totp_challenges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    user_id INTEGER NOT NULL,

    attempts INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_totp_challenges_user_id
ON totp_challenges(user_id);

CREATE TABLE IF NOT EXISTS totp_login_guard (
    user_id INTEGER PRIMARY KEY,

    fails INTEGER NOT NULL DEFAULT 0,
    locked_until_ms INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);
`;
