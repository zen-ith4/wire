// public/js/crypto/messages/dm-v2.js
//
// DM envelopes v2 and v3: directional keys and authenticated envelopes.
//
// v2 (below, unchanged since STEP 1B/2A wiring): header msgId unauthenticated
// by design, replay accounting on the AAD-bound IV. Attachment meta has its
// own AAD label ('dm-att-v2') since STEP 2A.2 and IS wired (see the attachment
// section below).
//
// v3 (roadmap 12.1, further below): spec in docs/DM_ENVELOPE_V3.md. The
// sender still produces v2 in 12.1; v3 encoders have no production caller
// yet. v3 moves msgId inside the ciphertext, binds a keyMaterial slot into
// the AAD, and adds a revision the receiver checks against a device-local
// store (dm-v2-wire.js) so edit rollback and caption/meta swaps are caught.
//
// Why v2 exists at all: v1 used ONE symmetric key per pair, so a server that
// rewrites senderId/recipientId to reflect an alice->bob message as
// bob->alice produced a message both sides accept. Two directional keys plus
// an AAD that commits to every header field makes that a cryptographic
// impossibility rather than a server mislabelling.

import {
    deriveSessionKeyFromPeer
} from '../keys/key-derivation.js';
import {
    encodeFields,
    zero
} from '../groups/codec.js';

/* =========================================================
 * Constants
 *
 * The four HKDF infos named in section 3.1. The two v1/group ones are exported
 * so a test can assert all four are distinct and that none is a prefix of
 * another; this module never derives anything with them.
 * ========================================================= */

export const DM_V2_VERSION = 2;
export const DM_V2_ALGORITHM = 'AES-GCM';

export const DM_V2_IV_LENGTH = 12;
export const DM_V2_TAG_LENGTH = 128;
export const DM_V2_FINGERPRINT_LENGTH = 32;
export const DM_V2_MSG_ID_BYTES = 8;
export const DM_V2_MSG_ID_LENGTH = 16;
export const DM_V2_MAX_CIPHERTEXT_LENGTH = 64 * 1024;
// Base64 characters needed for DM_V2_MAX_CIPHERTEXT_LENGTH bytes (87384).
const MAX_CIPHERTEXT_BASE64_CHARS = Math.ceil(DM_V2_MAX_CIPHERTEXT_LENGTH / 3) * 4;

/** lower-id -> higher-id */
export const DM_V2_INFO_A2B = 'Wire-E2EE-DM-v2-a2b';
/** higher-id -> lower-id */
export const DM_V2_INFO_B2A = 'Wire-E2EE-DM-v2-b2a';
/** Existing v1 info, unchanged. Named here for the distinctness test only. */
export const DM_V1_INFO = 'Wire-E2EE-v1';
/** Existing group KDM info, unchanged. Named here for the distinctness test only. */
export const GROUP_KDM_INFO = 'Wire-E2EE-Group-KDM-v2';

/** AAD protocol label. Fixed forever: changing it breaks every row ever written. */
const AAD_LABEL = 'dm-msg-v2';

/* =========================================================
 * Errors
 * ========================================================= */

/** An IV that has already been used under the same key. Never acceptable. */
export class DmV2IvReplayError extends Error {
    constructor(scope) {
        super('AES-GCM IV reuse: this nonce has already been used for this key');
        this.name = 'DmV2IvReplayError';
        this.scope = String(scope);
    }
}

export class DmV2ValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DmV2ValidationError';
    }
}

/* =========================================================
 * Small helpers
 * ========================================================= */

function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw new DmV2ValidationError('expected bytes');
}

function bytesToBase64(bytes) {
    const view = toBytes(bytes);
    let binary = '';
    for (const byte of view) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

function base64ToBytes(value, name) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new DmV2ValidationError(`${name} is required`);
    }
    let binary;
    try {
        binary = atob(value);
    } catch {
        throw new DmV2ValidationError(`Invalid Base64 ${name}`);
    }
    if (binary.length === 0) {
        throw new DmV2ValidationError(`Empty Base64 ${name}`);
    }
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i);
    }
    return out;
}

function requireUserId(value, name) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
        throw new DmV2ValidationError(`Invalid ${name}`);
    }
    return n;
}

function requireVersion(value) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
        throw new DmV2ValidationError('Invalid version');
    }
    return n;
}

/**
 * replyToId is the one numeric field that is legitimately 0, because 0 is what
 * the AAD encodes for "no reply" (section 3.3). Every other number must be a
 * positive integer, so a missing/garbage reply is caught rather than silently
 * becoming 0 and colliding with a real "no reply".
 */
function requireReplyToId(value) {
    if (value === undefined || value === null || value === '') return 0;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) {
        throw new DmV2ValidationError('Invalid replyToId');
    }
    return n;
}

function requireFingerprint(value) {
    const bytes = toBytes(value);
    if (bytes.length !== DM_V2_FINGERPRINT_LENGTH) {
        throw new DmV2ValidationError(
            `Invalid senderKeyFp: expected ${DM_V2_FINGERPRINT_LENGTH} bytes, got ${bytes.length}`
        );
    }
    return bytes;
}

function requireIv(value) {
    const bytes = toBytes(value);
    if (bytes.length !== DM_V2_IV_LENGTH) {
        throw new DmV2ValidationError(
            `Invalid AES-GCM IV: expected ${DM_V2_IV_LENGTH} bytes, got ${bytes.length}`
        );
    }
    return bytes;
}

/* =========================================================
 * Direction (section 3.1)
 * ========================================================= */

/**
 * Which way this message travels, derived only from the two account ids so both
 * sides compute it identically with no extra state.
 *
 *     directionLabel(from, to) = Number(from) < Number(to) ? 'a2b' : 'b2a'
 *
 * @param {number|string} from
 * @param {number|string} to
 * @returns {'a2b'|'b2a'}
 */
export function directionLabel(from, to) {
    const f = requireUserId(from, 'fromUserId');
    const t = requireUserId(to, 'toUserId');
    return f < t ? 'a2b' : 'b2a';
}

