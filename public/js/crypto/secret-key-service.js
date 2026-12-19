// public/js/crypto/secret-key-service.js
//
// ROADMAP 13.2b client: Secret Key enable / rotate / disable against
// POST/PUT/DELETE /api/me/secret-key. This module and
// public/js/crypto/recovery-service.js (forced-new-Secret-Key recovery) are
// the only production modules that import public/js/crypto/secret-key.js in
// 13.2b; nothing in the app UI calls this service yet (enable/rotate/disable
// wiring is 13.3).
//
// It performs local validation, a round-trip self-check on the re-wrapped
// identity, re-type confirmation of the new Secret Key (enable/rotate), and
// the authenticated request. It intentionally does NOT mutate global app
// token/user state (13.3 owns that) and does not touch localStorage/
// sessionStorage/IndexedDB with Secret Key material.
//
// Buffers this module owns are zeroed in `finally` on every path. Caller
// inputs (e.g. currentSecretKeyBytes) are copied before use and the copies
// are zeroed; the caller retains ownership of the buffers it passed in.

import {
    generateSecretKey,
    formatSecretKey,
    parseSecretKey,
    secretKeyToSlot,
} from './secret-key.js';

import {
    deriveCredentials,
    generateKdfSalt,
    KDF_ITERATIONS,
} from './credentials.js';

import {
    decryptIdentityPkcs8,
    encryptIdentityPkcs8,
} from './identity.js';

import {
    getServerEndpoint,
    resolveServerUrl,
} from '../core/server.js';

import {
    idbClearUnlockKey,
} from './keys/unlock-key-store.js';

const SECRET_KEY_ENDPOINT = '/api/me/secret-key';
const IDENTITY_ENDPOINT = '/api/me/identity-key';
const KDF_PARAMS_ENDPOINT = '/api/me/kdf-params';
const ME_ENDPOINT = '/api/me';

const SK_BYTES = 16;

/** Frozen local error codes, raised before any network call. */
export const SECRET_KEY_ERROR_CODES = Object.freeze({
    CONFIRMATION_REQUIRED: 'confirmation_required',
    CONFIRMATION_MISMATCH: 'confirmation_mismatch',
    SELF_CHECK_FAILED: 'self_check_failed',
    INVALID_INPUT: 'invalid_input',
    IDENTITY_UNLOCK_FAILED: 'identity_unlock_failed',
    NO_IDENTITY: 'no_identity',
    RECOVERY_KEY_REQUIRED: 'recovery_key_required',
    TOKEN_REQUIRED: 'token_required',
    REQUEST_FAILED: 'request_failed',
    NETWORK_ERROR: 'network_error',
    INVALID_RESPONSE: 'invalid_response',
});

export class SecretKeyServiceError extends Error {
    constructor(code, message, status) {
        super(message);
        this.name = 'SecretKeyServiceError';
        this.code = code;
        if (Number.isInteger(status)) this.status = status;
    }
}

function fail(code, message, status) {
    throw new SecretKeyServiceError(code, message, status);
}

function isAllZero(bytes) {
    if (!(bytes instanceof Uint8Array)) return false;
    for (const byte of bytes) {
        if (byte !== 0) return false;
    }
    return true;
}

function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

function normaliseSecretKeyText(text) {
    return String(text || '')
        .replace(/[- \t\n\r\f\v]/g, '')
        .replace(/[a-z]/g, (c) => c.toUpperCase());
}

function normaliseConfirmationValue(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'object' && value !== null && typeof value.typed === 'string') {
        return value.typed;
    }
    return null;
}

function requireToken(token) {
    if (typeof token !== 'string' || !token.trim()) {
        fail('token_required', 'Authentication token is required');
    }
}

function requirePassword(password) {
    if (typeof password !== 'string' || password.length === 0) {
        fail('invalid_input', 'Password is required');
    }
}

function requireUserId(userId) {
    if (userId !== undefined && userId !== null) {
        if (!Number.isInteger(userId) || userId <= 0) {
            fail('invalid_input', 'Account user id is required');
        }
    }
}

/** Resolve the current Secret Key bytes/text into a fresh 16-byte slot.
 *  Rejects the all-zero sentinel, malformed text and wrong lengths locally
 *  (never treats a zero sentinel as a valid current key). */
