const path = require('path');
const fs = require('fs');
const constants = require('../config/constants');
const { CHAT_MIME_MAP } = require('../config/multer');
const dmStream = require('../config/dm-stream');
const { effectiveIso } = require('../utils/clock');
const { readImageDimensions } = require('../utils/imageDimensions');
const { detectMimeFromBytes } = require('../utils/detectFileType');
const { normalizeSniffedMime, resolveVoiceMime } = require('../utils/voiceMime');
const { isInlineSafeMime } = require('../utils/inlineSafeMime');
const { signMediaToken, MEDIA_TOKEN_TTL_SECONDS } = require('../utils/jwt');
const {
  getConversationsSummary,
  getTotalUnread,
  markRead,
  getRecentDmMessages,
  getDmMessagesBefore,
  getDmMessagesSince,
  insertDmMessage,
  insertDmMessageWithAttachment,
  insertDmMessageWithEncryptedAttachment,
  findDmMessageById,
  findDmMessageWithUser,
  deleteDmMessage,
  updateDmMessageContent,
} = require('../services/dm.service');
const { findActiveUserById } = require('../services/user.service');
const { isBlocked } = require('../services/block.service');
// Roadmap R6.7 (docs/SAVED_MESSAGES_DESIGN.md): saved messages are an
// encrypted self-conversation, gated on this server-wide flag.
const { getSavedMessagesEnabled } = require('../services/serverSettings.service');
const { toggleReaction, getReactionsForMessage, getReactionsForMessages } = require('../services/reaction.service');
const {
  emitNewDirectMessage,
  emitDirectMessageDeleted,
  emitDirectMessageEdited,
  emitDirectReactionUpdate,
  emitDmMessagesSeen,
} = require('../services/socket.service');
const { clampLimit, withDmFlags, withReactions } = require('../utils/helpers');
const { getDb } = require('../config/database');

// Accepts whatever the client sent for reply_to_id and normalizes it
// to either a positive integer or null. For DMs we additionally
// require — beyond just being a well-formed id — that the referenced
// message actually belongs to *this* conversation (sender/recipient
// pair), otherwise a fabricated id could pull another conversation's
// message content into this thread's reply preview. An id that's a
// good match structurally but doesn't resolve (already deleted) is
// still allowed through: DM_SELECT's LEFT JOIN degrades that to
// reply_to: null, rendered as "Original message deleted".
function normalizeDmReplyToId(value, userId, peerId) {

  if (value === undefined || value === null || value === '') {
    return null;
  }

  const id = Number.parseInt(value, 10);

  if (!Number.isInteger(id) || id <= 0) {
    return null;
  }

  const target = findDmMessageById(id);

  if (!target) {
    // Already gone — still a legitimate reply target (falls back to
    // "Original message deleted"), just can't be conversation-checked.
    return id;
  }

  const belongsToConversation =
    (target.sender_id === userId && target.recipient_id === peerId) ||
    (target.sender_id === peerId && target.recipient_id === userId);

  return belongsToConversation ? id : null;
}

// Roadmap 12.3: DM text and edits must have the v3 encrypted-envelope
// shape, unconditionally (the DM_E2EE_TEXT_ENFORCED rollback switch was
// removed with the v2 envelope). Current clients always encrypt, so what
// this stops is an old or broken client storing plaintext, with an error
// it can show instead of a message that looks sent. It is also what lets
// a client hide a new unencrypted row (public/js/chat/dm-unencrypted.js):
// no honest server stored one. Rows from before it are left alone.

function dmTextNotEncrypted(res) {
  return res.status(400).json({
    error: 'Messages must be end-to-end encrypted',
    code: 'DM_NOT_ENCRYPTED',
  });
}

// Roadmap step 05: a DM envelope that is not v2 is refused outright.
//
// A v1 envelope is encrypted but has NO AAD. The server can relabel its sender
// or recipient, re-point its reply, or reflect it back, and the receiving client
// has no binding that would notice. Refusing it is the only safe server rule;
// there is no v1 fallback and no per-recipient floor to consult any more.
//
// The body is pinned by tests/dm-v1-refusal.test.mjs and cited from
// docs/SECURITY_CLAIMS.md. A wording change is a contract change.
const DM_V1_REJECTED_BODY = Object.freeze({
  error: 'This message uses the legacy DM encryption format (v1), which is no longer accepted',
  code: 'DM_V1_REJECTED',
});

function dmV1Rejected(res) {
  return res.status(400).json({ ...DM_V1_REJECTED_BODY });
}

// Roadmap 12.3: a v2 envelope is refused the same way, unconditionally and
// before any enforcement switch (there is none any more). v2 senders were
// retired in 12.2 and the v2 receive path in 12.3 commit 1, so a stored v2
// row could never be read by a current client; accepting one would only
// let a hostile or broken peer plant unreadable rows. Same frozen-body
// contract as v1 (pinned by tests/dm-v2-refusal-server.test.mjs).
const DM_V2_REJECTED_BODY = Object.freeze({
  error: 'This message uses the legacy DM encryption format (v2), which is no longer accepted',
  code: 'DM_V2_REJECTED',
});