/**
 * The HKDF info string for one direction. Distinct from every other info in the
 * codebase, which is what makes the v2 key impossible to confuse with a v1 DM
 * key or a group KDM key.
 *
 * @param {number|string} from
 * @param {number|string} to
 * @returns {string}
 */
export function dmV2Info(from, to) {
    return directionLabel(from, to) === 'a2b' ? DM_V2_INFO_A2B : DM_V2_INFO_B2A;
}

/**
 * Derive the directional AES-GCM key for one direction of one pair.
 *
 * Section 3.1:
 *
 *     ss  = X25519(sk_self, pk_peer)      // 32 bytes, zeroed in finally
 *     key = HKDF-SHA-256(ikm = ss, salt = 32 zero bytes, info, L = 256)
 *
 * `from`/`to` say which direction the resulting key is FOR; they do not change
 * the ECDH operands, which are always (our private, their public). Passing them
 * is what prevents the classic bug of deriving one key and labelling it both
 * ways.
 *
 * The shared secret is zeroed by deriveSessionKeyFromPeer()'s own `finally`, so
 * there is no second copy to clear here.
 *
 * @param {number|string} from
 * @param {number|string} to
 * @param {CryptoKey} privateKey our X25519 identity key
 * @param {CryptoKey} peerPublicKey the peer's X25519 public key
 * @returns {Promise<CryptoKey>} non-extractable AES-GCM-256
 */
export async function deriveDmV2Key(from, to, privateKey, peerPublicKey) {
    const info = new TextEncoder().encode(dmV2Info(from, to));
    return deriveSessionKeyFromPeer(privateKey, peerPublicKey, info);
}

/**
 * SHA-256 of the sender's OWN raw X25519 public key: the 32 raw bytes that go
 * into the AAD as `senderKeyFp` and onto the wire as `senderFp`.
 *
 * This is the identity fingerprint, NOT the DH fingerprint. That is deliberate
 * and is what gives key-change detection for free (section 3.3): if the server
 * swaps bob's key, the receiver derives a different shared secret, a different
 * AES key, and decryption fails. It cannot be stripped, because removing it
 * changes the AAD.
 *
 * @param {Uint8Array|ArrayBuffer} rawPublicKey 32 raw bytes
 * @returns {Promise<Uint8Array>} 32 bytes
 */
export async function senderKeyFingerprint(rawPublicKey) {
    const bytes = toBytes(rawPublicKey);
    if (bytes.length !== DM_V2_FINGERPRINT_LENGTH) {
        throw new DmV2ValidationError(
            `Invalid raw public key: expected ${DM_V2_FINGERPRINT_LENGTH} bytes, got ${bytes.length}`
        );
    }
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return new Uint8Array(digest);
}

/* =========================================================
 * msgId (section 4.3)
 * ========================================================= */

/**
 * A client-generated message id: 8 random bytes -> 16 lowercase hex chars.
 *
 * The server id does not exist at encrypt time, so the client mints one and the
 * receiver uses it for within-device replay detection. Not a global anti-replay
 * guarantee - see section 7.
 *
 * @returns {string} 16 lowercase hex characters
 */
export function newDmV2MsgId() {
    const bytes = crypto.getRandomValues(new Uint8Array(DM_V2_MSG_ID_BYTES));
    let hex = '';
    for (const byte of bytes) {
        hex += byte.toString(16).padStart(2, '0');
    }
    return hex;
}

function requireMsgId(value) {
    if (typeof value !== 'string' || !/^[0-9a-f]{16}$/.test(value)) {
        throw new DmV2ValidationError('Invalid msgId: expected 16 lowercase hex characters');
    }
    return value;
}

/* =========================================================
 * AAD (section 3.3)
 * ========================================================= */

/**
 * The additionalData for one message.
 *
 *     encodeFields(
 *         'dm-msg-v2',   type 0,   9 bytes  protocol label
 *         version,       type 0,   1 byte   "2"
 *         fromUserId,    type 0,   decimal
 *         toUserId,      type 0,   decimal
 *         senderKeyFp,   type 1,  32 bytes  SHA-256 of the SENDER's pk
 *         direction,     type 0,   3 bytes  'a2b' | 'b2a'
 *         iv,            type 1,  12 bytes  the nonce itself
 *         replyToId,     type 0,   decimal, 0 when absent
 *     )
 *
 * ORDER IS PART OF THE FORMAT. Reordering these silently breaks every row ever
 * written, which is exactly why `replyToId` is included from the start rather
 * than "added later".
 *
 * `messageId` is deliberately absent (section 3.3): it lives in the envelope, and
 * the envelope is authenticated by being inside the ciphertext's own fields only
 * in the sense that the server cannot alter it without detection - the msgId is
 * NOT bound here, so a server CAN swap a msgId (it is not an integrity claim).
 * Replay detection keys on the AAD-bound iv, not on msgId (STEP 2A.1).
 *
 * `direction` is accepted rather than derived so the caller controls it, but it
 * is CROSS-CHECKED against directionLabel(from, to). A caller that disagrees with
 * the ids is a bug, and this is where it gets caught instead of producing an AAD
 * nobody can reproduce.
 *
 * @returns {Uint8Array}
 */
export function dmMessageAad({
    version = DM_V2_VERSION,
    fromUserId,
    toUserId,
    senderKeyFp,
    direction,
    iv,
    replyToId = 0
} = {}) {
    const v = requireVersion(version);
    if (v !== DM_V2_VERSION) {
        throw new DmV2ValidationError(
            `dmMessageAad is v2 only; got version ${v}`
        );
    }

    const from = requireUserId(fromUserId, 'fromUserId');
    const to = requireUserId(toUserId, 'toUserId');
    const fp = requireFingerprint(senderKeyFp);
    const nonce = requireIv(iv);
    const reply = requireReplyToId(replyToId);

    const expected = directionLabel(from, to);
    if (direction !== expected) {
        throw new DmV2ValidationError(
            `direction "${direction}" contradicts directionLabel(${from}, ${to}) = "${expected}"`
        );
    }

    return encodeFields(
        AAD_LABEL,
        String(v),
        String(from),
        String(to),
        fp,
        expected,
        nonce,
        String(reply)
    );
}

