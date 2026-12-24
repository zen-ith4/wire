// public/js/crypto/groups/signing.js
//
// Per-message sender authentication primitive (Phase C1).
//
// AES-GCM under a Sender Key is symmetric: every member who holds Alice's Sender
// Key can produce a ciphertext that authenticates as "Alice's key". To make a
// message attributable to ONE device, every group message is additionally signed
// with a signing key that exists only on the device that owns the Sender Key.
//
//   algorithm   ECDSA over P-256 with SHA-256 (WebCrypto only)
//   signature   raw IEEE P1363 r||s, exactly 64 bytes
//   public key  raw uncompressed point, exactly 65 bytes (0x04 || X || Y)
//
// This module is a pure primitive: it knows nothing about KDMs, storage, the
// replay seen-set or the UI. Later steps (C2/C3) wire it in.
//
// Fail closed: verifyMessage() never throws and returns false for ANY malformed
// input (wrong signature length, unusable key, bad field); importVerifyKey()
// throws a SigningFormatError for a malformed public key so the caller can map it
// to "unverified" instead of letting an exception reach the thread renderer.
//
// What is signed (encodeSignedBytes): length-prefixed fields, in this order,
// starting with a domain-separation label:
//
//   "wire-group-msg-sig/v1", groupId, senderKeyId, counter, iv (12 raw bytes),
//   ciphertext (raw bytes incl. the GCM tag, i.e. the DECODED bytes, never the
//   base64 text, which is not canonical), replyToId (decimal text, or the
//   raw-empty field for "no reply"), attachment (raw bytes, empty today), and
//   — ONLY when the message mentions someone — mentions (decimal user ids
//   joined by commas, e.g. "5,12"). The mentions field is conditionally
//   appended: absent means it is not there at all, so a message without
//   mentions keeps byte-identical signed bytes to every message signed
//   before mentions existed (see docs/GROUP_MENTIONS_DESIGN.md).
//
// The attachment slot binds an attachment to its message: when a group
// attachment is present the slot carries 40 bytes (SHA-256(attIv ||
// ciphertext) || plaintextLength) built by buildAttachmentSlot below, and
// the receiver recomputes it (attachment-crypto.js); when there is no
// attachment the slot is the raw-empty field. That binding is what stops
// a member holding the Sender Key from swapping in a different file under
// a signed message.
//
// ECDSA signatures are malleable ((r, n-s) also verifies; WebCrypto does not
// enforce low-S). That cannot create a second accepted message: acceptance is
// keyed by (senderKeyId, full nonce) in the replay seen-set
// (sender-key-store.js claimNonce), so a re-signed copy of the same ciphertext is
// the same message ('same' ref) or a replay ('conflict'), never a new one.

import { encodeFields } from './codec.js';

export const SIG_LABEL = 'wire-group-msg-sig/v1';
export const SIGNATURE_LENGTH = 64;
export const PUBLIC_KEY_LENGTH = 65;

const IV_LENGTH = 12;
const EMPTY = new Uint8Array(0);
const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN_PARAMS = { name: 'ECDSA', hash: 'SHA-256' };

export class SigningFormatError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SigningFormatError';
    }
}

function isPositiveSafeInt(n) {
    return Number.isSafeInteger(n) && n > 0;
}

/**
 * Canonicalises a mentions list: returns a new array of positive safe-integer
 * user ids, deduplicated and sorted ascending, or null when there are no
 * mentions (absent, null, or an empty array). Throws SigningFormatError for
 * anything else (non-array, non-integer, non-positive element), so both the
 * signer and the verifier canonicalise identically and the wire value and
 * the signed value can never disagree.
 *
 * @param {unknown} mentions
 * @returns {number[]|null}
 */
export function normalizeMentions(mentions) {
    if (mentions === null || mentions === undefined) return null;
    if (!Array.isArray(mentions)) throw new SigningFormatError('Invalid mentions');
    const ids = [];
    for (const id of mentions) {
        if (!isPositiveSafeInt(id)) throw new SigningFormatError('Invalid mentions');
        ids.push(id);
    }
    const sorted = [...new Set(ids)].sort((a, b) => a - b);
    return sorted.length ? sorted : null;
}

/**
 * Canonical, unambiguous byte string that is signed / verified.
 * Throws SigningFormatError on any field that is not exactly of the expected shape.
 *
 * @param {object} f
 * @param {number} f.groupId positive integer
 * @param {string} f.senderKeyId non-empty string
 * @param {number} f.counter non-negative integer
 * @param {Uint8Array} f.iv 12 bytes
 * @param {Uint8Array} f.ciphertext raw decoded ciphertext (non-empty)
 * @param {number|null} [f.replyToId] positive integer, or null for "not a reply"
 * @param {Uint8Array} [f.attachment] 40-byte attachment binding, or empty/absent
 * @param {number[]|null} [f.mentions] mentioned user ids (see normalizeMentions);
 *   appended as a final field ONLY when non-empty — absent means the field is
 *   not there at all, so messages without mentions keep byte-identical bytes.
 * @returns {Uint8Array}
 */