function dmV2Rejected(res) {
  return res.status(400).json({ ...DM_V2_REJECTED_BODY });
}

// Roadmap R6.7 (docs/SAVED_MESSAGES_DESIGN.md): messaging yourself is the
// mechanism Saved messages use — an encrypted self-conversation, gated on
// the server-wide saved_messages_enabled flag. The refusal wording is the
// one both send paths have always used, so turning the flag OFF restores
// the exact previous behaviour. Fail CLOSED on a settings read error: the
// capability is additive, and an error must never silently enable it.
const SELF_MESSAGE_REFUSED_BODY = Object.freeze({
  error: "You can't message yourself",
});

function selfMessageAllowed() {
  try {
    return getSavedMessagesEnabled();
  } catch {
    return false;
  }
}

function selfMessageRefused(res) {
  return res.status(400).json({ ...SELF_MESSAGE_REFUSED_BODY });
}

// The envelope version of a JSON string, or null when it is not an envelope.
// Only the version is read here; the v2 shape check is separate.
function envelopeVersionOf(text) {
  if (typeof text !== 'string') return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const enc = parsed.encryption;
  if (!enc || typeof enc !== 'object') return null;
  return Number.isInteger(enc.version) ? enc.version : null;
}

// R2: the content cap is a REJECTION, never a truncation. 413 with a
// machine-readable code, returned before the v1 check so an over-length
// envelope cannot be parsed, judged harmless (it is not valid JSON after a cut)
// and stored broken.
function dmContentTooLong(res) {
  return res.status(413).json({
    error: `Message is too long (max ${dmStream.DM_MAX_CONTENT_CHARS} characters)`,
    code: 'DM_CONTENT_TOO_LONG',
  });
}

// STEP 1B: additive enrichment. A v2 envelope binds replyToId into the AAD
// (docs/archive/e2ee-dm-hardening.md 3.3), so opening a quoted message that was
// itself a reply needs that message's own reply_to_id. The service's
// shapeReplyTo() carries it too now (the live socket row uses that shape); this
// batch query is kept as the REST-side guard so the field cannot go missing if
// the join shape ever changes.
function attachDmReplyToIds(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const ids = new Set();
  for (const r of rows) {
    if (r && r.reply_to && Number.isInteger(Number(r.reply_to.id)) && Number(r.reply_to.id) > 0) {
      ids.add(Number(r.reply_to.id));
    }
  }
  if (!ids.size) return rows;
  const placeholders = [...ids].map(() => '?').join(',');
  let found = [];
  try {
    found = getDb().prepare(`SELECT id, reply_to_id FROM direct_messages WHERE id IN (${placeholders})`).all(...ids);
  } catch {
    return rows;
  }
  const map = new Map(found.map((r) => [Number(r.id), (r.reply_to_id == null ? null : Number(r.reply_to_id))]));
  for (const r of rows) {
    if (r && r.reply_to && r.reply_to.id != null) {
      r.reply_to.reply_to_id = map.has(Number(r.reply_to.id))
        ? map.get(Number(r.reply_to.id))
        : null;
    }
  }
  return rows;
}

// Same reasoning as chat.controller.js's isVoiceMessageFlag(): only
// honor the client's "this is a voice message" flag when the
// resolved attachment mime is actually audio, so a client can't tag
// an arbitrary upload to have it render in the compact voice UI.
function isVoiceMessageFlag(rawValue, mime) {
  const truthy =
    rawValue === '1' ||
    rawValue === 'true' ||
    rawValue === true;

  return truthy && typeof mime === 'string' && mime.startsWith('audio/');
}

// ---------------------------------------------------------------------
// End-to-end encrypted DM attachments
// ---------------------------------------------------------------------
//
// The client encrypts the file (STREAM AES-256-GCM, see
// public/js/crypto/messages/attachment-stream.js) BEFORE upload. The
// per-file key, name, real mime, size, dimensions and voice flag travel
// only inside `attachment_meta`, an opaque v2 or v3 envelope encrypted under
// the DM directional key (12.2 senders emit v3; the server accepts both).
// The server therefore never inspects, sniffs, labels or renders the file:
// it stores bytes and serves bytes.
//
// What the server DOES check is the *shape* of the upload, so an honest
// client bug or a downgrade attempt (plaintext upload) is rejected
// instead of silently stored. It cannot prove the bytes are ciphertext.
//
// DM_E2EE_ATTACHMENTS_ENFORCED (default ON; set to "false" to roll
// back): when ON, every DM upload must be an encrypted-shape upload.
// When OFF, an upload WITHOUT attachment_meta takes the legacy
// plaintext path unchanged. An upload that carries attachment_meta is
// always handled as encrypted, whatever the flag says.
const DM_STREAM_CHUNK_SIZE = dmStream.CHUNK_SIZE;
const DM_STREAM_HEADER_BYTES = dmStream.HEADER_BYTES;
const DM_STREAM_TAG_BYTES = dmStream.TAG_BYTES;
const DM_ATTACHMENT_META_MAX = 8 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function e2eeAttachmentsEnforced() {
  return String(process.env.DM_E2EE_ATTACHMENTS_ENFORCED ?? 'true')
    .trim()
    .toLowerCase() !== 'false';
}

