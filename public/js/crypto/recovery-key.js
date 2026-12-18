// public/js/crypto/recovery-key.js
//
// Roadmap 11.1: the Recovery Key format and crypto module (client side
// only). Spec: docs/RECOVERY_KEY_DESIGN.md.
//
// A Recovery Key is 32 random bytes shown to the user once, in Crockford
// base32 text form with a CRC-16 checksum. HKDF-SHA-256 under two distinct
// labels derives a client-only wrap key and a server-bound auth output.
// The wrap key AES-256-GCM-encrypts a versioned container (today: the
// identity private key as PKCS#8) under AAD binding purpose, format
// version, user id and the identity public key.
//
// WIRED IN (roadmaps 11.2 and 11.3): the ONLY app importer of this module is
// public/js/crypto/recovery-service.js (a static test pins that the test
// suite is the only other importer, and pins that no app code imports the
// deterministic-IV test export below). Enrolment/replace/remove live in that
// service, as do the three unauthenticated recovery-login steps: the server
// never sees this key text, only the HKDF-derived recoveryAuthKey, and the
// identity is unwrapped and re-wrapped locally under the new password.
//
// Pure crypto module in the style of credentials.js/identity.js: no DOM,
// no storage, no network. Secrets are never logged.

import { bytesToBase64, base64ToBytes, encodeFields, zero } from './groups/codec.js';
import { encryptBytes, decryptBytes } from './groups/aead.js';

export const RECOVERY_KEY_BYTES = 32;
export const RECOVERY_KEY_TEXT_LENGTH = 55;
export const RECOVERY_FORMAT_VERSION = 1;
export const RECOVERY_WRAP_INFO_LABEL = 'Wire-Recovery-Wrap-v1';
export const RECOVERY_AUTH_INFO_LABEL = 'Wire-Recovery-Auth-v1';
export const RECOVERY_AAD_PURPOSE = 'Wire-Recovery-Key-v1';
export const RECOVERY_CONTAINER_MAGIC = 'WRC1';

/** Container entry types. 2 and 3 are reserved (future FS), not implemented. */
export const RECOVERY_ENTRY_IDENTITY = 1;
export const RECOVERY_ENTRY_SIGNING = 2;
export const RECOVERY_ENTRY_PREKEY_WRAP = 3;

const KNOWN_ENTRY_TYPES = new Set([RECOVERY_ENTRY_IDENTITY]);
const ENTRY_FLAG_MUST_UNDERSTAND = 0x01;

const BASE32_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const BASE32_VALUES = new Map([...BASE32_ALPHABET].map((c, i) => [c, i]));
const IV_LENGTH = 12;
const HKDF_SALT = new Uint8Array(32); // codebase convention (credentials.js)

export class RecoveryKeyError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'RecoveryKeyError';
        this.code = code;
    }
}

function fail(code, message) {
    throw new RecoveryKeyError(code, message);
}

/** The one generic unwrap failure: wrong key, wrong user, wrong public
 *  key, wrong version and tampering are indistinguishable to callers. */
function unwrapFailed() {
    fail('ERR_RECOVERY_UNWRAP_FAILED', 'Recovery failed: the key does not open this record.');
}

/* =========================================================
 * Recovery Key bytes and text form
 * ========================================================= */

export function generateRecoveryKeyBytes() {
    return crypto.getRandomValues(new Uint8Array(RECOVERY_KEY_BYTES));
}

function validateKeyBytes(keyBytes) {
    if (!(keyBytes instanceof Uint8Array) || keyBytes.length !== RECOVERY_KEY_BYTES) {
        fail('ERR_RECOVERY_KEY_LENGTH', `Recovery Key must be ${RECOVERY_KEY_BYTES} bytes.`);
    }
    return keyBytes;
}

/** CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no final XOR. */
export function recoveryKeyCrc16(bytes) {
    let crc = 0xFFFF;
    for (const byte of bytes) {
        crc ^= byte << 8;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) : (crc << 1);
            crc &= 0xFFFF;
        }
    }
    return crc;
}

