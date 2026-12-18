// tests/recovery-login-client.test.mjs
//
// Roadmap 11.3 + 11.4 client side of Recovery Key login
// (public/js/crypto/recovery-service.js: beginRecoveryLogin /
// verifyRecoverySecondFactor / prepareRecoveryLogin / submitRecoveryLogin,
// plus prepareRotationRecoveryKey / submitIdentityRotation).
//
// REAL crypto throughout (X25519 identity, HKDF, AES-GCM, PBKDF2): the
// fixture is a real recovery record wrapped under a real 32-byte key, so the
// unwrap, re-wrap under the new password and the new Recovery Key record are
// exercised for real. Only fetch is stubbed (no server, no DOM).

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
const NEW_PASSWORD = 'a-brand-new-password-1';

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
    expiresAtMs: Date.now() + 30 * 60 * 1000,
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
    auth_scheme: 3,
    token: 'recovered-session-token',
};

/* ------------------------------------------------------------ fetch stub */

const calls = [];
let startReply = () => ({ status: 200, body: ticket });
let verifyReply = () => ({ status: 200, body: ticket });
let completeReply = () => ({ status: 200, body: LOGIN_BODY });
let rotateReply = () => ({ status: 200, body: { ok: true } });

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
                : path.endsWith('/identity-key/rotate')
                    ? rotateReply()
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
    rotateReply = replies.rotate || (() => ({ status: 200, body: { ok: true } }));
}

function lastCall(pathSuffix) {
    for (let i = calls.length - 1; i >= 0; i--) {
        if (calls[i].path.endsWith(pathSuffix)) return calls[i];
    }
    return null;
}

const allBodies = () => JSON.stringify(calls.map((c) => c.body));

function karmaNewKeyForms(newKeyText, newKeyBytes, newDerived) {
    return {
        text: newKeyText,
        compact: newKeyText.replace(/-/g, ''),
        rawB64: Buffer.from(newKeyBytes).toString('base64'),
        wrapB64: Buffer.from(newDerived.wrapKeyBytes).toString('base64'),
        wrapHex: Buffer.from(newDerived.wrapKeyBytes).toString('hex'),
    };
}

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

test('client recovery login: prepare builds the new key record locally and sends NOTHING', async () => {
    reset();
    const pending = await service.prepareRecoveryLogin({
        recoveryKeyText: keyText,
        ticket,
        newPassword: NEW_PASSWORD,
    });

    // This is the whole point of 11.4: no /complete (indeed no request) until
    // the new key has been shown and confirmed.
    assert.equal(calls.length, 0, 'prepareRecoveryLogin must not call the network');

    // The pending carries a brand-new key and the exact wire payload shape.
    assert.equal(typeof pending.keyText, 'string');
    assert.notEqual(pending.keyText, keyText);
    assert.equal(pending.newPassword, NEW_PASSWORD);
    assert.equal(pending.newSalt, pending.identityWrapper.salt);
    assert.equal(pending.ticketToken, TICKET);
    assert.equal(pending.identityPublicKeyB64, publicB64);

    assert.deepEqual(Object.keys(pending.newRecoveryKey).sort(), [
        'identity_public_key', 'record', 'recovery_auth_key',
    ]);
    assert.deepEqual(Object.keys(pending.newRecoveryKey.record).sort(), [
        'ciphertext', 'iv', 'version',
    ]);
    assert.equal(pending.newRecoveryKey.identity_public_key, publicB64);
    assert.equal(pending.newRecoveryKey.record.version, 1);
    assert.equal(pending.newRecoveryKey.recovery_auth_key, pending.recoveryAuthKeyB64);

    // The new record opens with the new key under the identity public key to
    // exactly the SAME PKCS#8, and its auth key differs from the old one.
    const newKeyBytes = rk.parseRecoveryKey(pending.keyText);
    const newDerived = await rk.deriveRecoveryKeys(newKeyBytes);
    assert.equal(
        pending.newRecoveryKey.recovery_auth_key,
        Buffer.from(newDerived.recoveryAuthKeyBytes).toString('base64')
    );
    const oldDerived = await rk.deriveRecoveryKeys(keyBytes);
    assert.notEqual(
        pending.newRecoveryKey.recovery_auth_key,
        Buffer.from(oldDerived.recoveryAuthKeyBytes).toString('base64')
    );
    const opened = await rk.unwrapRecoveryKey({
        recoveryKey: newKeyBytes,
        record: pending.newRecoveryKey.record,
        userId: USER_ID,
        identityPublicKey: publicB64,
    });
    assert.deepEqual(opened.identityPrivateKeyPkcs8, pkcs8Bytes);

    // The wrapper that will travel is under the new password and decrypts to
    // exactly the original PKCS#8.
    const sent = pending.identityWrapper;
    assert.equal(sent.version, 3);
    assert.equal(sent.kdf, credentials.KDF_NAME);
    assert.equal(sent.salt, pending.newSalt);
    assert.equal(sent.kdfParams.iterations, credentials.KDF_ITERATIONS);
    const decrypted = await identity.decryptIdentityPkcs8(
        sent.encryptedPrivateKey,
        NEW_PASSWORD,
        sent.salt,
        sent.iv,
        sent.kdfParams,
        sent.version
    );
    assert.deepEqual(new Uint8Array(decrypted), pkcs8Bytes);

    // new_auth_key is exactly the scheme-2 authKey for the new password.
    const expected = await credentials.deriveCredentials(
        NEW_PASSWORD,
        pending.newSalt,
        credentials.KDF_ITERATIONS
    );
    expected.wrapKeyBytes.fill(0);
    assert.equal(pending.newAuthKey, expected.authKey);

    // Memory hygiene: pending can be disposed, and zeroing the local test
    // copies does not touch the fixture.
    oldDerived.wrapKeyBytes.fill(0);
    oldDerived.recoveryAuthKeyBytes.fill(0);
    newDerived.wrapKeyBytes.fill(0);
    newDerived.recoveryAuthKeyBytes.fill(0);
    newKeyBytes.fill(0);
    opened.identityPrivateKeyPkcs8.fill(0);
    for (const entry of opened.entries) entry.data.fill(0);
    service.disposeRecoveryLogin(pending);
    assert.equal(pending.keyText, null);
    assert.equal(pending.newRecoveryKey, null);
    assert.equal(pending.newAuthKey, null);
    assert.equal(pending.newPassword, null);
});