function base64ByteLength(value) {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    return -1;
  }
  return Buffer.from(value, 'base64').length;
}

// Shape-only check of the client's encrypted-envelope JSON (the same
// {encryption:{version,algorithm,iv,ciphertext}} object text DMs use).
//
// The v2 envelope shape, for attachment_meta, the caption and DM text. The
// version is read first and anything that is not 2 is refused (v1 by
// envelopeVersionOf() above with its own body; everything else as "not an
// encrypted envelope").
//
// Still shape-only: the server holds no key material and never could, so it
// cannot verify a tag. What it can refuse is an envelope shape the client could
// never have produced - storing one would create a row nobody can ever open.
// Roadmap 12.1/12.2: the v3 envelope shape (docs/DM_ENVELOPE_V3.md) —
// no header msgId and a known keyMaterial scheme. Since 12.3 this is the
// only accepted DM envelope shape (v1/v2 are refused by version first).
function isDmV3EnvelopeShape(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const enc = parsed && typeof parsed === 'object' ? parsed.encryption : null;
  if (!enc || typeof enc !== 'object') return false;
  if (enc.version !== 3) return false;
  if (enc.algorithm !== 'AES-GCM') return false;
  if (base64ByteLength(enc.iv) !== 12) return false;
  if (!(base64ByteLength(enc.ciphertext) > 0)) return false;
  if (base64ByteLength(enc.senderFp) !== 32) return false;
  if ('msgId' in enc) return false;
  const km = enc.keyMaterial;
  if (!km || typeof km !== 'object' || Array.isArray(km)) return false;
  if (km.scheme !== 'ecdh-v2') return false;
  if ('ephemeralPublicKey' in km) return false;
  return Object.keys(km).every((k) => k === 'scheme');
}


// Ciphertext layout: 8-byte header, then chunks of (64 KiB + 16-byte
// tag), the last one shorter but never shorter than a bare tag.
function isValidStreamLength(size) {
  const minimum = DM_STREAM_HEADER_BYTES + DM_STREAM_TAG_BYTES;
  if (!Number.isInteger(size) || size < minimum) return false;
  const full = DM_STREAM_CHUNK_SIZE + DM_STREAM_TAG_BYTES;
  const body = size - DM_STREAM_HEADER_BYTES;
  const rem = body % full;
  return rem === 0 || rem >= DM_STREAM_TAG_BYTES;
}

async function hasStreamHeader(filePath) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(DM_STREAM_HEADER_BYTES);
    const { bytesRead } = await handle.read(buf, 0, DM_STREAM_HEADER_BYTES, 0);
    return bytesRead === DM_STREAM_HEADER_BYTES && buf.equals(dmStream.HEADER);
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

// Returns an error string, or null when the upload has a valid
// encrypted shape. Never reads the file beyond its 8-byte container
// header, and never infers a mime type.
async function validateEncryptedUpload(req) {
  const body = req.body || {};
  const meta = body.attachment_meta;
  const iv = body.attachment_iv;

  if (typeof meta !== 'string' || !meta) {
    return 'Attachments must be end-to-end encrypted (attachment_meta required)';
  }
  if (meta.length > DM_ATTACHMENT_META_MAX || !isDmV3EnvelopeShape(meta)) {
    return 'Invalid attachment_meta';
  }
  if (base64ByteLength(iv) !== 12) {
    return 'Invalid attachment_iv';
  }
  const caption = typeof body.content === 'string' ? body.content.trim() : '';
  if (caption && (caption.length > dmStream.DM_MAX_CONTENT_CHARS || !isDmV3EnvelopeShape(caption))) {
    return 'Caption must be end-to-end encrypted';
  }
  // Roadmap 12.2/12.3: a v3 meta requires its v3 caption envelope (empty
  // plaintext is allowed, absence is not). The msgIds live inside the
  // ciphertext, so the server cannot check that caption and meta belong
  // to the same message - the receiver does.
  const captionVersion = caption ? envelopeVersionOf(caption) : null;
  if (captionVersion !== 3) {
    return 'Caption must be end-to-end encrypted';
  }
  if (!isValidStreamLength(req.file.size)) {
    return 'Invalid encrypted attachment size';
  }
  if (!(await hasStreamHeader(req.file.path))) {
    return 'Attachment is not an encrypted stream';
  }
  return null;
}