/* =========================================================
 * Envelope (section 4.2)
 * ========================================================= */

/**
 * Build the v2 wire envelope from already-encrypted bytes.
 *
 * {
 *   encryption: { version: 2, algorithm: 'AES-GCM', iv, ciphertext, senderFp, msgId },
 *   senderId, recipientId
 * }
 *
 * senderFp is carried in the clear (section 4.2) so a receiver can name the
 * actual problem - "bob's key changed" rather than "authentication failed" - and
 * so it can be stored per row for offline history.
 *
 * @returns {object} the envelope, ready for JSON.stringify
 */
export function buildDmV2Envelope({
    ciphertext,
    iv,
    senderFp,
    msgId,
    senderId,
    recipientId
} = {}) {
    const from = requireUserId(senderId, 'senderId');
    const to = requireUserId(recipientId, 'recipientId');
    const nonce = requireIv(iv);
    const fp = requireFingerprint(senderFp);
    const id = requireMsgId(msgId);

    if (typeof ciphertext !== 'string' || ciphertext.length === 0) {
        throw new DmV2ValidationError('ciphertext is required');
    }
    // Cheap pre-check: reject oversized strings before decoding them.
    if (ciphertext.length > MAX_CIPHERTEXT_BASE64_CHARS) {
        throw new DmV2ValidationError('Ciphertext is too large');
    }
    const ciphertextLength = base64ToBytes(ciphertext, 'ciphertext').length;
    if (ciphertextLength > DM_V2_MAX_CIPHERTEXT_LENGTH) {
        throw new DmV2ValidationError('Ciphertext is too large');
    }

    return {
        encryption: {
            version: DM_V2_VERSION,
            algorithm: DM_V2_ALGORITHM,
            iv: bytesToBase64(nonce),
            ciphertext,
            senderFp: bytesToBase64(fp),
            msgId: id
        },
        senderId: from,
        recipientId: to
    };
}

/**
 * Validate a received v2 envelope and return it in a normalised shape.
 *
 * This reads `version` and `algorithm` FIRST, before anything else, exactly as
 * section 4.2 requires: they are the only discriminators, and reading them first
 * is what lets an old client simply fail to read a v2 message rather than
 * misread it.
 *
 * @returns {object} { version, algorithm, iv, ciphertext, senderFp, msgId, senderId, recipientId }
 */
export function validateDmV2Envelope(payload) {
    if (!payload || typeof payload !== 'object') {
        throw new DmV2ValidationError('Invalid encrypted message payload');
    }
    if (!payload.encryption || typeof payload.encryption !== 'object') {
        throw new DmV2ValidationError('Missing encryption payload');
    }

    const encryption = payload.encryption;

    // Discriminators first.
    if (encryption.version !== DM_V2_VERSION) {
        throw new DmV2ValidationError(
            `Unsupported encryption version: ${JSON.stringify(encryption.version)}`
        );
    }
    if (encryption.algorithm !== DM_V2_ALGORITHM) {
        throw new DmV2ValidationError('Unsupported encryption algorithm');
    }

    const iv = requireIv(base64ToBytes(encryption.iv, 'IV'));
    const senderFp = requireFingerprint(base64ToBytes(encryption.senderFp, 'senderFp'));
    const msgId = requireMsgId(encryption.msgId);
    const senderId = requireUserId(payload.senderId, 'senderId');
    const recipientId = requireUserId(payload.recipientId, 'recipientId');

    // Cheap pre-check: reject oversized strings before decoding them.
    if (typeof encryption.ciphertext === 'string' && encryption.ciphertext.length > MAX_CIPHERTEXT_BASE64_CHARS) {
        throw new DmV2ValidationError('Ciphertext is too large');
    }
    const ciphertextBytes = base64ToBytes(encryption.ciphertext, 'ciphertext');
    if (ciphertextBytes.length > DM_V2_MAX_CIPHERTEXT_LENGTH) {
        throw new DmV2ValidationError('Ciphertext is too large');
    }

    return {
        version: encryption.version,
        algorithm: encryption.algorithm,
        iv: bytesToBase64(iv),
        senderFp: bytesToBase64(senderFp),
        msgId,
        // Re-encode like iv/senderFp: atob accepts missing padding and embedded
        // whitespace, so returning the raw string would let two wire spellings
        // of the same ciphertext produce two different normalised envelopes.
        ciphertext: bytesToBase64(ciphertextBytes),
        senderId,
        recipientId
    };
}

/* =========================================================
 * Encrypt / decrypt
 * ========================================================= */

/**
 * Encrypt one DM text message as a v2 envelope.
 *
 * `fromUserId`/`toUserId` are the ENVELOPE's own ids, and that is the point:
 * they are bound into the AAD, so a server that relabels them after the fact
 * produces an AAD the receiver no longer computes, and the GCM tag check fails.
 *
 * `iv` and `msgId` are injectable ONLY so the known-answer tests can pin them.
 * Leave them null in real use; the module then generates fresh random values,
 * which is the only safe default for GCM.
 *
 * @param {object} o
 * @param {string} o.plaintext
 * @param {number} o.fromUserId
 * @param {number} o.toUserId
 * @param {Uint8Array} o.senderKeyFp 32 bytes, the SENDER's identity fingerprint
 * @param {CryptoKey} o.key directional AES-GCM key for this direction
 * @param {number} [o.replyToId] 0 when absent
 * @param {Uint8Array} [o.iv] test injection only
 * @param {string} [o.msgId] test injection only
 * @returns {Promise<{envelope: object, iv: Uint8Array, aad: Uint8Array, msgId: string}>}
 */