test('client recovery login: submit sends the exact /complete shape with new_recovery_key and no key material', async () => {
    reset();
    const pending = await service.prepareRecoveryLogin({
        recoveryKeyText: keyText,
        ticket,
        newPassword: NEW_PASSWORD,
    });
    const newKeyBytes = rk.parseRecoveryKey(pending.keyText);
    const newDerived = await rk.deriveRecoveryKeys(newKeyBytes);
    const forms = karmaNewKeyForms(pending.keyText, newKeyBytes, newDerived);

    const done = await service.submitRecoveryLogin(pending);
    assert.equal(done.token, LOGIN_BODY.token);
    assert.equal(done.id, USER_ID);

    const call = lastCall('/recovery/complete');
    assert.equal(call.method, 'POST');
    assert.deepEqual(Object.keys(call.body).sort(), [
        'identity', 'new_auth_key', 'new_kdf_iterations', 'new_kdf_salt',
        'new_recovery_key', 'ticket',
    ]);
    assert.equal(call.body.ticket, TICKET);
    assert.equal(call.body.new_kdf_iterations, credentials.KDF_ITERATIONS);
    assert.deepEqual(call.body.new_recovery_key, pending.newRecoveryKey);

    // Top-level identity public-key fields are still refused by the server;
    // the public key only appears inside new_recovery_key.
    assert.equal(call.body.identity_public_key, undefined);
    assert.equal(call.body.public_key, undefined);
    assert.equal(call.body.identity.publicKey, undefined);
    assert.equal(call.body.new_recovery_key.public_key, undefined);

    // Nothing secret travels: not the old or new key text/bytes, not the new
    // wrap key, not the new password, not the old PKCS#8.
    const sentJson = allBodies();
    for (const secret of [
        keyText, keyText.replace(/-/g, ''),
        forms.text, forms.compact, forms.rawB64, forms.wrapB64, forms.wrapHex,
        NEW_PASSWORD,
    ]) {
        assert.ok(secret && !sentJson.includes(secret), `request leaked secret: ${secret.slice(0, 12)}...`);
    }
    assert.ok(!sentJson.includes(Buffer.from(pkcs8Bytes).toString('base64')));
    assert.equal(createHash('sha256').update(forms.text).digest('hex').length, 64);

    service.disposeRecoveryLogin(pending);
    newKeyBytes.fill(0);
    newDerived.wrapKeyBytes.fill(0);
    newDerived.recoveryAuthKeyBytes.fill(0);
});

