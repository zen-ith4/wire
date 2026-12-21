// public/js/chat/group-attachments.js
//
// STEP 3C: group attachments, client side.
//
// This is the ONLY client module that may call encryptAttachmentForGroup /
// decryptAttachmentForGroup (tests/groups/group-signing-messages.test.mjs
// C3-12 enforces that).
//
// What it does:
//   - builds and parses the ENCRYPTED message plaintext that carries the
//     file metadata (the server never sees the name/mime/dimensions);
//   - sanitises the file name the way the receiver rules require;
//   - sniffs the DECRYPTED bytes before anything is rendered inline;
//   - encrypts a file and signs it into the message envelope (the signed
//     att_iv / att_ct_hash / att_len are the receiver's authority);
//   - downloads and decrypts a received file with the VERIFIED binding.
//
// The sending UI is behind GROUP_ATTACHMENTS_UI_ENABLED (off by default; the
// operator enables it in .env, and GET /api/me carries the value).
// Receiving is always on.

import { t } from '../core/i18n.js';
import { getToken } from '../core/auth.js';
import { api } from '../core/api.js';
import { resolveServerUrl } from '../core/server.js';
import { escapeHtml } from '../core/utils.js';
import {
    encryptAttachmentForGroup,
    decryptAttachmentForGroup,
    computeImageDimensions,
} from '../crypto/messages/attachment-crypto.js';
import { encryptOutgoingGroupMessage, decryptIncomingGroupMessageDetailed, UnverifiedMessageError } from '../crypto/messages/group-message-crypto.js';
import { ICONS } from '../icons.js';
import { textCardHtml } from './message-body.js';
import { detectLanguage, highlightSource } from '../media/syntax-highlight.js';
// The pure text-classification/decoding helpers (NOT text-preview.js
// itself, which drags in the attachment E2EE fetch chain): the same
// text-ish mime/extension gate and U+FFFD sniff the DM attachment
// previews use, so group text files get the same treatment.
import {
    isTextPreviewable,
    readTextPreview,
    TEXT_PREVIEW_MAX_BYTES,
} from '../media/text-kinds.js';
// Persistent on-device cache of DECRYPTED group attachment bytes: a
// file this device already downloaded and verified under a message id
// is never re-downloaded from the server (see media/attachment-cache.js).
import {
    readPersistedAttachment,
    persistAttachment,
    forgetPersistedAttachment,
} from '../media/attachment-cache.js';

/* =========================================================
 * Limits (see docs/archive/GROUP_ATTACHMENTS_E2EE.md, section "3C")
 * ========================================================= */

export const MAX_GROUP_ATTACHMENT_CAPTION = 60000;
export const MAX_GROUP_ATTACHMENT_NAME = 255;
export const MAX_GROUP_ATTACHMENT_MIME = 127;
export const MAX_GROUP_ATTACHMENT_DIMENSION = 20000;

/**
 * The client's fallback upload cap, in MB.
 *
 * STEP 3D item 3: the SERVER's cap is `GROUP_UPLOAD_MAX_MB`
 * (config/constants.js), an environment value. The client cannot read it
 * today: the DM path learns the DM cap from `GET /api/dm/limits`
 * (public/js/media/attachment-e2ee.js:292) and there is NO group
 * equivalent - adding one would need `routes/groups.routes.js`, which this
 * step may not touch. Until that endpoint exists this constant is the
 * client's best knowledge, and the server stays the authority: it rejects
 * anything over its own cap (the client would then get a 400).
 */
export const DEFAULT_GROUP_ATTACHMENT_UPLOAD_MAX_MB = 50;

/**
 * The compiled-in HARD CEILING on the cap the server reports, in MB.
 *
 * A hostile (or compromised) server must not be able to raise the client's
 * own memory bound: the value the server reports is only ever used when it
 * is SMALLER than this ceiling. The server stays the authority for the
 * files it accepts, but the client never trusts a server value above its own
 * ceiling.
 */
export const MAX_GROUP_ATTACHMENT_HARD_MAX_MB = DEFAULT_GROUP_ATTACHMENT_UPLOAD_MAX_MB;

/**
 * The largest file the client will ever DOWNLOAD, in bytes: the compiled-in
 * cap times 1 MB. A signed `att_len` above this is refused BEFORE a request
 * is sent (STEP 3E item 0): the download is bounded by the SIGNED size, not
 * by what the server chooses to send.
 */
export const MAX_GROUP_ATTACHMENT_PLAINTEXT_BYTES = MAX_GROUP_ATTACHMENT_HARD_MAX_MB * 1024 * 1024;

/* =========================================================
 * The server's upload cap (STEP 3E item 1)
 *
 * The DM path learns it from `GET /api/dm/limits`
 * (public/js/media/attachment-e2ee.js:288-303); the group path now uses
 * `GET /api/groups/limits` (routes/groups.routes.js). The value is fetched
 * ONCE per session and memoised, exactly like DM.
 *
 * The server value is only ever used when it is SMALLER than the compiled-in
 * hard ceiling: a hostile server must not be able to raise the client's own
 * memory bound. If the request fails, the named default is used and the
 * server stays the authority (it rejects the upload anyway).
 * ========================================================= */

let uploadLimitPromise = null;

/** Forgets the memoised cap (a new session, or a test). */
export function resetGroupUploadLimitCache() {
    uploadLimitPromise = null;
}

/**
 * The cap the server reports, in MB - never above the hard ceiling.
 * @returns {Promise<number>}
 */
export async function getGroupUploadLimitMb() {
    if (!uploadLimitPromise) {
        uploadLimitPromise = (async () => {
            try {
                const data = await api('/api/groups/limits');
                const n = Number(data && data.upload_max_mb);
                if (!Number.isFinite(n) || n <= 0) return DEFAULT_GROUP_ATTACHMENT_UPLOAD_MAX_MB;
                // The hard ceiling: a server value above it is ignored.
                return Math.min(n, MAX_GROUP_ATTACHMENT_HARD_MAX_MB);
            } catch {
                // Do not cache a failure: ask again next time.
                uploadLimitPromise = null;
                return DEFAULT_GROUP_ATTACHMENT_UPLOAD_MAX_MB;
            }
        })();
    }
    return uploadLimitPromise;
}

/**
 * The largest file the client will download, in bytes: the cap the client
 * believes (never above the hard ceiling) times 1 MB.
 * @returns {Promise<number>}
 */
export async function groupAttachmentDownloadMaxBytes() {
    const capMb = await getGroupUploadLimitMb();
    return Math.min(MAX_GROUP_ATTACHMENT_PLAINTEXT_BYTES, Math.max(1, capMb) * 1024 * 1024);
}

/** The four types that may ever be rendered inline - and only after the
 *  DECRYPTED bytes were sniffed to match. SVG is never in this list. */
export const INLINE_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** The wording of the per-row placeholder of a file that must not be rendered
 *  (the same wording the DM path uses). */
export function groupAttachmentUnavailableName() {
    return t('chat.group.attachment_unavailable');
}

/** The audio/* mime types a voice recording may legitimately use - the base
 *  forms of the recorder's MIME_CANDIDATES (public/js/media/voice-recorder.js:
 *  'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus',
 *  'audio/ogg', 'audio/mp4') taken after stripping parameters. Ported from
 *  utils/voiceMime.js's VOICE_CONTAINER_MAP, whose comment explains that the
 *  client claim is safe only because the map relabels between types that are
 *  BOTH already inline-safe. A voice flag is honoured ONLY for one of these. */
export const GROUP_VOICE_MIMES = ['audio/webm', 'audio/ogg', 'audio/mp4'];

/**
 * Whether a mime is an allowlisted audio type a voice recording may use.
 * Base form only (parameters such as ';codecs=opus' are stripped), lowercased -
 * the same normalisation utils/voiceMime.js applies via utils/mediaKind.js's
 * baseMime().
 */
export function isGroupVoiceMime(mime) {
    const base = String(mime || '').split(';')[0].trim().toLowerCase();
    return GROUP_VOICE_MIMES.includes(base);
}

/**
 * Whether a group attachment row is a VOICE message. The sender flagged it
 * (`file.voice === true` inside the ENCRYPTED plaintext meta) AND the mime is
 * an allowlisted audio type; anything else (a flag on an image/PDF/video, a
 * non-audio mime, a falsy flag) means "render as a normal attachment".
 * Mirrors the DM rule (controllers/dm.controller.js's isVoiceMessageFlag and
 * utils/voiceMime.js, ported client-side) - a malicious group member can only
 * ever make a file RENDER as an audio note if they also chose an allowlisted
 * audio mime, and the flag still travels inside signed plaintext, so it cannot
 * be planted by the server.
 */
export function isGroupVoiceAttachment({ voice, mime } = {}) {
    if (voice !== true) return false;
    return isGroupVoiceMime(mime);
}

/* =========================================================
 * The envelope limit (STEP 3D item 0)
 *
 * The server refuses a `content` longer than 90,000 characters
 * (controllers/groups.controller.js). The client must refuse BEFORE the
 * upload, because a refusal after the upload burns the file's counter and
 * the message's counter and leaves an orphan file on disk.
 *
 * The caption cap alone is NOT enough: the plaintext is JSON (a newline
 * costs 2 characters, a NUL costs 6), then UTF-8 (an accent costs 2
 * bytes, an emoji 4) and then base64 (4 characters per 3 bytes). So
 * 60,000 characters of caption can be 160,000 - 480,000 envelope
 * characters. The client therefore measures the ENVELOPE, not the caption.
 * ========================================================= */