function encodeBase32(bytes) {
    let acc = 0;
    let accBits = 0;
    let out = '';
    for (const byte of bytes) {
        acc = (acc << 8) | byte;
        accBits += 8;
        while (accBits >= 5) {
            accBits -= 5;
            out += BASE32_ALPHABET[(acc >> accBits) & 31];
        }
        acc &= (1 << accBits) - 1;
    }
    if (accBits > 0) {
        out += BASE32_ALPHABET[(acc << (5 - accBits)) & 31];
    }
    return out;
}

function decodeBase32(text) {
    const bytes = [];
    let acc = 0;
    let accBits = 0;
    for (const ch of text) {
        acc = (acc << 5) | BASE32_VALUES.get(ch);
        accBits += 5;
        while (accBits >= 8) {
            accBits -= 8;
            bytes.push((acc >> accBits) & 0xFF);
        }
        acc &= (1 << accBits) - 1;
    }
    return { bytes: Uint8Array.from(bytes), trailingBits: acc, trailingBitCount: accBits };
}

/** 32 key bytes -> canonical text form (groups of 4, hyphen-joined). */
export function formatRecoveryKeyText(keyBytes) {
    validateKeyBytes(keyBytes);
    const crc = recoveryKeyCrc16(keyBytes);
    const payload = new Uint8Array(RECOVERY_KEY_BYTES + 2);
    payload.set(keyBytes, 0);
    payload[RECOVERY_KEY_BYTES] = (crc >> 8) & 0xFF;
    payload[RECOVERY_KEY_BYTES + 1] = crc & 0xFF;
    const raw = encodeBase32(payload);
    const groups = [];
    for (let i = 0; i < raw.length; i += 4) groups.push(raw.slice(i, i + 4));
    return groups.join('-');
}

/**
 * Text (or bytes) -> 32 key bytes (a copy the caller owns and should zero).
 * Distinct typed errors, raised before any server call could happen:
 * ERR_RECOVERY_KEY_LENGTH (wrong normalised length),
 * ERR_RECOVERY_KEY_CHARACTER (outside the Crockford alphabet),
 * ERR_RECOVERY_KEY_CHECKSUM (CRC mismatch or non-canonical final char),
 * ERR_RECOVERY_KEY_WRONG_KIND (text starts with the Secret Key prefix WSK1).
 *
 * Normalisation is ASCII-only (roadmap 11.2 follow-up): only the ASCII
 * hyphen-minus and ASCII whitespace are stripped, and upper-casing is
 * ASCII-only. Any non-ASCII character — including ones whose Unicode
 * uppercase mapping lands in the alphabet, such as U+017F LATIN SMALL
 * LETTER LONG S (uppercases to 'S') — is rejected with
 * ERR_RECOVERY_KEY_CHARACTER rather than being normalised into a valid
 * character. A non-ASCII character therefore fails distinctly even when
 * the stripped length happens to be wrong too.
 */
