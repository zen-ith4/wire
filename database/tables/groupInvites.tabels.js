// Roadmap R6.9 (docs/GROUP_INVITES_DESIGN.md): group invite links. The raw
// code is never stored; only its SHA-256 hash is. One-shot creation: the code
// is returned to the creator exactly once, at create time.
//
// Mirrors the registration `invites` table (docs/INVITES_DESIGN.md) so the
// guarded-UPDATE consumption pattern carries over, with two group-specific
// additions: `group_id` (CASCADE — a deleted group takes its links) and
// `policy` (D6: 'approve' = join request the admins approve; 'direct' =
// immediate membership). The policy is IMMUTABLE after creation: changing it
// means revoke + new link, which keeps the audit trail clean.
//
// expires_at and revoked_at are epoch milliseconds on the EFFECTIVE clock
// (utils/clock.js effectiveNowMs()); a drift- or rollback-proofed clock,
// never the raw wall clock.

module.exports = `
CREATE TABLE IF NOT EXISTS group_invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    group_id INTEGER NOT NULL,

    code_hash TEXT NOT NULL UNIQUE,

    policy TEXT NOT NULL DEFAULT 'approve'
        CHECK (policy IN ('approve', 'direct')),

    created_by INTEGER NOT NULL,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    max_uses INTEGER CHECK (max_uses IS NULL OR (max_uses >= 1 AND max_uses <= 10000)),
    uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),

    expires_at INTEGER,

    revoked_at INTEGER,

    label TEXT,

    FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_group_invites_code_hash
ON group_invites(code_hash);

CREATE INDEX IF NOT EXISTS idx_group_invites_group
ON group_invites(group_id);
`;