/** The server's hard limit on the `content` field. */
export const SERVER_MAX_CONTENT_CHARS = 90000;

/** The margin the client keeps: the client refuses before the server would. */
export const GROUP_ATTACHMENT_ENVELOPE_MARGIN = 2000;

/** The named limit the client enforces on the FINAL signed envelope. */
export const MAX_GROUP_ATTACHMENT_ENVELOPE_CHARS = SERVER_MAX_CONTENT_CHARS - GROUP_ATTACHMENT_ENVELOPE_MARGIN;

/** The AES-GCM tag length (the ciphertext is the plaintext plus these bytes). */
const GCM_TAG_BYTES = 16;

/**
 * The shape of the signed envelope (crypto/groups/message-crypto.js). Only
 * `ciphertext` grows with the caption (it is the base64 of the encrypted
 * plaintext); every other field has a fixed width. The values below are the
 * WIDEST possible ones, so the estimate is an upper bound.
 *
 * A test compares this estimate against a REAL envelope, so a change in the
 * envelope shape cannot pass unnoticed.
 */
const ENVELOPE_SHAPE = {
    v: 2,
    alg: 'AES-GCM',
    senderKeyId: 'f'.repeat(64),
    counter: Number.MAX_SAFE_INTEGER,
    iv: 'A'.repeat(16),
    ciphertext: '',
    reply_to_id: Number.MAX_SAFE_INTEGER,
    sig: 'A'.repeat(88),
    att_iv: 'A'.repeat(16),
    att_ct_hash: 'A'.repeat(44),
    att_len: '99999999999999999999',
};

/** The fixed part of the envelope: its length with an empty ciphertext,
 *  minus the two quote characters the empty string occupies. */
const ENVELOPE_FIXED_CHARS = JSON.stringify(ENVELOPE_SHAPE).length - 2;

/** The JSON-escaped form of a string, without the surrounding quotes: a
 *  newline is 2 characters, a NUL is 6, an accent stays 1. */
function jsonEscapedLength(text) {
    const s = String(text == null ? '' : text);
    if (s.length === 0) return '';
    const quoted = JSON.stringify(s);
    return quoted.length - 2;
}

/** The UTF-8 byte length of a string. */
export function utf8ByteLength(text) {
    return new TextEncoder().encode(String(text == null ? '' : text)).length;
}

/**
 * An upper bound of the signed envelope's length for a given plaintext.
 */
export function estimateEnvelopeChars(plaintext) {
    const bytes = utf8ByteLength(plaintext);
    const ciphertextChars = 4 * Math.ceil((bytes + GCM_TAG_BYTES) / 3);
    return ENVELOPE_FIXED_CHARS + ciphertextChars;
}

/**
 * An upper bound of the signed envelope's length for a given caption, computed
 * WITHOUT building the plaintext and without touching the file bytes: the
 * caption's JSON-escaped, UTF-8 encoded length on top of the fixed part of
 * the meta object.
 *
 * @param {string} caption
 * @param {number} fixedMetaBytes the UTF-8 length of the meta object with an
 *   EMPTY caption (the name, mime and the largest possible dimensions)
 */
export function estimateEnvelopeCharsForCaption(caption, fixedMetaBytes) {
    // The escaped caption is what ends up in the plaintext; its UTF-8 byte
    // length is what the base64 runs over.
    const escapedBytes = utf8ByteLength(JSON.stringify(String(caption == null ? '' : caption)).slice(1, -1));
    const worstPlaintextBytes = fixedMetaBytes + escapedBytes;
    const ciphertextChars = 4 * Math.ceil((worstPlaintextBytes + GCM_TAG_BYTES) / 3);
    return ENVELOPE_FIXED_CHARS + ciphertextChars;
}

/**
 * The largest caption (in PLAIN ASCII characters) that still fits into the
 * envelope limit. Non-ASCII characters and control characters cost more, so
 * this is the upper bound, not a promise.
 */
export function maxCaptionCharsForLimit(fixedMetaBytes) {
    const room = Math.floor(((MAX_GROUP_ATTACHMENT_ENVELOPE_CHARS - ENVELOPE_FIXED_CHARS) * 3) / 4) - GCM_TAG_BYTES;
    return Math.max(0, room - fixedMetaBytes);
}

/** Thrown when the caption would produce an envelope the server would refuse. */
export class GroupAttachmentEnvelopeTooLargeError extends Error {
    constructor(measured, limit, maxCaptionChars) {
        super(
            t('chat.group.envelope_too_long', {
                measured,
                limit,
                max: maxCaptionChars,
            })
        );
        this.name = 'GroupAttachmentEnvelopeTooLargeError';
        this.measured = measured;
        this.limit = limit;
        this.maxCaptionChars = maxCaptionChars;
    }
}

/** The fixed part of the meta object, in UTF-8 bytes: the name, the mime and
 *  the LARGEST possible dimensions (the real ones are only known after the
 *  image was read, and the bound must stay an upper bound). */
function metaFixedBytesForBound(name, mime) {
    const probe = buildGroupAttachmentPlaintext({
        text: '',
        file: {
            name: String(name || 'file'),
            mime: String(mime || 'application/octet-stream'),
            w: MAX_GROUP_ATTACHMENT_DIMENSION,
            h: MAX_GROUP_ATTACHMENT_DIMENSION,
        },
    });
    return utf8ByteLength(probe);
}

/**
 * Refuses a caption whose WORST-CASE envelope would be over the limit.
 * Called before anything is encrypted, so no counter is reserved.
 *
 * @param {string} caption
 * @param {number} fixedMetaBytes
 * @returns {number} the upper bound it measured
 */
export function assertCaptionFitsEnvelope(caption, fixedMetaBytes) {
    const bound = estimateEnvelopeCharsForCaption(caption, fixedMetaBytes);
    if (bound > MAX_GROUP_ATTACHMENT_ENVELOPE_CHARS) {
        throw new GroupAttachmentEnvelopeTooLargeError(
            bound,
            MAX_GROUP_ATTACHMENT_ENVELOPE_CHARS,
            maxCaptionCharsForLimit(fixedMetaBytes)
        );
    }
    return bound;
}

/**
 * The final guard: the MEASURED signed envelope. The bound above is
 * deliberately pessimistic, so this only fires if the envelope shape changed
 * under us.
 *
 * @param {string} envelope
 * @param {number} [fixedMetaBytes]
 */
export function assertEnvelopeWithinLimit(envelope, fixedMetaBytes = 0) {
    if (typeof envelope === 'string' && envelope.length > MAX_GROUP_ATTACHMENT_ENVELOPE_CHARS) {
        throw new GroupAttachmentEnvelopeTooLargeError(
            envelope.length,
            MAX_GROUP_ATTACHMENT_ENVELOPE_CHARS,
            maxCaptionCharsForLimit(fixedMetaBytes)
        );
    }
    return envelope;
}

/* =========================================================
 * The encrypted plaintext format
 * ========================================================= */

const META_VERSION = 1;

/**
 * The STRICT allowlist of the `file` object's keys of the group plaintext
 * meta. An unknown key is a MALFORMED meta object (null) - never something to
 * ignore (docs/archive/GROUP_ATTACHMENTS_E2EE.md, section 3C, "Receiver
 * sanitising rules").
 *
 * `voice` was added for group VOICE MESSAGES: the flag rides inside the
 * ENCRYPTED plaintext meta (`file.voice === true`) and never in the signed
 * envelope, so the server never learns it. The group protocol meta version
 * STAYS `1` (the design doc keeps the group protocol version unreleased /
 * changed-in-place; no v3 was ever introduced). The addition is optional and
 * additive - a file without a voice keeps the exact same plaintext as before -
 * but the whitelist stays STRICT, so a receiver from BEFORE this addition does
 * not know the key and rejects a meta carrying it (see the old-receiver test in
 * tests/groups/group-attachment-ui.test.mjs).
 */
export const GROUP_ATTACHMENT_FILE_META_KEYS = ['name', 'mime', 'w', 'h', 'voice'];

/**
 * Builds the plaintext of a group message that carries a file.
 * @param {{text?: string, file?: {name: string, mime: string, w?: number|null, h?: number|null, voice?: boolean}}} f
 * @returns {string} JSON
 */
export function buildGroupAttachmentPlaintext({ text = '', file } = {}) {
    const caption = String(text || '').slice(0, MAX_GROUP_ATTACHMENT_CAPTION);
    const meta = { v: META_VERSION, text: caption };
    if (file) {
        meta.file = {
            name: String(file.name || 'file').slice(0, MAX_GROUP_ATTACHMENT_NAME),
            mime: String(file.mime || 'application/octet-stream').slice(0, MAX_GROUP_ATTACHMENT_MIME),
        };
        if (Number.isInteger(file.w) && file.w > 0 && file.w <= MAX_GROUP_ATTACHMENT_DIMENSION) meta.file.w = file.w;
        if (Number.isInteger(file.h) && file.h > 0 && file.h <= MAX_GROUP_ATTACHMENT_DIMENSION) meta.file.h = file.h;
        // Group voice: the flag is carried ONLY here, inside the encrypted
        // plaintext. Only the boolean true is ever emitted; a falsy/absent flag
        // leaves the key out entirely (byte-identical plaintext for every
        // non-voice file, as before).
        if (file.voice === true) meta.file.voice = true;
    }
    return JSON.stringify(meta);
}

