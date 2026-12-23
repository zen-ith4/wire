module.exports = `
// Multi-session tracking. One row per tracked session JWT (utils/jwt.js
// `sid` claim). Timestamps are INTEGER epoch seconds on the effective
// clock (utils/clock.js), so expiry and the last_seen_at throttle are
// numeric comparisons. No IP address and no raw User-Agent is stored:
// device_label is a coarse "Browser on OS" string (max 80 chars, plain
// text) and client_kind is a coarse bucket. See services/sessions.service.js.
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
`;
