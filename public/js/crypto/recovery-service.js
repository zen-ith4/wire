// public/js/crypto/recovery-service.js
//
// Roadmap 11.2: client enrolment service for the Recovery Key. This is
// the ONLY app module that imports ./recovery-key.js (a static test in
// tests/recovery-key.test.mjs pins that; tests may also import it).
//
// Flow (set up / replace):
//   1. beginRecoveryEnrolment({password, token, userId})
//      - derives current_auth_key from the password (never sends it yet),
//      - fetches the server identity record and unwraps it with the
//        password to raw PKCS#8 (the prepareCredentialChange pattern in
//        identity-service.js), requiring the wrapper to be v3,
//      - derives the public key from that PKCS#8 and requires it to match
//        the server-stored identity public key (else abort),
//      - generates a Recovery Key, wraps the PKCS#8 under it, and runs a
//        round-trip self-check (unwrapRecoveryKey must return the exact
//        same PKCS#8) BEFORE anything is shown or sent,
//      - returns a pending object holding the one-time key text (for the
//        settings UI to display/save exactly once), the wrapped record,
//        and recovery_auth_key (base64). All byte buffers it created are
//        zeroed best-effort before returning; the returned strings cannot
//        be zeroed (JS strings are immutable) and the caller must drop
//        them when the dialog closes.
//   2. The UI shows the key once (copy/download, no QR), asks the user to
//      retype 3 randomly chosen groups (pickRecoveryKeyCheckGroups /
//      verifyRecoveryKeyCheckGroups), and only then calls
//      submitRecoveryKeyEnrolment(pending, {token, code}), which PUTs
//      {current_auth_key, code?, recovery_auth_key, record,
//      identity_public_key}. The Recovery Key text/bytes and the wrap key
//      never leave this module: only recovery_auth_key and the wrapped
//      record go to the server.
//   3. disposeRecoveryEnrolment(pending) drops the pending strings.
//
// Remove: removeRecoveryKey({password, token, code}) derives the auth key
// and DELETEs with the same password (+ TOTP code when enabled) proof.
//
// Memory hygiene is best-effort only (see docs/RECOVERY_KEY_DESIGN.md):
// every Uint8Array this service owns — the unwrapped PKCS#8, the generated
// key bytes, both HKDF outputs, and BOTH buffers returned by
// unwrapRecoveryKey (entries[].data and identityPrivateKeyPkcs8 carry the
// same secret in two copies — both are zeroed) — is zeroed on every path.
// Key material is never written to localStorage/sessionStorage/
// IndexedDB, never logged, and never put in the DOM by this module (the
// settings UI owns the one-time display and must clear it on close).

import {
    decryptIdentityPkcs8,
    encryptIdentityPkcs8,
    assertKnownIdentityFormat,
} from './identity.js';

import {
    deriveOwnAuthKey,
    MIN_PASSWORD_LENGTH,
} from './account-kdf.js';

import {
    deriveCredentials,
    generateKdfSalt,
    KDF_ITERATIONS,
} from './credentials.js';

import {
    generateRecoveryKeyBytes,
    formatRecoveryKeyText,
    deriveRecoveryKeys,
    wrapRecoveryContainer,
    unwrapRecoveryKey,
    parseRecoveryKey,
    publicKeyBytesFromPkcs8,
} from './recovery-key.js';

import {
    formatSecretKey,
    SECRET_KEY_BYTES,
} from './secret-key.js';

import {
    bytesToBase64,
    base64ToBytes,
    zero,
} from './groups/codec.js';

import {
    resolveServerUrl,
    getServerEndpoint,
} from '../core/server.js';

const RECOVERY_KEY_ENDPOINT = '/api/me/recovery-key';
const IDENTITY_ENDPOINT = '/api/me/identity-key';

export class RecoveryEnrolmentError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'RecoveryEnrolmentError';
        this.code = code;
    }
}

function fail(code, message) {
    throw new RecoveryEnrolmentError(code, message);
}

function requireToken(token) {
    if (typeof token !== 'string' || !token.trim()) {
        fail('token_required', 'Authentication token is required');
    }
}

function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

function isAllZero(bytes) {
    if (!(bytes instanceof Uint8Array)) return false;
    for (const byte of bytes) {
        if (byte !== 0) return false;
    }
    return true;
}

/** Normalise typed Secret Key text the same way the parser does: strip ASCII
 * whitespace and hyphens, then ASCII-uppercase. */
function normaliseSecretKeyText(text) {
    return String(text || '')
        .replace(/[- \t\n\r\f\v]/g, '')
        .replace(/[a-z]/g, (c) => c.toUpperCase());
}

/** Normalise the value a confirmation callback resolved to: the typed string,
 * or the `typed` property of an object result. Returns null when the result
 * is not a usable string (e.g. `true`, a number, or missing). */
function normaliseConfirmationValue(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'object' && value !== null && typeof value.typed === 'string') {
        return value.typed;
    }
    return null;
}