/**
 * Parses the plaintext of a group message. STRICT: an unknown version, an
 * unknown key or a bad field is a malformed meta object (null), not something
 * to ignore. `allowedFileKeys` defaults to the current strict allowlist
 * (GROUP_ATTACHMENT_FILE_META_KEYS); a caller building a parser from an OLDER
 * allowlist (the pre-voice receiver) can pass it to reproduce that receiver's
 * behaviour - it then rejects a meta carrying `voice` as an unknown key.
 * @param {string} plaintext
 * @param {{allowedFileKeys?: string[]}} [opts]
 * @returns {{text: string, file: {name: string, mime: string, w?: number, h?: number, voice?: boolean}|null}|null}
 */
export function parseGroupAttachmentPlaintext(plaintext, opts = {}) {
    const allowedFileKeys = opts && Array.isArray(opts.allowedFileKeys) && opts.allowedFileKeys.length
        ? opts.allowedFileKeys
        : GROUP_ATTACHMENT_FILE_META_KEYS;
    if (typeof plaintext !== 'string' || !plaintext) return null;
    let obj;
    try {
        obj = JSON.parse(plaintext);
    } catch {
        return null;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (obj.v !== META_VERSION) return null;
    for (const key of Object.keys(obj)) {
        if (key !== 'v' && key !== 'text' && key !== 'file') return null;
    }
    if (typeof obj.text !== 'string') return null;

    if (obj.file === undefined || obj.file === null) {
        return { text: obj.text, file: null };
    }
    const f = obj.file;
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    for (const key of Object.keys(f)) {
        if (!allowedFileKeys.includes(key)) return null;
    }
    if (typeof f.name !== 'string' || !f.name || f.name.length > MAX_GROUP_ATTACHMENT_NAME) return null;
    if (typeof f.mime !== 'string' || !f.mime || f.mime.length > MAX_GROUP_ATTACHMENT_MIME) return null;
    const out = { name: f.name, mime: f.mime.toLowerCase() };
    // The voice flag: only the boolean true is meaningful; any other value is a
    // malformed meta object (strict), and the flag is only ever emitted as true.
    if (Object.prototype.hasOwnProperty.call(f, 'voice')) {
        if (f.voice !== true) return null;
        out.voice = true;
    }
    for (const dim of ['w', 'h']) {
        if (f[dim] === undefined) continue;
        if (!Number.isInteger(f[dim]) || f[dim] <= 0 || f[dim] > MAX_GROUP_ATTACHMENT_DIMENSION) return null;
        out[dim] = f[dim];
    }
    return { text: obj.text, file: out };
}

/* =========================================================
 * Receiver sanitising rules
 * ========================================================= */

/** The maximum length of the DISPLAYED name. The signed meta keeps up to
 *  MAX_GROUP_ATTACHMENT_NAME (255) characters - this is what the receiver
 *  shows and what the download is named. */
export const MAX_GROUP_ATTACHMENT_DISPLAY_NAME = 120;

/**
 * The characters that are stripped from a receiver-visible file name:
 *
 *  - C0 controls (U+0000-U+001F) and DEL;
 *  - the path separators "/" and "\";
 *  - the bidi controls: the Arabic letter mark U+061C, the embeddings and
 *    overrides U+202A-U+202E and the isolates U+2066-U+2069;
 *  - the zero-width and formatting characters: U+200B-U+200F (zero-width
 *    space/non-joiner/joiner, LRM, RLM), U+2028/U+2029 (line and paragraph
 *    separator), U+2060-U+2064 (word joiner, invisible operators, invisible
 *    separator) and U+FEFF (BOM / zero-width no-break space);
 *  - the variation selectors U+FE00-U+FE0F.
 *
 * The supplementary planes are stripped separately (see below).
 */
const STRIP_RE = /[\u0000-\u001F\u007F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2069\uFEFF\uFE00-\uFE0F/\\]/g;

/**
 * The same, from the supplementary planes: the variation selectors
 * U+E0100-U+E01EF and the tag characters U+E0000-U+E007F. They are invisible
 * and can carry a hidden payload (an emoji tag sequence is a known way to
 * smuggle data past a human reader), so a file name never keeps them.
 */
const STRIP_SUPPLEMENTARY_RE = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/** The longest extension that is kept when the displayed name is capped. */
const MAX_KEPT_EXTENSION_CHARS = 16;

/**
 * Caps the DISPLAYED name, keeping the extension.
 * @param {string} name
 * @param {number} [max]
 */
export function capGroupFileName(name, max = MAX_GROUP_ATTACHMENT_DISPLAY_NAME) {
    const text = String(name == null ? '' : name);
    if (text.length <= max) return text;
    const dot = text.lastIndexOf('.');
    // Only a SHORT extension is kept - otherwise the "extension" is really
    // part of the name.
    const ext = dot > 0 && text.length - dot <= MAX_KEPT_EXTENSION_CHARS ? text.slice(dot) : '';
    const base = ext ? text.slice(0, dot) : text;
    const room = Math.max(1, max - ext.length);
    return base.slice(0, room) + ext;
}

/**
 * The file name as the receiver shows it.
 *
 * Stripped: path separators, control characters, the bidi controls, the
 * zero-width and formatting characters (and their supplementary-plane
 * cousins). Then: the trailing dots and spaces go (they are invisible on
 * some file systems), the leading dots go (the download must not be a
 * hidden file), and what is left is capped to
 * MAX_GROUP_ATTACHMENT_DISPLAY_NAME characters with the extension kept.
 * An empty result becomes the literal "file".
 *
 * @param {string} name
 * @returns {string}
 */
export function sanitiseGroupFileName(name) {
    let cleaned = String(name == null ? '' : name)
        .replace(STRIP_RE, '')
        .replace(STRIP_SUPPLEMENTARY_RE, '')
        .trim();

    // Leading dots go: ".bashrc" must not become a hidden download.
    cleaned = cleaned.replace(/^\.+/, '');
    // Trailing dots and spaces go.
    cleaned = cleaned.replace(/[. ]+$/, '');

    if (!cleaned) return 'file';

    // The cap can cut a name so that it ends in a dot again.
    const capped = capGroupFileName(cleaned).replace(/[. ]+$/, '');
    return capped || 'file';
}

/* =========================================================
 * Sniffing the DECRYPTED bytes
 * ========================================================= */

function startsWith(bytes, sig) {
    if (bytes.length < sig.length) return false;
    for (let i = 0; i < sig.length; i++) if (bytes[i] !== sig[i]) return false;
    return true;
}

/**
 * The inline type of the DECRYPTED bytes, or null. The declared mime is
 * never enough: a file that CLAIMS image/png but holds HTML or SVG is not
 * rendered inline.
 * @param {Uint8Array} bytes
 * @returns {string|null}
 */
export function sniffInlineImageMime(bytes) {
    if (!bytes || bytes.length < 12) return null;
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
    if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
    // WEBP: "RIFF" ....  "WEBP"
    if (bytes.length >= 12 && startsWith(bytes, [0x52, 0x49, 0x46, 0x46])
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
    return null;
}

/* =========================================================
 * Send
 * ========================================================= */

export class GroupAttachmentTooLargeError extends Error {
    constructor(maxMb) {
        super(t('chat.group.file_too_large', { max: maxMb }));
        this.name = 'GroupAttachmentTooLargeError';
        this.maxMb = maxMb;
    }
}

/**
 * Encrypts a file for a group and signs it into the message envelope.
 * The returned `fields` are what the server stores; the real name, mime and
 * dimensions travel inside the ENCRYPTED plaintext.
 *
 * The order is fixed: (1) the Sender Key is ensured, (2) the file bytes are
 * read, (3) the file is encrypted (a fresh counter), (4) the plaintext JSON
 * is built, (5) the message is encrypted and signed with the file binding.
 *
 * `isVoice` marks a VOICE recording (the group composer's voice path): the
 * flag travels ONLY as `file.voice` inside the ENCRYPTED plaintext - never in
 * the signed envelope or in any server-visible field - and only for an
 * allowlisted audio mime.
 *
 * @returns {Promise<{file: File, fields: Record<string,string>}>}
 */
export async function prepareGroupAttachmentUpload({ file, caption = '', replyToId = 0, groupId, ensureKey, maxMb = null, isVoice = false }) {
    if (!file || typeof file.size !== 'number') throw new Error('No file to encrypt');
    if (file.size <= 0) throw new Error('The file is empty');
    // The cap: the server's, clamped to the client's hard ceiling. The
    // fallback (the endpoint fails) is the compiled-in default, and the
    // server stays the authority either way.
    const cap = maxMb === null || maxMb === undefined
        ? await getGroupUploadLimitMb()
        : Math.min(Number(maxMb) || 0, MAX_GROUP_ATTACHMENT_HARD_MAX_MB);
    if (file.size > cap * 1024 * 1024) throw new GroupAttachmentTooLargeError(cap);
    const captionText = String(caption || '');
    if (captionText.length > MAX_GROUP_ATTACHMENT_CAPTION) {
        throw new Error(
            t('chat.group.caption_too_long', { max: MAX_GROUP_ATTACHMENT_CAPTION })
        );
    }

    // (0) STEP 3D item 0: the CHEAP check comes FIRST, before any counter is
    // reserved. The caption is JSON-escaped, UTF-8 encoded and then base64
    // encoded, so 60,000 characters can be far more than 60,000 envelope
    // characters; measuring the caption alone is not enough.
    const fixedMetaBytes = metaFixedBytesForBound(file.name, file.type);
    assertCaptionFitsEnvelope(captionText, fixedMetaBytes);

    // (1) the Sender Key, before anything is encrypted.
    if (typeof ensureKey === 'function') await ensureKey();

    // (3) the file, under a fresh counter of the Sender Key.
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { ivBase64, ciphertext } = await encryptAttachmentForGroup(groupId, bytes.buffer);

    // (4) the plaintext that carries the metadata.
    let width = null;
    let height = null;
    if (typeof file.type === 'string' && file.type.startsWith('image/')) {
        try {
            const dims = await computeImageDimensions(new Blob([bytes], { type: file.type }));
            width = dims?.width ?? null;
            height = dims?.height ?? null;
        } catch {
            width = null;
            height = null;
        }
    }
    const plaintext = buildGroupAttachmentPlaintext({
        text: captionText,
        file: {
            name: file.name || 'file',
            mime: file.type || 'application/octet-stream',
            w: width,
            h: height,
            // Group voice: the flag rides inside the ENCRYPTED plaintext only.
            voice: isVoice === true ? true : undefined,
        },
    });

    // (5) the signed envelope.
    const envelope = await encryptOutgoingGroupMessage(groupId, plaintext, {
        replyToId: Number(replyToId) || null,
        attachment: { ivBase64, ciphertext, plaintextLength: bytes.byteLength },
    });

    // The final guard: the MEASURED envelope, not the estimate. The bound
    // above is deliberately pessimistic, so this only fires if the envelope
    // shape changed under us.
    assertEnvelopeWithinLimit(envelope, fixedMetaBytes);

    return {
        file: new File([ciphertext], 'attachment.bin', { type: 'application/octet-stream' }),
        fields: {
            content: envelope,
            attachment_iv: ivBase64,
        },
    };
}

/* =========================================================
 * Receive
 * ========================================================= */

function groupAttachmentUrl(groupId, messageId) {
    return resolveServerUrl(`/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(messageId)}`);
}

/**
 * Reads a response body with a HARD bound.
 *
 * The primary path streams the body (`Response.body.getReader()`) into a
 * buffer of exactly `expectedBytes` bytes and cancels the stream the moment
 * it delivers more than that - the body is never buffered beyond what was
 * signed.
 *
 * The fallback (an environment without a streaming body) needs a declared
 * `Content-Length`: without it there is no bound, so the download is refused
 * instead of read. With it, the browser itself stops the body at the
 * declared length, so the read is bounded by the same number that was
 * signed.
 *
 * @param {Response} res
 * @param {number} expectedBytes the exact ciphertext length (att_len + 16)
 * @param {boolean} hasContentLength whether the response declared a length
 * @returns {Promise<Uint8Array>}
 */
export async function readBoundedAttachmentBody(res, expectedBytes, hasContentLength) {
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const out = new Uint8Array(expectedBytes);
        let filled = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || !value.length) continue;
                if (filled + value.length > expectedBytes) {
                    // More than was signed: stop reading NOW.
                    await reader.cancel().catch(() => {});
                    throw new UnverifiedMessageError('attachment-mismatch');
                }
                out.set(value, filled);
                filled += value.length;
            }
        } catch (e) {
            await reader.cancel().catch(() => {});
            throw e;
        }
        if (filled !== expectedBytes) {
            throw new UnverifiedMessageError('attachment-mismatch');
        }
        return out;
    }

    // No streaming body: only a declared length makes the read bounded.
    if (!hasContentLength) {
        throw new UnverifiedMessageError('attachment-mismatch');
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength !== expectedBytes) {
        throw new UnverifiedMessageError('attachment-mismatch');
    }
    return new Uint8Array(buf);
}