export function encodeSignedBytes(f) {
    if (!f || typeof f !== 'object') throw new SigningFormatError('Missing signed fields');

    const { groupId, senderKeyId, counter, iv, ciphertext } = f;
    const replyToId = f.replyToId === undefined ? null : f.replyToId;
    const attachment = f.attachment === undefined ? EMPTY : f.attachment;
    const mentions = normalizeMentions(f.mentions);

    if (!isPositiveSafeInt(groupId)) throw new SigningFormatError('Invalid groupId');
    if (typeof senderKeyId !== 'string' || !senderKeyId) throw new SigningFormatError('Invalid senderKeyId');
    if (!Number.isSafeInteger(counter) || counter < 0) throw new SigningFormatError('Invalid counter');
    if (!(iv instanceof Uint8Array) || iv.length !== IV_LENGTH) throw new SigningFormatError('Invalid iv');
    if (!(ciphertext instanceof Uint8Array) || ciphertext.length === 0) throw new SigningFormatError('Invalid ciphertext');
    if (replyToId !== null && !isPositiveSafeInt(replyToId)) throw new SigningFormatError('Invalid reply_to_id');
    if (!(attachment instanceof Uint8Array)) throw new SigningFormatError('Invalid attachment slot');

    const fields = [
        SIG_LABEL,
        groupId,
        senderKeyId,
        counter,
        iv,
        ciphertext,
        // "no reply" is a RAW empty field (type byte 1), a reply is decimal TEXT
        // (type byte 0): the two can never encode to the same bytes.
        replyToId === null ? EMPTY : String(replyToId),
        attachment,
    ];
    // Conditionally appended: present only when someone is mentioned, so a
    // message without mentions produces byte-identical bytes to the
    // pre-mentions format (the known-answer vectors depend on this).
    if (mentions !== null) fields.push(mentions.join(','));

    return encodeFields(...fields);
}

/**
 * Concatenates Uint8Arrays into a single Uint8Array.
 */
function concatBytes(...parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

/**
 * Builds the 40-byte attachment slot that is bound into the signed bytes of a
 * group message carrying a file.
 *
 * slot = SHA-256(iv || ciphertext)  ||  plaintextLength (8-byte big-endian)
 *
 * `iv` and `ciphertext` are the canonical (decoded) bytes: the 12-byte file
 * nonce and the raw AES-256-GCM output (ciphertext + 16-byte tag), never the
 * base64 text. `plaintextLength` is the original plaintext length in bytes.
 *
 * @param {object} f
 * @param {Uint8Array} f.iv 12 bytes
 * @param {Uint8Array} f.ciphertext raw decoded ciphertext, length >= 16
 * @param {number} f.plaintextLength safe non-negative integer; must equal ciphertext.length - 16
 * @returns {Promise<Uint8Array>} exactly 40 bytes
 * @throws {SigningFormatError} on any malformed input
 */
export async function buildAttachmentSlot({ iv, ciphertext, plaintextLength }) {
    if (!(iv instanceof Uint8Array) || iv.length !== IV_LENGTH) throw new SigningFormatError('Invalid attachment iv');
    if (!(ciphertext instanceof Uint8Array) || ciphertext.length < 16) throw new SigningFormatError('Invalid attachment ciphertext');
    if (!Number.isSafeInteger(plaintextLength) || plaintextLength < 0) throw new SigningFormatError('Invalid attachment plaintext length');
    if (ciphertext.length !== plaintextLength + 16) throw new SigningFormatError('Attachment ciphertext length does not equal plaintext length + GCM tag');
    const digest = await crypto.subtle.digest({ name: 'SHA-256' }, concatBytes(iv, ciphertext));
    const slot = new Uint8Array(40);
    slot.set(new Uint8Array(digest));
    new DataView(slot.buffer).setBigUint64(32, BigInt(plaintextLength), false);
    return slot;
}

/**
 * Generates a fresh signing key pair for ONE Sender Key.
 *
 * The private key is returned EXTRACTABLE on purpose: C2 exports it once (PKCS#8)
 * to persist it wrapped (same mechanism as the Sender Key) and immediately
 * re-imports a NON-extractable copy for use; the extractable handle and the
 * exported bytes are dropped/zeroed right after. Nothing here persists anything.
 *
 * @returns {Promise<{privateKey: CryptoKey, publicKeyRaw: Uint8Array}>}
 */
export async function generateSigningKeyPair() {
    const pair = await crypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify']);
    const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));

    if (publicKeyRaw.length !== PUBLIC_KEY_LENGTH || publicKeyRaw[0] !== 0x04) {
        throw new Error('Unexpected P-256 public key encoding');
    }

    return { privateKey: pair.privateKey, publicKeyRaw };
}

