// tests/secret-key-e2e.test.mjs
//
// ROADMAP 13.2b end-to-end: a REAL flag-on server (SECRET_KEY_UPGRADE_ENABLED=true)
// on a throwaway database, driven through the REAL browser client modules:
//   public/js/core/auth.js (login + initializeIdentity),
//   public/js/crypto/secret-key-service.js (enable/rotate/disable),
//   public/js/crypto/recovery-service.js (Recovery Key enrolment, forced new
//   Secret Key recovery, Recovery Key removal),
//   public/js/crypto/identity-service.js (identity create/restore).
//
// Nothing in the credential path is mocked: real WebCrypto (PBKDF2-SHA-256 ->
// HKDF -> AES-256-GCM), real scheme-3 auth keys, real Secret Key and Recovery
// Key generation/parsing. Only the browser environment is stubbed (window/
// document/localStorage, a fake Electron unlock-key store) and a fetch wrapper
// maps the client's relative /api URLs to the real server origin.
//
// Flow:
//   register -> zero-slot login -> create identity -> enrol Recovery Key
//   -> enable Secret Key (fresh token, old token revoked, unlock-key purge,
//      event, flag stays 1, no flag/secret in any response)
//   -> zero-slot login fails generically; login with Secret Key opens identity
//   -> rotate (old Secret Key fails, new Secret Key works, old token revoked,
//      purge, event, Recovery Key record untouched)
//   -> forced new Secret Key recovery through real /complete:
//        start -> prepare zero-slot pending -> submit -> 409 secret_key_required
//        (ticket preserved, nothing changed) -> re-prepare with a new Secret Key
//        + reused new Recovery Key -> submit(new_secret_key:true) -> success
//        (new password/Secret Key/Recovery Key installed atomically, events
//         recovered + secret_key_recovery_reset, old credentials/recovery key
//         invalid, new credentials open the identity)
//   -> DELETE /api/me/recovery-key refused (409) while the Secret Key is on,
//      allowed after disable
//   -> disable (zero slot restored, old token revoked, purge, event)
//   -> zero-slot login + identity restore
//   -> no Secret Key material in responses, server/client logs, localStorage or
//      raw database bytes.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import {
    Database,
    assertFixtureUntouched,
    cleanupTmp,
    tmpDir,
} from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import { registerPayload } from './helpers/scheme3.mjs';

const FLAG_ON = { SECRET_KEY_UPGRADE_ENABLED: 'true' };
const GENERIC_LOGIN_FAILURE = 'Username, password or Secret Key is wrong.';
const USERNAME = 'sk-e2e-user';
const EMAIL = 'sk-e2e-user@x.invalid';
const PASSWORD = 'sk-e2e-current-password-1';
const NEW_PASSWORD = 'sk-e2e-recovered-password-1';
const SK_SUCCESS_KEYS = [
    'accent_color', 'auth_scheme', 'email', 'email_verified', 'id',
    'is_admin', 'success', 'token', 'username',
];
const RECOVERY_SUCCESS_KEYS = [
    'accent_color', 'auth_scheme', 'email', 'email_verified', 'id',
    'is_admin', 'token', 'username',
];

let srv;
let base;
let workDir;
let dbPath;
let auth;
let identityService;
let svc;
let recoveryService;
let realSk;
let realFetch;
let storageMap;
let purges;
let clientLogs;
let origConsole;
let started = false;

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function rejectionOf(promise) {
    let error = null;
    try {
        await promise;
    } catch (err) {
        error = err;
    }
    assert.ok(error, 'expected the operation to reject');
    return error;
}

function dbQuery(sql, ...params) {
    const d = new Database(dbPath, { readonly: true });
    try {
        return d.prepare(sql).get(...params);
    } finally {
        d.close();
    }
}

function dbAll(sql, ...params) {
    const d = new Database(dbPath, { readonly: true });
    try {
        return d.prepare(sql).all(...params);
    } finally {
        d.close();
    }
}