export async function encryptDmV2({
    plaintext,
    fromUserId,
    toUserId,
    senderKeyFp,
    key,
    replyToId = 0,
    iv = null,
    msgId = null
} = {}) {
    if (typeof plaintext !== 'string') {
        throw new DmV2ValidationError('Message must be a string');
    }
    if (plaintext.length === 0) {
        throw new DmV2ValidationError('Message cannot be empty');
    }

    const from = requireUserId(fromUserId, 'fromUserId');
    const to = requireUserId(toUserId, 'toUserId');
    const direction = directionLabel(from, to);
    const nonce = iv === null
        ? crypto.getRandomValues(new Uint8Array(DM_V2_IV_LENGTH))
        : requireIv(iv);
    const id = msgId === null ? newDmV2MsgId() : requireMsgId(msgId);

    const aad = dmMessageAad({
        version: DM_V2_VERSION,
        fromUserId: from,
        toUserId: to,
        senderKeyFp,
        direction,
        iv: nonce,
        replyToId
    });

    const ciphertext = await crypto.subtle.encrypt(
        {
            name: DM_V2_ALGORITHM,
            iv: nonce,
            additionalData: aad,
            tagLength: DM_V2_TAG_LENGTH
        },
        key,
        new TextEncoder().encode(plaintext)
    );

    const envelope = buildDmV2Envelope({
        ciphertext: bytesToBase64(ciphertext),
        iv: nonce,
        senderFp: senderKeyFp,
        msgId: id,
        senderId: from,
        recipientId: to
    });

    return { envelope, iv: nonce, aad, msgId: id };
}

/**
 * Decrypt a v2 envelope.
 *
 * Every AAD input is taken from the ENVELOPE the server handed us - the ids, the
 * direction, the iv - except `senderKeyFp`, which the caller supplies because it
 * is the receiver's job to choose WHICH of the sender's keys to try (section
 * 4.4's key history; the Phase 2 mayTryRetiredKey() rule decides that in 1B).
 * `replyToId` is likewise the caller-supplied stored row value, since it is
 * server-controlled metadata that the AAD must commit to.
 *
 * @param {object} o
 * @param {object} o.envelope as received
 * @param {Uint8Array} o.senderKeyFp the fingerprint of the key actually being used
 * @param {CryptoKey} o.key directional AES-GCM key for this direction
 * @param {number} [o.replyToId] stored row's reply_to_id, 0 when absent
 * @returns {Promise<string>} the plaintext
 */
export async function decryptDmV2({
    envelope,
    senderKeyFp,
    key,
    replyToId = 0
} = {}) {
    const validated = validateDmV2Envelope(envelope);

    const iv = base64ToBytes(validated.iv, 'IV');
    const fp = base64ToBytes(validated.senderFp, 'senderFp');
    const direction = directionLabel(validated.senderId, validated.recipientId);

    // The envelope's own senderFp is what the AAD committed to. If the caller
    // picked a key whose fingerprint differs, no tag will ever verify - so say so
    // now, with a message a human can act on, instead of returning a bare
    // "operation-specific failure".
    const callerFp = requireFingerprint(senderKeyFp);
    if (bytesToBase64(callerFp) !== validated.senderFp) {
        throw new DmV2ValidationError(
            'senderKeyFp does not match the envelope senderFp: the wrong sender key was selected'
        );
    }

    const aad = dmMessageAad({
        version: validated.version,
        fromUserId: validated.senderId,
        toUserId: validated.recipientId,
        senderKeyFp: fp,
        direction,
        iv,
        replyToId
    });

    const plaintext = await crypto.subtle.decrypt(
        {
            name: DM_V2_ALGORITHM,
            iv,
            additionalData: aad,
            tagLength: DM_V2_TAG_LENGTH
        },
        key,
        base64ToBytes(validated.ciphertext, 'ciphertext')
    );

    return new TextDecoder().decode(plaintext);
}

/* =========================================================
 * IV replay guard
 *
 * NOT in the design doc - added because a GCM nonce reuse is catastrophic and
 * the doc says nothing about who prevents it. It is bounded and stateless across
 * conversations. In production the wire path superseded it with the
 * persisted classifyDmV2Iv() store in dm-v2-wire.js; this class remains for
 * tests and has no production caller.
 * ========================================================= */

export class IvReplayGuard {
    /**
     * @param {number} capacity most nonces remembered per scope. Bounded on
     *   purpose: an unbounded "have I seen this before" set is a memory leak and
     *   an attacker-controlled one, since the server chooses how many messages
     *   arrive. FIFO eviction means an attacker can push a nonce out of the
     *   window, which is a known and accepted limit - the real protection is
     *   that the client GENERATES the nonce, so the server cannot choose it.
     */
    constructor(capacity = 512) {
        if (!Number.isInteger(capacity) || capacity <= 0) {
            throw new DmV2ValidationError('Invalid capacity');
        }
        this.capacity = capacity;
        this.seen = new Map();
    }

    /**
     * Record an IV for a scope (one conversation, or one key), or throw if this
     * exact nonce was already used there.
     *
     * @param {Uint8Array} iv
     * @param {string} scope
     * @throws {DmV2IvReplayError}
     */
    remember(iv, scope) {
        const nonce = requireIv(iv);
        const scopeKey = String(scope);
        // Keyed by the nonce's BYTES, not the Uint8Array identity: two equal
        // nonces are two different objects, and a Set would happily hold both.
        const nonceKey = bytesToBase64(nonce);

        let bucket = this.seen.get(scopeKey);
        if (!bucket) {
            bucket = new Set();
            this.seen.set(scopeKey, bucket);
        }

        if (bucket.has(nonceKey)) {
            throw new DmV2IvReplayError(scopeKey);
        }
        if (bucket.size >= this.capacity) {
            // FIFO: drop the oldest so the set stays bounded.
            bucket.delete(bucket.values().next().value);
        }
        bucket.add(nonceKey);
    }
}

/* =========================================================
 * Attachment meta envelope (STEP 2A.2)
 *
 * Section 3.3's dmAttachmentAad: the TEXT AAD with only the label changed, so a
 * file can never be replayed as a message and vice versa. The envelope shape and
 * the key derivation are shared with v2 text (no new HKDF info, no new key):
 * only the bytes the AAD commits to differ.
 *
 * These functions are deliberately self-contained instead of delegating to
 * dmMessageAad/encryptDmV2/decryptDmV2: the two labels are separate wire formats
 * and either must be able to change without silently moving the other. The text
 * path's bytes are pinned by KATs and were NOT touched by this step.
 * ========================================================= */

/** AAD protocol label for attachment meta. Fixed forever; distinct from the text label. */
export const DM_ATTACHMENT_AAD_LABEL = 'dm-att-v2';

