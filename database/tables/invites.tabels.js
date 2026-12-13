// Roadmap 07.3: admin-created registration invites. The raw code is never
// stored; only its SHA-256 hash is. One-shot creation: the code is returned
// to the admin exactly once, at create time.
//
// expires_at and revoked_at are epoch milliseconds on the EFFECTIVE clock
// (utils/clock.js effectiveNowMs()); a drift- or rollback-proofed clock,
// never the raw wall clock.

module.exports = `
CREATE TABLE IF NOT EXISTS invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    code_hash TEXT NOT NULL UNIQUE,

    max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
    uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),

    created_by INTEGER NOT NULL,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    expires_at INTEGER,

    revoked_at INTEGER,

    label TEXT,

    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_invites_code_hash
ON invites(code_hash);
`;