function snapshot(userId) {
    return {
        user: dbQuery(
            `SELECT password_hash, kdf_salt, kdf_iterations, auth_scheme,
                    secret_key_enabled, token_version, is_active,
                    must_change_password, updated_at
             FROM users WHERE id = ?`,
            userId
        ),
        identity: dbQuery(
            `SELECT public_key, encrypted_private_key, kdf, kdf_params, salt,
                    iv, version, updated_at
             FROM identity_keys WHERE user_id = ?`,
            userId
        ),
        recovery: dbQuery(
            `SELECT version, iv, ciphertext, public_key, recovery_auth_hash,
                    created_at
             FROM recovery_keys WHERE user_id = ?`,
            userId
        ) ?? null,
        events: dbAll(
            'SELECT id, kind, created_at FROM user_security_events WHERE user_id = ? ORDER BY id',
            userId
        ),
        attempts: dbAll(
            'SELECT user_id, ticket_expires_at_ms, ticket_used_at_ms FROM recovery_attempts WHERE user_id = ?',
            userId
        ),
    };
}

/** Secret Key state must never appear in a success/query response. The only
 *  approved Secret Key error bodies are checked exactly where they occur. */
function assertNoSkState(value, where) {
    const text = JSON.stringify(value);
    assert.ok(
        !/secret[_-]?key|secretKey/i.test(text),
        `${where} leaked Secret Key state: ${text.slice(0, 300)}`
    );
}

/** No Secret Key / password / Recovery Key material in raw bytes or text. */
function assertNoSecretMaterial(haystack, secrets, where) {
    const buf = Buffer.isBuffer(haystack) ? haystack : Buffer.from(String(haystack), 'utf8');
    for (const secret of secrets) {
        if (!secret || secret.length < 8) continue;
        assert.equal(
            buf.includes(Buffer.from(secret, 'utf8')),
            false,
            `${where} contains secret material (${secret.slice(0, 6)}...)`
        );
    }
}

before(async () => {
    workDir = tmpDir('wire-sk-e2e-');
    dbPath = path.join(workDir, 'e2e.db');
    srv = await bootServer(dbPath, workDir, FLAG_ON);
    base = srv.base;

    purges = [];
    clientLogs = [];
    storageMap = new Map();

    const windowStub = {
        location: {
            origin: base,
            protocol: 'http:',
            hostname: '127.0.0.1',
            pathname: '/',
            search: '',
            hash: '',
        },
        history: { replaceState() {} },
        electronAPI: {
            isElectron: true,
            async clearIdentityUnlockKey(origin, userId) {
                purges.push({ origin, userId });
            },
        },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return true; },
    };
    globalThis.window = windowStub;
    globalThis.localStorage = {
        getItem(key) { return storageMap.has(key) ? storageMap.get(key) : null; },
        setItem(key, value) { storageMap.set(String(key), String(value)); },
        removeItem(key) { storageMap.delete(key); },
    };
    globalThis.document = {
        readyState: 'complete',
        addEventListener() {},
        getElementById() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        createElement() {
            return {
                style: {},
                appendChild() {},
                addEventListener() {},
                setAttribute() {},
                remove() {},
                classList: { add() {}, remove() {} },
            };
        },
        body: { appendChild() {}, insertBefore() {} },
    };

    realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
        if (typeof input === 'string' && input.startsWith('/')) {
            return realFetch(base + input, init);
        }
        return realFetch(input, init);
    };

    origConsole = {
        log: console.log,
        info: console.info,
        warn: console.warn,
        error: console.error,
    };
    for (const level of Object.keys(origConsole)) {
        console[level] = (...args) => {
            clientLogs.push(util.format(...args));
            return origConsole[level].apply(console, args);
        };
    }

    // Real client modules, loaded only after the browser stubs exist.
    auth = await import('../public/js/core/auth.js');
    identityService = await import('../public/js/crypto/identity-service.js');
    svc = await import('../public/js/crypto/secret-key-service.js');
    recoveryService = await import('../public/js/crypto/recovery-service.js');
    realSk = await import('../public/js/crypto/secret-key.js');
    started = true;
});

after(async () => {
    try {
        await srv?.stop();
    } finally {
        if (origConsole) {
            for (const level of Object.keys(origConsole)) console[level] = origConsole[level];
        }
        if (realFetch) globalThis.fetch = realFetch;
        cleanupTmp();
        assertFixtureUntouched();
    }
});

