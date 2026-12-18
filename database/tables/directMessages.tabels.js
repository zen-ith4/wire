module.exports = `
CREATE TABLE IF NOT EXISTS direct_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,

  sender_id INTEGER NOT NULL,
  recipient_id INTEGER NOT NULL,

  content TEXT NOT NULL DEFAULT ''
    CHECK(length(content) <= 2000),

  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

  read_at TEXT,

  attachment_path TEXT,
  attachment_name TEXT,
  attachment_size INTEGER,
  attachment_mime TEXT,
  attachment_width INTEGER,
  attachment_height INTEGER,

  -- End-to-end encrypted attachments (see dm.controller.js):
  -- attachment_meta is an opaque client-encrypted envelope (file key,
  -- name, mime, size, dimensions, voice flag); attachment_iv is the
  -- public STREAM base nonce, kept only so the server can check the
  -- upload's shape. Both are NULL for legacy plaintext attachments.
  attachment_meta TEXT,
  attachment_iv TEXT,

  -- Same reasoning as messages.is_voice_message (see that table).
  is_voice_message INTEGER NOT NULL DEFAULT 0,

  -- Same reasoning as messages.reply_to_id (see that table): no
  -- FOREIGN KEY cascade/null-on-delete, so a reply can still show a
  -- graceful "Original message deleted" fallback after the original
  -- is gone instead of losing the fact that this was a reply at all.
  reply_to_id INTEGER,

  -- Set only when the sender edits this message after sending it.
  -- NULL means never edited. See migrations.js for how this column
  -- is added to pre-existing databases.
  edited_at TEXT DEFAULT NULL,

  -- Roadmap R6.3 (docs/DISAPPEARING_MESSAGES_DESIGN.md): epoch
  -- milliseconds on the EFFECTIVE clock (utils/clock.js) when this
  -- message expires, stamped by the server at insert when the
  -- conversation has an active timer (conversation_timers). NULL =
  -- never expires, which is every pre-existing row and every
  -- conversation without a timer. The envelope is NOT involved: DM v3
  -- flags are validated-zero and its AAD is fixed-field-only, so
  -- expiry had to live in a server column to stay back-compatible.
  expires_at INTEGER,

  FOREIGN KEY (sender_id)
    REFERENCES users(id)
    ON DELETE CASCADE,

  FOREIGN KEY (recipient_id)
    REFERENCES users(id)
    ON DELETE CASCADE,

  CHECK(
    length(content) > 0
    OR attachment_path IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_dm_recipient
ON direct_messages(recipient_id);
`;