/**
 * Downloads the ciphertext of a group attachment (session header, never a
 * token in the URL). The signal aborts the download when the row leaves the
 * DOM.
 *
 * The download is BOUNDED (STEP 3E item 0):
 *   - the signed size is known before the request: a file bigger than the
 *     client's own maximum is refused WITHOUT sending a request;
 *   - a `Content-Length` that is not exactly the signed length aborts the
 *     request before the body is read;
 *   - the body itself is read with a hard bound and cancelled the moment it
 *     delivers more than was signed.
 *
 * @param {object} a
 * @param {number} a.groupId
 * @param {number} a.messageId
 * @param {AbortSignal} [a.signal]
 * @param {number} a.expectedBytes the exact ciphertext length (att_len + 16)
 * @param {number} [a.maxBytes] the client's own maximum (never raised by a
 *   server value)
 */
export async function fetchGroupAttachmentCiphertext({ groupId, messageId, signal, expectedBytes, maxBytes } = {}) {
    const token = getToken();
    if (!token) throw new Error('Authentication required');

    const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
        ? Number(maxBytes)
        : MAX_GROUP_ATTACHMENT_PLAINTEXT_BYTES;

    // (1) The SIGNED size, before any request: a file that is bigger than
    // the client's own maximum is refused without a request at all.
    const expected = Number(expectedBytes);
    if (!Number.isSafeInteger(expected) || expected < 0 || expected > limit) {
        throw new UnverifiedMessageError('attachment-mismatch');
    }

    // The request is aborted through OUR controller, so a mismatch can stop
    // it even when the caller's signal is not triggered.
    const controller = new AbortController();
    const forward = () => controller.abort();
    if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', forward, { once: true });
    }

    let res;
    try {
        res = await fetch(groupAttachmentUrl(groupId, messageId), {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
        });
    } finally {
        if (signal) signal.removeEventListener('abort', forward);
    }
    if (!res.ok) throw new Error(`Attachment download failed (${res.status})`);

    // (2) The declared length must be exactly what was signed.
    const declared = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('content-length')
        : null;
    const hasContentLength = declared !== null && declared !== undefined && declared !== '';
    if (hasContentLength) {
        if (!/^\d+$/.test(String(declared)) || Number(declared) !== expected) {
            controller.abort();
            throw new UnverifiedMessageError('attachment-mismatch');
        }
    }

    // (3) The body, read with a hard bound.
    return readBoundedAttachmentBody(res, expected, hasContentLength);
}

/**
 * Decrypts a downloaded group attachment with the VERIFIED binding.
 * Throws UnverifiedMessageError('attachment-mismatch') when the bytes do not
 * match what the sender signed.
 */
export async function decryptGroupAttachmentBytes({ groupId, ciphertext, rowIvBase64, binding, senderKeyId, ref } = {}) {
    const plain = await decryptAttachmentForGroup({
        groupId, ciphertext, rowIvBase64, binding, senderKeyId, ref,
    });
    return new Uint8Array(plain);
}

/* =========================================================
 * The lazy receive path (STEP 3D item 2)
 *
 * The decorate NEVER downloads a file: it renders a placeholder row built
 * from the SIGNED meta (the name, the size from the signed att_len, and the
 * declared type - a hint only). The file is fetched when its row becomes
 * visible AND it is small enough to be auto-loaded; everything else waits
 * for an explicit click.
 * ========================================================= */

/** The largest file that is fetched automatically when its row becomes
 *  visible. Anything bigger waits for an explicit "Download (X MB)" click. */
export const GROUP_ATTACHMENT_AUTO_LOAD_MAX_BYTES = 5 * 1024 * 1024;

/** How many downloads may be in flight at the same time. */
export const GROUP_ATTACHMENT_MAX_CONCURRENT_DOWNLOADS = 2;

/**
 * How many bytes may be AUTO-LOADED per thread view.
 *
 * A flooding group member must not be able to make every other member's
 * client download 5 MB for each of hundreds of messages: after this budget
 * is used up, the remaining rows keep their "Download (X MB)" button and
 * nothing is fetched until the user asks for it.
 */
export const GROUP_ATTACHMENT_AUTO_LOAD_BUDGET_BYTES = 20 * 1024 * 1024;

/** The bytes auto-loaded in the current thread view. */
let autoLoadBytes = 0;

/** Resets the auto-load budget (a new thread view). */
export function resetGroupAttachmentAutoLoadBudget() {
    autoLoadBytes = 0;
}

/** The bytes auto-loaded in the current thread view. */
export function groupAttachmentAutoLoadBytes() {
    return autoLoadBytes;
}

/** The rows of this module: message id -> the row's state. */
const rows = new Map();

/** The rows waiting for their file: filled by the decorate (the signed meta,
 *  the binding and the message row) and consumed by the loader. */
const staged = new Map();

/** The download queue and the number of downloads in flight. */
const queue = [];
let inFlight = 0;

/** The observer that watches the rows for visibility. */
let observer = null;

/** The blob URLs of the rendered files, per message id, so a re-render can
 *  revoke the previous one (and so a removed row can revoke its own). */