/**
 * The additionalData for one attachment-meta envelope.
 *
 *     encodeFields(
 *         'dm-att-v2',   type 0,  10 bytes  protocol label
 *         version,       type 0,   1 byte   "2"
 *         fromUserId,    type 0,   decimal
 *         toUserId,      type 0,   decimal
 *         senderKeyFp,   type 1,  32 bytes  SHA-256 of the SENDER's pk
 *         direction,     type 0,   3 bytes  'a2b' | 'b2a'
 *         iv,            type 1,  12 bytes  the nonce itself
 *         replyToId,     type 0,   decimal, 0 when absent
 *     )
 *
 * The design sketch (section 3.3) also listed an `attachmentId`. It is DROPPED
 * (STEP 2A D2): it predates the STREAM format - the per-file key inside the meta
 * already binds the blob - and an unauthenticated id would repeat the msgId
 * problem (a server could swap it). The list above is final.
 *
 * @returns {Uint8Array}
 */
export function dmAttachmentAad({
    version = DM_V2_VERSION,
    fromUserId,
    toUserId,
    senderKeyFp,
    direction,
    iv,
    replyToId = 0
} = {}) {
    const v = requireVersion(version);
    if (v !== DM_V2_VERSION) {
        throw new DmV2ValidationError(
            `dmAttachmentAad is v2 only; got version ${v}`
        );
    }

    const from = requireUserId(fromUserId, 'fromUserId');
    const to = requireUserId(toUserId, 'toUserId');
    const fp = requireFingerprint(senderKeyFp);
    const nonce = requireIv(iv);
    const reply = requireReplyToId(replyToId);

    const expected = directionLabel(from, to);
    if (direction !== expected) {
        throw new DmV2ValidationError(
            `direction "${direction}" contradicts directionLabel(${from}, ${to}) = "${expected}"`
        );
    }

    return encodeFields(
        DM_ATTACHMENT_AAD_LABEL,
        String(v),
        String(from),
        String(to),
        fp,
        expected,
        nonce,
        String(reply)
    );
}

/**
 * Encrypt one attachment-meta JSON string as a v2 envelope under the
 * attachment label. Identical to encryptDmV2 except for the AAD label, so the
 * envelope shape, the version discriminator and the server's shape checks are
 * exactly the text ones.
 *
 * `iv` and `msgId` are injectable ONLY for the known-answer tests.
 *
 * @returns {Promise<{envelope: object, iv: Uint8Array, aad: Uint8Array, msgId: string}>}
 */
export async function encryptDmAttachmentV2({
    plaintext,
    fromUserId,
    toUserId,
    senderKeyFp,
    key,
    replyToId = 0,
    iv = null,
    msgId = null
} = {}) {
    if (typeof plaintext !== 'string') {
        throw new DmV2ValidationError('Message must be a string');
    }
    if (plaintext.length === 0) {
        throw new DmV2ValidationError('Message cannot be empty');
    }

    const from = requireUserId(fromUserId, 'fromUserId');
    const to = requireUserId(toUserId, 'toUserId');
    const direction = directionLabel(from, to);
    const nonce = iv === null
        ? crypto.getRandomValues(new Uint8Array(DM_V2_IV_LENGTH))
        : requireIv(iv);
    const id = msgId === null ? newDmV2MsgId() : requireMsgId(msgId);

    const aad = dmAttachmentAad({
        version: DM_V2_VERSION,
        fromUserId: from,
        toUserId: to,
        senderKeyFp,
        direction,
        iv: nonce,
        replyToId
    });

    const ciphertext = await crypto.subtle.encrypt(
        {
            name: DM_V2_ALGORITHM,
            iv: nonce,
            additionalData: aad,
            tagLength: DM_V2_TAG_LENGTH
        },
        key,
        new TextEncoder().encode(plaintext)
    );

    const envelope = buildDmV2Envelope({
        ciphertext: bytesToBase64(ciphertext),
        iv: nonce,
        senderFp: senderKeyFp,
        msgId: id,
        senderId: from,
        recipientId: to
    });

    return { envelope, iv: nonce, aad, msgId: id };
}

/**
 * Decrypt a v2 attachment-meta envelope. Same contract as decryptDmV2: every
 * AAD input comes from the envelope except `senderKeyFp`, which the caller
 * supplies because choosing WHICH of the sender's keys to try is the receiver's
 * job.
 *
 * @returns {Promise<string>} the plaintext
 */
export async function decryptDmAttachmentV2({
    envelope,
    senderKeyFp,
    key,
    replyToId = 0
} = {}) {
    const validated = validateDmV2Envelope(envelope);

    const iv = base64ToBytes(validated.iv, 'IV');
    const fp = base64ToBytes(validated.senderFp, 'senderFp');
    const direction = directionLabel(validated.senderId, validated.recipientId);

    const callerFp = requireFingerprint(senderKeyFp);
    if (bytesToBase64(callerFp) !== validated.senderFp) {
        throw new DmV2ValidationError(
            'senderKeyFp does not match the envelope senderFp: the wrong sender key was selected'
        );
    }

    const aad = dmAttachmentAad({
        version: validated.version,
        fromUserId: validated.senderId,
        toUserId: validated.recipientId,
        senderKeyFp: fp,
        direction,
        iv,
        replyToId
    });

    const plaintext = await crypto.subtle.decrypt(
        {
            name: DM_V2_ALGORITHM,
            iv,
            additionalData: aad,
            tagLength: DM_V2_TAG_LENGTH
        },
        key,
        base64ToBytes(validated.ciphertext, 'ciphertext')
    );

    return new TextDecoder().decode(plaintext);
}

/* =========================================================
 * Envelope v3 (roadmap 12.1) — spec: docs/DM_ENVELOPE_V3.md
 *
 * Same directional key derivation as v2. Differences: header msgId removed
 * (msgId moves inside the ciphertext, 16 random bytes), an authenticated
 * keyMaterial slot in header+AAD, and a payload prefix carrying msgId and a
 * revision the receiver checks (dm-v2-wire.js revision store). Senders do
 * NOT call these encoders in 12.1; a static test pins that.
 * ========================================================= */

