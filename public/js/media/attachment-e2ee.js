// public/js/media/attachment-e2ee.js
//
// Client side of end-to-end encrypted DM attachments.
//
//  - prepareDmAttachmentUpload(): encrypts a file (and its caption)
//    BEFORE upload and returns the multipart fields the server expects.
//  - decryptAttachmentMetaEnvelope(): turns a message's opaque
//    `attachment_meta` into {name, mime, size, dimensions, voice flag}
//    and registers the per-file key in memory only (never persisted,
//    never logged).
//  - fetchDecryptedAttachment(): authenticated download of the
//    ciphertext, streamed through the chunk decryptor into a Blob.
//
// Key material lives only in the `secrets` Map below, keyed by
// `${scope}:${messageId}`, and is dropped when the message is removed.

import { getToken, logout } from '../core/auth.js';
import { api } from '../core/api.js';
import { resolveServerUrl } from '../core/server.js';
import {
  encryptDmCaption,
  resolveDmAttachmentVersion,
  encryptDmAttachmentMeta,
  decryptDmAttachmentMeta,
} from '../crypto/messages/message-crypto.js';
import { computeImageDimensions } from '../crypto/messages/attachment-crypto.js';
import {
  encryptAttachmentStream,
  decryptAttachmentStream,
  generateAttachmentKeyMaterial,
  buildAttachmentMeta,
  parseAttachmentMeta,
  streamBytesToBase64,
  AttachmentDecryptError,
} from '../crypto/messages/attachment-stream.js';
import {
  readPersistedAttachment,
  persistAttachment,
  forgetPersistedAttachment,
  clearPersistedAttachments,
} from './attachment-cache.js';

const secrets = new Map();
const unreadable = new Set();

// Decrypted blobs (not object URLs — each consumer creates and owns its
// own URL) so re-rendering a message does not re-download and
// re-decrypt it. Byte-capped; evicting a Blob needs no revoke.
const DECRYPTED_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const decryptedCache = new Map();
let decryptedCacheBytes = 0;

const inflight = new Map();

function secretKey(scope, id) {
  return `${scope}:${id}`;
}

export function registerAttachmentSecret(scope, id, parsedMeta) {
  secrets.set(secretKey(scope, id), parsedMeta);
}

export function getAttachmentSecret(scope, id) {
  return secrets.get(secretKey(scope, id)) || null;
}

export function markAttachmentUnreadable(scope, id) {
  unreadable.add(secretKey(scope, id));
}

export function isAttachmentUnreadable(scope, id) {
  return unreadable.has(secretKey(scope, id));
}

export function forgetAttachmentSecret(scope, id) {
  const key = secretKey(scope, id);
  secrets.delete(key);
  unreadable.delete(key);
  inflight.delete(key);
  const cached = decryptedCache.get(key);
  if (cached) {
    decryptedCacheBytes -= cached.size;
    decryptedCache.delete(key);
  }
  // The message is gone: its decrypted bytes must not outlive it on
  // disk either (fire-and-forget; persist never throws).
  forgetPersistedAttachment(scope, id);
}

export function clearAllAttachmentSecrets() {
  secrets.clear();
  unreadable.clear();
  inflight.clear();
  decryptedCache.clear();
  decryptedCacheBytes = 0;
  // Session boundary: the persistent attachment cache holds decrypted
  // content of this identity and is wiped with everything else.
  clearPersistedAttachments();
}

/**
 * Remembers the bytes of an attachment this device just SENT (or
 * otherwise obtained verbatim, e.g. a staged long-text file), keyed by
 * the message id the server assigned. Warms BOTH tiers: the in-memory
 * cache for the echo render that follows immediately, and the
 * persistent store for every later reopen — so neither ever has to
 * re-download the file from the server.
 */
export function rememberAttachmentBlob(scope, id, blob) {
  if (!id || !blob || typeof blob.size !== 'number' || blob.size <= 0) {
    return;
  }
  cacheDecrypted(secretKey(scope, id), blob);
  persistAttachment(scope, id, blob);
}

function cacheDecrypted(key, blob) {
  if (blob.size > DECRYPTED_CACHE_MAX_BYTES) return;
  const existing = decryptedCache.get(key);
  if (existing) decryptedCacheBytes -= existing.size;
  decryptedCache.delete(key);
  decryptedCache.set(key, blob);
  decryptedCacheBytes += blob.size;
  while (decryptedCacheBytes > DECRYPTED_CACHE_MAX_BYTES && decryptedCache.size > 1) {
    const oldestKey = decryptedCache.keys().next().value;
    decryptedCacheBytes -= decryptedCache.get(oldestKey).size;
    decryptedCache.delete(oldestKey);
  }
}