const blobUrls = new Map();


/** "5 MB", "1.2 MB", "512 KB", "80 B" - a hint for the user. */
export function formatGroupAttachmentSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return 'unknown size';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Whether the file may be fetched AUTOMATICALLY when its row becomes
 * visible: an image (by the DECLARED type - the sniffed type decides what is
 * rendered later) that is not bigger than the auto-load limit, a VOICE
 * message (the signed size bounds the recording, and the waveform needs the
 * data, exactly as in the DM path), or an AUDIO / VIDEO file within the same
 * limit (the player needs the whole decrypted file, so it is bounded by the
 * same signed size and the same per-thread budget as everything else; a
 * bigger one keeps its "Download (X MB)" button).
 */
export function isAutoLoadableGroupAttachment({ mime, size, voice, name } = {}) {
    const bytes = Number(size);
    if (!Number.isFinite(bytes) || bytes < 0) return false;
    if (voice === true) {
        // A voice recording: auto-load within the same per-thread budget.
        return bytes <= GROUP_ATTACHMENT_AUTO_LOAD_MAX_BYTES;
    }
    if (groupMediaKind({ mime, name })) {
        return bytes <= GROUP_ATTACHMENT_AUTO_LOAD_MAX_BYTES;
    }
    const type = String(mime || '').toLowerCase();
    if (!INLINE_IMAGE_MIMES.includes(type)) return false;
    return bytes <= GROUP_ATTACHMENT_AUTO_LOAD_MAX_BYTES;
}

/**
 * Whether a row's attachment should be treated as a TEXT PREVIEW candidate
 * (the same card the DM attachment previews use, with syntax highlighting
 * for recognised source files) instead of the plain name + download card.
 *
 * The gate is the DM preview's own gate — the same text-ish mime/extension
 * list and the same TEXT_PREVIEW_MAX_BYTES cap (text-kinds.js), so a file
 * that previews inline in a DM also previews inline in a group. The size
 * checked here is the row's SIGNED att_len; the decoded bytes are
 * re-checked before rendering ("the bytes get the final say", the same
 * rule the DM preview uses), and a voice row never qualifies (its mime
 * is allowlisted audio, which is never text).
 */
export function isGroupTextPreviewRow(row) {
    if (!row) return false;
    const file = (row.meta && row.meta.file) || {};
    return isTextPreviewable({
        has_attachment: true,
        attachment_unreadable: false,
        attachment_size: row.size,
        attachment_mime: file.mime,
        attachment_name: row.name !== undefined ? row.name : file.name,
    });
}

/**
 * The placeholder row of a message whose file is not loaded yet.
 *
 * The name is the SANITISED name, the size comes from the SIGNED att_len
 * and the type is the DECLARED one - shown only as a hint (the real type is
 * the sniffed one, after the download).
 */
export function groupAttachmentPlaceholderHtml(msg, { name, size, mime } = {}) {
    const id = Number(msg?.id ?? 0);
    const shown = sanitiseGroupFileName(name);
    const bytes = Number(size) > 0 ? Number(size) : 0;
    const type = String(mime || '').slice(0, MAX_GROUP_ATTACHMENT_MIME);
    const label = t('chat.group.download_size', { size: formatGroupAttachmentSize(bytes) });
    const sizeText = escapeHtml(formatGroupAttachmentSize(bytes));
    const typeText = type ? escapeHtml(type) : '';
    return `<div class="chat-attachment chat-attachment-lazy" data-group-attachment-id="${id}">
      <span class="chat-attachment-name">${escapeHtml(shown)}</span>
      <span class="chat-attachment-size">${sizeText}${typeText ? ' - ' + typeText : ''}</span>
      <button type="button" class="chat-attachment-download" data-action="group-attachment-download" data-msg-id="${id}" title="${t('files.download')}">${label}</button>
    </div>`;
}

/**
 * The content of a loaded file: the image (inline, from a blob URL) or the
 * name and the download link.
 *
 * The name is written as TEXT (escaped, never as markup) and is always the
 * SANITISED name. Only a sniffed inline type is rendered as an image; the
 * download is always served as application/octet-stream (never the declared
 * mime).
 */
export function groupAttachmentContentHtml(id, received) {
    const name = escapeHtml(received.name);

    const old = blobUrls.get(String(id));
    if (old) {
        URL.revokeObjectURL(old);
        blobUrls.delete(String(id));
    }

    if (received.inlineMime) {
        const url = URL.createObjectURL(new Blob([received.bytes], { type: received.inlineMime }));
        blobUrls.set(String(id), url);
        const urlAttr = escapeHtml(url);
        // The attributes the shared image viewer (media/image-viewer.js)
        // reads off the clicked element: scope, filename, sender, the blob
        // URL it borrows (so nothing is fetched again) and the action that
        // opens it. The id ends in the message id (the viewer's nav list
        // takes it from there). Values are escaped into locals first (the
        // csp-static guard wants the escaping at the value level).
        const idAttr = escapeHtml(`grp-att-${Number(id)}`);
        const nameAttr = escapeHtml(received.name);
        const userAttr = escapeHtml(received.username || '');
        const uidAttr = escapeHtml(received.userId ?? '');
        const ratioAttr = received.w && received.h
            ? `${Number(received.w)} / ${Number(received.h)}`
            : '4 / 3';
        // Same markup as a DM image (media/attachments.js renderAttachment):
        // the sized, cropped box is the div, the picture is the <img> inside.
        return `<div class="chat-attachment-image-wrap">
      <div class="chat-attachment-image" id="${idAttr}" data-aspect="${ratioAttr}" data-scope="group" data-filename="${nameAttr}" data-username="${userAttr}" data-user-id="${uidAttr}" data-blob-url="${urlAttr}" data-action="open-image-viewer"><img class="loaded" src="${urlAttr}" alt="${name}" data-blob-url="${urlAttr}"></div>
    </div>`;
    }

    const url = URL.createObjectURL(new Blob([received.bytes], { type: 'application/octet-stream' }));
    blobUrls.set(String(id), url);
    const urlAttr = escapeHtml(url);
    const nameAttr = escapeHtml(received.name);
    return `<span class="chat-attachment-name">${name}</span>
      <a class="chat-attachment-download" href="${urlAttr}" download="${nameAttr}" title="${t('files.download')}">${t('files.download')}</a>`;
}

/** The per-row placeholder for a file that must not be rendered. */
export function groupAttachmentUnavailableHtml() {
    return `<div class="chat-attachment chat-attachment-unsupported">
      <span class="chat-attachment-name">${groupAttachmentUnavailableName()}</span>
    </div>`;
}

/** The per-row error for a download that failed for a reason the user can
 *  act on (a network error): a retry button. */
export function groupAttachmentErrorHtml(msg, reason) {
    const id = Number(msg?.id ?? 0);
    const why = escapeHtml(String(reason || t('chat.group.download_fallback')).slice(0, 120));
    return `<span class="chat-attachment-name">${t('chat.group.attachment_download_failed', { why })}</span>
      <button type="button" class="chat-attachment-retry" data-action="group-attachment-retry" data-msg-id="${id}" title="${t('chat.group.retry')}">${t('chat.group.retry')}</button>`;
}

/**
 * Stages a message whose file is not loaded yet. Called by the decorate.
 * NO network happens here.
 */
export function stageGroupAttachment({ id, groupId, raw, binding, senderKeyId, meta, size } = {}) {
    staged.set(String(id), { id: String(id), groupId, raw, binding, senderKeyId, meta, size });
}

/** The staged info for a group attachment (used by forward.js). */
export function getStagedGroupAttachment(id) {
    return staged.get(String(id)) || null;
}

/**
 * Registers a RENDERED row so the loader can pick it up: the row is watched
 * for visibility, and a re-render replaces the element (the old one is
 * aborted and its blob URL revoked).
 */
export function registerGroupAttachmentRow(msg, node) {
    const id = String(msg?.id ?? '');
    const info = staged.get(id);
    if (!info || !node) return;
    const el = node.querySelector(`[data-group-attachment-id="${id}"]`);
    if (!el) return;

    let row = rows.get(id);
    if (row && row.el && row.el !== el) {
        // The row was re-rendered (the thread repaints, or the same message
        // arrives again through the live path and the history). The download
        // is NOT restarted: the row keeps its state - and an in-flight
        // download keeps running and renders into the new element. A row that
        // really left the DOM is aborted by abortDetachedGroupAttachments().
        row.el = el;
    }
    if (!row) {
        row = { id, state: 'idle', controller: null, blobUrl: null };
        rows.set(id, row);
    }
    row.el = el;
    row.groupId = info.groupId;
    row.raw = info.raw;
    row.binding = info.binding;
    row.senderKeyId = info.senderKeyId;
    row.meta = info.meta;
    row.size = info.size;
    row.username = msg?.sender_username || msg?.username || msg?.sender_name || '';
    row.userId = msg?.sender_id ?? msg?.user_id ?? '';

    if (row.state === 'loaded' || row.state === 'mismatch' || row.state === 'error') {
        // A finished row keeps its outcome across a re-render: the loaded
        // content, the "Attachment unavailable" placeholder or the error with
        // its retry button.
        renderRow(row);
    } else {
        observeRow(row);
    }
}