export function parseRecoveryKey(keyOrText) {
    if (keyOrText instanceof Uint8Array) {
        validateKeyBytes(keyOrText);
        return new Uint8Array(keyOrText);
    }
    if (typeof keyOrText !== 'string') {
        fail('ERR_RECOVERY_KEY_LENGTH', 'Recovery Key must be text or 32 bytes.');
    }
    const stripped = keyOrText.replace(/[- \t\n\r\f\v]/g, '');
    if (/[^\x00-\x7F]/.test(stripped)) {
        fail('ERR_RECOVERY_KEY_CHARACTER', 'Recovery Key contains a character that is not in the recovery alphabet.');
    }
    const normalised = stripped.replace(/[a-z]/g, (c) => c.toUpperCase());
    if (normalised.startsWith('WSK1')) {
        fail('ERR_RECOVERY_KEY_WRONG_KIND', 'This looks like a Secret Key, not a Recovery Key.');
    }
    if (normalised.length !== RECOVERY_KEY_TEXT_LENGTH) {
        fail('ERR_RECOVERY_KEY_LENGTH', `Recovery Key text must be ${RECOVERY_KEY_TEXT_LENGTH} characters.`);
    }
    for (const ch of normalised) {
        if (!BASE32_VALUES.has(ch)) {
            fail('ERR_RECOVERY_KEY_CHARACTER', 'Recovery Key contains a character that is not in the recovery alphabet.');
        }
    }
    const { bytes, trailingBits } = decodeBase32(normalised);
    if (trailingBits !== 0) {
        fail('ERR_RECOVERY_KEY_CHECKSUM', 'Recovery Key checksum does not match.');
    }
    const keyBytes = bytes.subarray(0, RECOVERY_KEY_BYTES);
    const crcRead = (bytes[RECOVERY_KEY_BYTES] << 8) | bytes[RECOVERY_KEY_BYTES + 1];
    const crcOk = crcRead === recoveryKeyCrc16(keyBytes);
    const copy = new Uint8Array(keyBytes);
    zero(bytes);
    if (!crcOk) {
        zero(copy);
        fail('ERR_RECOVERY_KEY_CHECKSUM', 'Recovery Key checksum does not match.');
    }
    return copy;
}

/* =========================================================
 * Key derivation (HKDF-SHA-256, codebase zero-salt convention)
 * ========================================================= */

/**
 * @returns {Promise<{wrapKeyBytes: Uint8Array, recoveryAuthKeyBytes: Uint8Array}>}
 * Both caller-owned; zero them when done (wrapKeyBytes first).
 */
export async function deriveRecoveryKeys(keyBytes) {
    validateKeyBytes(keyBytes);
    const ikm = await crypto.subtle.importKey('raw', keyBytes, { name: 'HKDF' }, false, ['deriveBits']);
    const derive = async (infoLabel) => new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: new TextEncoder().encode(infoLabel) },
        ikm,
        256,
    ));
    const wrapKeyBytes = await derive(RECOVERY_WRAP_INFO_LABEL);
    const recoveryAuthKeyBytes = await derive(RECOVERY_AUTH_INFO_LABEL);
    return { wrapKeyBytes, recoveryAuthKeyBytes };
}

/* =========================================================
 * Container: canonical binary TLV (see RECOVERY_KEY_DESIGN.md)
 * ========================================================= */

function validateEntry(entry) {
    if (!entry || !Number.isInteger(entry.type) || entry.type < 0 || entry.type > 255) {
        fail('ERR_RECOVERY_INPUT', 'Container entry type must be an integer 0..255.');
    }
    if (!(entry.data instanceof Uint8Array)) {
        fail('ERR_RECOVERY_INPUT', 'Container entry data must be bytes.');
    }
    if (entry.flags !== undefined && entry.flags !== 0 && entry.flags !== ENTRY_FLAG_MUST_UNDERSTAND) {
        fail('ERR_RECOVERY_INPUT', 'Container entry flags may only set MUST-UNDERSTAND.');
    }
}

export function buildRecoveryContainer(entries) {
    if (!Array.isArray(entries)) fail('ERR_RECOVERY_INPUT', 'Container entries must be an array.');
    const seen = new Set();
    let total = 4 + 1 + 2;
    for (const entry of entries) {
        validateEntry(entry);
        if (seen.has(entry.type)) fail('ERR_CONTAINER_DUPLICATE', 'Duplicate container entry type.');
        seen.add(entry.type);
        total += 1 + 1 + 4 + entry.data.length;
    }
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    out.set(new TextEncoder().encode(RECOVERY_CONTAINER_MAGIC), 0);
    view.setUint8(4, RECOVERY_FORMAT_VERSION);
    view.setUint16(5, entries.length, false);
    let offset = 7;
    for (const entry of entries) {
        view.setUint8(offset, entry.type);
        view.setUint8(offset + 1, entry.flags ?? 0);
        view.setUint32(offset + 2, entry.data.length, false);
        out.set(entry.data, offset + 6);
        offset += 6 + entry.data.length;
    }
    return out;
}

