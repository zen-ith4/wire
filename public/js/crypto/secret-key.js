// public/js/crypto/secret-key.js
//
// ROADMAP 13.1: the Secret Key text format, parser and slot helper.
// Spec: docs/SECRET_KEY_DESIGN.md §3 (format and errors), §5.1 (slot).
//
// A Secret Key is 16 random bytes (128 bits) shown once as 30 Crockford
// base32 characters plus a 4-character CRC-16/CCITT-FALSE, with a WSK1
// prefix and groups of four:
//
//   WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX
//
// The 16-byte all-zero value is the "no Secret Key" slot sentinel (§5.1):
// generateSecretKey() never returns it, formatSecretKey() refuses it, and
// parseSecretKey() rejects it with ERR_SECRET_KEY_ZERO.
//
// PRIMITIVES ONLY — NOT WIRED INTO THE APP UI (13.3) until 13.3b's login
// caller module (public/js/core/secret-key-login.js) parses the field locally.
// In ROADMAP 13.2b it was imported only by public/js/crypto/secret-key-service.js
// and public/js/crypto/recovery-service.js (forced-new-Secret-Key recovery); the
// 13.3b login surface adds the one additional caller, and 13.3c/13.3d add
// Settings/recovery callers later. This file is browser-only (WebCrypto for
// generation) and has no Node imports.
//
// Buffers: generateSecretKey(), parseSecretKey() and secretKeyToSlot()
// return caller-owned Uint8Arrays. Callers must zero them (`.fill(0)`)
// after use. This module zeroes the temporary buffers it creates.

import { parseRecoveryKey } from './recovery-key.js';

export const SECRET_KEY_BYTES = 16;
export const SECRET_KEY_CHARS = 26;
export const SECRET_KEY_CRC_CHARS = 4;
export const SECRET_KEY_DATA_CHARS = 30;
export const SECRET_KEY_PREFIX = 'WSK1';
export const SECRET_KEY_GROUP_SIZE = 4;
export const SECRET_KEY_DISPLAY_LENGTH = 42;
export const SECRET_KEY_SLOT_BYTES = 16;

/** Frozen error codes, all raised locally before any network call. */
export const SECRET_KEY_ERROR_CODES = Object.freeze({
    LENGTH: 'ERR_SECRET_KEY_LENGTH',
    CHARACTER: 'ERR_SECRET_KEY_CHARACTER',
    CHECKSUM: 'ERR_SECRET_KEY_CHECKSUM',
    WRONG_KIND: 'ERR_SECRET_KEY_WRONG_KIND',
    ZERO: 'ERR_SECRET_KEY_ZERO',
});

const { LENGTH, CHARACTER, CHECKSUM, WRONG_KIND, ZERO } = SECRET_KEY_ERROR_CODES;

const INVALID_TEXT =
    'That does not look like a Secret Key. Check it for typos and try again.';
const WRONG_KIND_TEXT =
    'That looks like a Recovery Key, not a Secret Key. Enter the Secret Key you saved when you turned it on, or leave this field blank if you don\'t use one.';
const ZERO_TEXT = 'That is not a valid Secret Key.';

const BASE32_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const BASE32_VALUES = new Map([...BASE32_ALPHABET].map((c, i) => [c, i]));

export class SecretKeyError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'SecretKeyError';
        this.code = code;
    }
}

function fail(code, message) {
    throw new SecretKeyError(code, message);
}

function isAllZero(bytes) {
    for (const byte of bytes) {
        if (byte !== 0) return false;
    }
    return true;
}

function validateKeyBytes(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length !== SECRET_KEY_BYTES) {
        fail(LENGTH, `Secret Key must be ${SECRET_KEY_BYTES} bytes.`);
    }
    return bytes;
}

/* =========================================================
 * Base32, CRC-16, generation, text format
 * ========================================================= */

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
    return {
        bytes: Uint8Array.from(bytes),
        trailingBits: acc,
        trailingBitCount: accBits,
    };
}

/** CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no final XOR. */
export function secretKeyCrc16(bytes) {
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

/**
 * 16 random bytes from the platform CSPRNG. Retries if the impossible
 * all-zero value is drawn, so the "no Secret Key" slot sentinel is never
 * produced as a real key. Caller owns and must zero the returned buffer.
 */
export function generateSecretKey() {
    const bytes = new Uint8Array(SECRET_KEY_BYTES);
    do {
        crypto.getRandomValues(bytes);
    } while (isAllZero(bytes));
    return bytes;
}

/**
 * 16 key bytes -> canonical text form (WSK1-XXXX-...-XX, 42 characters).
 * Rejects wrong lengths and the all-zero sentinel.
 */
export function formatSecretKey(bytes) {
    validateKeyBytes(bytes);
    if (isAllZero(bytes)) fail(ZERO, ZERO_TEXT);
    const keyChars = encodeBase32(bytes);
    const crc = secretKeyCrc16(bytes);
    const crcBytes = Uint8Array.of((crc >>> 8) & 0xFF, crc & 0xFF);
    const crcChars = encodeBase32(crcBytes);
    const payload = keyChars + crcChars;
    const groups = [];
    for (let i = 0; i < payload.length; i += SECRET_KEY_GROUP_SIZE) {
        groups.push(payload.slice(i, i + SECRET_KEY_GROUP_SIZE));
    }
    return `${SECRET_KEY_PREFIX}-${groups.join('-')}`;
}

/**
 * Secret Key text -> 16 key bytes (a fresh buffer the caller owns and must
 * zero). ASCII-only normalisation, Crockford alphabet, CRC-16 over the key
 * bytes, zero pad bits on both base32 blocks, and the all-zero sentinel
 * rejected. A valid Recovery Key is refused with ERR_SECRET_KEY_WRONG_KIND.
 *
 * Errors (thrown before any network request):
 *   ERR_SECRET_KEY_LENGTH     not a Secret Key (or not a Recovery Key)
 *   ERR_SECRET_KEY_CHARACTER  non-ASCII or a character outside the alphabet
 *   ERR_SECRET_KEY_CHECKSUM   CRC mismatch or non-zero pad bits
 *   ERR_SECRET_KEY_WRONG_KIND input parses as a valid Recovery Key
 *   ERR_SECRET_KEY_ZERO       the 16 decoded bytes are all zero
 */
export function parseSecretKey(text) {
    if (typeof text !== 'string') fail(LENGTH, INVALID_TEXT);
    const stripped = text.replace(/[- \t\n\r\f\v]/g, '');
    if (/[^\x00-\x7F]/.test(stripped)) fail(CHARACTER, INVALID_TEXT);
    const normalised = stripped.replace(/[a-z]/g, (c) => c.toUpperCase());

    if (!normalised.startsWith(SECRET_KEY_PREFIX)) {
        let recoveryKeyBytes = null;
        try {
            recoveryKeyBytes = parseRecoveryKey(text);
        } catch {
            recoveryKeyBytes = null;
        }
        if (recoveryKeyBytes) {
            recoveryKeyBytes.fill(0);
            fail(WRONG_KIND, WRONG_KIND_TEXT);
        }
        fail(LENGTH, INVALID_TEXT);
    }

    const payload = normalised.slice(SECRET_KEY_PREFIX.length);
    if (payload.length !== SECRET_KEY_DATA_CHARS) fail(LENGTH, INVALID_TEXT);
    for (const ch of payload) {
        if (!BASE32_VALUES.has(ch)) fail(CHARACTER, INVALID_TEXT);
    }

    const keyPart = decodeBase32(payload.slice(0, SECRET_KEY_CHARS));
    const crcPart = decodeBase32(payload.slice(SECRET_KEY_CHARS));
    try {
        if (keyPart.trailingBits !== 0 || crcPart.trailingBits !== 0) {
            fail(CHECKSUM, INVALID_TEXT);
        }
        if (keyPart.bytes.length !== SECRET_KEY_BYTES || crcPart.bytes.length !== 2) {
            fail(LENGTH, INVALID_TEXT);
        }
        const crcRead = (crcPart.bytes[0] << 8) | crcPart.bytes[1];
        if (crcRead !== secretKeyCrc16(keyPart.bytes)) fail(CHECKSUM, INVALID_TEXT);
        if (isAllZero(keyPart.bytes)) fail(ZERO, ZERO_TEXT);
        return new Uint8Array(keyPart.bytes);
    } finally {
        keyPart.bytes.fill(0);
        crcPart.bytes.fill(0);
    }
}

/**
 * Map an optional Secret Key to its 16-byte derivation slot: the 16 key
 * bytes when present, else 16 zero bytes. Rejects any other length/type.
 * Returns a fresh caller-owned buffer (zero it after use); the input
 * buffer is never retained or zeroed here.
 */
export function secretKeyToSlot(bytesOrNull) {
    if (bytesOrNull === null || bytesOrNull === undefined) {
        return new Uint8Array(SECRET_KEY_SLOT_BYTES);
    }
    if (
        !(bytesOrNull instanceof Uint8Array) ||
        bytesOrNull.length !== SECRET_KEY_SLOT_BYTES
    ) {
        fail(LENGTH, `Secret Key must be ${SECRET_KEY_SLOT_BYTES} bytes.`);
    }
    return new Uint8Array(bytesOrNull);
}