/** The observer that watches the rows for visibility. */
function ensureObserver() {
    if (observer) return observer;
    if (typeof IntersectionObserver === 'undefined') return null;
    observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const id = String(entry.target?.dataset?.groupAttachmentId ?? '');
            const row = rows.get(id);
            if (!row) continue;
            observer.unobserve(entry.target);
            if (row.state !== 'idle') continue;
            const size = Number(row.size) || 0;
            // Text previews auto-load like images and voice notes: the
            // declared size is the SIGNED att_len (already ≤ the 1 MB
            // preview cap by isGroupTextPreviewRow's own gate), so a
            // text row never asks for more than the DM preview does.
            const autoLoadable =
                isAutoLoadableGroupAttachment({
                    mime: row.meta?.file?.mime,
                    name: row.meta?.file?.name,
                    size: row.size,
                    voice: isGroupVoiceAttachment({ voice: row.meta?.file?.voice, mime: row.meta?.file?.mime }),
                }) ||
                isGroupTextPreviewRow(row);
            if (!autoLoadable) continue;
            // The per-thread auto-load budget: past it, the row keeps its
            // "Download (X MB)" button until the user asks for it.
            if (autoLoadBytes + size <= GROUP_ATTACHMENT_AUTO_LOAD_BUDGET_BYTES) {
                enqueueGroupAttachment(row, true);
            }
        }
    }, { rootMargin: '200px' });
    return observer;
}

function observeRow(row) {
    const obs = ensureObserver();
    if (!obs || !row.el) return;
    obs.observe(row.el);
}

/**
 * Starts (or retries) the download of one row. At most
 * GROUP_ATTACHMENT_MAX_CONCURRENT_DOWNLOADS downloads run at the same time.
 */
export function downloadGroupAttachment(id) {
    const row = rows.get(String(id));
    if (!row) return false;
    if (row.state === 'queued' || row.state === 'loading') return false;
    enqueueGroupAttachment(row);
    return true;
}

function enqueueGroupAttachment(row, autoLoaded = false) {
    if (!row || row.state === 'queued' || row.state === 'loading') return;
    row.state = 'queued';
    row.autoLoaded = autoLoaded;
    if (!queue.includes(row.id)) queue.push(row.id);
    pumpQueue();
}

function pumpQueue() {
    while (inFlight < GROUP_ATTACHMENT_MAX_CONCURRENT_DOWNLOADS && queue.length) {
        const id = queue.shift();
        const row = rows.get(String(id));
        if (!row || row.state !== 'queued') continue;
        // The auto-load budget is checked when the download STARTS too: the
        // queue may have been filled while the budget still had room.
        if (row.autoLoaded) {
            const size = Number(row.size) || 0;
            if (autoLoadBytes + size > GROUP_ATTACHMENT_AUTO_LOAD_BUDGET_BYTES) {
                // Past the budget: the row keeps its "Download (X MB)"
                // button until the user asks for it.
                row.state = 'idle';
                row.autoLoaded = false;
                continue;
            }
        }
        inFlight++;
        row.state = 'loading';
        row.controller = typeof AbortController === 'undefined' ? null : new AbortController();
        runDownload(row).finally(() => {
            inFlight--;
            row.controller = null;
            pumpQueue();
        });
    }
}

/** How many downloads are in flight right now (the tests assert the cap). */
export function groupAttachmentDownloadsInFlight() {
    return inFlight;
}

/** How many downloads are waiting in the queue right now. */
export function groupAttachmentQueueLength() {
    return queue.length;
}

/** The state of one row: 'idle', 'queued', 'loading', 'loaded', 'mismatch',
 *  'error' or 'aborted'. */
export function groupAttachmentRowState(id) {
    const row = rows.get(String(id));
    return row ? row.state : null;
}

async function runDownload(row) {
    try {
        // The device cache first: a file this device already downloaded,
        // authenticated and decrypted under THIS message id never hits the
        // server again. The cached bytes were verified (signed binding +
        // att_len) and nonce-claimed when they were first stored, so a hit
        // skips fetch, decrypt and the claim in one go: re-downloading the
        // same message id is the idempotent 'same' case anyway, and a replay
        // under a DIFFERENT message id is a cache miss that takes the full
        // verification path below.
        const cached = await readPersistedAttachment('group', row.raw.id);
        if (cached) {
            if (row.state === 'aborted') return;
            row.bytes = new Uint8Array(await cached.arrayBuffer());
            finalizeLoadedRow(row);
            return;
        }

        // STEP 3E item 0: the download is bounded by the SIGNED size (the
        // verified att_len) and by the client's own maximum - never by what
        // the server chooses to send.
        const expectedBytes = (Number(row.size) || 0) + GCM_TAG_BYTES;
        const ciphertext = await fetchGroupAttachmentCiphertext({
            groupId: row.groupId,
            messageId: row.raw.id,
            signal: row.controller?.signal,
            expectedBytes,
            maxBytes: await groupAttachmentDownloadMaxBytes(),
        });
        const bytes = await decryptGroupAttachmentBytes({
            groupId: row.groupId,
            ciphertext,
            rowIvBase64: row.raw.attachment_iv,
            binding: row.binding,
            senderKeyId: row.senderKeyId,
            ref: `att:${row.raw.id}`,
        });
        if (row.state === 'aborted') return;
        row.bytes = bytes;
        // Fire-and-forget: the render below must not wait on IndexedDB,
        // and a failed write only costs a future download.
        persistAttachment('group', row.raw.id, new Blob([bytes]));
        finalizeLoadedRow(row);
    } catch (e) {
        if (row.state === 'aborted') return;
        if (e?.name === 'AbortError') {
            row.state = 'idle';
            return;
        }
        const reason = String(e?.reason || e?.message || e);
        if (e?.reason === 'attachment-mismatch' || e?.name === 'ReplayedMessageError') {
            // The bytes do not match what the sender signed, or the file's
            // nonce was already claimed: permanent, no retry loop.
            row.state = 'mismatch';
        } else {
            row.state = 'error';
            row.error = reason;
        }
        renderRow(row);
    }
}

/**
 * Shared post-processing for a loaded row, whether the bytes came from
 * the device cache or from a fresh download: sniff the inline type,
 * classify voice/text previews, spend the auto-load budget and render.
 * `row.bytes` must already hold the DECRYPTED bytes.
 */
function finalizeLoadedRow(row) {
    const inlineMime = sniffInlineImageMime(row.bytes);
    row.inlineMime = inlineMime && INLINE_IMAGE_MIMES.includes(inlineMime) ? inlineMime : null;
    row.name = sanitiseGroupFileName(row.meta?.file?.name);
    // Group voice: the flag is honoured only when the (decrypted) mime is
    // an allowlisted audio type - a flag on anything else means "normal
    // attachment" (the DM rule, mirrored client-side).
    row.voice = isGroupVoiceAttachment({ voice: row.meta?.file?.voice, mime: row.meta?.file?.mime });
    // Audio / video (not a voice note, and not an image by its bytes) is
    // played by the DM players instead of the plain download card.
    row.mediaKind = !row.voice && !row.inlineMime
        ? groupMediaKind({ mime: row.meta?.file?.mime, name: row.name })
        : null;
    // Text-ish files render as an inline preview card (the DM preview
    // parity card) instead of the plain name + download card. The
    // SIGNED size gated the download; the decoded bytes get the final
    // say, exactly like the DM preview's post-fetch size re-check.
    row.textPreview =
        isGroupTextPreviewRow(row) &&
        row.bytes &&
        row.bytes.length <= TEXT_PREVIEW_MAX_BYTES;
    row.state = 'loaded';
    // The auto-load budget is spent by the bytes that were auto-loaded.
    if (row.autoLoaded) {
        autoLoadBytes += Number(row.size) || 0;
        row.autoLoaded = false;
    }
    renderRow(row);
}

/**
 * Renders a VOICE row: the existing voice-message player (public/js/media/
 * voice-message.js) fed with the DECRYPTED blob of the group attachment - the
 * whole file, no streaming, the same path as DM voice playback. The blob URL is
 * handed to the player as a pre-resolved `{ src, isBlob }`, so the player stamps
 * it on the audio element (`data-blob-url`) and the existing cleanup revokes it.
 * No keys, ciphertext or plaintext ever reach the DOM; the player only ever
 * holds the blob URL.
 */