// Authenticated JSON call. Error messages come only from the server's
// generic error strings; request material is never echoed into errors.
async function callApi(token, method, path, body) {
    requireToken(token);
    const response = await fetch(resolveServerUrl(path), {
        method,
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    if (!response.ok) {
        const err = new Error(
            data && typeof data.error === 'string' && data.error
                ? data.error
                : `Recovery Key request failed (${response.status})`
        );
        err.status = response.status;
        err.code = data && typeof data.code === 'string' ? data.code : 'request_failed';
        throw err;
    }
    return data;
}

/* =========================================================
 * Status
 * ========================================================= */

export async function fetchRecoveryKeyStatus(token) {
    const data = await callApi(token, 'GET', RECOVERY_KEY_ENDPOINT);
    if (!data || typeof data.enabled !== 'boolean') {
        fail('invalid_response', 'Invalid Recovery Key status response');
    }
    return {
        enabled: data.enabled,
        createdAt: data.createdAt ?? null,
        version: data.version ?? null,
    };
}

/* =========================================================
 * Enrolment (set up / replace)
 * ========================================================= */

async function fetchServerIdentity(token) {
    const data = await callApi(token, 'GET', IDENTITY_ENDPOINT);
    if (!data || typeof data.exists !== 'boolean') {
        fail('invalid_response', 'Invalid identity response');
    }
    return data;
}

/**
 * Phase 1: unlock the identity with the password and build a self-checked
 * wrapped record under a fresh Recovery Key. Sends nothing to the server
 * except GETs. Returns the pending enrolment (handle with care: it holds
 * the one-time key text and the password-derived auth key as strings).
 */
export async function beginRecoveryEnrolment({ password, token, userId, secretKeyBytes = null }) {
    requireToken(token);
    if (typeof password !== 'string' || password.length === 0) {
        fail('password_required', 'Current password is required');
    }
    if (!Number.isInteger(userId) || userId <= 0) {
        fail('user_id_required', 'Account user id is required');
    }

    let pkcs8 = null;
    let keyBytes = null;
    let derived = null;
    let opened = null;

    try {
        const currentAuthKey = await deriveOwnAuthKey(password, secretKeyBytes);

        const identity = await fetchServerIdentity(token);
        if (!identity.exists) {
            fail('no_identity', 'Set up your encryption identity first.');
        }
        if (identity.version !== 3) {
            fail('identity_format', 'Unsupported identity version or KDF');
        }
        try {
            assertKnownIdentityFormat(identity);
        } catch {
            fail('identity_format', 'Unsupported identity version or KDF');
        }

        let pkcs8Buffer;
        try {
            pkcs8Buffer = await decryptIdentityPkcs8(
                identity.encryptedPrivateKey,
                password,
                identity.salt,
                identity.iv,
                identity.kdfParams,
                identity.version,
                secretKeyBytes
            );
        } catch {
            fail('identity_unlock_failed', 'Could not unlock your identity key with that password.');
        }
        pkcs8 = new Uint8Array(pkcs8Buffer);

        const serverPublicBytes = base64ToBytes(identity.publicKey);
        const derivedPublicBytes = await publicKeyBytesFromPkcs8(pkcs8);
        if (!bytesEqual(derivedPublicBytes, serverPublicBytes)) {
            fail('pubkey_mismatch', 'This device could not verify your identity key. Recovery Key setup was cancelled.');
        }

        keyBytes = generateRecoveryKeyBytes();
        const keyText = formatRecoveryKeyText(keyBytes);

        const record = await wrapRecoveryContainer({
            recoveryKeyBytes: keyBytes,
            userId,
            identityPublicKey: identity.publicKey,
            identityPrivateKeyPkcs8: pkcs8,
        });

        // Round-trip self-check: the record just built must reopen under
        // the same key to the exact same PKCS#8. Refuse to proceed (the
        // caller shows nothing) if it does not.
        try {
            opened = await unwrapRecoveryKey({
                recoveryKey: keyBytes,
                record,
                userId,
                identityPublicKey: identity.publicKey,
            });
        } catch {
            fail('self_check_failed', 'Recovery Key setup failed its self-check. Nothing was saved.');
        }
        if (!bytesEqual(opened.identityPrivateKeyPkcs8, pkcs8)) {
            fail('self_check_failed', 'Recovery Key setup failed its self-check. Nothing was saved.');
        }

        derived = await deriveRecoveryKeys(keyBytes);
        const recoveryAuthKeyB64 = bytesToBase64(derived.recoveryAuthKeyBytes);

        return {
            userId,
            keyText,
            groups: keyText.split('-'),
            record,
            recoveryAuthKeyB64,
            currentAuthKey,
            identityPublicKeyB64: identity.publicKey,
        };
    } finally {
        // Zero BOTH copies returned by unwrapRecoveryKey (the doc warning
        // in recovery-key.js): entries[].data and identityPrivateKeyPkcs8.
        if (opened) {
            zero(opened.identityPrivateKeyPkcs8);
            for (const entry of opened.entries || []) {
                zero(entry.data);
            }
        }
        if (derived) {
            zero(derived.wrapKeyBytes);
            zero(derived.recoveryAuthKeyBytes);
        }
        if (keyBytes) zero(keyBytes);
        if (pkcs8) zero(pkcs8);
    }
}

/** Drops the pending strings (best effort; JS strings cannot be zeroed). */
export function disposeRecoveryEnrolment(pending) {
    if (!pending || typeof pending !== 'object') return;
    pending.keyText = null;
    pending.groups = null;
    pending.record = null;
    pending.recoveryAuthKeyB64 = null;
    pending.currentAuthKey = null;
    pending.identityPublicKeyB64 = null;
}

/* =========================================================
 * Retype check (3 random groups)
 * ========================================================= */

export function recoveryKeyGroups(keyText) {
    if (typeof keyText !== 'string') return [];
    return keyText.split('-').filter((g) => g.length > 0);
}

/** Picks 3 distinct random group indices for the retype check. */
export function pickRecoveryKeyCheckGroups(keyText) {
    const groups = recoveryKeyGroups(keyText);
    if (groups.length < 3) {
        fail('invalid_key_text', 'Recovery Key text is invalid');
    }
    const picked = new Set();
    while (picked.size < 3) {
        const buf = crypto.getRandomValues(new Uint8Array(1));
        const idx = buf[0] % groups.length;
        // Small modulo bias is harmless here: this only chooses which
        // groups the user retypes, it does not touch key material.
        picked.add(idx);
    }
    return [...picked].sort((a, b) => a - b)
        .map((index) => ({ index, label: `Group ${index + 1}` }));
}

function normaliseGroupValue(value) {
    return String(value || '')
        .replace(/[- \t\n\r\f\v]/g, '')
        .replace(/[a-z]/g, (c) => c.toUpperCase());
}

/**
 * Checks the user's retyped groups against the key text. `selections` is
 * [{index, value}] as produced by the settings UI from
 * pickRecoveryKeyCheckGroups. Returns true only when every selected
 * group matches exactly (after ASCII normalisation).
 */
export function verifyRecoveryKeyCheckGroups(keyText, selections) {
    const groups = recoveryKeyGroups(keyText).map((g) => g.toUpperCase());
    if (!Array.isArray(selections) || selections.length === 0) return false;
    const seen = new Set();
    for (const sel of selections) {
        if (!sel || !Number.isInteger(sel.index) || sel.index < 0 || sel.index >= groups.length) {
            return false;
        }
        if (seen.has(sel.index)) return false;
        seen.add(sel.index);
        if (normaliseGroupValue(sel.value) !== groups[sel.index]) {
            return false;
        }
    }
    return true;
}

/* =========================================================
 * Submit / remove
 * ========================================================= */

/**
 * Phase 2: PUT the self-checked record. Only recovery_auth_key and the
 * wrapped record travel; the Recovery Key and wrap key never leave the
 * client. `code` is the TOTP/recovery code when 2FA is enabled.
 */
export async function submitRecoveryKeyEnrolment(pending, { token, code } = {}) {
    if (!pending || !pending.record || !pending.recoveryAuthKeyB64 || !pending.currentAuthKey) {
        fail('invalid_pending', 'Recovery Key setup has expired. Start again.');
    }
    const body = {
        current_auth_key: pending.currentAuthKey,
        recovery_auth_key: pending.recoveryAuthKeyB64,
        record: pending.record,
        identity_public_key: pending.identityPublicKeyB64,
    };
    if (typeof code === 'string' && code.trim()) {
        body.code = code.trim();
    }
    return callApi(token, 'PUT', RECOVERY_KEY_ENDPOINT, body);
}

/** DELETE with the same password (+ code when enabled) proof as PUT. */
export async function removeRecoveryKey({ password, token, code, secretKeyBytes = null }) {
    requireToken(token);
    if (typeof password !== 'string' || password.length === 0) {
        fail('password_required', 'Current password is required');
    }
    const currentAuthKey = await deriveOwnAuthKey(password, secretKeyBytes);
    const body = { current_auth_key: currentAuthKey };
    if (typeof code === 'string' && code.trim()) {
        body.code = code.trim();
    }
    return callApi(token, 'DELETE', RECOVERY_KEY_ENDPOINT, body);
}

/* =========================================================
 * Recovery LOGIN (roadmap 11.3)
 *
 * Three unauthenticated calls (POST /api/auth/recovery/start,
 * .../verify-2fa, .../complete). The Recovery Key text never leaves this
 * module as such: start sends only the HKDF-derived recoveryAuthKey, and
 * complete unwraps the server's record locally, rewraps the SAME PKCS#8
 * under the new password here, and sends that wrapper plus the new auth
 * key. Nothing from this flow is logged or stored.
 * ========================================================= */

const RECOVERY_LOGIN_START_ENDPOINT = '/api/auth/recovery/start';
const RECOVERY_LOGIN_VERIFY_ENDPOINT = '/api/auth/recovery/verify-2fa';
const RECOVERY_LOGIN_COMPLETE_ENDPOINT = '/api/auth/recovery/complete';

// One wording for every local parse failure: which character is wrong is
// not useful, and a wrong key must feel the same as a mistyped one.
const INVALID_KEY_TEXT_MESSAGE =
    'That does not look like a Recovery Key. It has 55 characters in groups of four; check it for typos.';
const WRONG_KIND_KEY_TEXT_MESSAGE =
    'That looks like a Secret Key, not a Recovery Key. Enter your Recovery Key on this screen, or use the Secret Key field when signing in.';

export class RecoveryLoginError extends Error {
    constructor(code, message, status) {
        super(message);
        this.name = 'RecoveryLoginError';
        this.code = code;
        if (Number.isInteger(status)) this.status = status;
    }
}

function loginFail(code, message, status) {
    throw new RecoveryLoginError(code, message, status);
}

/** Local-only check for the recovery card; null when the text parses. */
export function recoveryKeyTextError(text) {
    if (typeof text !== 'string' || text.trim().length === 0) {
        return 'Enter your Recovery Key';
    }
    try {
        zero(parseRecoveryKey(text));
        return null;
    } catch (error) {
        if (error && error.code === 'ERR_RECOVERY_KEY_WRONG_KIND') {
            return WRONG_KIND_KEY_TEXT_MESSAGE;
        }
        return INVALID_KEY_TEXT_MESSAGE;
    }
}

// Unauthenticated JSON call. The server's generic messages are safe to show:
// they never reveal which part of a credential was wrong.
async function callPublicApi(method, path, body) {
    let response;
    try {
        response = await fetch(resolveServerUrl(path), {
            method,
            headers: { 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    } catch {
        loginFail('network_error', 'Could not reach the server. Check your connection and try again.');
    }
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    if (!response.ok) {
        const code = data && typeof data.code === 'string' ? data.code : 'request_failed';
        const message = data && typeof data.error === 'string' && data.error
            ? data.error
            : 'Recovery failed';
        loginFail(code, message, response.status);
    }
    return data;
}

function requireTicketBody(data) {
    if (!data || data.status !== 'ticket'
        || typeof data.ticket !== 'string' || !data.ticket
        || !Number.isInteger(data.userId) || data.userId <= 0
        || typeof data.identityPublicKey !== 'string'
        || !data.record || typeof data.record !== 'object') {
        loginFail('invalid_response', 'Unexpected response from the server');
    }
    return {
        status: 'ticket',
        ticket: data.ticket,
        expiresAtMs: data.expiresAtMs ?? null,
        userId: data.userId,
        identityPublicKey: data.identityPublicKey,
        record: {
            version: data.record.version,
            iv: data.record.iv,
            ciphertext: data.record.ciphertext,
        },
    };
}

function normalizeStartResponse(data) {
    if (data && data.status === 'second_factor_required') {
        if ((data.method !== 'totp' && data.method !== 'email')
            || (typeof data.challengeId !== 'string' && !Number.isInteger(data.challengeId))
            || !data.challengeId) {
            loginFail('invalid_response', 'Unexpected response from the server');
        }
        return {
            status: 'second_factor_required',
            method: data.method,
            challengeId: String(data.challengeId),
            expiresAtMs: data.expiresAtMs ?? null,
        };
    }
    return requireTicketBody(data);
}

/**
 * Step 1: prove the Recovery Key. Sends {username, recovery_auth_key} only.
 * Resolves to {status:'second_factor_required', method, challengeId,
 * expiresAtMs} or {status:'ticket', ticket, userId, identityPublicKey,
 * record, expiresAtMs}. Throws RecoveryLoginError (the generic server 401
 * included) otherwise.
 */
export async function beginRecoveryLogin({ username, recoveryKeyText }) {
    const name = typeof username === 'string' ? username.trim() : '';
    if (!name) loginFail('username_required', 'Enter your username');
    if (name.length > 64) loginFail('username_required', 'That username is too long');

    const keyError = recoveryKeyTextError(recoveryKeyText);
    if (keyError) loginFail('invalid_key_text', keyError);

    let keyBytes = null;
    let derived = null;
    try {
        keyBytes = parseRecoveryKey(recoveryKeyText);
        derived = await deriveRecoveryKeys(keyBytes);
        const recoveryAuthKeyB64 = bytesToBase64(derived.recoveryAuthKeyBytes);
        const data = await callPublicApi('POST', RECOVERY_LOGIN_START_ENDPOINT, {
            username: name,
            recovery_auth_key: recoveryAuthKeyB64,
        });
        return normalizeStartResponse(data);
    } finally {
        if (derived) zero(derived.wrapKeyBytes);
        if (derived) zero(derived.recoveryAuthKeyBytes);
        if (keyBytes) zero(keyBytes);
    }
}

/**
 * Step 2 (only when the account has a second factor): verify the TOTP /
 * recovery / email code against the challenge from step 1.
 */
export async function verifyRecoverySecondFactor({ challengeId, code }) {
    if (typeof challengeId !== 'string' || !challengeId) {
        loginFail('invalid_challenge', 'This recovery has expired or was already used. Start again.');
    }
    const value = typeof code === 'string' ? code.trim() : '';
    if (!value) loginFail('code_required', 'Enter the verification code');
    const data = await callPublicApi('POST', RECOVERY_LOGIN_VERIFY_ENDPOINT, {
        challengeId,
        code: value,
    });
    return requireTicketBody(data);
}

/**
 * Step 3a (roadmap 11.4): unwrap the identity with the old Recovery Key,
 * rewrap it under the new password (fresh salt), generate a NEW Recovery Key
 * and wrap the SAME PKCS#8 under it, self-check BOTH wrappers locally, and
 * return a pending object. NOTHING is sent to the server here: the UI shows
 * the new key and asks the user to re-type 3 groups BEFORE
 * submitRecoveryLogin() sends /complete.
 *
 * The pending object holds the one-time new key text, the new password, and
 * the server-bound `new_recovery_key` payload; it must be kept for a retry
 * with the same ticket rather than regenerated. Call
 * disposeRecoveryLogin(pending) once recovery has succeeded (or the page is
 * closing — JS strings cannot be zeroed).
 */
export async function prepareRecoveryLogin({ recoveryKeyText, ticket, newPassword, secretKeyBytes = null, reuseRecoveryKey = null, confirmSecretKey = null }) {
    if (!ticket || typeof ticket !== 'object' || typeof ticket.ticket !== 'string'
        || !Number.isInteger(ticket.userId) || typeof ticket.identityPublicKey !== 'string'
        || !ticket.record || typeof ticket.record !== 'object') {
        loginFail('invalid_ticket', 'This recovery has expired or was already used. Start again.');
    }
    if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
        loginFail('password_too_short', `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    const keyError = recoveryKeyTextError(recoveryKeyText);
    if (keyError) loginFail('invalid_key_text', keyError);

    // Forced new Secret Key flow (13.2b/13.3): validate the slot up front.
    let forcedSecretKey = null;
    if (secretKeyBytes !== null && secretKeyBytes !== undefined) {
        if (
            !(secretKeyBytes instanceof Uint8Array) ||
            secretKeyBytes.length !== SECRET_KEY_BYTES
        ) {
            loginFail('invalid_secret_key', 'Secret Key must be 16 bytes.');
        }
        if (isAllZero(secretKeyBytes)) {
            loginFail('invalid_secret_key', 'That is not a valid Secret Key.');
        }
        forcedSecretKey = new Uint8Array(secretKeyBytes);
    }

    // Reuse from a previous attempt: keep the same new Recovery Key/salt so a
    // retry sends the same new_recovery_key (§8.2).
    let reuseValid = false;
    let reuseKeyText = null;
    let reuseRecoveryKeyPayload = null;
    let reuseNewSalt = null;
    let reuseKdfIterations = null;
    if (reuseRecoveryKey && typeof reuseRecoveryKey === 'object') {
        const r = reuseRecoveryKey;
        const record = r.newRecoveryKey && typeof r.newRecoveryKey === 'object'
            ? r.newRecoveryKey.record
            : null;
        if (
            typeof r.keyText === 'string' && r.keyText.length > 0 &&
            Number.isInteger(r.userId) && r.userId === ticket.userId &&
            typeof r.identityPublicKeyB64 === 'string' &&
            r.identityPublicKeyB64 === ticket.identityPublicKey &&
            r.newRecoveryKey && typeof r.newRecoveryKey === 'object' &&
            typeof r.newRecoveryKey.recovery_auth_key === 'string' &&
            r.newRecoveryKey.recovery_auth_key.length > 0 &&
            r.newRecoveryKey.identity_public_key === ticket.identityPublicKey &&
            record && typeof record === 'object' &&
            record.version === 1 &&
            typeof record.iv === 'string' && record.iv.length > 0 &&
            typeof record.ciphertext === 'string' && record.ciphertext.length > 0 &&
            typeof r.newSalt === 'string' && r.newSalt.length > 0 &&
            Number.isInteger(r.kdfIterations) && r.kdfIterations >= KDF_ITERATIONS
        ) {
            reuseValid = true;
            reuseKeyText = r.keyText;
            reuseRecoveryKeyPayload = r.newRecoveryKey;
            reuseNewSalt = r.newSalt;
            reuseKdfIterations = r.kdfIterations;
        }
    }
    if (reuseRecoveryKey !== null && reuseRecoveryKey !== undefined && !reuseValid) {
        loginFail('invalid_pending', 'The recovery attempt cannot be reused. Start again.');
    }

    let keyBytes = null;
    let opened = null;
    let pkcs8 = null;
    let wrapper = null;
    let check = null;
    let derivedNew = null;
    let newKeyBytes = null;
    let newDerived = null;
    let newOpened = null;

    try {
        keyBytes = parseRecoveryKey(recoveryKeyText);

        // Wrong key / tampered record refuse locally with one generic
        // message; nothing is sent.
        try {
            opened = await unwrapRecoveryKey({
                recoveryKey: keyBytes,
                record: ticket.record,
                userId: ticket.userId,
                identityPublicKey: ticket.identityPublicKey,
            });
        } catch {
            loginFail(
                'unlock_failed',
                'Could not open the Recovery Key record. Check the key and try again.'
            );
        }
        pkcs8 = opened.identityPrivateKeyPkcs8;

        const newSalt = reuseValid ? reuseNewSalt : generateKdfSalt();
        wrapper = await encryptIdentityPkcs8(pkcs8, newPassword, {
            salt: newSalt,
            iterations: KDF_ITERATIONS,
        }, forcedSecretKey);

        // Round-trip self-check before anything is sent: the wrapper that
        // travels must open under the new password to exactly this PKCS#8.
        check = new Uint8Array(await decryptIdentityPkcs8(
            wrapper.encryptedPrivateKey,
            newPassword,
            wrapper.salt,
            wrapper.iv,
            wrapper.kdfParams,
            wrapper.version,
            forcedSecretKey
        ));
        if (!bytesEqual(check, pkcs8)) {
            loginFail('self_check_failed', 'Recovery failed its self-check. Nothing was changed.');
        }
        zero(check);
        check = null;

        const derived = await deriveCredentials(newPassword, newSalt, KDF_ITERATIONS, forcedSecretKey);
        derivedNew = derived;
        zero(derived.wrapKeyBytes);

        // When forcing a new Secret Key, confirm before anything is sent:
        // show the new key text and require a matching re-type.
        let secretKeyText = null;
        let secretKeyConfirmed = false;
        if (forcedSecretKey !== null) {
            if (typeof confirmSecretKey !== 'function') {
                loginFail('confirmation_required', 'Confirm the Secret Key before finishing recovery.');
            }
            secretKeyText = formatSecretKey(forcedSecretKey);
            const typedRaw = await confirmSecretKey({ keyText: secretKeyText });
            const typed = normaliseConfirmationValue(typedRaw);
            if (typedRaw === null || typedRaw === undefined) {
                loginFail('confirmation_required', 'Confirm the Secret Key before finishing recovery.');
            }
            if (typed === null) {
                // Provided but not a usable string (e.g. `true`) is not a
                // valid re-type confirmation.
                loginFail('confirmation_mismatch', 'The Secret Key you entered does not match. Nothing was sent.');
            }
            if (normaliseSecretKeyText(typed) !== normaliseSecretKeyText(secretKeyText)) {
                loginFail('confirmation_mismatch', 'The Secret Key you entered does not match. Nothing was sent.');
            }
            secretKeyConfirmed = true;
        }

        // The stale key is spent on the server, so the SAME /complete request
        // installs a fresh record: generate the new key, wrap the same PKCS#8
        // under it (AAD still binds the identity public key, which recovery
        // does not change), and round-trip it locally.
        let keyText;
        let record;
        let newRecoveryKey;
        let recoveryAuthKeyB64;
        if (reuseValid) {
            keyText = reuseKeyText;
            record = { version: reuseRecoveryKeyPayload.record.version,
                iv: reuseRecoveryKeyPayload.record.iv,
                ciphertext: reuseRecoveryKeyPayload.record.ciphertext };
            newRecoveryKey = {
                recovery_auth_key: reuseRecoveryKeyPayload.recovery_auth_key,
                record,
                identity_public_key: ticket.identityPublicKey,
            };
            recoveryAuthKeyB64 = reuseRecoveryKeyPayload.recovery_auth_key;
            // Do NOT touch newKeyBytes/newDerived/newOpened (they stay null);
            // nothing was generated here.
        } else {
            newKeyBytes = generateRecoveryKeyBytes();
            keyText = formatRecoveryKeyText(newKeyBytes);
            record = await wrapRecoveryContainer({
                recoveryKeyBytes: newKeyBytes,
                userId: ticket.userId,
                identityPublicKey: ticket.identityPublicKey,
                identityPrivateKeyPkcs8: pkcs8,
            });
            try {
                newOpened = await unwrapRecoveryKey({
                    recoveryKey: newKeyBytes,
                    record,
                    userId: ticket.userId,
                    identityPublicKey: ticket.identityPublicKey,
                });
            } catch {
                loginFail('self_check_failed', 'Recovery failed its self-check. Nothing was changed.');
            }
            if (!bytesEqual(newOpened.identityPrivateKeyPkcs8, pkcs8)) {
                loginFail('self_check_failed', 'Recovery failed its self-check. Nothing was changed.');
            }
            newDerived = await deriveRecoveryKeys(newKeyBytes);
            recoveryAuthKeyB64 = bytesToBase64(newDerived.recoveryAuthKeyBytes);

            const recordPayload = {
                version: record.version,
                iv: record.iv,
                ciphertext: record.ciphertext,
            };
            record = recordPayload;
            newRecoveryKey = {
                recovery_auth_key: recoveryAuthKeyB64,
                record,
                identity_public_key: ticket.identityPublicKey,
            };
        }

        const pending = {
            ticketToken: ticket.ticket,
            userId: ticket.userId,
            identityPublicKeyB64: ticket.identityPublicKey,
            newPassword,
            newSalt,
            kdfIterations: KDF_ITERATIONS,
            newAuthKey: derived.authKey,
            identityWrapper: {
                encryptedPrivateKey: wrapper.encryptedPrivateKey,
                salt: wrapper.salt,
                iv: wrapper.iv,
                kdf: wrapper.kdf,
                kdfParams: wrapper.kdfParams,
                version: wrapper.version,
            },
            keyText,
            groups: recoveryKeyGroups(keyText),
            record,
            recoveryAuthKeyB64,
            newRecoveryKey,
        };
        if (forcedSecretKey !== null) {
            pending.newSecretKey = true;
            pending.secretKeyText = secretKeyText;
            pending.secretKeyConfirmed = true;
        }
        return pending;
    } finally {
        if (check) zero(check);
        if (derivedNew) zero(derivedNew.wrapKeyBytes);
        if (newDerived) {
            zero(newDerived.wrapKeyBytes);
            zero(newDerived.recoveryAuthKeyBytes);
        }
        if (newOpened) {
            zero(newOpened.identityPrivateKeyPkcs8);
            for (const entry of newOpened.entries || []) zero(entry.data);
        }
        // newKeyBytes is the generated Recovery Key (module-owned); zero it
        // unless we reused a previous attempt's (it was never generated here).
        // forcedSecretKey is a module-owned copy of the caller's Secret Key;
        // the caller's original buffer is NOT zeroed here (caller owns it).
        if (!reuseValid && newKeyBytes) zero(newKeyBytes);
        if (forcedSecretKey) zero(forcedSecretKey);
        if (pkcs8) zero(pkcs8);
        if (opened) {
            zero(opened.identityPrivateKeyPkcs8);
            for (const entry of opened.entries || []) zero(entry.data);
        }
        if (keyBytes) zero(keyBytes);
        // wrapper/check are base64 strings; JS strings cannot be zeroed.
    }
}

/**
 * Step 3b (roadmap 11.4): send the prepared /complete request. The request
 * carries the new password proof/wrapper AND `new_recovery_key` so the spent
 * record is replaced atomically in the same transaction. Throws on failure
 * without mutating `pending`, so the caller can retry with the SAME pending
 * key/password (never regenerate it) or handle an ambiguous lost response.
 */
export async function submitRecoveryLogin(pending, { ticketToken } = {}) {
    if (!pending || typeof pending !== 'object'
        || typeof pending.ticketToken !== 'string' || !pending.ticketToken
        || !pending.identityWrapper || !pending.newRecoveryKey
        || typeof pending.newAuthKey !== 'string' || !pending.newAuthKey
        || typeof pending.newSalt !== 'string' || !pending.newSalt) {
        loginFail('invalid_pending', 'This recovery has expired or was already completed. Start again.');
    }
    // Defensively require confirmation when a new Secret Key is being forced:
    // nothing is sent unless the re-type confirmation succeeded.
    if (pending.newSecretKey === true && pending.secretKeyConfirmed !== true) {
        loginFail('confirmation_required', 'The Secret Key must be confirmed before finishing recovery.');
    }
    const wireTicket = typeof ticketToken === 'string' && ticketToken ? ticketToken : pending.ticketToken;
    const body = {
        ticket: wireTicket,
        new_auth_key: pending.newAuthKey,
        new_kdf_salt: pending.newSalt,
        new_kdf_iterations: pending.kdfIterations,
        identity: pending.identityWrapper,
        new_recovery_key: pending.newRecoveryKey,
    };
    // Only accounts that had a Secret Key send new_secret_key: true; zero-slot
    // initial attempts MUST omit it entirely (server: SK OFF + present => 400).
    if (pending.newSecretKey === true) {
        body.new_secret_key = true;
    }
    const data = await callPublicApi('POST', RECOVERY_LOGIN_COMPLETE_ENDPOINT, body);
    if (!data || typeof data.token !== 'string' || !data.token
        || data.id == null || !data.username) {
        loginFail('invalid_response', 'Unexpected response from the server');
    }
    return data;
}

/** Drops the pending recovery strings (best effort; JS strings cannot be zeroed). */
export function disposeRecoveryLogin(pending) {
    if (!pending || typeof pending !== 'object') return;
    pending.ticketToken = null;
    pending.identityPublicKeyB64 = null;
    pending.newPassword = null;
    pending.newSalt = null;
    pending.newAuthKey = null;
    pending.identityWrapper = null;
    pending.keyText = null;
    pending.groups = null;
    pending.record = null;
    pending.recoveryAuthKeyB64 = null;
    pending.newRecoveryKey = null;
    pending.secretKeyText = null;
    pending.newSecretKey = null;
    pending.secretKeyConfirmed = null;
}

/* =========================================================
 * Identity rotation Recovery Key record (roadmap 11.4)
 *
 * There is no product UI for identity rotation yet; these helpers let a
 * caller build and send the `new_recovery_key` for the rotation endpoint
 * without ever regenerating it after a local failure or sending before the
 * key has been shown/confirmed. The record wraps the NEW identity private
 * key and its AAD binds the NEW identity public key, so it cannot be opened
 * with the old public key.
 * ========================================================= */

/**
 * Build (and locally round-trip) the new Recovery Key record for a NEW
 * identity key pair. Sends nothing; throws if the record does not reopen to
 * the exact new PKCS#8 under the exact new public key.
 */
export async function prepareRotationRecoveryKey({
    userId,
    identityPrivateKeyPkcs8,
    identityPublicKey,
}) {
    if (!Number.isInteger(userId) || userId <= 0) {
        fail('user_id_required', 'Account user id is required');
    }
    if (!(identityPrivateKeyPkcs8 instanceof Uint8Array) || identityPrivateKeyPkcs8.length === 0) {
        fail('identity_key_required', 'New identity private key is required');
    }
    let publicBytes;
    try {
        publicBytes = base64ToBytes(identityPublicKey);
    } catch {
        fail('identity_public_key_required', 'New identity public key is required');
    }
    if (!publicBytes || publicBytes.length !== 32) {
        fail('identity_public_key_required', 'New identity public key is required');
    }
    const publicKeyB64 = bytesToBase64(publicBytes);

    let keyBytes = null;
    let derived = null;
    let opened = null;
    try {
        keyBytes = generateRecoveryKeyBytes();
        const keyText = formatRecoveryKeyText(keyBytes);
        const record = await wrapRecoveryContainer({
            recoveryKeyBytes: keyBytes,
            userId,
            identityPublicKey: publicKeyB64,
            identityPrivateKeyPkcs8,
        });
        try {
            opened = await unwrapRecoveryKey({
                recoveryKey: keyBytes,
                record,
                userId,
                identityPublicKey: publicKeyB64,
            });
        } catch {
            fail('self_check_failed', 'Recovery Key setup failed its self-check. Nothing was saved.');
        }
        if (!bytesEqual(opened.identityPrivateKeyPkcs8, identityPrivateKeyPkcs8)) {
            fail('self_check_failed', 'Recovery Key setup failed its self-check. Nothing was saved.');
        }
        derived = await deriveRecoveryKeys(keyBytes);
        const recoveryAuthKeyB64 = bytesToBase64(derived.recoveryAuthKeyBytes);
        const recordPayload = {
            version: record.version,
            iv: record.iv,
            ciphertext: record.ciphertext,
        };
        const newRecoveryKey = {
            recovery_auth_key: recoveryAuthKeyB64,
            record: recordPayload,
            identity_public_key: publicKeyB64,
        };
        return {
            userId,
            identityPublicKeyB64: publicKeyB64,
            keyText,
            groups: recoveryKeyGroups(keyText),
            record: recordPayload,
            recoveryAuthKeyB64,
            newRecoveryKey,
        };
    } finally {
        if (derived) {
            zero(derived.wrapKeyBytes);
            zero(derived.recoveryAuthKeyBytes);
        }
        if (opened) {
            zero(opened.identityPrivateKeyPkcs8);
            for (const entry of opened.entries || []) zero(entry.data);
        }
        if (keyBytes) zero(keyBytes);
    }
}

/**
 * Send an explicit identity rotation carrying the prepared replacement
 * record (`new_recovery_key`). The caller supplies the rotation proof and
 * NEW identity wrapper (see POST /api/me/identity-key/rotate); this helper
 * only attaches the already self-checked record and never builds a key.
 */
export async function submitIdentityRotation(pending, {
    token,
    currentAuthKey,
    expectedPublicKey,
    expectedUpdatedAt,
    identity,
} = {}) {
    requireToken(token);
    if (!pending || !pending.newRecoveryKey) {
        fail('invalid_pending', 'Build and confirm the new Recovery Key first.');
    }
    if (typeof currentAuthKey !== 'string' || !currentAuthKey) {
        fail('password_required', 'Current password is required');
    }
    return callApi(token, 'POST', IDENTITY_ENDPOINT + '/rotate', {
        current_auth_key: currentAuthKey,
        expected_public_key: expectedPublicKey,
        expected_updated_at: expectedUpdatedAt,
        identity,
        new_recovery_key: pending.newRecoveryKey,
    });
}

/** Drops the pending rotation strings (best effort; JS strings cannot be zeroed). */
export function disposeRotationRecoveryKey(pending) {
    if (!pending || typeof pending !== 'object') return;
    pending.keyText = null;
    pending.groups = null;
    pending.record = null;
    pending.recoveryAuthKeyB64 = null;
    pending.newRecoveryKey = null;
    pending.identityPublicKeyB64 = null;
}

/* =========================================================
 * First-identity offer dismissal (no secret material)
 * ========================================================= */

const OFFER_DISMISSED_STORAGE_KEY = 'wire.recovery-key.offer-dismissed.v1';

function offerScopeKey(userId) {
    let endpoint = '';
    try { endpoint = String(getServerEndpoint() || ''); } catch { /* not configured */ }
    return `${endpoint}|${userId}`;
}

function readOfferDismissals() {
    try {
        const raw = localStorage.getItem(OFFER_DISMISSED_STORAGE_KEY);
        const obj = raw ? JSON.parse(raw) : {};
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
        return {};
    }
}

export function isRecoveryOfferDismissed(userId) {
    return readOfferDismissals()[offerScopeKey(userId)] === 1;
}

export function dismissRecoveryOffer(userId) {
    try {
        const dismissals = readOfferDismissals();
        dismissals[offerScopeKey(userId)] = 1;
        localStorage.setItem(OFFER_DISMISSED_STORAGE_KEY, JSON.stringify(dismissals));
    } catch {
        // storage unavailable: the offer may appear again next time
    }
}