async function sendEncryptedAttachment(req, res, recipientId, cleanup) {
  // The v1 refusal is unconditional and gets its own body. Checked before the
  // shape validator, which would otherwise report a v1 meta as merely invalid.
  const v1Meta = envelopeVersionOf(req.body?.attachment_meta) === 1;
  const v1Caption = envelopeVersionOf(req.body?.content) === 1;
  if (v1Meta || v1Caption) {
    cleanup();
    return dmV1Rejected(res);
  }

  const v2Meta = envelopeVersionOf(req.body?.attachment_meta) === 2;
  const v2Caption = envelopeVersionOf(req.body?.content) === 2;
  if (v2Meta || v2Caption) {
    cleanup();
    return dmV2Rejected(res);
  }

  const problem = await validateEncryptedUpload(req);
  if (problem) {
    cleanup();
    return res.status(400).json({ error: problem });
  }

  const caption = typeof req.body.content === 'string' ? req.body.content.trim() : '';
  const replyToId = normalizeDmReplyToId(req.body?.reply_to_id, req.user.id, Number(recipientId));
  const timestamp = effectiveIso();

  const info = insertDmMessageWithEncryptedAttachment(
    req.user.id,
    recipientId,
    caption,
    timestamp,
    req.file.filename,
    req.file.size,
    replyToId,
    req.body.attachment_meta,
    req.body.attachment_iv
  );

  const fullMsg = findDmMessageWithUser(info.lastInsertRowid);
  fullMsg.has_attachment = !!fullMsg.attachment_name;
  fullMsg.is_voice_message = Boolean(fullMsg.is_voice_message);

  emitNewDirectMessage(fullMsg);
  return res.json(fullMsg);
}

// Lets the client refuse an oversized file BEFORE reading/encrypting it
// (it otherwise has no way to know the configured limit).
function getUploadLimitsHandler(req, res) {
  res.json({ upload_max_mb: constants.DM_UPLOAD_MAX_MB });
}

function getConversationsHandler(req, res) {
  // getConversationsSummary() batches what used to be 1 + 3 queries
  // per conversation (peer lookup, last message, unread count) into
  // 3 fixed queries total — see the comment on it in dm.service.js.
  const conversations = getConversationsSummary(req.user.id);

  // STEP 1B: additive per-conversation last-message id + reply_to_id, so a v2
  // envelope in the conversation-list preview can be opened (the AAD binds
  // replyToId) and replay accounting has a row id. services/ is frozen, so
  // this is one extra query here. Verified against the summary's content so a
  // query/service disagreement degrades to "no id" rather than a wrong one.
  const lastRowByPeer = new Map();
  try {
    const rows = getDb().prepare(`
      SELECT dm.id AS id, dm.reply_to_id AS reply_to_id, dm.content AS content,
             dm.expires_at AS expires_at,
             CASE WHEN dm.sender_id = ? THEN dm.recipient_id ELSE dm.sender_id END AS peer_id
      FROM direct_messages dm
      JOIN (
        SELECT MAX(id) AS last_id
        FROM direct_messages
        WHERE sender_id = ? OR recipient_id = ?
        GROUP BY CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END
      ) t ON t.last_id = dm.id
    `).all(req.user.id, req.user.id, req.user.id, req.user.id);
    for (const r of rows) {
      lastRowByPeer.set(Number(r.peer_id), {
        id: Number(r.id),
        reply_to_id: r.reply_to_id == null ? null : Number(r.reply_to_id),
        content: r.content,
        expires_at: r.expires_at == null ? null : Number(r.expires_at),
      });
    }
  } catch {
    // leave empty; the preview just loses its row id and reply_to_id
  }

  const result = conversations.map(({ peer_id, username, lastMessage, unreadCount }) => {
    const row = lastRowByPeer.get(Number(peer_id));
    const sameRow = !lastMessage || !row || row.content === lastMessage.content;
    return {
      peer_id,
      username: username || 'Deleted user',
      last_message: lastMessage
        ? (lastMessage.content || (lastMessage.attachment_name ? (lastMessage.is_voice_message ? '🎤 Voice message' : '📎 Attachment') : ''))
        : '',
      last_timestamp: lastMessage ? lastMessage.timestamp : null,
      unread_count: unreadCount,
      // STEP 1B additive fields. Null when the query disagreed with the
      // summary, so the client never uses a wrong id for the AAD.
      last_message_id: sameRow && row ? row.id : null,
      last_message_reply_to_id: sameRow && row ? row.reply_to_id : null,
      // Additive: the last row's expiry (epoch ms), for the list-row
      // timer badge's remaining-time text. Null when the row has none
      // or the query disagreed with the summary.
      last_message_expires_at: sameRow && row ? (row.expires_at ?? null) : null,
    };
  }).sort((a, b) => (b.last_timestamp || '').localeCompare(a.last_timestamp || ''));

  res.json(result);
}

function getUnreadCountHandler(req, res) {
  const count = getTotalUnread(req.user.id);
  res.json({ count });
}

// Emits exactly one real-time event to the original sender covering
// every message this call just marked read — never one event per
// message, and never anything at all when the reader has read
// receipts turned off (see dm.service.js's markRead).
function emitSeenReceiptIfAny(peerId, myId, result) {
  if (result.receiptsEnabled && result.messageIds.length > 0) {
    emitDmMessagesSeen({
      sender_id: peerId,
      reader_id: myId,
      message_ids: result.messageIds,
      seen_at: result.timestamp,
    });
  }
}

function getRecentMessagesHandler(req, res) {
  const peerId = parseInt(req.params.peerId);
  const limit = clampLimit(req.query.limit);
  const messages = getRecentDmMessages(req.user.id, peerId, limit);
  emitSeenReceiptIfAny(peerId, req.user.id, markRead(peerId, req.user.id));
  const reactions = getReactionsForMessages('dm', messages.map(m => m.id));
  res.json(withReactions(withDmFlags(attachDmReplyToIds(messages)), reactions));
}