test('client recovery login: submit uses the current ticket token and a failure keeps the pending key for retry', async () => {
    reset({
        complete: () => ({
            status: 503,
            body: { error: 'Internal server error', code: 'internal_error' },
        }),
    });
    const pending = await service.prepareRecoveryLogin({
        recoveryKeyText: keyText,
        ticket,
        newPassword: NEW_PASSWORD,
    });
    const newRecoveryKeyBefore = JSON.stringify(pending.newRecoveryKey);
    const keyTextBefore = pending.keyText;
    const authKeyBefore = pending.newAuthKey;

    await assert.rejects(
        () => service.submitRecoveryLogin(pending, { ticketToken: 'N'.repeat(43) }),
        (err) => err.status === 503
    );
    assert.equal(calls.length, 1);
    assert.equal(lastCall('/recovery/complete').body.ticket, 'N'.repeat(43));

    // A failed submit must not mutate or regenerate the pending key/password.
    assert.equal(pending.keyText, keyTextBefore);
    assert.equal(pending.newAuthKey, authKeyBefore);
    assert.equal(JSON.stringify(pending.newRecoveryKey), newRecoveryKeyBefore);

    // Retry with the SAME pending: same new_recovery_key, no new key generated.
    reset();
    await service.submitRecoveryLogin(pending, { ticketToken: 'N'.repeat(43) });
    const retryCall = lastCall('/recovery/complete');
    assert.equal(retryCall.body.new_recovery_key.recovery_auth_key, pending.newRecoveryKey.recovery_auth_key);
    assert.equal(retryCall.body.new_recovery_key.record.ciphertext, pending.newRecoveryKey.record.ciphertext);
    service.disposeRecoveryLogin(pending);
});

test('client recovery login: a wrong key or tampered record refuses locally and sends nothing', async () => {
    reset();
    const wrongText = rk.formatRecoveryKeyText(rk.generateRecoveryKeyBytes());
    await assert.rejects(
        () => service.prepareRecoveryLogin({ recoveryKeyText: wrongText, ticket, newPassword: NEW_PASSWORD }),
        (err) => err.code === 'unlock_failed'
    );
    assert.equal(calls.length, 0, 'wrong key must not send anything');

    // Tampered record: same generic local failure, nothing sent.
    reset();
    const tampered = {
        ...ticket,
        record: { ...ticket.record, ciphertext: Buffer.from(crypto.getRandomValues(new Uint8Array(80))).toString('base64') },
    };
    await assert.rejects(
        () => service.prepareRecoveryLogin({ recoveryKeyText: keyText, ticket: tampered, newPassword: NEW_PASSWORD }),
        (err) => err.code === 'unlock_failed'
    );
    assert.equal(calls.length, 0);

    // Record AAD bound to a different public key: also a local refusal.
    reset();
    const otherPair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    const otherPublic = Buffer.from(await crypto.subtle.exportKey('raw', otherPair.publicKey)).toString('base64');
    const wrongAadTicket = { ...ticket, identityPublicKey: otherPublic };
    await assert.rejects(
        () => service.prepareRecoveryLogin({ recoveryKeyText: keyText, ticket: wrongAadTicket, newPassword: NEW_PASSWORD }),
        (err) => err.code === 'unlock_failed'
    );
    assert.equal(calls.length, 0);
});

test('client recovery login: short new password and malformed ticket fail locally before any request', async () => {
    reset();
    await assert.rejects(
        () => service.prepareRecoveryLogin({ recoveryKeyText: keyText, ticket, newPassword: 'short' }),
        (err) => err.code === 'password_too_short'
    );
    await assert.rejects(
        () => service.prepareRecoveryLogin({ recoveryKeyText: keyText, ticket: {}, newPassword: NEW_PASSWORD }),
        (err) => err.code === 'invalid_ticket'
    );
    assert.equal(calls.length, 0);

    // An expired ticket is the server's answer on submit; it must surface as
    // invalid_ticket with status 401 for the UI's ambiguous handling.
    let pending = await service.prepareRecoveryLogin({ recoveryKeyText: keyText, ticket, newPassword: NEW_PASSWORD });
    reset({
        complete: () => ({
            status: 401,
            body: { error: 'This recovery has expired or was already used. Start again.', code: 'invalid_ticket' },
        }),
    });
    await assert.rejects(
        () => service.submitRecoveryLogin(pending),
        (err) => err.code === 'invalid_ticket' && err.status === 401
    );
    assert.ok(pending.keyText, 'pending key retained after invalid_ticket');
    service.disposeRecoveryLogin(pending);
});