/**
 * Imports a peer's raw public key as a non-extractable verify-only key.
 * Fails closed: wrong length, wrong first byte, or a point that is not on the
 * curve all throw SigningFormatError (WebCrypto validates the point).
 *
 * @param {Uint8Array} publicKeyRaw 65 bytes, 0x04 || X || Y
 * @returns {Promise<CryptoKey>}
 */
export async function importVerifyKey(publicKeyRaw) {
    if (!(publicKeyRaw instanceof Uint8Array) || publicKeyRaw.length !== PUBLIC_KEY_LENGTH) {
        throw new SigningFormatError('Signing public key must be 65 bytes');
    }

    if (publicKeyRaw[0] !== 0x04) {
        throw new SigningFormatError('Signing public key must be an uncompressed point');
    }

    try {
        return await crypto.subtle.importKey('raw', publicKeyRaw, ALGORITHM, false, ['verify']);
    } catch {
        throw new SigningFormatError('Signing public key is not a valid P-256 point');
    }
}

/**
 * Exports an EXTRACTABLE signing private key as PKCS#8 bytes (138 bytes), for
 * wrapping into IndexedDB. The caller must zero() the returned buffer as soon as
 * it has been wrapped and must drop the extractable key handle.
 *
 * @param {CryptoKey} privateKey
 * @returns {Promise<Uint8Array>}
 */
export async function exportSigningPrivateKey(privateKey) {
    return new Uint8Array(await crypto.subtle.exportKey('pkcs8', privateKey));
}

/**
 * Imports PKCS#8 bytes as a NON-extractable, sign-only key: the only form in
 * which a signing private key is ever kept in memory after it was stored.
 * Fails closed with SigningFormatError.
 *
 * @param {Uint8Array} pkcs8
 * @returns {Promise<CryptoKey>}
 */
export async function importSigningPrivateKey(pkcs8) {
    if (!(pkcs8 instanceof Uint8Array) || pkcs8.length === 0) {
        throw new SigningFormatError('Invalid signing private key encoding');
    }

    try {
        return await crypto.subtle.importKey('pkcs8', pkcs8, ALGORITHM, false, ['sign']);
    } catch {
        throw new SigningFormatError('Signing private key is not a valid P-256 key');
    }
}

/**
 * True iff `privateKey` is the private half of `verifyKey` (sign a random probe,
 * verify it). Used when a stored signing key is restored, so a row whose private
 * key and public key do not belong together is never used for sending.
 *
 * @param {CryptoKey} privateKey
 * @param {CryptoKey} verifyKey
 * @returns {Promise<boolean>}
 */
export async function signingKeyMatchesPublic(privateKey, verifyKey) {
    try {
        const probe = crypto.getRandomValues(new Uint8Array(32));
        const sig = await crypto.subtle.sign(SIGN_PARAMS, privateKey, probe);

        return (await crypto.subtle.verify(SIGN_PARAMS, verifyKey, sig, probe)) === true;
    } catch {
        return false;
    }
}

/**
 * @param {CryptoKey} privateKey ECDSA P-256 private key (sign usage)
 * @param {object} fields see encodeSignedBytes
 * @returns {Promise<Uint8Array>} exactly 64 bytes (raw r||s)
 */
export async function signMessage(privateKey, fields) {
    if (!(privateKey instanceof CryptoKey) || privateKey.type !== 'private') {
        throw new SigningFormatError('Invalid signing key');
    }

    const bytes = encodeSignedBytes(fields);
    const sig = new Uint8Array(await crypto.subtle.sign(SIGN_PARAMS, privateKey, bytes));

    if (sig.length !== SIGNATURE_LENGTH) {
        throw new Error('Unexpected signature length');
    }

    return sig;
}

/**
 * Verifies a signature over the canonical bytes of `fields`.
 * NEVER throws: any malformed input (key, signature or fields) is `false`.
 *
 * @param {CryptoKey} verifyKey from importVerifyKey()
 * @param {Uint8Array} signature exactly 64 bytes
 * @param {object} fields see encodeSignedBytes
 * @returns {Promise<boolean>}
 */
export async function verifyMessage(verifyKey, signature, fields) {
    try {
        if (!(verifyKey instanceof CryptoKey) || verifyKey.type !== 'public') return false;
        if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_LENGTH) return false;

        const bytes = encodeSignedBytes(fields);

        return (await crypto.subtle.verify(SIGN_PARAMS, verifyKey, signature, bytes)) === true;
    } catch {
        return false;
    }
}