function getMessagesBeforeHandler(req, res) {
  const peerId = parseInt(req.params.peerId);
  const before = typeof req.query.before === 'string' ? req.query.before : effectiveIso();
  const limit = clampLimit(req.query.limit);
  const messages = getDmMessagesBefore(req.user.id, peerId, before, limit);
  const reactions = getReactionsForMessages('dm', messages.map(m => m.id));
  res.json(withReactions(withDmFlags(attachDmReplyToIds(messages)), reactions));
}

function getMessagesSinceHandler(req, res) {
  const peerId = parseInt(req.params.peerId);
  const since = typeof req.query.since === 'string' ? req.query.since : '1970-01-01T00:00:00.000Z';
  const limit = clampLimit(req.query.limit, 100, 200);
  const messages = getDmMessagesSince(req.user.id, peerId, since, limit);
  emitSeenReceiptIfAny(peerId, req.user.id, markRead(peerId, req.user.id));
  const reactions = getReactionsForMessages('dm', messages.map(m => m.id));
  res.json(withReactions(withDmFlags(attachDmReplyToIds(messages)), reactions));
}

function sendMessage(req, res) {
  const { recipient_id, content } = req.body || {};

  if (!recipient_id) {
    return res.status(400).json({ error: 'recipient_id required' });
  }

  if (Number(recipient_id) === req.user.id && !selfMessageAllowed()) {
    return selfMessageRefused(res);
  }

  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'Message cannot be empty' });
  }

  const target = findActiveUserById(recipient_id);
  if (!target) {
    return res.status(404).json({ error: 'User not found' });
  }

  // R4.1: a blocked recipient refuses DM sends — with the SAME 'User
  // not found' response the send already gives when the recipient
  // does not exist, so a blocked sender cannot tell a block apart
  // from a missing/deactivated account. The block is never revealed
  // by this endpoint (nor by the picker, nor by socket delivery).
  if (isBlocked(req.user.id, Number(recipient_id))) {
    return res.status(404).json({ error: 'User not found' });
  }

  const trimmed = content.trim();
  if (trimmed.length > dmStream.DM_MAX_CONTENT_CHARS) {
    return dmContentTooLong(res);
  }
  // Unconditional legacy refusals, checked before any shape enforcement.
  if (envelopeVersionOf(trimmed) === 1) {
    return dmV1Rejected(res);
  }
  if (envelopeVersionOf(trimmed) === 2) {
    return dmV2Rejected(res);
  }
  // Roadmap 12.3: only a strict v3-shaped envelope is stored. Plaintext,
  // non-envelopes, malformed v3 and every other version are refused.
  if (!isDmV3EnvelopeShape(trimmed)) {
    return dmTextNotEncrypted(res);
  }
  const replyToId = normalizeDmReplyToId(req.body?.reply_to_id, req.user.id, Number(recipient_id));
  const timestamp = effectiveIso();
  const info = insertDmMessage(req.user.id, recipient_id, trimmed, timestamp, replyToId);

  const fullMsg = findDmMessageWithUser(info.lastInsertRowid);
  fullMsg.has_attachment = !!fullMsg.attachment_name;
  fullMsg.is_voice_message = Boolean(fullMsg.is_voice_message);

  emitNewDirectMessage(fullMsg);
  res.json(fullMsg);
}