/* =========================================================
 * Decrypt the metadata envelope of a received/sent message
 * ========================================================= */

/**
 * @param {string} envelopeString
 * @param {number} peerId
 * @param {{replyToId?: number, rowId?: number}} [ctx] the STORED row's values.
 *   The v3 AAD binds replyToId and the replay check needs the row id.
 * @returns the parsed metadata (with key material) or null when the
 * envelope is missing, tampered, malformed, or not v3. Never throws.
 */
export async function decryptAttachmentMetaEnvelope(envelopeString, peerId, ctx = {}) {
  try {
    if (typeof envelopeString !== 'string' || !envelopeString) return null;
    const payload = JSON.parse(envelopeString);
    // A meta opens only under the v3 attachment label ('dm-att-v3'). Any
    // other version (v2 and v1 included) is not attempted: it becomes the
    // "Attachment unavailable" placeholder and can never be read as a
    // message.
    if (!payload || !payload.encryption || Number(payload.encryption.version) !== 3) {
      return null;
    }
    const plaintext = await decryptDmAttachmentMeta(payload, peerId, ctx);
    if (typeof plaintext !== 'string') return null;
    return parseAttachmentMeta(plaintext);
  } catch {
    return null;
  }
}

// Safe stand-in fields for a message whose attachment cannot be read.
export const UNREADABLE_ATTACHMENT_NAME = 'Attachment unavailable';

/**
 * Normalize the binding argument. Roadmap 12.1 callers passed the caption's
 * v3 msgId as a bare string; 12.2 also needs to know the caption's ENVELOPE
 * VERSION (or that there is no caption at all) so mixed pairs cannot open.
 * A string keeps the old meaning: v3 caption with that msgId.
 */
function normalizeAttachmentBinding(binding) {
  if (typeof binding === 'string') {
    return { captionVersion: 3, expectedMsgIdHex: binding };
  }
  if (!binding || typeof binding !== 'object') {
    return { captionVersion: null, expectedMsgIdHex: null };
  }
  const captionVersion = binding.captionVersion === 3 ? 3 : null;
  const expectedMsgIdHex = captionVersion === 3 && typeof binding.expectedMsgIdHex === 'string'
    ? binding.expectedMsgIdHex
    : null;
  return { captionVersion, expectedMsgIdHex };
}

/**
 * Returns a copy of `msg` with the real attachment fields filled in from
 * the decrypted envelope (and the key registered), or with safe
 * placeholder fields when it cannot be decrypted. Messages without an
 * envelope (legacy plaintext attachments, text messages) are returned
 * unchanged.
 *
 * `binding` is `{ captionVersion: 3|null, expectedMsgIdHex }` from the
 * authenticated caption this row opened (see decryptDmMessage). Omitting it
 * means "no caption": v3 metadata then becomes "Attachment unavailable".
 */
export async function applyAttachmentMeta(msg, peerId, scope = 'dm', binding = null) {
  if (!msg || typeof msg.attachment_meta !== 'string' || !msg.attachment_meta) return msg;

  const { captionVersion, expectedMsgIdHex } = normalizeAttachmentBinding(binding);
  const meta = await decryptAttachmentMetaEnvelope(msg.attachment_meta, peerId, {
    replyToId: msg.reply_to_id == null ? 0 : Number(msg.reply_to_id),
    rowId: msg.id,
    captionVersion,
    expectedMsgIdHex,
  });

  if (!meta) {
    markAttachmentUnreadable(scope, msg.id);
    return {
      ...msg,
      attachment_name: UNREADABLE_ATTACHMENT_NAME,
      attachment_mime: 'application/octet-stream',
      attachment_width: null,
      attachment_height: null,
      is_voice_message: false,
      attachment_unreadable: true,
    };
  }

  registerAttachmentSecret(scope, msg.id, meta);

  return {
    ...msg,
    attachment_name: meta.name,
    attachment_mime: meta.mime,
    attachment_size: meta.size || msg.attachment_size,
    attachment_width: meta.width,
    attachment_height: meta.height,
    is_voice_message: meta.isVoice,
    attachment_e2ee: true,
  };
}

