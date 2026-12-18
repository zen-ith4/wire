function createIndexes(db) {
  db.exec(`
    -- Remove duplicate indexes from earlier schema versions.
    -- idx_messages_user_id duplicates idx_messages_user (both on messages(user_id)).
    -- idx_dm_conversation duplicates idx_dm_sender_recipient (both on direct_messages(sender_id, recipient_id)).
    DROP INDEX IF EXISTS idx_messages_user_id;
    DROP INDEX IF EXISTS idx_dm_conversation;

    CREATE INDEX IF NOT EXISTS idx_messages_created_at
    ON messages(created_at);

    CREATE INDEX IF NOT EXISTS idx_messages_user
    ON messages(user_id);

    CREATE INDEX IF NOT EXISTS idx_dm_created_at
    ON direct_messages(created_at);

    CREATE INDEX IF NOT EXISTS idx_dm_sender_recipient
    ON direct_messages(sender_id, recipient_id);

    CREATE INDEX IF NOT EXISTS idx_dm_recipient_sender
    ON direct_messages(recipient_id, sender_id);

    CREATE INDEX IF NOT EXISTS idx_dm_unread
    ON direct_messages(recipient_id, read_at);

    CREATE INDEX IF NOT EXISTS idx_messages_reply_to
    ON messages(reply_to_id);

    CREATE INDEX IF NOT EXISTS idx_dm_reply_to
    ON direct_messages(reply_to_id);

    -- Roadmap R6.3 (docs/DISAPPEARING_MESSAGES_DESIGN.md): partial
    -- indexes for the expiry sweeper. Most rows never expire (NULL),
    -- so keeping them out of the index keeps it small and the sweep
    -- query narrow. Same shape as the existing partial unique indexes
    -- below.
    CREATE INDEX IF NOT EXISTS idx_dm_expires_at
    ON direct_messages(expires_at)
    WHERE expires_at IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_group_messages_expires_at
    ON group_messages(expires_at)
    WHERE expires_at IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_email_verification_codes_user_id
    ON email_verification_codes(user_id);

    -- At most one owner per group, enforced by the database. Role
    -- changes that hand ownership over must demote/remove the old owner
    -- first (services/groups.service.js does, inside a transaction).
    CREATE UNIQUE INDEX IF NOT EXISTS idx_group_members_one_owner
    ON group_members(group_id)
    WHERE role = 'owner';

    -- Exactly one site admin, enforced by the database. Handing the role
    -- over (services/user.service.js transferAdmin) demotes the old admin
    -- first, inside one transaction.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_one_admin
    ON users(is_admin)
    WHERE is_admin = 1;
  `);
}

module.exports = {
  createIndexes
};