module.exports = `
CREATE TABLE IF NOT EXISTS conversation_mutes (
    user_id INTEGER NOT NULL,

    conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('dm', 'group')),
    conversation_id INTEGER NOT NULL,

    -- Epoch milliseconds. NULL means "mute forever". Expiry is
    -- evaluated on READ (services/conversationMutes.service.js's
    -- isConversationMuted) — there is no timer and no sweeper: a mute
    -- that expires while the server sleeps simply stops being a mute
    -- the next time anything asks.
    expires_at_ms INTEGER,

    -- Epoch milliseconds of the latest client change that produced
    -- this row. The CLIENT supplies this (the device's own wall-clock
    -- time at the moment of the user's action in chat/mute.js), so
    -- merging server state with another device's local state can pick
    -- the newer entry without any server-side clock read. 0 =
    -- unknown/no timestamp.
    updated_at_ms INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE,

    PRIMARY KEY (user_id, conversation_kind, conversation_id)
);

CREATE INDEX IF NOT EXISTS idx_conversation_mutes_user_id
ON conversation_mutes(user_id);
`;