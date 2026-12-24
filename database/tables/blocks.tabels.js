// Roadmap R4.1: DM blocks. One row means "blocker_id has blocked
// blocked_id": the server refuses DM sends from blocked to blocker
// and never delivers them. The relation is directional and monotonic —
// unblocking is a DELETE, there is no timestamp to merge (a row either
// exists or it does not), so unlike invites/conversation-mutes this
// table needs no effective-clock column at all.
//
// Server-side enforcement points (see docs/SECURITY_CLAIMS.md,
// "Blocking a user"): controllers/dm.controller.js (send refusals that
// are indistinguishable from a missing user), services/socket.service.js
// (delivery guard) and services/user.service.js's listUsersExcept
// (directory/picker exclusion, both directions). Group chats
// deliberately do NOT consult this table — per-recipient filtering
// would break the shared group-key model — so blocked members' group
// messages are hidden CLIENT-side only (public/js/core/blocks.js and
// chat/thread.js's isHiddenMessage).

module.exports = `
CREATE TABLE IF NOT EXISTS blocks (
    blocker_id INTEGER NOT NULL,

    blocked_id INTEGER NOT NULL,

    FOREIGN KEY (blocker_id)
        REFERENCES users(id)
        ON DELETE CASCADE,

    FOREIGN KEY (blocked_id)
        REFERENCES users(id)
        ON DELETE CASCADE,

    PRIMARY KEY (blocker_id, blocked_id)
);

-- Reverse lookups ("who has blocked me") are not PK-leading, so they
-- get their own index; the forward lookup rides the primary key.
CREATE INDEX IF NOT EXISTS idx_blocks_blocked_id
    ON blocks(blocked_id);
`;