test('secret-key e2e: real server + real client service cover enable, login, rotate, forced recovery and disable', { timeout: 240000 }, async () => {
    assert.ok(started, 'before hook must have booted the server and loaded client modules');

    const secrets = [];
    const addSecrets = (...values) => {
        for (const v of values) {
            if (typeof v === 'string' && v.length) secrets.push(v);
        }
    };
    const addKeyBytes = (label, bytes) => {
        addSecrets(
            Buffer.from(bytes).toString('hex'),
            Buffer.from(bytes).toString('base64'),
            realSk.formatSecretKey(bytes)
        );
    };

    /* ------------------------------------------------------------ 1. register + zero-slot login */
    const reg = registerPayload(USERNAME, EMAIL, PASSWORD);
    const regRes = await srv.call('POST', '/api/auth/register', { body: reg.body });
    assert.equal(regRes.status, 201, `register: ${regRes.status} ${JSON.stringify(regRes.body)}`);

    const login0 = await auth.login(USERNAME, PASSWORD);
    const userId = login0.id;
    assert.ok(Number.isInteger(userId) && userId > 0, 'login returns the account id');
    assert.equal(login0.username, USERNAME);
    assert.equal(auth.getCurrentUser()?.id, userId);
    assertNoSkState(login0, 'zero-slot login');
    addSecrets(PASSWORD);

    // Dismiss the Recovery Key offer for the first identity creation so the
    // background UI hook in auth.initializeIdentity does not need the DOM.
    globalThis.localStorage.setItem(
        'wire.recovery-key.offer-dismissed.v1',
        JSON.stringify({ [`${base}|${userId}`]: 1 })
    );

    await auth.initializeIdentity(PASSWORD, null);
    const identityPublicKey = identityService.getCurrentIdentity()?.publicKey;
    assert.ok(typeof identityPublicKey === 'string' && identityPublicKey.length > 0, 'identity unlocked');

    const identityRow = dbQuery('SELECT public_key, version FROM identity_keys WHERE user_id = ?', userId);
    assert.equal(identityRow.version, 3);
    assert.equal(identityRow.public_key, identityPublicKey);

    /* ------------------------------------------------------------ 2. enrol a Recovery Key */
    const enrolment = await recoveryService.beginRecoveryEnrolment({
        password: PASSWORD,
        token: auth.getToken(),
        userId,
    });
    const recoveryKeyText = enrolment.keyText;
    addSecrets(recoveryKeyText, recoveryKeyText.replaceAll('-', ''));
    const enrolPut = await recoveryService.submitRecoveryKeyEnrolment(enrolment, {
        token: auth.getToken(),
    });
    assert.equal(enrolPut.success, true, `recovery enrolment: ${JSON.stringify(enrolPut)}`);
    recoveryService.disposeRecoveryEnrolment(enrolment);
    assert.equal(dbQuery('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', userId).n, 1);

    /* ------------------------------------------------------------ 3. enable Secret Key */
    const beforeEnable = snapshot(userId);
    assert.equal(beforeEnable.user.secret_key_enabled, 0);
    assert.equal(beforeEnable.identity.public_key, identityPublicKey);

    const oldToken = auth.getToken();
    let shownEnableKey = null;
    const purgesBeforeEnable = purges.length;
    const enabled = await svc.enableSecretKey({
        password: PASSWORD,
        token: oldToken,
        userId,
        confirmSecretKey: async ({ keyText }) => {
            shownEnableKey = keyText;
            return keyText;
        },
    });
    assert.equal(purges.length, purgesBeforeEnable + 1, 'enable purges the cached unlock key once');
    assert.deepEqual(purges.at(-1), { origin: base, userId });
    assert.equal(shownEnableKey, enabled.secretKeyText, 'service returns the confirmed key text');
    const skText = enabled.secretKeyText;
    const skBytes = realSk.parseSecretKey(skText);
    assert.equal(skBytes.length, 16);
    addKeyBytes('sk', skBytes);

    const enabledRaw = { ...enabled };
    delete enabledRaw.secretKeyText;
    assert.deepEqual(Object.keys(enabledRaw).sort(), SK_SUCCESS_KEYS);
    assertNoSkState(enabledRaw, 'enable response');

    const afterEnable = snapshot(userId);
    assert.equal(afterEnable.user.secret_key_enabled, 1);
    assert.notEqual(afterEnable.user.kdf_salt, beforeEnable.user.kdf_salt);
    assert.equal(afterEnable.user.token_version, beforeEnable.user.token_version + 1);
    assert.equal(afterEnable.identity.public_key, identityPublicKey);
    assert.equal(afterEnable.identity.public_key, afterEnable.recovery.public_key);
    assert.deepEqual(afterEnable.recovery, beforeEnable.recovery, 'enable must not rewrite the Recovery Key record');
    assert.equal(afterEnable.events.at(-1).kind, 'secret_key_enabled');
    assert.ok(!afterEnable.events.slice(0, -1).some((e) => e.kind === 'secret_key_enabled'));

    assert.equal((await srv.call('GET', '/api/me', { token: oldToken })).status, 401, 'old token revoked');
    assert.equal((await srv.call('GET', '/api/me', { token: enabled.token })).status, 200, 'fresh token works');
    auth.setToken(enabled.token);

    /* ------------------------------------------------------------ 4. zero-slot login fails generically; Secret Key login works */
    await auth.logout();
    await tick();
    assert.equal(auth.getToken(), null);

    const zeroSlotErr = await rejectionOf(auth.login(USERNAME, PASSWORD));
    assert.equal(zeroSlotErr.message, GENERIC_LOGIN_FAILURE);
    assert.equal(auth.getToken(), null);

    const skLogin = await auth.login(USERNAME, PASSWORD, { secretKeyBytes: skBytes });
    assert.equal(skLogin.id, userId);
    assertNoSkState(skLogin, 'login with Secret Key');
    await auth.initializeIdentity(PASSWORD, null, { secretKeyBytes: skBytes });
    assert.equal(identityService.getCurrentIdentity()?.publicKey, identityPublicKey);

    /* ------------------------------------------------------------ 5. rotate */
    const beforeRotate = snapshot(userId);
    const rotateToken = auth.getToken();
    let shownRotateKey = null;
    const purgesBeforeRotate = purges.length;
    const rotated = await svc.rotateSecretKey({
        password: PASSWORD,
        token: rotateToken,
        userId,
        currentSecretKeyBytes: skBytes,
        confirmSecretKey: async ({ keyText }) => {
            shownRotateKey = keyText;
            return keyText;
        },
    });
    assert.equal(purges.length, purgesBeforeRotate + 1, 'rotate purges the cached unlock key once');
    assert.deepEqual(purges.at(-1), { origin: base, userId });
    assert.equal(shownRotateKey, rotated.secretKeyText);
    const rotatedSkText = rotated.secretKeyText;
    const newSkBytes = realSk.parseSecretKey(rotatedSkText);
    assert.notDeepEqual(Buffer.from(newSkBytes), Buffer.from(skBytes), 'rotate generates a different Secret Key');
    addSecrets(rotatedSkText);
    addKeyBytes('newSk', newSkBytes);

    const rotatedRaw = { ...rotated };
    delete rotatedRaw.secretKeyText;
    assert.deepEqual(Object.keys(rotatedRaw).sort(), SK_SUCCESS_KEYS);
    assertNoSkState(rotatedRaw, 'rotate response');

    const afterRotate = snapshot(userId);
    assert.equal(afterRotate.user.secret_key_enabled, 1);
    assert.notEqual(afterRotate.user.kdf_salt, beforeRotate.user.kdf_salt);
    assert.equal(afterRotate.user.token_version, beforeRotate.user.token_version + 1);
    assert.equal(afterRotate.identity.public_key, identityPublicKey);
    assert.deepEqual(afterRotate.recovery, beforeRotate.recovery, 'rotate must not rewrite the Recovery Key record');
    assert.equal(afterRotate.events.at(-1).kind, 'secret_key_rotated');
    assert.equal((await srv.call('GET', '/api/me', { token: rotateToken })).status, 401, 'pre-rotate token revoked');
    assert.equal((await srv.call('GET', '/api/me', { token: rotated.token })).status, 200);
    auth.setToken(rotated.token);

    // Old Secret Key no longer works; the new one does and opens the identity.
    await auth.logout();
    await tick();
    const oldSkErr = await rejectionOf(auth.login(USERNAME, PASSWORD, { secretKeyBytes: skBytes }));
    assert.equal(oldSkErr.message, GENERIC_LOGIN_FAILURE);
    const rotatedLogin = await auth.login(USERNAME, PASSWORD, { secretKeyBytes: newSkBytes });
    assert.equal(rotatedLogin.id, userId);
    assertNoSkState(rotatedLogin, 'login with rotated Secret Key');
    await auth.initializeIdentity(PASSWORD, null, { secretKeyBytes: newSkBytes });
    assert.equal(identityService.getCurrentIdentity()?.publicKey, identityPublicKey);

    /* ------------------------------------------------------------ 6. forced new Secret Key recovery */
    await auth.logout();
    await tick();
    assert.equal(identityService.getCurrentIdentity(), null, 'logout locked the in-memory identity');

    const start = await recoveryService.beginRecoveryLogin({
        username: USERNAME,
        recoveryKeyText,
    });
    assert.equal(start.status, 'ticket');
    assert.equal(start.userId, userId);
    assert.equal(start.identityPublicKey, identityPublicKey);
    assertNoSkState(start, 'recovery start');
    const ticket = start;

    const beforeRecovery = snapshot(userId);
    assert.equal(beforeRecovery.attempts.length, 1);
    assert.equal(beforeRecovery.attempts[0].ticket_used_at_ms, null);

    // First attempt uses the zero slot (no Secret Key supplied). It must be
    // refused with 409 secret_key_required without consuming the ticket or
    // changing any account byte.
    const zeroPending = await recoveryService.prepareRecoveryLogin({
        recoveryKeyText,
        ticket,
        newPassword: NEW_PASSWORD,
    });
    assert.equal(zeroPending.newSecretKey, undefined);
    assert.equal(zeroPending.secretKeyText, undefined);
    const newRecoveryKeyText = zeroPending.keyText;
    addSecrets(newRecoveryKeyText, newRecoveryKeyText.replaceAll('-', ''));
    const zeroPendingSalt = zeroPending.newSalt;
    const zeroPendingAuthKey = zeroPending.newAuthKey;
    const zeroPendingRecoveryAuthKey = zeroPending.newRecoveryKey.recovery_auth_key;

    const refused = await rejectionOf(recoveryService.submitRecoveryLogin(zeroPending));
    assert.equal(refused.code, 'secret_key_required');
    assert.equal(refused.status, 409);
    assert.equal(refused.message, 'This account has a Secret Key. Create a new one to finish recovering.');
    assert.deepEqual(snapshot(userId), beforeRecovery, '409 must leave every account and ticket row byte-identical');

    // Retry with a new Secret Key and the SAME new Recovery Key/salt prepared
    // for the failed attempt (reuseRecoveryKey); the identity re-wraps under
    // the new Secret Key while the Recovery Key record stays valid.
    const recoverySkBytes = realSk.generateSecretKey();
    const recoverySkText = realSk.formatSecretKey(recoverySkBytes);
    addKeyBytes('recoverySk', recoverySkBytes);
    let shownRecoveryKey = null;
    const forced = await recoveryService.prepareRecoveryLogin({
        recoveryKeyText,
        ticket,
        newPassword: NEW_PASSWORD,
        secretKeyBytes: recoverySkBytes,
        reuseRecoveryKey: zeroPending,
        confirmSecretKey: async ({ keyText }) => {
            shownRecoveryKey = keyText;
            return keyText;
        },
    });
    assert.equal(forced.newSecretKey, true);
    assert.equal(forced.secretKeyConfirmed, true);
    assert.equal(shownRecoveryKey, recoverySkText);
    assert.equal(forced.secretKeyText, recoverySkText);
    assert.equal(forced.keyText, newRecoveryKeyText, 'new Recovery Key reused from the failed attempt');
    assert.equal(forced.newSalt, zeroPendingSalt, 'KDF salt reused from the failed attempt');
    assert.equal(forced.newRecoveryKey.recovery_auth_key, zeroPendingRecoveryAuthKey);
    assert.notEqual(forced.newAuthKey, zeroPendingAuthKey, 'new auth key is derived with the new Secret Key');

    const completed = await recoveryService.submitRecoveryLogin(forced);
    assert.equal(completed.id, userId);
    assert.equal(completed.username, USERNAME);
    assert.ok(typeof completed.token === 'string' && completed.token.length > 20);
    assert.deepEqual(Object.keys(completed).sort(), RECOVERY_SUCCESS_KEYS);
    assertNoSkState(completed, 'recovery complete response');

    const afterRecovery = snapshot(userId);
    assert.equal(afterRecovery.user.secret_key_enabled, 1, 'flag stays on after forced-new-key recovery');
    assert.equal(afterRecovery.user.kdf_salt, forced.newSalt);
    assert.notEqual(afterRecovery.user.kdf_salt, beforeRecovery.user.kdf_salt);
    assert.equal(afterRecovery.user.token_version, beforeRecovery.user.token_version + 1);
    assert.equal(afterRecovery.attempts.length, 0, 'success consumes the ticket');
    assert.equal(afterRecovery.identity.public_key, identityPublicKey);
    assert.equal(afterRecovery.recovery.public_key, identityPublicKey);
    assert.notEqual(afterRecovery.identity.encrypted_private_key, beforeRecovery.identity.encrypted_private_key);
    assert.notEqual(afterRecovery.recovery.recovery_auth_hash, beforeRecovery.recovery.recovery_auth_hash);
    assert.notEqual(afterRecovery.recovery.ciphertext, beforeRecovery.recovery.ciphertext);
    assert.deepEqual(
        afterRecovery.events.map((e) => e.kind).slice(-2),
        ['recovered', 'secret_key_recovery_reset']
    );
    assert.equal(afterRecovery.events.filter((e) => e.kind === 'secret_key_recovery_reset').length, 1);
    recoveryService.disposeRecoveryLogin(forced);
    recoveryService.disposeRecoveryLogin(zeroPending);
    assert.equal((await srv.call('GET', '/api/me', { token: rotated.token })).status, 401, 'pre-recovery session revoked');
    assert.equal((await srv.call('GET', '/api/me', { token: completed.token })).status, 200);

    // Old credentials and the old Recovery Key are dead; the new ones work.
    const oldPasswordErr = await rejectionOf(auth.login(USERNAME, PASSWORD, { secretKeyBytes: newSkBytes }));
    assert.equal(oldPasswordErr.message, GENERIC_LOGIN_FAILURE);
    const zeroAfterRecoveryErr = await rejectionOf(auth.login(USERNAME, NEW_PASSWORD));
    assert.equal(zeroAfterRecoveryErr.message, GENERIC_LOGIN_FAILURE);

    const oldRecoveryKeyErr = await rejectionOf(recoveryService.beginRecoveryLogin({
        username: USERNAME,
        recoveryKeyText,
    }));
    assert.equal(oldRecoveryKeyErr.status, 401);
    assert.equal(oldRecoveryKeyErr.code, 'recovery_failed');

    const recoveryLogin = await auth.login(USERNAME, NEW_PASSWORD, { secretKeyBytes: recoverySkBytes });
    assert.equal(recoveryLogin.id, userId);
    assertNoSkState(recoveryLogin, 'login after forced recovery');
    const restoredAfterRecovery = await identityService.restoreIdentity(NEW_PASSWORD, auth.getToken(), recoverySkBytes);
    assert.equal(restoredAfterRecovery.publicKey, identityPublicKey);
    assert.equal(identityService.getCurrentIdentity()?.publicKey, identityPublicKey);
    if (restoredAfterRecovery.unlockKey instanceof Uint8Array) restoredAfterRecovery.unlockKey.fill(0);

    // The reused new Recovery Key is the live one.
    const newRecoveryStart = await recoveryService.beginRecoveryLogin({
        username: USERNAME,
        recoveryKeyText: newRecoveryKeyText,
    });
    assert.equal(newRecoveryStart.status, 'ticket');
    assert.equal(newRecoveryStart.userId, userId);
    assert.equal(newRecoveryStart.identityPublicKey, identityPublicKey);

    /* ------------------------------------------------------------ 7. Recovery Key delete refused while Secret Key is on */
    const beforeRefusedDelete = snapshot(userId);
    const recoveryToken = auth.getToken();
    const refusedDelete = await rejectionOf(recoveryService.removeRecoveryKey({
        password: NEW_PASSWORD,
        token: recoveryToken,
        secretKeyBytes: recoverySkBytes,
    }));
    assert.equal(refusedDelete.status, 409);
    assert.equal(refusedDelete.code, 'recovery_key_required');
    assert.equal(refusedDelete.message, 'This account uses a Secret Key. Turn it off before removing the Recovery Key.');
    assert.deepEqual(snapshot(userId), beforeRefusedDelete, 'refused Recovery Key delete changes nothing');

    /* ------------------------------------------------------------ 8. disable -> zero slot restored */
    const beforeDisable = snapshot(userId);
    assert.equal(beforeDisable.user.secret_key_enabled, 1);
    const purgesBeforeDisable = purges.length;
    const disabled = await svc.disableSecretKey({
        password: NEW_PASSWORD,
        token: recoveryToken,
        userId,
        currentSecretKeyBytes: recoverySkBytes,
    });
    assert.equal(purges.length, purgesBeforeDisable + 1, 'disable purges the cached unlock key once');
    assert.deepEqual(purges.at(-1), { origin: base, userId });
    assert.deepEqual(Object.keys(disabled).sort(), SK_SUCCESS_KEYS);
    assertNoSkState(disabled, 'disable response');
    assert.equal((await srv.call('GET', '/api/me', { token: recoveryToken })).status, 401, 'pre-disable token revoked');
    assert.equal((await srv.call('GET', '/api/me', { token: disabled.token })).status, 200);
    auth.setToken(disabled.token);

    const afterDisable = snapshot(userId);
    assert.equal(afterDisable.user.secret_key_enabled, 0);
    assert.notEqual(afterDisable.user.kdf_salt, beforeDisable.user.kdf_salt);
    assert.equal(afterDisable.user.token_version, beforeDisable.user.token_version + 1);
    assert.equal(afterDisable.identity.public_key, identityPublicKey);
    assert.equal(afterDisable.recovery.public_key, identityPublicKey);
    assert.deepEqual(afterDisable.recovery, beforeDisable.recovery, 'disable must not rewrite the Recovery Key record');
    assert.equal(afterDisable.events.at(-1).kind, 'secret_key_disabled');

    // With the Secret Key off, the Recovery Key can be removed with the same
    // zero-slot credentials and a fresh session token.
    const removed = await recoveryService.removeRecoveryKey({
        password: NEW_PASSWORD,
        token: auth.getToken(),
    });
    assert.equal(removed.success, true);
    assert.equal(removed.enabled, false);
    assert.equal(dbQuery('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', userId).n, 0);

    /* ------------------------------------------------------------ 9. zero-slot login and identity restore */
    await auth.logout();
    await tick();
    const zeroLogin = await auth.login(USERNAME, NEW_PASSWORD);
    assert.equal(zeroLogin.id, userId);
    assertNoSkState(zeroLogin, 'zero-slot login after disable');
    const restoredZero = await identityService.restoreIdentity(NEW_PASSWORD, auth.getToken(), null);
    assert.equal(restoredZero.publicKey, identityPublicKey);
    assert.equal(identityService.getCurrentIdentity()?.publicKey, identityPublicKey);
    if (restoredZero.unlockKey instanceof Uint8Array) restoredZero.unlockKey.fill(0);

    // The retired Secret Key no longer participates in login.
    await auth.logout();
    await tick();
    const retiredErr = await rejectionOf(auth.login(USERNAME, NEW_PASSWORD, { secretKeyBytes: recoverySkBytes }));
    assert.equal(retiredErr.message, GENERIC_LOGIN_FAILURE);

    /* ------------------------------------------------------------ 10. no secret material anywhere */
    addSecrets(NEW_PASSWORD);
    const dbBytes = Buffer.concat([
        fs.readFileSync(dbPath),
        fs.existsSync(`${dbPath}-wal`) ? fs.readFileSync(`${dbPath}-wal`) : Buffer.alloc(0),
    ]);
    assertNoSecretMaterial(dbBytes, secrets, 'raw database bytes');
    assertNoSecretMaterial(srv.log(), secrets, 'server log');
    assertNoSecretMaterial(clientLogs.join('\n'), secrets, 'client console output');
    assertNoSecretMaterial(
        [...storageMap.entries()].map(([k, v]) => `${k}=${v}`).join('\n'),
        secrets,
        'localStorage'
    );

    // Token/purge hygiene: the fake Electron store saw only clear calls for this
    // account/origin, never a store call, and every purge carried the origin.
    assert.ok(purges.length >= 3, 'enable/rotate/disable each purged the unlock key');
    for (const call of purges) {
        assert.deepEqual(call, { origin: base, userId });
    }

    skBytes.fill(0);
    newSkBytes.fill(0);
    recoverySkBytes.fill(0);
});