async function renderGroupVoice(row, container) {
    const el = row.el;
    if (!el || !el.isConnected) return;
    const metaFile = row.meta?.file || null;
    const mime = String(metaFile?.mime || 'audio/webm');
    const bytes = row.bytes;
    if (!bytes) {
        el.innerHTML = groupAttachmentUnavailableHtml();
        return;
    }
    // Idempotency: a voice player for THIS element is already rendered - never
    // mint a second blob URL / player for the same row element (the thread
    // repaints re-render into a NEW element, which is a different key).
    if (row.voicePlayerEl === el) return;
    // Claim the element SYNCHRONOUSLY, before the first await below: two
    // renders in flight for the same element must not both mint a blob URL and
    // build a player. The claim is released on failure / detach.
    row.voicePlayerEl = el;
    // Drop the lazy placeholder so the voice player does not sit next to a
    // stale download button once the (decrypted) audio has loaded.
    el.innerHTML = '';
    setSlot(el, 'hidden');
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const voiceMsg = { id: Number(row.id), is_voice_message: true, attachment_mime: mime };
    try {
        const { renderVoiceMessage } = await import('../media/voice-message.js');
        await renderVoiceMessage(voiceMsg, 'group', container, { src: url, isBlob: true });
        if (!el || !el.isConnected) {
            // The row went away mid-render (thread repaint / group switch):
            // drop the blob URL - the player must not keep it.
            URL.revokeObjectURL(url);
            row.voicePlayerEl = null;
            return;
        }
        row.voicePlayerEl = el;
    } catch (e) {
        // The player threw: drop the blob URL we just minted (never leak it)
        // and fall back to the plain download content. The marker is cleared so
        // a later render can try again.
        URL.revokeObjectURL(url);
        row.voicePlayerEl = null;
        // Never leave an empty bubble: fall back to the plain download content.
        setSlot(el, 'plain');
        el.innerHTML = groupAttachmentContentHtml(row.id, {
            name: row.name,
            mime: metaFile?.mime,
            w: metaFile?.w,
            h: metaFile?.h,
            bytes,
            inlineMime: null,
        });
    }
}

/**
 * Renders a LOADED group attachment as the inline TEXT PREVIEW card the
 * DM attachment preview uses (textCardHtml chrome, syntax highlighting
 * for recognised source files, a blob download link) — the same card
 * chrome, the same preview gate (text-kinds.js), the same blob-url
 * lifecycle as groupAttachmentContentHtml (the URL lives in the same
 * blobUrls map, so abort/teardown revokes it like every other group
 * blob). The bytes are already decrypted and held in memory, so this
 * does no network work.
 *
 * A file that fails the U+FFFD sniff (binary in disguise) falls back to
 * the plain download card, exactly like the DM preview does.
 */
async function renderGroupTextPreview(row, el) {
    if (!el || !el.isConnected) return;

    const bytes = row.bytes;
    const file = (row.meta && row.meta.file) || {};

    if (!bytes || !bytes.length) {
        // An empty file is still valid text, but there is nothing to
        // preview: the plain download card is the honest fallback.
        el.innerHTML = groupAttachmentContentHtml(row.id, {
            name: row.name,
            mime: file.mime,
            bytes: bytes && bytes.length ? bytes : new Uint8Array(0),
            inlineMime: null,
        });
        return;
    }

    // Claim the element SYNCHRONOUSLY, before the first await, exactly
    // like the voice player: two renders in flight for the same element
    // must not both mint a blob URL and write a card.
    row.textPreviewEl = el;

    const result = await readTextPreview(
        new Blob([bytes], { type: 'text/plain' })
    );

    if (!row.textPreviewEl || row.textPreviewEl !== el || !el.isConnected) {
        // The row went away mid-decode (thread repaint / group switch):
        // drop the claim, nothing to render into.
        if (row.textPreviewEl === el) row.textPreviewEl = null;
        return;
    }

    if (!result.ok) {
        // Not really text (or unreadable bytes): fall back to the plain
        // download card — never leave the row empty, never show garbage.
        row.textPreviewEl = null;
        el.innerHTML = groupAttachmentContentHtml(row.id, {
            name: row.name,
            mime: file.mime,
            bytes,
            inlineMime: null,
        });
        return;
    }

    // Recognised source files get syntax highlighting; everything else
    // stays plain escaped text. The highlighter escapes every character,
    // so the rendered body is inert HTML in either case (a .txt full of
    // <script> tags renders as text, never runs).
    const language = detectLanguage(row.name, file.mime);
    const bodyHtml = language
        ? highlightSource(result.text, language)
        : escapeHtml(result.text);

    // The download link points at a blob of the DECRYPTED bytes — the
    // same blobUrls map groupAttachmentContentHtml uses, so abort /
    // teardown revokes it like every other group blob. The previous URL
    // for this row (if any) is revoked first, same as that function.
    const oldUrl = blobUrls.get(String(row.id));
    if (oldUrl) {
        URL.revokeObjectURL(oldUrl);
        blobUrls.delete(String(row.id));
    }
    const url = URL.createObjectURL(
        new Blob([bytes], { type: 'text/plain;charset=utf-8' })
    );
    blobUrls.set(String(row.id), url);

    const lines = result.text
        ? result.text.split(/\r\n|\n|\r/).length
        : 0;

    // Neutral wrapper: the placeholder row carried the .chat-attachment
    // chrome (its own background/border/280px cap) which would double-box
    // the card, so the wrapper is stripped and the card brings its own
    // chrome (css/features/messages.css: .chat-group-text-preview).
    el.className = 'chat-group-text-preview';
    // Quoted attribute values are escaped into locals first — the same
    // pattern groupAttachmentContentHtml() above uses — so the
    // csp-static guard (no escapeHtml() inline in a quoted attribute)
    // sees the escaping happen at the value level.
    const hrefAttr = escapeHtml(url);
    const nameAttr = escapeHtml(row.name);
    el.innerHTML = textCardHtml({
        name: row.name,
        metaHtml: escapeHtml(
            `${formatGroupAttachmentSize(bytes.length)} · ${lines} ${lines === 1 ? 'line' : 'lines'}`
        ),
        bodyId: `grp-txt-${row.id}`,
        bodyHtml,
        // Plain anchor on the blob URL: the same download mechanism the
        // existing group attachment card uses (the browser's own download
        // handling, no JS round-trip). No data-action — the message-card
        // download handler must not double-fire on top of the anchor.
        extraButtonHtml: `<a class="chat-text-card-download" href="${hrefAttr}" download="${nameAttr}" title="Download ${nameAttr}" aria-label="Download ${nameAttr}">${ICONS.download}</a>`,
    });
}

// ---------------------------------------------------------------------------
// Audio / video attachments
//
// A loaded audio or video file (that is not a voice note) is played by the
// SAME players DMs use (media/audio-player.js, media/video-player.js), fed the
// DECRYPTED blob as a pre-resolved { src, isBlob } source - whole file, no
// streaming, exactly like group voice. The classification looks at the
// signed-meta mime first and only falls back to the extension when the mime
// says nothing (generic / empty), so a text file never turns into a player.
// ---------------------------------------------------------------------------
const GROUP_AUDIO_EXTS = ['mp3', 'wav', 'flac', 'ogg', 'oga', 'aac', 'm4a', 'opus', 'weba'];
const GROUP_VIDEO_EXTS = ['mp4', 'webm', 'mov', 'mkv', 'mjpeg', 'm4v', 'ogv'];
const GROUP_GENERIC_MIMES = ['', 'application/octet-stream', 'binary/octet-stream'];

export function groupMediaKind({ mime, name } = {}) {
    const base = String(mime || '').split(';')[0].trim().toLowerCase();
    if (base.startsWith('audio/')) return 'audio';
    if (base.startsWith('video/')) return 'video';
    if (!GROUP_GENERIC_MIMES.includes(base)) return null;
    const ext = String(name || '').split('.').pop().toLowerCase();
    if (GROUP_AUDIO_EXTS.includes(ext)) return 'audio';
    if (GROUP_VIDEO_EXTS.includes(ext)) return 'video';
    return null;
}

/** The type the player's blob is labelled with (playback only). */
function groupMediaBlobType(kind, mime, name) {
    const base = String(mime || '').split(';')[0].trim().toLowerCase();
    if (kind === 'video') {
        if (base === 'video/matroska') return 'video/x-matroska';
        if (base.startsWith('video/')) return base;
        const ext = String(name || '').split('.').pop().toLowerCase();
        return ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : ext === 'mkv' ? 'video/x-matroska' : 'video/mp4';
    }
    return base.startsWith('audio/') ? base : '';
}

/**
 * Saves a LOADED group file from the decrypted bytes the row holds (the
 * player download buttons and the image viewer call downloadAttachment(),
 * which hands the 'group' scope to this). Always octet-stream, like the
 * plain download card: the declared type never decides what the browser does.
 */