test('client recovery login: rotation helper binds the new record AAD to the NEW public key', async () => {
    reset();
    const newPair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    const newPkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', newPair.privateKey));
    const newPublicB64 = Buffer.from(await crypto.subtle.exportKey('raw', newPair.publicKey)).toString('base64');

    const pending = await service.prepareRotationRecoveryKey({
        userId: USER_ID,
        identityPrivateKeyPkcs8: newPkcs8,
        identityPublicKey: newPublicB64,
    });
    assert.equal(calls.length, 0, 'preparing the rotation record must not call the network');
    assert.deepEqual(Object.keys(pending.newRecoveryKey).sort(), [
        'identity_public_key', 'record', 'recovery_auth_key',
    ]);
    assert.equal(pending.newRecoveryKey.identity_public_key, newPublicB64);
    assert.notEqual(pending.keyText, keyText);

    const newKey = rk.parseRecoveryKey(pending.keyText);
    // Correct AAD (NEW public key) opens it to the NEW PKCS#8.
    const opened = await rk.unwrapRecoveryKey({
        recoveryKey: newKey,
        record: pending.newRecoveryKey.record,
        userId: USER_ID,
        identityPublicKey: newPublicB64,
    });
    assert.deepEqual(opened.identityPrivateKeyPkcs8, newPkcs8);

    // The OLD identity public key must NOT open the new record: AAD binds the
    // new public key, so a rotation record can never be confused with one
    // bound to the previous identity.
    await assert.rejects(
        () => rk.unwrapRecoveryKey({
            recoveryKey: newKey,
            record: pending.newRecoveryKey.record,
            userId: USER_ID,
            identityPublicKey: publicB64,
        }),
        (err) => /ERR_RECOVERY_UNWRAP|Failed to unwrap/i.test(err.code || err.message)
    );

    // Confirm/retype helpers work on the rotation pending too.
    const picked = service.pickRecoveryKeyCheckGroups(pending.keyText);
    assert.equal(picked.length, 3);
    const selections = picked.map(({ index }) => ({
        index,
        value: pending.keyText.split('-')[index],
    }));
    assert.equal(service.verifyRecoveryKeyCheckGroups(pending.keyText, selections), true);
    assert.equal(
        service.verifyRecoveryKeyCheckGroups(pending.keyText, [{ ...selections[0], value: 'XXXX' }]),
        false
    );

    // A failed local wrap (private key does not match the supplied public key)
    // refuses and sends nothing.
    reset();
    await assert.rejects(
        () => service.prepareRotationRecoveryKey({
            userId: USER_ID,
            identityPrivateKeyPkcs8: newPkcs8,
            identityPublicKey: publicB64,
        }),
        (err) => err && (err.code === 'ERR_RECOVERY_INPUT' || err.name === 'RecoveryEnrolmentError')
    );
    assert.equal(calls.length, 0);

    // Submitting the rotation attaches the prepared record as new_recovery_key.
    reset();
    const rotateIdentity = {
        encryptedPrivateKey: 'enc', salt: 'salt', iv: 'iv', kdf: credentials.KDF_NAME, kdfParams: { iterations: credentials.KDF_ITERATIONS, hash: 'SHA-256' }, version: credentials.IDENTITY_VERSION,
    };
    await service.submitIdentityRotation(pending, {
        token: 'session-token',
        currentAuthKey: 'current-auth-key',
        expectedPublicKey: publicB64,
        expectedUpdatedAt: '2026-12-17 00:00:00',
        identity: rotateIdentity,
    });
    const rotateCall = lastCall('/identity-key/rotate');
    assert.equal(rotateCall.method, 'POST');
    assert.equal(rotateCall.body.new_recovery_key.recovery_auth_key, pending.newRecoveryKey.recovery_auth_key);
    assert.deepEqual(rotateCall.body.new_recovery_key, pending.newRecoveryKey);
    assert.equal(rotateCall.body.current_auth_key, 'current-auth-key');
    assert.equal(rotateCall.body.expected_public_key, publicB64);
    assert.equal(rotateCall.body.expected_updated_at, '2026-12-17 00:00:00');
    assert.deepEqual(rotateCall.body.identity, rotateIdentity);

    // Submitting without a prepared record sends nothing.
    reset();
    await assert.rejects(
        () => service.submitIdentityRotation(null, { token: 't', currentAuthKey: 'c' }),
        (err) => err.code === 'invalid_pending'
    );
    assert.equal(calls.length, 0);

    service.disposeRotationRecoveryKey(pending);
    assert.equal(pending.keyText, null);
    assert.equal(pending.newRecoveryKey, null);
    newPkcs8.fill(0);
    newKey.fill(0);
    opened.identityPrivateKeyPkcs8.fill(0);
    for (const entry of opened.entries) entry.data.fill(0);
});
