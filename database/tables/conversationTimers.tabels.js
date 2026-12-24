module.exports = `
CREATE TABLE IF NOT EXISTS conversation_timers (
    conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('dm', 'group')),

    conversation_id INTEGER NOT NULL,

    -- Roadmap R6.3 (docs/DISAPPEARING_MESSAGES_DESIGN.md): how long
    -- messages in this conversation stay alive, epoch milliseconds.
    -- 0 (and an absent row) means OFF. The server stamps each new
    -- message's direct_messages.expires_at / group_messages.
    -- expires_at from this value at insert; edits never re-stamp.
    ttl_ms INTEGER NOT NULL DEFAULT 0 CHECK (ttl_ms >= 0),

    -- Who last changed the timer and when (effective-clock epoch
    -- milliseconds, same convention as invites.tabels.js). updated_by
    -- is informational only — no FK cascade, because deleting a user
    -- must not delete another user's timer setting; the row is simply
    -- left behind (or cleaned up by an admin path if one ever exists).
    updated_by INTEGER,

    updated_at_ms INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY (conversation_kind, conversation_id)
);

CREATE INDEX IF NOT EXISTS idx_conversation_timers_updated
ON conversation_timers(updated_at_ms);
`;