export const DM_V3_VERSION = 3;
export const DM_V3_MSG_ID_BYTES = 16;
export const DM_V3_AAD_LABEL_TEXT = 'dm-msg-v3';
export const DM_V3_AAD_LABEL_META = 'dm-att-v3';
export const DM_V3_KEY_SCHEME = 'ecdh-v2';

const DM_V3_SCHEME_VERSION = 1;
const DM_V3_PAYLOAD_PREFIX_LENGTH = DM_V3_MSG_ID_BYTES + 4 + 1;

/** Typed v3 errors. Codes are internal; the UI renders one placeholder for all. */
export class DmV3Error extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'DmV3Error';
        this.code = code;
    }
}

export function newDmV3MsgId() {
    return crypto.getRandomValues(new Uint8Array(DM_V3_MSG_ID_BYTES));
}

function requireV3MsgId(value) {
    const bytes = toBytes(value);
    if (bytes.length !== DM_V3_MSG_ID_BYTES) {
        throw new DmV2ValidationError(
            `Invalid v3 msgId: expected ${DM_V3_MSG_ID_BYTES} bytes, got ${bytes.length}`
        );
    }
    return bytes;
}

function requireRevision(value) {
    const n = value === undefined || value === null ? 0 : Number(value);
    if (!Number.isInteger(n) || n < 0 || n > 0xFFFFFFFF) {
        throw new DmV2ValidationError('Invalid v3 revision');
    }
    return n;
}

/**
 * Validate a keyMaterial slot and return its canonical bytes:
 *   schemeVersion(u8=1) || schemeLen(u16be) || schemeUtf8
 *   || ephemeralPubLen(u16be) || ephemeralPub
 * `ephemeralPublicKey` is raw bytes here; the wire form is base64.
 */
export function dmV3KeyMaterialBytes(keyMaterial) {
    if (!keyMaterial || typeof keyMaterial !== 'object') {
        throw new DmV2ValidationError('v3 keyMaterial is required');
    }
    const { scheme } = keyMaterial;
    if (typeof scheme !== 'string' || scheme.length === 0) {
        throw new DmV2ValidationError('v3 keyMaterial.scheme is required');
    }
    const schemeBytes = new TextEncoder().encode(scheme);
    if (schemeBytes.length > 0xFFFF) {
        throw new DmV2ValidationError('v3 keyMaterial.scheme is too long');
    }
    let ephemeral = new Uint8Array(0);
    if (keyMaterial.ephemeralPublicKey !== undefined && keyMaterial.ephemeralPublicKey !== null) {
        ephemeral = toBytes(keyMaterial.ephemeralPublicKey);
        if (ephemeral.length > 0xFFFF) {
            throw new DmV2ValidationError('v3 keyMaterial ephemeralPublicKey is too long');
        }
    }
    if (scheme === DM_V3_KEY_SCHEME && ephemeral.length !== 0) {
        throw new DmV2ValidationError('v3 ecdh-v2 carries no ephemeralPublicKey');
    }
    const out = new Uint8Array(1 + 2 + schemeBytes.length + 2 + ephemeral.length);
    const view = new DataView(out.buffer);
    view.setUint8(0, DM_V3_SCHEME_VERSION);
    view.setUint16(1, schemeBytes.length, false);
    out.set(schemeBytes, 3);
    view.setUint16(3 + schemeBytes.length, ephemeral.length, false);
    out.set(ephemeral, 3 + schemeBytes.length + 2);
    return out;
}

/** Normalise a wire keyMaterial ({scheme, ephemeralPublicKey?b64}) for validation/AAD. */
function normaliseWireKeyMaterial(keyMaterial) {
    if (!keyMaterial || typeof keyMaterial !== 'object') {
        throw new DmV2ValidationError('v3 keyMaterial is required');
    }
    const normalised = { scheme: keyMaterial.scheme };
    if (keyMaterial.ephemeralPublicKey !== undefined) {
        normalised.ephemeralPublicKey = bytesToBase64(
            base64ToBytes(keyMaterial.ephemeralPublicKey, 'keyMaterial.ephemeralPublicKey')
        );
    }
    // Canonical bytes (also validates scheme/ephemeral shapes) — computed
    // from the normalised form; ephemeral bytes empty for ecdh-v2.
    dmV3KeyMaterialBytes({
        scheme: normalised.scheme,
        ephemeralPublicKey: normalised.ephemeralPublicKey
            ? base64ToBytes(normalised.ephemeralPublicKey, 'keyMaterial.ephemeralPublicKey')
            : undefined,
    });
    return normalised;
}

function dmV3Aad(label, { fromUserId, toUserId, senderKeyFp, direction, iv, replyToId = 0, keyMaterial }) {
    const from = requireUserId(fromUserId, 'fromUserId');
    const to = requireUserId(toUserId, 'toUserId');
    const fp = requireFingerprint(senderKeyFp);
    const nonce = requireIv(iv);
    const reply = requireReplyToId(replyToId);
    const expected = directionLabel(from, to);
    if (direction !== expected) {
        throw new DmV2ValidationError(
            `direction "${direction}" contradicts directionLabel(${from}, ${to}) = "${expected}"`
        );
    }
    return encodeFields(
        label,
        String(DM_V3_VERSION),
        String(from),
        String(to),
        fp,
        expected,
        nonce,
        String(reply),
        dmV3KeyMaterialBytes(keyMaterial)
    );
}

export function dmV3MessageAad(args = {}) {
    return dmV3Aad(DM_V3_AAD_LABEL_TEXT, args);
}

export function dmV3AttachmentAad(args = {}) {
    return dmV3Aad(DM_V3_AAD_LABEL_META, args);
}

/**
 * Build the v3 wire envelope. No header msgId: the msgId lives only inside
 * the encrypted payload.
 */