async function sendMessageWithAttachment(req, res) {
  const recipient_id = req.body.recipient_id;
  const cleanup = () => {
    if (req.file) fs.unlink(req.file.path, () => {});
  };

  if (!recipient_id) {
    cleanup();
    return res.status(400).json({ error: 'recipient_id required' });
  }

  if (Number(recipient_id) === req.user.id && !selfMessageAllowed()) {
    cleanup();
    return selfMessageRefused(res);
  }

  const target = findActiveUserById(recipient_id);
  if (!target) {
    cleanup();
    return res.status(404).json({ error: 'User not found' });
  }

  // R4.1: same generic refusal as sendMessage above — placed before
  // the encrypted/legacy attachment split so neither path delivers
  // into a block (and the uploaded file is cleaned up like every
  // earlier refusal here).
  if (isBlocked(req.user.id, Number(recipient_id))) {
    cleanup();
    return res.status(404).json({ error: 'User not found' });
  }

  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const captionForLimit = typeof req.body.content === 'string' ? req.body.content.trim() : '';
  if (captionForLimit.length > dmStream.DM_MAX_CONTENT_CHARS) {
    cleanup();
    return dmContentTooLong(res);
  }

  const wantsEncrypted =
    typeof req.body?.attachment_meta === 'string' &&
    req.body.attachment_meta.length > 0;

  if (wantsEncrypted || e2eeAttachmentsEnforced()) {
    return sendEncryptedAttachment(req, res, recipient_id, cleanup);
  }

  // Legacy plaintext path (DM_E2EE_ATTACHMENTS_ENFORCED=false only).
  const originalName = path.basename(req.file.originalname);
  const ext = path.extname(originalName).toLowerCase();
  const clientMime = req.file.mimetype || '';
  // SECURITY: same reasoning as chat.controller.js's
  // sendMessageWithAttachment — this resolved mime is what later
  // decides, at serve time (getAttachment below), whether the file
  // can ever be shown `inline` in a browser. Neither the client's
  // Content-Type nor the filename extension is trustworthy for that;
  // only detectMimeFromBytes()'s magic-byte sniff of the actual file
  // on disk is.
  const sniffedMime = normalizeSniffedMime(
    await detectMimeFromBytes(req.file.path)
  );

  const voiceMime = resolveVoiceMime(
    sniffedMime,
    clientMime,
    req.body?.is_voice_message
  );

  let mime;

  if (voiceMime) {
    // Voice recording (webm / ogg / mp4 container): see utils/voiceMime.js.
    mime = voiceMime;
  } else if (sniffedMime && isInlineSafeMime(sniffedMime)) {
    mime = sniffedMime;
  } else {
    // See the identical, corrected fallback in chat.controller.js:
    // an extension-derived label must never be trusted if it
    // happens to be an inline-safe-looking mime (e.g. ".jpg" without
    // sniff-verified JPEG bytes) — getAttachment() below trusts
    // isInlineSafeMime(storedMime) directly, so only a verified
    // sniff result (or the narrow voice-message case above) may ever
    // produce an inline-safe value here.
    const extLabel = CHAT_MIME_MAP[ext];
    mime =
      extLabel && !isInlineSafeMime(extLabel)
        ? extLabel
        : 'application/octet-stream';
  }
  const caption = (req.body.content || '').trim();
  const replyToId = normalizeDmReplyToId(req.body?.reply_to_id, req.user.id, Number(recipient_id));
  const isVoiceMessage = isVoiceMessageFlag(req.body?.is_voice_message, mime);
  // Same reasoning as chat.controller.js's sendMessageWithAttachment:
  // reserve layout space for image attachments up front.
  const dims = mime.startsWith('image/') ? readImageDimensions(req.file.path, mime) : null;
  const timestamp = effectiveIso();

  const info = insertDmMessageWithAttachment(
    req.user.id,
    recipient_id,
    caption,
    timestamp,
    req.file.filename,
    originalName,
    req.file.size,
    mime,
    replyToId,
    isVoiceMessage,
    dims?.width ?? null,
    dims?.height ?? null
  );

  const fullMsg = findDmMessageWithUser(info.lastInsertRowid);
  fullMsg.has_attachment = !!fullMsg.attachment_name;
  fullMsg.is_voice_message = Boolean(fullMsg.is_voice_message);

  emitNewDirectMessage(fullMsg);
  res.json(fullMsg);
}

function getAttachmentMediaToken(req, res) {
  const messageId = Number(req.params.messageId);

  if (!Number.isInteger(messageId)) {
    return res.status(400).json({
      error: 'Invalid message id'
    });
  }

  const msg = findDmMessageById(messageId);

  if (!msg || !msg.attachment_path) {
    return res.status(404).json({
      error: 'Attachment not found'
    });
  }

  // Same access check as getAttachment below — only sender or
  // recipient may obtain a token for this attachment.
  if (
    msg.sender_id !== req.user.id &&
    msg.recipient_id !== req.user.id
  ) {
    return res.status(403).json({
      error: 'Access denied'
    });
  }

  const token = signMediaToken(req.user, {
    type: 'dm',
    id: messageId,
  });

  res.json({
    token,
    expiresIn: MEDIA_TOKEN_TTL_SECONDS,
  });
}