export function parseRecoveryContainer(bytes) {
    if (!(bytes instanceof Uint8Array)) fail('ERR_CONTAINER_FORMAT', 'Container must be bytes.');
    if (bytes.length < 7) fail('ERR_CONTAINER_TRUNCATED', 'Container is truncated.');
    const magic = new TextDecoder().decode(bytes.subarray(0, 4));
    if (magic !== RECOVERY_CONTAINER_MAGIC) fail('ERR_CONTAINER_FORMAT', 'Container magic does not match.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint8(4);
    if (version !== RECOVERY_FORMAT_VERSION) fail('ERR_CONTAINER_FORMAT', 'Container version is not supported.');
    const count = view.getUint16(5, false);
    const entries = [];
    const seen = new Set();
    let offset = 7;
    for (let i = 0; i < count; i++) {
        if (offset + 6 > bytes.length) fail('ERR_CONTAINER_TRUNCATED', 'Container entry is truncated.');
        const type = view.getUint8(offset);
        const flags = view.getUint8(offset + 1);
        if (flags & ~ENTRY_FLAG_MUST_UNDERSTAND) {
            fail('ERR_CONTAINER_FLAGS', 'Container entry has reserved flag bits set.');
        }
        const length = view.getUint32(offset + 2, false);
        const dataStart = offset + 6;
        if (dataStart + length > bytes.length) fail('ERR_CONTAINER_TRUNCATED', 'Container entry data is truncated.');
        if (seen.has(type)) fail('ERR_CONTAINER_DUPLICATE', 'Duplicate container entry type.');
        seen.add(type);
        const mustUnderstand = (flags & ENTRY_FLAG_MUST_UNDERSTAND) !== 0;
        if (mustUnderstand && !KNOWN_ENTRY_TYPES.has(type)) {
            const err = new RecoveryKeyError(
                'ERR_CONTAINER_UNKNOWN_MUST_UNDERSTAND',
                'Container has an entry type this version does not understand.',
            );
            err.entryType = type;
            throw err;
        }
        entries.push({ type, mustUnderstand, data: new Uint8Array(bytes.subarray(dataStart, dataStart + length)) });
        offset = dataStart + length;
    }
    if (offset !== bytes.length) fail('ERR_CONTAINER_TRAILING', 'Container has trailing bytes.');
    return { version, entries };
}

/* =========================================================
 * AAD, public-key correspondence, wrap / unwrap
 * ========================================================= */

function canonicalUserId(userId) {
    if (typeof userId === 'number') {
        if (!Number.isInteger(userId) || userId < 0) fail('ERR_RECOVERY_INPUT', 'User id must be a non-negative integer or text.');
        return String(userId);
    }
    if (typeof userId === 'string' && userId.length > 0) return userId;
    fail('ERR_RECOVERY_INPUT', 'User id must be a non-negative integer or text.');
}

function identityPublicKeyBytesFrom(identityPublicKey) {
    if (identityPublicKey instanceof Uint8Array) {
        if (identityPublicKey.length !== 32) fail('ERR_RECOVERY_INPUT', 'Identity public key must be 32 bytes.');
        return identityPublicKey;
    }
    if (typeof identityPublicKey === 'string') {
        let bytes;
        try { bytes = base64ToBytes(identityPublicKey); } catch { fail('ERR_RECOVERY_INPUT', 'Identity public key is not valid base64.'); }
        if (bytes.length !== 32) fail('ERR_RECOVERY_INPUT', 'Identity public key must be 32 bytes.');
        return bytes;
    }
    fail('ERR_RECOVERY_INPUT', 'Identity public key must be 32 bytes or base64 text.');
}

function recoveryAad(userId, identityPublicKeyBytes) {
    return encodeFields(RECOVERY_AAD_PURPOSE, RECOVERY_FORMAT_VERSION, canonicalUserId(userId), identityPublicKeyBytes);
}

/**
 * The X25519 public key bytes for a PKCS#8 private key — the same method as
 * publicKeyFromPkcs8 in credential-migration.js (import the private key,
 * export the public half), returning raw bytes instead of base64.
 */
export async function publicKeyBytesFromPkcs8(pkcs8) {
    if (!(pkcs8 instanceof Uint8Array) || pkcs8.length === 0) {
        fail('ERR_RECOVERY_INPUT', 'Identity private key must be PKCS#8 bytes.');
    }
    // Same method as publicKeyFromPkcs8 in credential-migration.js: import
    // the private key extractable and read the public half from its JWK.
    const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, true, ['deriveBits']);
    const jwk = await crypto.subtle.exportKey('jwk', key);
    const x = String(jwk.x || '').replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(x + '='.repeat((4 - (x.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

async function importWrapKey(wrapKeyBytes, usages) {
    return crypto.subtle.importKey('raw', wrapKeyBytes, { name: 'AES-GCM', length: 256 }, false, usages);
}

/**
 * Shared wrap implementation. `ivOverride` is undefined on the production
 * path (fresh random IV from encryptBytes) and is only ever supplied by
 * the test-only export below.
 */
async function wrapRecoveryContainerInternal({ recoveryKeyBytes, userId, identityPublicKey, identityPrivateKeyPkcs8, extraEntries = [] }, ivOverride) {
    validateKeyBytes(recoveryKeyBytes);
    const publicBytes = identityPublicKeyBytesFrom(identityPublicKey);
    if (!(identityPrivateKeyPkcs8 instanceof Uint8Array) || identityPrivateKeyPkcs8.length === 0) {
        fail('ERR_RECOVERY_INPUT', 'Identity private key must be PKCS#8 bytes.');
    }
    const derivedPublic = await publicKeyBytesFromPkcs8(identityPrivateKeyPkcs8);
    if (!bytesEqual(derivedPublic, publicBytes)) {
        fail('ERR_RECOVERY_INPUT', 'Identity private key does not correspond to the supplied public key.');
    }
    if (!Array.isArray(extraEntries)) fail('ERR_RECOVERY_INPUT', 'extraEntries must be an array.');
    for (const entry of extraEntries) {
        validateEntry(entry);
        if (entry.type === RECOVERY_ENTRY_IDENTITY) fail('ERR_RECOVERY_INPUT', 'extraEntries must not repeat the identity entry.');
    }

    const container = buildRecoveryContainer([
        { type: RECOVERY_ENTRY_IDENTITY, flags: ENTRY_FLAG_MUST_UNDERSTAND, data: identityPrivateKeyPkcs8 },
        ...extraEntries,
    ]);
    const { wrapKeyBytes } = await deriveRecoveryKeys(recoveryKeyBytes);
    try {
        const key = await importWrapKey(wrapKeyBytes, ['encrypt']);
        const { iv: ivB64, ciphertext } = await encryptBytes(
            key,
            container,
            ivOverride,
            recoveryAad(userId, publicBytes),
        );
        return { version: RECOVERY_FORMAT_VERSION, iv: ivB64, ciphertext };
    } finally {
        zero(wrapKeyBytes);
        zero(container);
    }
}

/**
 * Wrap the identity private key (PKCS#8) under a Recovery Key, with a
 * fresh random IV. Production entry point (roadmap 11.2): it does NOT
 * accept an `iv` from callers — an `iv` property passed in the argument
 * object is ignored — so nonce reuse cannot be introduced by app code.
 * Refuses if the private key does not correspond to the supplied public
 * key, so an unusable record is never created.
 *
 * @returns {Promise<{version: number, iv: string, ciphertext: string}>} base64 fields
 */
export async function wrapRecoveryContainer(args) {
    return wrapRecoveryContainerInternal(args || {}, undefined);
}

/**
 * TEST-ONLY deterministic-IV wrap, for known-answer vectors. The name is
 * deliberately unusable in production code: a static test fails if any
 * file under public/js other than this module references it. Never import
 * this from app code.
 */
export async function wrapRecoveryContainerWithDeterministicIvForTests(args) {
    const iv = args?.iv;
    if (!(iv instanceof Uint8Array) || iv.length !== IV_LENGTH) {
        fail('ERR_RECOVERY_INPUT', 'Deterministic test wrap requires a 12-byte iv.');
    }
    return wrapRecoveryContainerInternal(args, iv);
}

/**
 * Open a recovery record. Returns secret material only after parse, GCM
 * verification under the exact AAD, container parse, and the identity
 * correspondence check all pass. No partial material on any failure.
 *
 * WARNING — two buffers, same secret (roadmap 11.2): the returned
 * `entries[]` list contains the identity entry's `data` AND the result
 * separately carries `identityPrivateKeyPkcs8`, which is a distinct copy
 * of the exact same PKCS#8 bytes. Callers MUST zero both buffers (and any
 * other entry `data`) when finished; zeroing only one leaves the secret
 * alive in the other. The enrolment service
 * (public/js/crypto/recovery-service.js) does so on every path.
 *
 * @returns {Promise<{containerVersion: number,
 *   entries: Array<{type: number, mustUnderstand: boolean, data: Uint8Array}>,
 *   identityPrivateKeyPkcs8: Uint8Array}>}
 */
export async function unwrapRecoveryKey({ recoveryKey, record, userId, identityPublicKey }) {
    const keyBytes = parseRecoveryKey(recoveryKey);
    let publicBytes;
    try {
        publicBytes = identityPublicKeyBytesFrom(identityPublicKey);
        canonicalUserId(userId);
    } catch {
        zero(keyBytes);
        unwrapFailed();
    }
    if (!record || typeof record !== 'object' || record.version !== RECOVERY_FORMAT_VERSION
        || typeof record.iv !== 'string' || typeof record.ciphertext !== 'string') {
        zero(keyBytes);
        unwrapFailed();
    }
    let iv;
    let ciphertext;
    try {
        iv = base64ToBytes(record.iv);
        ciphertext = base64ToBytes(record.ciphertext);
    } catch {
        zero(keyBytes);
        unwrapFailed();
    }
    if (iv.length !== IV_LENGTH || ciphertext.length === 0) {
        zero(keyBytes);
        unwrapFailed();
    }

    const { wrapKeyBytes } = await deriveRecoveryKeys(keyBytes);
    zero(keyBytes);
    let container;
    try {
        const key = await importWrapKey(wrapKeyBytes, ['decrypt']);
        container = await decryptBytes(key, { iv: record.iv, ciphertext: record.ciphertext }, recoveryAad(userId, publicBytes));
    } catch {
        zero(wrapKeyBytes);
        unwrapFailed();
    }
    zero(wrapKeyBytes);

    // From here the ciphertext authenticated, so container-structure
    // errors are safe to report distinctly.
    let parsed;
    try {
        parsed = parseRecoveryContainer(container);
    } finally {
        zero(container);
    }
    const identityEntry = parsed.entries.find((e) => e.type === RECOVERY_ENTRY_IDENTITY);
    if (!identityEntry) {
        fail('ERR_CONTAINER_MISSING_IDENTITY', 'Container has no identity entry.');
    }
    const derivedPublic = await publicKeyBytesFromPkcs8(identityEntry.data);
    if (!bytesEqual(derivedPublic, publicBytes)) {
        unwrapFailed();
    }
    return {
        containerVersion: parsed.version,
        entries: parsed.entries,
        identityPrivateKeyPkcs8: new Uint8Array(identityEntry.data),
    };
}