// Reply previews only need the human-readable bits, never the key.
export async function applyReplyAttachmentMeta(replyTo, peerId, binding = null) {
  if (!replyTo || typeof replyTo.attachment_meta !== 'string' || !replyTo.attachment_meta) return replyTo;

  const { captionVersion, expectedMsgIdHex } = normalizeAttachmentBinding(binding);
  const meta = await decryptAttachmentMetaEnvelope(replyTo.attachment_meta, peerId, {
    // The QUOTED row's own reply_to_id, which the server adds via
    // attachDmReplyToIds for exactly this reason.
    replyToId: replyTo.reply_to_id == null ? 0 : Number(replyTo.reply_to_id),
    rowId: replyTo.id,
    captionVersion,
    expectedMsgIdHex,
  });
  const { attachment_meta: _omit, ...rest } = replyTo;

  if (!meta) {
    return { ...rest, attachment_name: UNREADABLE_ATTACHMENT_NAME, attachment_mime: 'application/octet-stream', is_voice_message: false };
  }

  return { ...rest, attachment_name: meta.name, attachment_mime: meta.mime, is_voice_message: meta.isVoice };
}

/* =========================================================
 * Authenticated download + decrypt
 * ========================================================= */

function attachmentUrl(scope, id, download = false) {
  const base = scope === 'dm'
    ? `/api/dm/attachments/${encodeURIComponent(id)}`
    : `/api/chat/attachments/${encodeURIComponent(id)}`;
  return resolveServerUrl(download ? `${base}?download=1` : base);
}

/**
 * Downloads the ciphertext with the normal session Authorization header
 * (no token in the URL) and decrypts it. Resolves to a Blob of the real
 * mime type; rejects with AttachmentDecryptError for any tampering.
 */
export async function fetchDecryptedAttachment(scope, id, { signal } = {}) {
  const key = secretKey(scope, id);
  const secret = secrets.get(key);
  if (!secret) throw new AttachmentDecryptError('No key for attachment');

  const cached = decryptedCache.get(key);
  if (cached) {
    decryptedCache.delete(key);
    decryptedCache.set(key, cached);
    return cached;
  }

  // The device-level persistent cache: bytes this device already
  // downloaded, verified and decrypted for this exact message survive
  // a page reload here, so a reopened chat (or the sender's own echo
  // after a reload) never re-downloads them. The hit warms the
  // in-memory cache above so the rest of this session keeps serving
  // it without touching IndexedDB.
  const persisted = await readPersistedAttachment(scope, id);
  if (persisted) {
    cacheDecrypted(key, persisted);
    return persisted;
  }

  if (inflight.has(key) && !signal) return inflight.get(key);

  const work = (async () => {
    const token = getToken();
    if (!token) throw new Error('Authentication required');

    const response = await fetch(attachmentUrl(scope, id, true), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });

    if (!response.ok) {
      if (response.status === 401 && typeof logout === 'function') {
        try { logout(); } catch { /* ignore */ }
        throw new Error('Session expired');
      }
      throw new Error(`Attachment download failed (${response.status})`);
    }

    const source = response.body && typeof response.body.getReader === 'function'
      ? response.body
      : new Uint8Array(await response.arrayBuffer());

    const blob = await decryptAttachmentStream(source, secret.rawKey, secret.baseIv, secret.mime);
    cacheDecrypted(key, blob);
    // Disk tier: fire-and-forget — the response above must not wait on
    // IndexedDB, and a failed write only costs a future download.
    persistAttachment(scope, id, blob);
    return blob;
  })();

  if (!signal) {
    inflight.set(key, work);
    work.then(() => inflight.delete(key), () => inflight.delete(key));
  }

  return work;
}

/* =========================================================
 * Upload size limit (pre-check, before anything is read/encrypted)
 * ========================================================= */

// Used only if the server cannot be asked; the server still enforces its
// own limit and stays the authority.
export const DEFAULT_DM_UPLOAD_MAX_MB = 50;

export class AttachmentTooLargeError extends Error {
  constructor(maxMb) {
    super(`File is larger than ${maxMb} MB`);
    this.name = 'AttachmentTooLargeError';
    this.maxMb = maxMb;
  }
}

let uploadLimitPromise = null;

export function resetUploadLimitCache() {
  uploadLimitPromise = null;
}

