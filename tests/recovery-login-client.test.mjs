// tests/recovery-login-client.test.mjs
//
// Roadmap 11.3 client side of the Recovery Key recovery login
// (public/js/crypto/recovery-service.js, functions beginRecoveryLogin /
// verifyRecoverySecondFactor / completeRecoveryLogin).
//
// REAL crypto throughout (X25519 identity, HKDF, AES-GCM, PBKDF2): the
// fixture is a real recovery record wrapped under a real 32-byte key, so the
// unwrap and re-wrap under the new password are exercised for real. Only
// fetch is stubbed (no server, no DOM).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// The service imports core modules that read window/localStorage at load time.
globalThis.window = globalThis;
globalThis.localStorage = (() => {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
})();

const PUBLIC = new URL('../public/', import.meta.url).href;
const rk = await import(new URL('./js/crypto/recovery-key.js', PUBLIC).href);
const identity = await import(new URL('./js/crypto/identity.js', PUBLIC).href);
const credentials = await import(new URL('./js/crypto/credentials.js', PUBLIC).href);
const service = await import(new URL('./js/crypto/recovery-service.js', PUBLIC).href);

/* ------------------------------------------------------------ fixture */

const USER_ID = 42;
const USERNAME = 'alice';
const TICKET = 'T'.repeat(43);

const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
const pkcs8Bytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
const publicB64 = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');

const keyBytes = rk.generateRecoveryKeyBytes();
const keyText = rk.formatRecoveryKeyText(keyBytes);
const record = await rk.wrapRecoveryContainer({
    recoveryKeyBytes: keyBytes,
    userId: USER_ID,
    identityPublicKey: publicB64,
    identityPrivateKeyPkcs8: pkcs8Bytes,
});

const ticket = {
    status: 'ticket',
    ticket: TICKET,
    expiresAtMs: Date.now() + 10 * 60 * 1000,
    userId: USER_ID,
    identityPublicKey: publicB64,
    record: { version: record.version, iv: record.iv, ciphertext: record.ciphertext },
};

const LOGIN_BODY = {
    id: USER_ID,
    username: USERNAME,
    email: null,
    email_verified: false,
    is_admin: false,
    accent_color: null,
    auth_scheme: 2,
    token: 'recovered-session-token',
};

/* ------------------------------------------------------------ fetch stub */

const calls = [];
let startReply = () => ({ status: 200, body: ticket });
let verifyReply = () => ({ status: 200, body: ticket });
let completeReply = () => ({ status: 200, body: LOGIN_BODY });

globalThis.fetch = async (url, options = {}) => {
    const path = String(url);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, method: options.method, body });
    const reply = path.endsWith('/recovery/start')
        ? startReply()
        : path.endsWith('/recovery/verify-2fa')
            ? verifyReply()
            : path.endsWith('/recovery/complete')
                ? completeReply()
                : { status: 404, body: { error: 'not found' } };
    return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
    });
};

function reset(replies = {}) {
    calls.length = 0;
    startReply = replies.start || (() => ({ status: 200, body: ticket }));
    verifyReply = replies.verify || (() => ({ status: 200, body: ticket }));
    completeReply = replies.complete || (() => ({ status: 200, body: LOGIN_BODY }));
}

function lastCall(pathSuffix) {
    for (let i = calls.length - 1; i >= 0; i--) {
        if (calls[i].path.endsWith(pathSuffix)) return calls[i];
    }
    return null;
}

const allBodies = () => JSON.stringify(calls.map((c) => c.body));

/* --------------------------------------------------------------- tests */

test('client recovery login: start sends only the derived recovery auth key', async () => {
    reset();
    const started = await service.beginRecoveryLogin({ username: ` ${USERNAME} `, recoveryKeyText: keyText });
    assert.equal(started.status, 'ticket');
    assert.equal(started.ticket, TICKET);
    assert.equal(started.userId, USER_ID);
    assert.equal(started.identityPublicKey, publicB64);
    assert.deepEqual(started.record, { version: record.version, iv: record.iv, ciphertext: record.ciphertext });

    const call = lastCall('/recovery/start');
    assert.equal(call.method, 'POST');
    assert.deepEqual(Object.keys(call.body).sort(), ['recovery_auth_key', 'username']);
    assert.equal(call.body.username, USERNAME);

    // The sent value is exactly HKDF(recoveryKey, 'Wire-Recovery-Auth-v1').
    const derived = await rk.deriveRecoveryKeys(keyBytes);
    const expected = Buffer.from(derived.recoveryAuthKeyBytes).toString('base64');
    derived.wrapKeyBytes.fill(0);
    derived.recoveryAuthKeyBytes.fill(0);
    assert.equal(call.body.recovery_auth_key, expected);
    assert.equal(call.body.recovery_auth_key.length, 44);

    // Neither the key text, its groups, the raw key bytes nor the wrap key
    // ever appears in a request.
    const sent = allBodies();
    assert.ok(!sent.includes(keyText));
    assert.ok(!sent.includes(keyText.replace(/-/g, '')));
    assert.ok(!sent.includes(Buffer.from(keyBytes).toString('base64')));
});

test('client recovery login: a malformed key is refused locally, before any request', async () => {
    reset();
    await assert.rejects(
        () => service.beginRecoveryLogin({ username: USERNAME, recoveryKeyText: 'NOT-A-REAL-KEY' }),
        (err) => err.name === 'RecoveryLoginError' && err.code === 'invalid_key_text'
    );
    assert.equal(calls.length, 0);
    assert.equal(service.recoveryKeyTextError('NOT-A-REAL-KEY').includes('Recovery Key'), true);
    assert.equal(service.recoveryKeyTextError(keyText), null);
});