export function buildDmV3Envelope({
    ciphertext,
    iv,
    senderFp,
    keyMaterial = { scheme: DM_V3_KEY_SCHEME },
    senderId,
    recipientId
} = {}) {
    const from = requireUserId(senderId, 'senderId');
    const to = requireUserId(recipientId, 'recipientId');
    const nonce = requireIv(iv);
    const fp = requireFingerprint(senderFp);
    dmV3KeyMaterialBytes(keyMaterial);
    if (typeof ciphertext !== 'string' || ciphertext.length === 0) {
        throw new DmV2ValidationError('ciphertext is required');
    }
    if (ciphertext.length > MAX_CIPHERTEXT_BASE64_CHARS) {
        throw new DmV2ValidationError('Ciphertext is too large');
    }
    if (base64ToBytes(ciphertext, 'ciphertext').length > DM_V2_MAX_CIPHERTEXT_LENGTH) {
        throw new DmV2ValidationError('Ciphertext is too large');
    }
    const wireKeyMaterial = { scheme: keyMaterial.scheme };
    if (keyMaterial.ephemeralPublicKey !== undefined && keyMaterial.ephemeralPublicKey !== null) {
        wireKeyMaterial.ephemeralPublicKey = bytesToBase64(toBytes(keyMaterial.ephemeralPublicKey));
    }
    return {
        encryption: {
            version: DM_V3_VERSION,
            algorithm: DM_V2_ALGORITHM,
            iv: bytesToBase64(nonce),
            ciphertext,
            senderFp: bytesToBase64(fp),
            keyMaterial: wireKeyMaterial
        },
        senderId: from,
        recipientId: to
    };
}

/**
 * Validate a received v3 envelope. Discriminators (version, algorithm)
 * read first, as in v2. A header msgId is a hard error: v3 has none.
 *
 * @returns {object} flat {version, algorithm, iv, ciphertext, senderFp,
 *   keyMaterial:{scheme, ephemeralPublicKey?}, senderId, recipientId}
 */
export function validateDmV3Envelope(payload) {
    if (!payload || typeof payload !== 'object') {
        throw new DmV2ValidationError('Invalid encrypted message payload');
    }
    if (!payload.encryption || typeof payload.encryption !== 'object') {
        throw new DmV2ValidationError('Missing encryption payload');
    }
    const encryption = payload.encryption;
    if (encryption.version !== DM_V3_VERSION) {
        throw new DmV2ValidationError(
            `Unsupported encryption version: ${JSON.stringify(encryption.version)}`
        );
    }
    if (encryption.algorithm !== DM_V2_ALGORITHM) {
        throw new DmV2ValidationError('Unsupported encryption algorithm');
    }
    if ('msgId' in encryption) {
        throw new DmV2ValidationError('v3 envelopes carry no header msgId');
    }
    const keyMaterial = normaliseWireKeyMaterial(encryption.keyMaterial);
    const iv = requireIv(base64ToBytes(encryption.iv, 'IV'));
    const senderFp = requireFingerprint(base64ToBytes(encryption.senderFp, 'senderFp'));
    const senderId = requireUserId(payload.senderId, 'senderId');
    const recipientId = requireUserId(payload.recipientId, 'recipientId');
    if (typeof encryption.ciphertext === 'string' && encryption.ciphertext.length > MAX_CIPHERTEXT_BASE64_CHARS) {
        throw new DmV2ValidationError('Ciphertext is too large');
    }
    const ciphertextBytes = base64ToBytes(encryption.ciphertext, 'ciphertext');
    if (ciphertextBytes.length > DM_V2_MAX_CIPHERTEXT_LENGTH) {
        throw new DmV2ValidationError('Ciphertext is too large');
    }
    return {
        version: encryption.version,
        algorithm: encryption.algorithm,
        iv: bytesToBase64(iv),
        senderFp: bytesToBase64(senderFp),
        keyMaterial,
        ciphertext: bytesToBase64(ciphertextBytes),
        senderId,
        recipientId
    };
}

function requireKnownV3Scheme(keyMaterial) {
    if (!keyMaterial || keyMaterial.scheme !== DM_V3_KEY_SCHEME) {
        throw new DmV3Error('DM_V3_UNSUPPORTED', 'Unsupported v3 key scheme');
    }
}

/** Canonical payload: msgId(16) || revision(u32be) || flags(u8) || body. */
export function buildDmV3Payload({ msgIdBytes, revision = 0, flags = 0, body } = {}) {
    const id = requireV3MsgId(msgIdBytes);
    const rev = requireRevision(revision);
    if (flags !== 0) {
        throw new DmV2ValidationError('v3 payload flags must be 0 in this version');
    }
    if (!(body instanceof Uint8Array)) {
        throw new DmV2ValidationError('v3 payload body must be bytes');
    }
    const out = new Uint8Array(DM_V3_PAYLOAD_PREFIX_LENGTH + body.length);
    out.set(id, 0);
    new DataView(out.buffer).setUint32(DM_V3_MSG_ID_BYTES, rev, false);
    out.set(body, DM_V3_PAYLOAD_PREFIX_LENGTH);
    return out;
}

export function parseDmV3Payload(bytes) {
    const view = toBytes(bytes);
    if (view.length < DM_V3_PAYLOAD_PREFIX_LENGTH) {
        throw new DmV3Error('DM_V3_PAYLOAD_INVALID', 'v3 payload is truncated');
    }
    const flags = view[DM_V3_MSG_ID_BYTES + 4];
    if (flags !== 0) {
        throw new DmV3Error('DM_V3_PAYLOAD_INVALID', 'v3 payload has reserved flags set');
    }
    return {
        msgIdBytes: new Uint8Array(view.subarray(0, DM_V3_MSG_ID_BYTES)),
        revision: new DataView(view.buffer, view.byteOffset, view.byteLength)
            .getUint32(DM_V3_MSG_ID_BYTES, false),
        flags,
        body: new Uint8Array(view.subarray(DM_V3_PAYLOAD_PREFIX_LENGTH))
    };
}