async function getUploadLimitMb() {
  if (!uploadLimitPromise) {
    uploadLimitPromise = (async () => {
      try {
        const data = await api('/api/dm/limits');
        const n = Number(data && data.upload_max_mb);
        return Number.isFinite(n) && n > 0 ? n : DEFAULT_DM_UPLOAD_MAX_MB;
      } catch {
        // Do not cache a failure: ask again next time.
        uploadLimitPromise = null;
        return DEFAULT_DM_UPLOAD_MAX_MB;
      }
    })();
  }
  return uploadLimitPromise;
}

/* =========================================================
 * Upload preparation (used by the composer's prepareUpload hook)
 * ========================================================= */

const MIN_IMAGE_BYTES_FOR_DIMENSIONS = 1;
const DIMENSIONS_TIMEOUT_MS = 5000;

/**
 * Encrypts `file` and `caption` for `recipientId`.
 * Returns { file, fields } where `file` is the ciphertext File to
 * upload and `fields` are extra multipart fields. The plaintext name,
 * mime, size, dimensions and voice flag only ever appear inside the
 * encrypted `attachment_meta` envelope.
 */
export async function prepareDmAttachmentUpload({ file, caption, isVoice, senderId, recipientId, replyToId = 0 }) {
  if (!file || typeof file.size !== 'number') throw new Error('No file to encrypt');

  // Size gate FIRST: file.size is metadata only, so nothing is read,
  // sliced or encrypted for an oversized file (no memory spike). Every
  // way of attaching (file input, drag/drop, paste, voice recording)
  // ends up here via the composer's prepareUpload hook.
  const maxMb = await getUploadLimitMb();
  if (file.size > maxMb * 1024 * 1024) {
    throw new AttachmentTooLargeError(maxMb);
  }

  // STEP 2A D5: the peer-key gate, BEFORE anything reads, decodes or encrypts
  // the file. A refusal (changed key) therefore costs nothing: no bytes read,
  // nothing uploaded, no file written. There is no version choice: v3 only.
  const { version } = await resolveDmAttachmentVersion(recipientId);

  let width = null;
  let height = null;

  if (typeof file.type === 'string' && file.type.startsWith('image/') && file.size >= MIN_IMAGE_BYTES_FOR_DIMENSIONS) {
    // Dimensions are a layout hint only: never let a stuck decode
    // (or an environment without image decoding) block the upload.
    let timer;
    try {
      const dims = await Promise.race([
        computeImageDimensions(file),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), DIMENSIONS_TIMEOUT_MS);
        }),
      ]);
      width = dims?.width ?? null;
      height = dims?.height ?? null;
    } catch {
      // layout hint only
    } finally {
      clearTimeout(timer);
    }
  }

  const material = generateAttachmentKeyMaterial();
  const { blob } = await encryptAttachmentStream(file, material);

  const metaPlain = buildAttachmentMeta({
    rawKey: material.rawKey,
    baseIv: material.baseIv,
    name: file.name,
    mime: file.type,
    size: file.size,
    isVoice,
    width,
    height,
  });

  // Meta envelope: v3 under 'dm-att-v3'. It mints the fresh 16-byte msgId
  // this attachment message owns, at revision 0 (12.2).
  if (version !== 3) {
    throw new Error('attachment meta version must be 3');
  }
  const metaEnvelope = await encryptDmAttachmentMeta(metaPlain, senderId, recipientId, replyToId, {
    revision: 0,
  });
  if (metaEnvelope.version !== 3) {
    throw new Error('attachment meta version must be 3');
  }

  // The caption is mandatory for v3 metadata, even when there is no visible
  // text: an empty-plaintext v3 envelope carries the SAME msgId and revision 0
  // so the receiver can bind meta and caption. A caption without text is
  // never omitted from the wire.
  const captionEnvelope = await encryptDmCaption(caption || '', senderId, recipientId, replyToId, {
    msgIdHex: metaEnvelope.msgIdHex,
    revision: 0,
  });
  if (captionEnvelope.version !== 3) {
    throw new Error('attachment caption version must be 3');
  }

  const fields = {
    attachment_meta: metaEnvelope.content,
    attachment_iv: streamBytesToBase64(material.baseIv),
    content: captionEnvelope.content,
  };

  return {
    // Opaque name and type: nothing about the original file is sent in
    // the multipart headers either.
    file: new File([blob], 'attachment.bin', { type: 'application/octet-stream' }),
    fields,
  };
}