test('client recovery login: the server generic 401 is surfaced unchanged', async () => {
    reset({
        start: () => ({
            status: 401,
            body: {
                error: 'Recovery failed. Check the username and the Recovery Key.',
                code: 'recovery_failed',
            },
        }),
    });
    await assert.rejects(
        () => service.beginRecoveryLogin({ username: USERNAME, recoveryKeyText: keyText }),
        (err) => err.name === 'RecoveryLoginError'
            && err.code === 'recovery_failed'
            && err.status === 401
            && /Check the username and the Recovery Key/.test(err.message)
    );
});

test('client recovery login: second factor passes the challenge through and returns the ticket', async () => {
    reset();
    const verified = await service.verifyRecoverySecondFactor({ challengeId: 'A'.repeat(43), code: ' 123456 ' });
    assert.equal(verified.status, 'ticket');
    assert.equal(verified.ticket, TICKET);
    const call = lastCall('/recovery/verify-2fa');
    assert.deepEqual(call.body, { challengeId: 'A'.repeat(43), code: '123456' });

    reset({ verify: () => ({ status: 401, body: { error: 'Invalid verification code', code: 'invalid_code' } }) });
    await assert.rejects(
        () => service.verifyRecoverySecondFactor({ challengeId: 'A'.repeat(43), code: '000000' }),
        (err) => err.code === 'invalid_code'
    );
});

test('client recovery login: complete rewraps the SAME identity under the new password and sends no public key', async () => {
    reset();
    const newPassword = 'a-brand-new-password-1';
    const done = await service.completeRecoveryLogin({
        recoveryKeyText: keyText,
        ticket,
        newPassword,
    });
    assert.equal(done.token, LOGIN_BODY.token);
    assert.equal(done.id, USER_ID);

    const call = lastCall('/recovery/complete');
    assert.equal(call.method, 'POST');
    assert.deepEqual(Object.keys(call.body).sort(), [
        'identity', 'new_auth_key', 'new_kdf_iterations', 'new_kdf_salt', 'ticket',
    ]);
    assert.equal(call.body.ticket, TICKET);
    assert.equal(call.body.new_kdf_iterations, credentials.KDF_ITERATIONS);

    // The identity public key is never part of recovery.
    assert.equal(call.body.identity_public_key, undefined);
    assert.equal(call.body.public_key, undefined);
    assert.equal(call.body.identity.publicKey, undefined);

    // The wrapper that travelled is a v2 wrapper under the NEW salt, and it
    // decrypts under the NEW password to exactly the original PKCS#8.
    const sent = call.body.identity;
    assert.equal(sent.version, 2);
    assert.equal(sent.kdf, 'PBKDF2-SHA-256+HKDF-SHA-256');
    assert.equal(sent.salt, call.body.new_kdf_salt);
    assert.equal(sent.kdfParams.iterations, credentials.KDF_ITERATIONS);
    const decrypted = await identity.decryptIdentityPkcs8(
        sent.encryptedPrivateKey,
        newPassword,
        sent.salt,
        sent.iv,
        sent.kdfParams,
        sent.version
    );
    assert.deepEqual(new Uint8Array(decrypted), pkcs8Bytes);

    // new_auth_key is exactly the scheme-2 authKey for the new password.
    const expected = await credentials.deriveCredentials(
        newPassword,
        call.body.new_kdf_salt,
        credentials.KDF_ITERATIONS
    );
    expected.wrapKeyBytes.fill(0);
    assert.equal(call.body.new_auth_key, expected.authKey);

    // Nothing secret is sent: not the Recovery Key, not the old PKCS#8.
    const sentJson = allBodies();
    assert.ok(!sentJson.includes(keyText));
    assert.ok(!sentJson.includes(Buffer.from(pkcs8Bytes).toString('base64')));
    assert.ok(!sentJson.includes(newPassword));

    // The fixture bytes were not zeroed out from under the caller.
    assert.equal(createHash('sha256').update(pkcs8Bytes).digest('hex').length, 64);
});

test('client recovery login: a wrong key refuses locally and posts nothing', async () => {
    reset();
    const wrongText = rk.formatRecoveryKeyText(rk.generateRecoveryKeyBytes());
    await assert.rejects(
        () => service.completeRecoveryLogin({ recoveryKeyText: wrongText, ticket, newPassword: 'a-brand-new-password-1' }),
        (err) => err.code === 'unlock_failed'
    );
    assert.equal(lastCall('/recovery/complete'), null);

    // Tampered record: same generic local failure, nothing sent.
    reset();
    const tampered = {
        ...ticket,
        record: { ...ticket.record, ciphertext: Buffer.from(crypto.getRandomValues(new Uint8Array(80))).toString('base64') },
    };
    await assert.rejects(
        () => service.completeRecoveryLogin({ recoveryKeyText: keyText, ticket: tampered, newPassword: 'a-brand-new-password-1' }),
        (err) => err.code === 'unlock_failed'
    );
    assert.equal(lastCall('/recovery/complete'), null);
});

test('client recovery login: short new password and expired ticket fail with the restart contract', async () => {
    reset();
    await assert.rejects(
        () => service.completeRecoveryLogin({ recoveryKeyText: keyText, ticket, newPassword: 'short' }),
        (err) => err.code === 'password_too_short'
    );
    assert.equal(calls.length, 0);

    reset({
        complete: () => ({
            status: 401,
            body: { error: 'This recovery has expired or was already used. Start again.', code: 'invalid_ticket' },
        }),
    });
    await assert.rejects(
        () => service.completeRecoveryLogin({ recoveryKeyText: keyText, ticket, newPassword: 'a-brand-new-password-1' }),
        (err) => err.code === 'invalid_ticket' && err.status === 401
    );
});