function getAttachment(req, res) {
  const messageId = Number(req.params.messageId);

  if (!Number.isInteger(messageId)) {
    return res.status(400).json({
      error: 'Invalid message id'
    });
  }

  const msg = findDmMessageById(messageId);

  if (!msg || !msg.attachment_path) {
    return res.status(404).json({
      error: 'Attachment not found'
    });
  }

  // Only sender or recipient can access the attachment
  if (
    msg.sender_id !== req.user.id &&
    msg.recipient_id !== req.user.id
  ) {
    return res.status(403).json({
      error: 'Access denied'
    });
  }

  const filePath = path.join(
    constants.DM_UPLOAD_DIR,
    msg.attachment_path
  );

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({
      error: 'Attachment not found'
    });
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;

  // SECURITY: see the identical block in chat.controller.js's
  // getAttachment — `inline` is only ever allowed for a mime that's
  // actually on the allowlist (resolved from magic bytes at upload
  // time), regardless of the `?download` query param or whatever
  // mime the client originally claimed.
  const storedMime =
    msg.attachment_mime ||
    'application/octet-stream';

  // Encrypted rows (attachment_meta set) are opaque ciphertext: never
  // inline, never labelled with a mime, whatever the stored columns say.
  // The branch is chosen from the DB row, never from client input.
  const isEncryptedRow = !!msg.attachment_meta;

  const safeToRenderInline =
    !isEncryptedRow && isInlineSafeMime(storedMime);

  const disposition =
    (safeToRenderInline && !req.query.download)
      ? 'inline'
      : 'attachment';

  const contentType =
    safeToRenderInline
      ? storedMime
      : 'application/octet-stream';

  res.setHeader('X-Content-Type-Options', 'nosniff');

  res.setHeader(
    'Content-Type',
    contentType
  );

  res.setHeader(
    'Content-Disposition',
    `${disposition}; filename*=UTF-8''${encodeURIComponent(
      isEncryptedRow ? 'attachment.bin' : msg.attachment_name
    )}`
  );

  // --------------------------------------------------
  // DOWNLOAD
  // --------------------------------------------------

  if (req.query.download) {
    res.setHeader(
      'Content-Length',
      fileSize
    );

    const downloadStream = fs.createReadStream(filePath);
    // See the identical comment in chat.controller.js's getAttachment
    // — without this, a client disconnecting mid-download leaves the
    // server still reading the rest of the file off disk for no one.
    //
    // BUG FIX: guard with res.writableEnded — see the matching fix
    // and comment in chat.controller.js's getAttachment. Without it,
    // a normally-finishing response can have its tail truncated when
    // 'close' fires (e.g. the reverse proxy closing the origin
    // connection right after a normal response) slightly before the
    // pipe has fully flushed, which surfaces client-side as
    // MEDIA_ERR_NETWORK even though status/headers looked fine.
    req.on('close', () => {
      if (res.writableEnded) return;
      if (!downloadStream.destroyed) downloadStream.destroy();
    });
    return downloadStream.pipe(res);
  }

  // --------------------------------------------------
  // VIDEO / AUDIO RANGE SUPPORT
  // --------------------------------------------------

  const range = req.headers.range;

  // Browser did not request a range
  if (!range) {
    res.setHeader(
      'Content-Length',
      fileSize
    );

    res.setHeader(
      'Accept-Ranges',
      'bytes'
    );

    const fullStream = fs.createReadStream(filePath);
    // BUG FIX: same res.writableEnded guard as the download branch
    // above — see that comment.
    req.on('close', () => {
      if (res.writableEnded) return;
      if (!fullStream.destroyed) fullStream.destroy();
    });
    return fullStream.pipe(res);
  }

  // --------------------------------------------------
  // PARSE RANGE
  // --------------------------------------------------

  const match = range.match(
    /bytes=(\d*)-(\d*)/
  );

  if (!match) {
    return res
      .status(416)
      .setHeader(
        'Content-Range',
        `bytes */${fileSize}`
      )
      .end();
  }

  let start = match[1]
    ? Number(match[1])
    : 0;

  let end = match[2]
    ? Number(match[2])
    : fileSize - 1;

  // Suffix range:
  // bytes=-500000
  if (!match[1] && match[2]) {
    const suffixLength =
      Number(match[2]);

    start = Math.max(
      fileSize - suffixLength,
      0
    );

    end = fileSize - 1;
  }

  // --------------------------------------------------
  // VALIDATE RANGE
  // --------------------------------------------------

  if (
    start < 0 ||
    end >= fileSize ||
    start > end
  ) {
    return res
      .status(416)
      .setHeader(
        'Content-Range',
        `bytes */${fileSize}`
      )
      .end();
  }

  const chunkSize =
    end - start + 1;

  // --------------------------------------------------
  // PARTIAL RESPONSE
  // --------------------------------------------------

  res.status(206);

  res.setHeader(
    'Content-Range',
    `bytes ${start}-${end}/${fileSize}`
  );

  res.setHeader(
    'Accept-Ranges',
    'bytes'
  );

  res.setHeader(
    'Content-Length',
    chunkSize
  );

  // --------------------------------------------------
  // STREAM REQUESTED CHUNK
  // --------------------------------------------------

  const stream =
    fs.createReadStream(filePath, {
      start,
      end
    });

  stream.on('error', (err) => {
    console.error(
      'DM attachment stream error:',
      err.message
    );

    if (!res.headersSent) {
      res.status(500).end();
    } else {
      res.destroy();
    }
  });

  // Same reasoning as chat.controller.js's getAttachment — this is
  // the range endpoint video/audio scrubbing hits, and each seek
  // cancels the previous in-flight range request from the browser's
  // side. Destroying the stream when the request closes stops the
  // server from continuing to read an abandoned byte range off disk.
  //
  // BUG FIX: same res.writableEnded guard as the other branches —
  // see the download branch above for the full explanation.
  req.on('close', () => {
    if (res.writableEnded) return;
    if (!stream.destroyed) stream.destroy();
  });

  stream.pipe(res);
}