function resolveCurrentSecretKeySlot({ currentSecretKeyBytes, currentSecretKeyText }, missingMessage) {
    let slot = null;
    if (currentSecretKeyBytes !== null && currentSecretKeyBytes !== undefined) {
        try {
            slot = secretKeyToSlot(currentSecretKeyBytes);
        } catch {
            fail('invalid_input', 'That is not a valid Secret Key.');
        }
        if (isAllZero(slot)) {
            slot.fill(0);
            fail('invalid_input', 'That is not a valid Secret Key.');
        }
        return slot;
    }
    if (typeof currentSecretKeyText === 'string' && currentSecretKeyText.trim()) {
        try {
            slot = parseSecretKey(currentSecretKeyText);
        } catch {
            fail('invalid_input', 'That is not a valid Secret Key.');
        }
        if (isAllZero(slot)) {
            slot.fill(0);
            fail('invalid_input', 'That is not a valid Secret Key.');
        }
        return slot;
    }
    fail('invalid_input', missingMessage);
}

/** Authenticated JSON call; server messages are never echoed with request
 * material. Throws SecretKeyServiceError with .code and .status. */
async function callJson(token, method, path, body) {
    requireToken(token);
    let response;
    try {
        response = await fetch(resolveServerUrl(path), {
            method,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    } catch (error) {
        fail('network_error', error && typeof error.message === 'string' ? error.message : 'Network error');
    }
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    if (!response.ok) {
        const err = new SecretKeyServiceError(
            data && typeof data.code === 'string' ? data.code : 'request_failed',
            data && typeof data.error === 'string' && data.error
                ? data.error
                : `Secret Key request failed (${response.status})`,
            response.status
        );
        throw err;
    }
    return data;
}

async function getJson(token, path) {
    requireToken(token);
    let response;
    try {
        response = await fetch(resolveServerUrl(path), {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${token}` },
        });
    } catch (error) {
        fail('network_error', error && typeof error.message === 'string' ? error.message : 'Network error');
    }
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    if (!response.ok) {
        const err = new SecretKeyServiceError(
            data && typeof data.code === 'string' ? data.code : 'request_failed',
            data && typeof data.error === 'string' && data.error
                ? data.error
                : `request failed (${response.status})`,
            response.status
        );
        throw err;
    }
    return data;
}

function isElectron() {
    return Boolean(
        typeof window !== 'undefined' &&
        window.electronAPI &&
        window.electronAPI.isElectron
    );
}

/** Current server origin for unlock-key storage, or null when it cannot be
 * resolved (e.g. remote mode misconfiguration). Best effort: never throws. */
function resolveStorageOrigin() {
    try {
        const origin = getServerEndpoint();
        return typeof origin === 'string' && origin ? origin : null;
    } catch {
        return null;
    }
}

/** Clear the persisted identity unlock key for (origin, userId) after a
 * committed Secret Key change makes the cached wrapKey stale. Best effort:
 * a purge failure never turns a committed operation into a failure, and key
 * material is never logged. */
async function clearPersistedUnlockKey(origin, userId) {
    if (!origin || typeof origin !== 'string' || !origin) return;
    if (!Number.isInteger(userId) || userId <= 0) return;
    try {
        if (isElectron()) {
            await window.electronAPI.clearIdentityUnlockKey(origin, userId);
        } else {
            await idbClearUnlockKey(origin, userId);
        }
    } catch (err) {
        console.warn(
            '[SecretKey] Failed to clear persisted unlock key:',
            err && typeof err.message === 'string' ? err.message : err
        );
    }
}

/** Resolve the calling user's id, preferring the supplied userId and falling
 * back to GET /api/me. Returns null when it cannot be determined (caller
 * skips the purge). Never throws. */
async function resolveOwnUserId(token, userId) {
    if (Number.isInteger(userId) && userId > 0) return userId;
    try {
        const data = await getJson(token, ME_ENDPOINT);
        const id = data && data.id;
        if (Number.isInteger(id) && id > 0) return id;
    } catch {
        // Ignore: purge is best-effort.
    }
    return null;
}

/** Purge the stale cached unlock key after a committed change. Best effort:
 * the commit already succeeded, so a missing origin/uid or a purge failure
 * must never turn the operation into an error. Uses the fresh token and the
 * server-returned id when present (the old token is already revoked). */
async function purgeUnlockKeyAfterCommit(data, userId) {
    const origin = resolveStorageOrigin();
    if (!origin) return;
    let uid = null;
    if (data && Number.isInteger(data.id) && data.id > 0) {
        uid = data.id;
    } else {
        uid = await resolveOwnUserId(data && typeof data.token === 'string' ? data.token : null, userId);
    }
    if (uid) await clearPersistedUnlockKey(origin, uid);
}

/** Zero every owned buffer we still hold; callers pass the buffers they own. */
function zeroAll(buffers) {
    for (const buf of buffers) {
        if (buf instanceof Uint8Array) buf.fill(0);
    }
}

/* =========================================================
 * Public API
 * ========================================================= */

/**
 * Enable a Secret Key on an account that currently has none.
 *
 * Preconditions checked locally: password present, identity exists, Recovery
 * Key row exists (enable/rotate require one). The current password unlocks
 * the identity under the zero slot; a wrong password or missing Recovery Key
 * throws locally and nothing is POSTed.
 *
 * A fresh Secret Key is generated, shown (via confirmSecretKey) and
 * re-type-confirmed before the request is sent. Returns { ...data,
 * secretKeyText } on success.
 */
export async function enableSecretKey({
    password,
    token,
    userId,
    code,
    confirmSecretKey,
} = {}) {
    requireToken(token);
    requirePassword(password);
    requireUserId(userId);

    let pkcs8 = null;
    let old = null;
    let next = null;
    let nextCheck = null;
    let wrapper = null;
    let check = null;
    let newKeyBytes = null;

    try {
        const kdf = await getJson(token, KDF_PARAMS_ENDPOINT);
        if (!kdf || typeof kdf.salt !== 'string' || !Number.isInteger(kdf.iterations)) {
            fail('invalid_response', 'Invalid KDF parameters response');
        }

        const identity = await getJson(token, IDENTITY_ENDPOINT);
        if (!identity || typeof identity.exists !== 'boolean' || !identity.exists) {
            fail('no_identity', 'Set up your encryption identity first.');
        }

        // Enable requires a Recovery Key row server-side; pre-check locally.
        const recovery = await getJson(token, '/api/me/recovery-key');
        if (!recovery || typeof recovery.enabled !== 'boolean' || !recovery.enabled) {
            fail('recovery_key_required', 'Set up a Recovery Key before turning on a Secret Key.');
        }

        // Old credentials: zero slot (account currently has no Secret Key).
        old = await deriveCredentials(password, kdf.salt, kdf.iterations, null);

        let pkcs8Buffer;
        try {
            pkcs8Buffer = await decryptIdentityPkcs8(
                identity.encryptedPrivateKey,
                password,
                identity.salt,
                identity.iv,
                identity.kdfParams,
                identity.version,
                null
            );
        } catch {
            fail('identity_unlock_failed', 'Could not unlock your identity key with that password.');
        }
        pkcs8 = new Uint8Array(pkcs8Buffer);

        // New Secret Key + fresh salt + new slot.
        newKeyBytes = generateSecretKey();
        const newSalt = generateKdfSalt();

        next = await deriveCredentials(password, newSalt, KDF_ITERATIONS, newKeyBytes);

        // Independent re-derivation with a copy of the new slot; the slot
        // must actually affect the auth key.
        nextCheck = await deriveCredentials(password, newSalt, KDF_ITERATIONS, new Uint8Array(newKeyBytes));
        if (nextCheck.authKey !== next.authKey) {
            fail('self_check_failed', 'Secret Key setup failed its self-check. Nothing was sent.');
        }
        if (next.authKey === old.authKey) {
            fail('self_check_failed', 'Secret Key setup failed its self-check. Nothing was sent.');
        }

        // Re-wrap the identity under the new credentials.
        wrapper = await encryptIdentityPkcs8(
            pkcs8,
            password,
            { salt: newSalt, iterations: KDF_ITERATIONS },
            newKeyBytes
        );

        // Round-trip: the new wrapper must open to exactly the original PKCS#8.
        check = new Uint8Array(await decryptIdentityPkcs8(
            wrapper.encryptedPrivateKey,
            password,
            wrapper.salt,
            wrapper.iv,
            wrapper.kdfParams,
            wrapper.version,
            newKeyBytes
        ));
        if (!bytesEqual(check, pkcs8)) {
            fail('self_check_failed', 'Secret Key setup failed its self-check. Nothing was sent.');
        }

        // Re-type confirmation of the new Secret Key before anything is sent.
        if (typeof confirmSecretKey !== 'function') {
            fail('confirmation_required', 'Confirm the Secret Key before enabling it.');
        }
        const keyText = formatSecretKey(newKeyBytes);
        const typedRaw = await confirmSecretKey({ keyText });
        const typed = normaliseConfirmationValue(typedRaw);
        if (typed === null || normaliseSecretKeyText(typed) !== normaliseSecretKeyText(keyText)) {
            fail('confirmation_mismatch', 'The Secret Key you entered does not match. Nothing was sent.');
        }

        const body = {
            current_auth_key: old.authKey,
            new_auth_key: next.authKey,
            new_kdf_salt: newSalt,
            new_kdf_iterations: KDF_ITERATIONS,
            expected_identity_public_key: identity.publicKey,
            identity: {
                encryptedPrivateKey: wrapper.encryptedPrivateKey,
                kdf: wrapper.kdf,
                kdfParams: wrapper.kdfParams,
                salt: wrapper.salt,
                iv: wrapper.iv,
                version: wrapper.version,
            },
        };
        if (typeof code === 'string' && code.trim()) {
            body.code = code.trim();
        }

        const data = await callJson(token, 'POST', SECRET_KEY_ENDPOINT, body);
        if (!(data && data.success === true && typeof data.token === 'string' && data.token)) {
            fail('invalid_response', 'Unexpected response from the server.');
        }

        // Purge the stale cached unlock key (best effort).
        await purgeUnlockKeyAfterCommit(data, userId);

        return { ...data, secretKeyText: keyText };
    } finally {
        zeroAll([old && old.wrapKeyBytes, next && next.wrapKeyBytes,
            nextCheck && nextCheck.wrapKeyBytes, pkcs8, check,
            newKeyBytes]);
    }
}

/**
 * Rotate a Secret Key (account currently has one). The current Secret Key
 * (bytes or text) is the old slot; a fresh Secret Key becomes the new slot.
 * Confirmation is required. Returns { ...data, secretKeyText } on success.
 */
export async function rotateSecretKey({
    password,
    token,
    userId,
    code,
    currentSecretKeyBytes,
    currentSecretKeyText,
    confirmSecretKey,
} = {}) {
    requireToken(token);
    requirePassword(password);
    requireUserId(userId);

    let currentSlot = null;
    let pkcs8 = null;
    let old = null;
    let next = null;
    let nextCheck = null;
    let wrapper = null;
    let check = null;
    let newKeyBytes = null;

    try {
        const kdf = await getJson(token, KDF_PARAMS_ENDPOINT);
        if (!kdf || typeof kdf.salt !== 'string' || !Number.isInteger(kdf.iterations)) {
            fail('invalid_response', 'Invalid KDF parameters response');
        }

        const identity = await getJson(token, IDENTITY_ENDPOINT);
        if (!identity || typeof identity.exists !== 'boolean' || !identity.exists) {
            fail('no_identity', 'Set up your encryption identity first.');
        }

        // Rotate requires a Recovery Key row server-side; pre-check locally.
        const recovery = await getJson(token, '/api/me/recovery-key');
        if (!recovery || typeof recovery.enabled !== 'boolean' || !recovery.enabled) {
            fail('recovery_key_required', 'A Recovery Key is required to rotate a Secret Key.');
        }

        // Old slot: the current Secret Key (bytes preferred, else parse text).
        currentSlot = resolveCurrentSecretKeySlot(
            { currentSecretKeyBytes, currentSecretKeyText },
            'Current Secret Key is required to rotate.'
        );

        old = await deriveCredentials(password, kdf.salt, kdf.iterations, currentSlot);

        let pkcs8Buffer;
        try {
            pkcs8Buffer = await decryptIdentityPkcs8(
                identity.encryptedPrivateKey,
                password,
                identity.salt,
                identity.iv,
                identity.kdfParams,
                identity.version,
                currentSlot
            );
        } catch {
            fail('identity_unlock_failed', 'Could not unlock your identity key with that password and Secret Key.');
        }
        pkcs8 = new Uint8Array(pkcs8Buffer);

        // New Secret Key + fresh salt + new slot.
        newKeyBytes = generateSecretKey();
        const newSalt = generateKdfSalt();

        next = await deriveCredentials(password, newSalt, KDF_ITERATIONS, newKeyBytes);

        nextCheck = await deriveCredentials(password, newSalt, KDF_ITERATIONS, new Uint8Array(newKeyBytes));
        if (nextCheck.authKey !== next.authKey) {
            fail('self_check_failed', 'Secret Key rotation failed its self-check. Nothing was sent.');
        }
        if (next.authKey === old.authKey) {
            fail('self_check_failed', 'Secret Key rotation failed its self-check. Nothing was sent.');
        }

        wrapper = await encryptIdentityPkcs8(
            pkcs8,
            password,
            { salt: newSalt, iterations: KDF_ITERATIONS },
            newKeyBytes
        );

        check = new Uint8Array(await decryptIdentityPkcs8(
            wrapper.encryptedPrivateKey,
            password,
            wrapper.salt,
            wrapper.iv,
            wrapper.kdfParams,
            wrapper.version,
            newKeyBytes
        ));
        if (!bytesEqual(check, pkcs8)) {
            fail('self_check_failed', 'Secret Key rotation failed its self-check. Nothing was sent.');
        }

        if (typeof confirmSecretKey !== 'function') {
            fail('confirmation_required', 'Confirm the Secret Key before rotating it.');
        }
        const keyText = formatSecretKey(newKeyBytes);
        const typedRaw = await confirmSecretKey({ keyText });
        const typed = normaliseConfirmationValue(typedRaw);
        if (typed === null || normaliseSecretKeyText(typed) !== normaliseSecretKeyText(keyText)) {
            fail('confirmation_mismatch', 'The Secret Key you entered does not match. Nothing was sent.');
        }

        const body = {
            current_auth_key: old.authKey,
            new_auth_key: next.authKey,
            new_kdf_salt: newSalt,
            new_kdf_iterations: KDF_ITERATIONS,
            expected_identity_public_key: identity.publicKey,
            identity: {
                encryptedPrivateKey: wrapper.encryptedPrivateKey,
                kdf: wrapper.kdf,
                kdfParams: wrapper.kdfParams,
                salt: wrapper.salt,
                iv: wrapper.iv,
                version: wrapper.version,
            },
        };
        if (typeof code === 'string' && code.trim()) {
            body.code = code.trim();
        }

        const data = await callJson(token, 'PUT', SECRET_KEY_ENDPOINT, body);
        if (!(data && data.success === true && typeof data.token === 'string' && data.token)) {
            fail('invalid_response', 'Unexpected response from the server.');
        }

        await purgeUnlockKeyAfterCommit(data, userId);

        return { ...data, secretKeyText: keyText };
    } finally {
        zeroAll([currentSlot, old && old.wrapKeyBytes, next && next.wrapKeyBytes,
            nextCheck && nextCheck.wrapKeyBytes, pkcs8, check,
            newKeyBytes]);
    }
}

/**
 * Disable a Secret Key (account currently has one). The current Secret Key
 * is the old slot; the new slot is the all-zero slot. No confirmation
 * callback is required (no new key is shown). Returns the server response.
 */
export async function disableSecretKey({
    password,
    token,
    userId,
    code,
    currentSecretKeyBytes,
    currentSecretKeyText,
} = {}) {
    requireToken(token);
    requirePassword(password);
    requireUserId(userId);

    let currentSlot = null;
    let pkcs8 = null;
    let old = null;
    let next = null;
    let nextCheck = null;
    let wrapper = null;
    let check = null;
    let newSalt = null;
    const zeroSlot = new Uint8Array(SK_BYTES);

    try {
        const kdf = await getJson(token, KDF_PARAMS_ENDPOINT);
        if (!kdf || typeof kdf.salt !== 'string' || !Number.isInteger(kdf.iterations)) {
            fail('invalid_response', 'Invalid KDF parameters response');
        }

        const identity = await getJson(token, IDENTITY_ENDPOINT);
        if (!identity || typeof identity.exists !== 'boolean' || !identity.exists) {
            fail('no_identity', 'Set up your encryption identity first.');
        }

        // Disable does NOT require a Recovery Key row (removing a protection
        // must not trap an account without one). Identity is still required.

        // Old slot: the current Secret Key.
        currentSlot = resolveCurrentSecretKeySlot(
            { currentSecretKeyBytes, currentSecretKeyText },
            'Current Secret Key is required to turn it off.'
        );

        old = await deriveCredentials(password, kdf.salt, kdf.iterations, currentSlot);

        let pkcs8Buffer;
        try {
            pkcs8Buffer = await decryptIdentityPkcs8(
                identity.encryptedPrivateKey,
                password,
                identity.salt,
                identity.iv,
                identity.kdfParams,
                identity.version,
                currentSlot
            );
        } catch {
            fail('identity_unlock_failed', 'Could not unlock your identity key with that password and Secret Key.');
        }
        pkcs8 = new Uint8Array(pkcs8Buffer);

        // New slot: all zero. Fresh salt.
        newSalt = generateKdfSalt();

        next = await deriveCredentials(password, newSalt, KDF_ITERATIONS, zeroSlot);

        nextCheck = await deriveCredentials(password, newSalt, KDF_ITERATIONS, new Uint8Array(zeroSlot));
        if (nextCheck.authKey !== next.authKey) {
            fail('self_check_failed', 'Secret Key disable failed its self-check. Nothing was sent.');
        }
        if (next.authKey === old.authKey) {
            fail('self_check_failed', 'Secret Key disable failed its self-check. Nothing was sent.');
        }

        wrapper = await encryptIdentityPkcs8(
            pkcs8,
            password,
            { salt: newSalt, iterations: KDF_ITERATIONS },
            zeroSlot
        );

        check = new Uint8Array(await decryptIdentityPkcs8(
            wrapper.encryptedPrivateKey,
            password,
            wrapper.salt,
            wrapper.iv,
            wrapper.kdfParams,
            wrapper.version,
            zeroSlot
        ));
        if (!bytesEqual(check, pkcs8)) {
            fail('self_check_failed', 'Secret Key disable failed its self-check. Nothing was sent.');
        }

        const body = {
            current_auth_key: old.authKey,
            new_auth_key: next.authKey,
            new_kdf_salt: newSalt,
            new_kdf_iterations: KDF_ITERATIONS,
            expected_identity_public_key: identity.publicKey,
            identity: {
                encryptedPrivateKey: wrapper.encryptedPrivateKey,
                kdf: wrapper.kdf,
                kdfParams: wrapper.kdfParams,
                salt: wrapper.salt,
                iv: wrapper.iv,
                version: wrapper.version,
            },
        };
        if (typeof code === 'string' && code.trim()) {
            body.code = code.trim();
        }

        const data = await callJson(token, 'DELETE', SECRET_KEY_ENDPOINT, body);
        if (!(data && data.success === true && typeof data.token === 'string' && data.token)) {
            fail('invalid_response', 'Unexpected response from the server.');
        }

        await purgeUnlockKeyAfterCommit(data, userId);

        return data;
    } finally {
        zeroAll([currentSlot, old && old.wrapKeyBytes, next && next.wrapKeyBytes,
            nextCheck && nextCheck.wrapKeyBytes, pkcs8, check, zeroSlot]);
    }
}

/**
 * Clear the persisted identity unlock key for a user after a committed Secret
 * Key change. Safe to call directly; best effort, never logs key material.
 * `userId` must be a positive integer.
 */
export async function clearLocalUnlockKeyAfterSecretKeyChange(userId) {
    if (!Number.isInteger(userId) || userId <= 0) {
        fail('invalid_input', 'Account user id is required');
    }
    const origin = resolveStorageOrigin();
    if (origin) await clearPersistedUnlockKey(origin, userId);
}