async function encryptDmV3Common(label, { plaintext, fromUserId, toUserId, senderKeyFp, key, replyToId = 0, iv = null, msgIdBytes = null, revision = 0, allowEmpty = false, keyMaterial = { scheme: DM_V3_KEY_SCHEME } }) {
    if (typeof plaintext !== 'string' || (plaintext.length === 0 && !allowEmpty)) {
        throw new DmV2ValidationError('Message cannot be empty');
    }
    const from = requireUserId(fromUserId, 'fromUserId');
    const to = requireUserId(toUserId, 'toUserId');
    const direction = directionLabel(from, to);
    const nonce = iv === null ? crypto.getRandomValues(new Uint8Array(DM_V2_IV_LENGTH)) : requireIv(iv);
    const id = msgIdBytes === null ? newDmV3MsgId() : requireV3MsgId(msgIdBytes);
    const rev = requireRevision(revision);
    requireKnownV3Scheme(keyMaterial);
    const aad = dmV3Aad(label, {
        fromUserId: from, toUserId: to, senderKeyFp, direction, iv: nonce, replyToId, keyMaterial
    });
    const payload = buildDmV3Payload({
        msgIdBytes: id,
        revision: rev,
        body: new TextEncoder().encode(plaintext)
    });
    const ciphertext = await crypto.subtle.encrypt(
        { name: DM_V2_ALGORITHM, iv: nonce, additionalData: aad, tagLength: DM_V2_TAG_LENGTH },
        key,
        payload
    );
    zero(payload);
    const envelope = buildDmV3Envelope({
        ciphertext: bytesToBase64(ciphertext),
        iv: nonce,
        senderFp: senderKeyFp,
        keyMaterial,
        senderId: from,
        recipientId: to
    });
    return { envelope, iv: nonce, aad, msgIdBytes: id, revision: rev };
}

/** Encrypt one DM text message as a v3 envelope (roadmap 12.2 sender path). */
export async function encryptDmV3(args = {}) {
    return encryptDmV3Common(DM_V3_AAD_LABEL_TEXT, args);
}

/** Encrypt one attachment-meta JSON string as a v3 envelope (roadmap 12.2 sender path). */
export async function encryptDmAttachmentV3(args = {}) {
    return encryptDmV3Common(DM_V3_AAD_LABEL_META, args);
}

async function decryptDmV3Common(label, { envelope, senderKeyFp, key, replyToId = 0 }) {
    const validated = validateDmV3Envelope(envelope);
    requireKnownV3Scheme(validated.keyMaterial);
    const iv = base64ToBytes(validated.iv, 'IV');
    const fp = base64ToBytes(validated.senderFp, 'senderFp');
    const direction = directionLabel(validated.senderId, validated.recipientId);
    const callerFp = requireFingerprint(senderKeyFp);
    if (bytesToBase64(callerFp) !== validated.senderFp) {
        throw new DmV2ValidationError(
            'senderKeyFp does not match the envelope senderFp: the wrong sender key was selected'
        );
    }
    const aad = dmV3Aad(label, {
        fromUserId: validated.senderId,
        toUserId: validated.recipientId,
        senderKeyFp: fp,
        direction,
        iv,
        replyToId,
        keyMaterial: {
            scheme: validated.keyMaterial.scheme,
            ephemeralPublicKey: validated.keyMaterial.ephemeralPublicKey
                ? base64ToBytes(validated.keyMaterial.ephemeralPublicKey, 'keyMaterial.ephemeralPublicKey')
                : undefined
        }
    });
    const plaintextBytes = new Uint8Array(await crypto.subtle.decrypt(
        { name: DM_V2_ALGORITHM, iv, additionalData: aad, tagLength: DM_V2_TAG_LENGTH },
        key,
        base64ToBytes(validated.ciphertext, 'ciphertext')
    ));
    const parsed = parseDmV3Payload(plaintextBytes);
    zero(plaintextBytes);
    return {
        plaintext: new TextDecoder().decode(parsed.body),
        msgIdBytes: parsed.msgIdBytes,
        revision: parsed.revision
    };
}

/** Decrypt a v3 text envelope. Returns the payload msgId/revision alongside plaintext. */
export async function decryptDmV3(args = {}) {
    return decryptDmV3Common(DM_V3_AAD_LABEL_TEXT, args);
}

/** Decrypt a v3 attachment-meta envelope. */
export async function decryptDmAttachmentV3(args = {}) {
    return decryptDmV3Common(DM_V3_AAD_LABEL_META, args);
}

export function isDmV3KnownScheme(keyMaterial) {
    return Boolean(keyMaterial) && keyMaterial.scheme === DM_V3_KEY_SCHEME;
}

/* =========================================================
 * DEVIATIONS FROM THE DESIGN DOC
 *
 * 1. Section 3.3 states the AAD is "worst case ... 109 bytes" for 10-digit ids.
 *    The layout it specifies, encoded the way encodeFields actually encodes,
 *    is 40 bytes of framing (8 fields x 5) + 9 + 1 + 10 + 10 + 32 + 3 + 12 + 10
 *    = 127 bytes. 109 is not reachable from the specified field list; it looks
 *    like the replyToId field (5 + 10 = 15) and part of another field were not
 *    counted. This module implements the NORMATIVE layout exactly and lets the
 *    length fall where the layout puts it. tests/dm-v2.test.mjs asserts the
 *    exact length of a worked example so the number is pinned rather than
 *    assumed. The doc's figure should be corrected.
 *
 * 2. Section 3.3's dmAttachmentAad is implemented (STEP 2A.2) under the label
 *    'dm-att-v2'. The sketch's `attachmentId` field is DROPPED (STEP 2A D2): it
 *    predates the STREAM format (the per-file key inside the meta already binds
 *    the blob) and an unauthenticated id would repeat the msgId problem. Field
 *    order is otherwise the text AAD's, only the label changed.
 *    attachment-crypto.js remains dead code and keeps its existing key.
 * ========================================================= */

/** Byte size of one AAD, for callers that need a bound. Derived, not a constant. */
export function dmV2AadLength({
    version = DM_V2_VERSION,
    fromUserId,
    toUserId,
    senderKeyFp,
    direction,
    iv,
    replyToId = 0
} = {}) {
    return dmMessageAad({
        version, fromUserId, toUserId, senderKeyFp, direction, iv, replyToId
    }).length;
}

/** Exposed for tests: the AAD label, so a test can assert it is not silently changed. */
export const DM_V2_AAD_LABEL = AAD_LABEL;
export { zero };