// Edit a DM's text content.
//
// SECURITY: ownership is decided entirely from req.user.id (set by
// the `authenticate` middleware from the verified session/JWT) and
// the message row looked up by id — never from anything the client
// puts in the request body. There is deliberately no client-supplied
// sender/owner field accepted here at all.
//
// `content` is expected to already be the same opaque, client-side
// encrypted DM envelope (v3 since 12.2; v2 still accepted until 12.3 —
// JSON-stringified { encryption: { version: 3|2, ... } } — see
// public/js/crypto/messages/dm-v2.js) that sendMessage() above stores.
// Legacy v1 envelopes are refused with DM_V1_REJECTED.
// This handler never decrypts it, never generates its own encryption, and
// never accepts/produces plaintext
// — it only ever swaps one encrypted blob for another, exactly like
// sendMessage() already does for new messages. Like sendMessage() it
// checks the envelope's shape and nothing more: a well-formed envelope
// with a bad tag simply fails to decrypt for the reader, the same
// failure mode as a corrupted send.
function editMessage(req, res) {
  const id = parseInt(req.params.messageId, 10);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'Invalid message id' });
  }

  const { content } = req.body || {};
  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'Message cannot be empty' });
  }

  const msg = findDmMessageById(id);
  if (!msg) {
    return res.status(404).json({ error: 'Message not found' });
  }

  // Only the original sender may edit — unlike deleteMessage below,
  // there is no admin override: editing rewrites someone's own words,
  // which is a different thing from moderating/removing content.
  if (msg.sender_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only edit your own messages' });
  }

  // Editing is restricted to plain text messages. The attachment
  // itself has no edit UI/flow anywhere in this architecture, and
  // silently allowing the caption of an attachment message to be
  // "edited" here would let it slip into a state (edited_at set, but
  // no general attachment-edit support elsewhere) nothing else is
  // built to handle.
  if (msg.attachment_path) {
    return res.status(400).json({ error: 'Attachment messages cannot be edited' });
  }

  const trimmed = content.trim();
  if (trimmed.length > dmStream.DM_MAX_CONTENT_CHARS) {
    return dmContentTooLong(res);
  }
  // Unconditional legacy refusals, checked before any shape enforcement.
  if (envelopeVersionOf(trimmed) === 1) {
    return dmV1Rejected(res);
  }
  if (envelopeVersionOf(trimmed) === 2) {
    return dmV2Rejected(res);
  }
  if (!isDmV3EnvelopeShape(trimmed)) {
    return dmTextNotEncrypted(res);
  }
  const editedAt = effectiveIso();

  updateDmMessageContent(id, trimmed, editedAt);

  const fullMsg = findDmMessageWithUser(id);
  fullMsg.has_attachment = !!fullMsg.attachment_name;
  fullMsg.is_voice_message = Boolean(fullMsg.is_voice_message);

  emitDirectMessageEdited(fullMsg);
  res.json(fullMsg);
}

function deleteMessage(req, res) {
  const id = parseInt(req.params.messageId, 10);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'Invalid message id' });
  }

  const msg = findDmMessageById(id);
  if (!msg) {
    return res.status(404).json({ error: 'Message not found' });
  }

  // Only the sender may delete a DM. The site admin has no power over
  // message content. Being the sender already implies being a participant,
  // so no separate participant check is needed.
  const isOwner = msg.sender_id === req.user.id;

  if (!isOwner) {
    return res.status(403).json({ error: 'You can only delete your own messages' });
  }

  if (msg.attachment_path) {
    const filePath = path.join(constants.DM_UPLOAD_DIR, msg.attachment_path);
    // The 200 below means "gone": the ciphertext file is removed BEFORE the
    // response (it was fire-and-forget, so a client that looked right after
    // the response could still find it).
    try {
      fs.unlinkSync(filePath);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error('Failed to delete DM attachment:', err.message);
      }
    }
  }

  deleteDmMessage(id);

  emitDirectMessageDeleted({
    id,
    sender_id: msg.sender_id,
    recipient_id: msg.recipient_id,
  });

  res.json({ success: true, id });
}

function toggleReactionHandler(req, res) {
  const id = parseInt(req.params.messageId, 10);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'Invalid message id' });
  }

  const emoji = (req.body.emoji || '').trim();
  if (!emoji || emoji.length > 32) {
    return res.status(400).json({ error: 'Invalid emoji' });
  }

  const msg = findDmMessageById(id);
  if (!msg) {
    return res.status(404).json({ error: 'Message not found' });
  }

  // Either side of the conversation can react — unlike delete
  // (sender/admin only), reacting doesn't modify someone else's
  // content, so the recipient is allowed too.
  const isParticipant = msg.sender_id === req.user.id || msg.recipient_id === req.user.id;
  if (!isParticipant) {
    return res.status(403).json({ error: 'You do not have access to this conversation' });
  }

  const action = toggleReaction('dm', id, req.user.id, emoji);
  const reactions = getReactionsForMessage('dm', id);

  emitDirectReactionUpdate({
    message_id: id,
    sender_id: msg.sender_id,
    recipient_id: msg.recipient_id,
    reactions,
  });

  res.json({ success: true, action, reactions });
}

module.exports = {
  getUploadLimits: getUploadLimitsHandler,
  getConversations: getConversationsHandler,
  getUnreadCount: getUnreadCountHandler,
  getRecentMessages: getRecentMessagesHandler,
  getMessagesBefore: getMessagesBeforeHandler,
  getMessagesSince: getMessagesSinceHandler,
  sendMessage,
  sendMessageWithAttachment,
  getAttachmentMediaToken,
  getAttachment,
  editMessage,
  deleteMessage,
  toggleReaction: toggleReactionHandler,
};