function saveGroupAttachment(id, filename) {
    const row = rows.get(String(id));
    if (!row || !row.bytes) throw new Error('The file is not loaded yet');
    const url = URL.createObjectURL(new Blob([row.bytes], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = sanitiseGroupFileName(row.name || filename);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
}

let scopeDownloaderRegistered = false;
/** Registers saveGroupAttachment with the shared downloader (lazily: media/
 *  attachments.js is a browser-only module, so it is never imported at load). */
function ensureGroupDownloader() {
    if (scopeDownloaderRegistered) return;
    scopeDownloaderRegistered = true;
    import('../media/attachments.js')
        .then((m) => m.registerScopeDownloader('group', saveGroupAttachment))
        .catch(() => { scopeDownloaderRegistered = false; });
}

async function renderGroupMedia(row, el, kind) {
    if (!el || !el.isConnected) return;
    // Idempotency + synchronous claim, exactly like the voice player: never
    // two blob URLs / players for one element.
    if (row.mediaPlayerEl === el) return;
    row.mediaPlayerEl = el;
    ensureGroupDownloader();

    const file = (row.meta && row.meta.file) || {};
    const fallback = () => {
        row.mediaPlayerEl = null;
        setSlot(el, 'plain');
        el.innerHTML = groupAttachmentContentHtml(row.id, {
            name: row.name,
            mime: file.mime,
            bytes: row.bytes,
            inlineMime: null,
        });
    };
    if (!row.bytes) {
        fallback();
        return;
    }

    // Drop the lazy placeholder so the player does not sit next to a stale
    // download button once the (decrypted) file has loaded.
    el.innerHTML = '';
    setSlot(el, 'hidden');
    const type = groupMediaBlobType(kind, file.mime, row.name);
    const url = URL.createObjectURL(new Blob([row.bytes], type ? { type } : undefined));
    const container = (typeof el.closest === 'function' ? el.closest('.chat-msg') : null) || el;
    const mediaMsg = {
        id: Number(row.id),
        has_attachment: true,
        attachment_name: row.name,
        attachment_mime: type || file.mime || '',
    };
    // Found by CLASS, never by id: video-player.js puts CSS.escape(id) into the
    // id ATTRIBUTE (a real browser turns "91" into the literal `vplayer-\39 1`),
    // so an id selector never matches it - the mount looked failed, the blob
    // was revoked and the plain download card rendered next to the player.
    const playerSelector = kind === 'audio' ? '.audio-player' : '.video-player';
    try {
        const preResolved = { src: url, isBlob: true };
        if (kind === 'audio') {
            const { renderAudio } = await import('../media/audio-player.js');
            await renderAudio(mediaMsg, 'group', container, preResolved);
        } else {
            const { renderVideo } = await import('../media/video-player.js');
            await renderVideo(mediaMsg, 'group', container, preResolved);
        }
        if (!el.isConnected) {
            // The row went away mid-render (repaint / group switch).
            URL.revokeObjectURL(url);
            row.mediaPlayerEl = null;
            return;
        }
        if (!container.querySelector(playerSelector)) {
            // The player bailed out without mounting: never leave an empty
            // bubble, and never leak the blob URL.
            URL.revokeObjectURL(url);
            fallback();
        }
    } catch (e) {
        // A player that threw AFTER it mounted (a late listener / observer
        // setup) is still a working player: rolling it back would revoke the
        // blob it is playing and draw the plain download card next to it.
        // Only a player that never mounted is replaced by the fallback.
        if (el.isConnected && container.querySelector(playerSelector)) {
            console.warn('[group media] player setup threw after mount:', e && e.message);
            return;
        }
        URL.revokeObjectURL(url);
        fallback();
    }
}

// The lazy placeholder element carries the plain .chat-attachment chrome
// (background, border, padding, 280px cap). Once the file is loaded that box
// must not frame a player or an image (it showed up as an empty bordered
// button above the player and as a border around the picture), so the slot
// is neutralised: 'hidden' for the players (they mount into the message's
// content column), 'bare' for the image (display: contents, so the image
// wrap lays out exactly like a DM image). 'plain' restores the card chrome
// for every fallback that renders the name + download link again.
const SLOT_CLASS = {
    plain: 'chat-attachment chat-attachment-lazy',
    hidden: 'chat-group-attachment-slot',
    bare: 'chat-group-attachment-slot chat-group-attachment-slot--bare',
};
function setSlot(el, mode) {
    if (el) el.className = SLOT_CLASS[mode];
}

function renderRow(row) {
    const el = row.el;
    if (!el || !el.isConnected) return;
    if (row.state === 'loaded') {
        if (row.voice) {
            // Group voice: render the existing voice-message player
            // (public/js/media/voice-message.js) from the DECRYPTED blob of
            // this group attachment - whole file, no streaming. The blob URL is
            // stamped as the audio element's `data-blob-url` and revoked by the
            // existing group cleanup (thread.js's revokeMediaPlayerBlobUrls), so
            // no new revoke path is needed here; keys/plaintext never reach the
            // DOM.
            const container = (typeof el.closest === 'function' ? el.closest('.chat-msg') : null) || el;
            void renderGroupVoice(row, container);
            return;
        }
        if (row.mediaKind) {
            // Audio / video: the DM players, fed the decrypted blob.
            void renderGroupMedia(row, el, row.mediaKind);
            return;
        }
        if (row.textPreview) {
            // A text-ish file within the preview cap: the same card the DM
            // attachment previews render (text-card chrome, syntax
            // highlighting, download link), not the plain name + download
            // card.
            void renderGroupTextPreview(row, el);
            return;
        }
        if (row.inlineMime) ensureGroupDownloader();
        setSlot(el, row.inlineMime ? 'bare' : 'plain');
        const msgEl = typeof el.closest === 'function' ? el.closest('.chat-msg') : null;
        el.innerHTML = groupAttachmentContentHtml(row.id, {
            name: row.name,
            mime: row.meta?.file?.mime,
            w: row.meta?.file?.w,
            h: row.meta?.file?.h,
            bytes: row.bytes,
            inlineMime: row.inlineMime,
            username: row.username || msgEl?.querySelector?.('.chat-sender')?.textContent || '',
            userId: row.userId ?? '',
        });
        return;
    }
    if (row.state === 'mismatch') {
        row.voicePlayerEl = null;
        row.textPreviewEl = null;
        row.mediaPlayerEl = null;
        el.innerHTML = groupAttachmentUnavailableHtml();
        return;
    }
    if (row.state === 'error') {
        row.voicePlayerEl = null;
        row.textPreviewEl = null;
        el.innerHTML = groupAttachmentErrorHtml({ id: row.id }, row.error);
    }
}

/**
 * Aborts the download of one row and revokes its blob URL. The nonce is NOT
 * claimed: the claim happens inside the decrypt, which an aborted download
 * never reaches.
 */
export function abortGroupAttachment(id) {
    const key = String(id);
    const row = rows.get(key);
    if (row) {
        softAbortGroupAttachment(row);
        row.state = 'aborted';
        row.el = null;
    }
    const url = blobUrls.get(key);
    if (url) {
        URL.revokeObjectURL(url);
        blobUrls.delete(key);
    }
    const qi = queue.indexOf(key);
    if (qi !== -1) queue.splice(qi, 1);
}

/**
 * Drops every trace one message's attachment left behind, for when the
 * message ITSELF is gone (deleted locally or by its sender): the decrypted
 * bytes, the staged metadata, the blob URL and any queued download.
 *
 * Unlike abortGroupAttachment() this also deletes the row - abort() keeps
 * the row (its state, its bytes) around for a re-render, which is right for
 * a repaint but wrong for a deleted message: the row can never be rendered
 * again, so its decrypted bytes would sit in memory until the thread is
 * torn down or the user logs out. The DM path invalidates like this too
 * (dm.js's removeDmMessage calls forgetAttachmentSecret +
 * forgetVoiceWaveform); this is the group-side equivalent, wired through
 * thread.js's onMessageRemoved hook.
 */
export function forgetGroupAttachmentRow(id) {
    const key = String(id);

    // Aborts any in-flight download (the decrypt checks state === 'aborted'
    // and never renders), revokes the row's blob URL and clears its queue
    // slot.
    abortGroupAttachment(key);

    // The row itself goes too: a message that is gone will never render
    // again, and its decrypted bytes must not outlive the message.
    rows.delete(key);

    // The staged metadata (signed meta + binding) goes too: keeping it
    // would let a later re-render re-download and re-decrypt the bytes of
    // a message that no longer exists.
    staged.delete(key);

    // The device cache goes too: the message is gone, so its decrypted
    // bytes must not outlive it on disk (fire-and-forget; never throws).
    forgetPersistedAttachment('group', key);
}

/**
 * Aborts only the in-flight download of a row (the row's element is gone,
 * so the result would be thrown away). The bytes of a LOADED row are kept:
 * the thread repaints and the loader re-renders the content into the new
 * element - there is no second download and no lost content.
 */
function softAbortGroupAttachment(row) {
    if (row.controller) {
        try { row.controller.abort(); } catch { /* ignore */ }
        // Keep the (aborted) controller until the download settles:
        // runDownload may still be between awaits and reads
        // row.controller.signal when it finally calls fetch — nulling
        // it here would send the fetch out with no signal and hang
        // the in-flight slot forever. pumpQueue's finally nulls it
        // once runDownload settles.
    }
    if (row.state === 'loading' || row.state === 'queued') row.state = 'idle';
    const qi = queue.indexOf(row.id);
    if (qi !== -1) queue.splice(qi, 1);
}

/**
 * Aborts the downloads of the rows that are no longer in the DOM: the group
 * was left, or the thread was repainted.
 *
 * The STAGED information (the signed meta, the binding) is kept: a repaint
 * re-uses the decorated messages from the thread's cache, so the row has to
 * be loadable again without decrypting the message a second time.
 */
export function abortDetachedGroupAttachments() {
    for (const [, row] of [...rows.entries()]) {
        if (row.el && row.el.isConnected) continue;
        softAbortGroupAttachment(row);
        row.el = null;
    }
}

/**
 * Aborts every download and revokes every blob URL: the thread was torn down
 * or the group was left for good.
 */
export function revokeAllGroupAttachments() {
    for (const id of [...rows.keys()]) abortGroupAttachment(id);
    rows.clear();
    staged.clear();
    queue.length = 0;
    if (observer) {
        observer.disconnect();
        observer = null;
    }
}

export { encryptOutgoingGroupMessage, decryptIncomingGroupMessageDetailed };
