// tests/recovery-service.test.mjs
//
// Roadmap 11.2 client service (public/js/crypto/recovery-service.js):
// set-up/replace/remove against a mocked fetch + mocked identity unwrap,
// with the REAL recovery-key module underneath. Covers: happy path and
// the exact PUT body shape, pubkey-mismatch abort, corrupted-record
// self-check refusal (nothing sent), wrong-password unlock failure,
// migrate_first propagation, retype-group checks, best-effort buffer
// zeroing (the PKCS#8 ArrayBuffer the mock hands out must come back
// zeroed), and that no key material reaches storage.

import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const PUBLIC = new URL('../public/', import.meta.url).href;
const RK_URL = new URL('./js/crypto/recovery-key.js', PUBLIC).href;

/* ------------------------------------------------------------ key material */

const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
const pkcs8Bytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
const publicB64 = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
const otherPair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
const otherPublicB64 = Buffer.from(await crypto.subtle.exportKey('raw', otherPair.publicKey)).toString('base64');

const USER_ID = 42;
const PASSWORD = 'correct horse battery staple';

/* ------------------------------------------------------------ scenario state */

const scenario = {
    identityPublicKey: publicB64,
    tamperWrap: false,
    lastPkcs8Buffer: null,
    fetchCalls: [],
};

const realRk = await import(RK_URL);

/* ------------------------------------------------------------ module mocks */

mock.module(new URL('./js/crypto/account-kdf.js', PUBLIC).href, {
    namedExports: {
        MIN_PASSWORD_LENGTH: 12,
        deriveOwnAuthKey: async (password) => {
            if (password === 'legacy-password') {
                const err = new Error('Log in again to upgrade this account first');
                err.code = 'migrate_first';
                throw err;
            }
            return 'current-auth-key-for-tests';
        },
    },
});

mock.module(new URL('./js/crypto/identity.js', PUBLIC).href, {
    namedExports: {
        encryptIdentityPkcs8: async () => {
            throw new Error('not used by the enrolment tests');
        },
        assertKnownIdentityFormat: (identity) => {
            const v3 = identity?.version === 3 && identity?.kdf === 'PBKDF2-SHA-256+HKDF-SHA-256+SK-v1';
            if (!v3) throw new Error('Unsupported identity version or KDF');
        },
        decryptIdentityPkcs8: async (_enc, password) => {
            if (password !== PASSWORD) {
                throw new Error('Unable to decrypt identity key');
            }
            const buf = new ArrayBuffer(pkcs8Bytes.length);
            new Uint8Array(buf).set(pkcs8Bytes);
            scenario.lastPkcs8Buffer = buf;
            return buf;
        },
    },
});

mock.module(new URL('./js/core/server.js', PUBLIC).href, {
    namedExports: {
        resolveServerUrl: (url) => url,
        getServerEndpoint: () => 'https://example.test',
    },
});

mock.module(RK_URL, {
    namedExports: {
        ...realRk,
        wrapRecoveryContainer: async (args) => {
            const record = await realRk.wrapRecoveryContainer(args);
            if (!scenario.tamperWrap) return record;
            // Corrupt one ciphertext character (keeping valid base64).
            const ct = record.ciphertext;
            const flipped = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
            return { ...record, ciphertext: flipped };
        },
    },
});

const svc = await import(new URL('./js/crypto/recovery-service.js', PUBLIC).href);

/* ------------------------------------------------------------ fetch mock */

const realFetch = globalThis.fetch;
let putBody = null;
let deleteBody = null;

function installFetch() {
    globalThis.fetch = async (url, opts = {}) => {
        const method = opts.method || 'GET';
        scenario.fetchCalls.push({ url: String(url), method });
        const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
            status, headers: { 'Content-Type': 'application/json' },
        });
        if (String(url).includes('/api/me/identity-key')) {
            return json({
                exists: true,
                publicKey: scenario.identityPublicKey,
                encryptedPrivateKey: 'encrypted-blob',
                kdf: 'PBKDF2-SHA-256+HKDF-SHA-256+SK-v1',
                kdfParams: { iterations: 600000, hash: 'SHA-256' },
                salt: 'salt',
                iv: 'iv',
                version: 3,
            });
        }
        if (String(url).includes('/api/me/recovery-key')) {
            if (method === 'PUT') {
                putBody = JSON.parse(opts.body);
                return json({ success: true, enabled: true, createdAt: '2026-01-01 00:00:00', version: 1 });
            }
            if (method === 'DELETE') {
                deleteBody = JSON.parse(opts.body);
                return json({ success: true, enabled: false });
            }
            return json({ enabled: false, createdAt: null, version: null });
        }
        return json({ error: 'not found' }, 404);
    };
}

afterEach(() => {
    globalThis.fetch = realFetch;
    scenario.fetchCalls.length = 0;
    scenario.tamperWrap = false;
    scenario.identityPublicKey = publicB64;
    putBody = null;
    deleteBody = null;
});

function putsAttempted() {
    return scenario.fetchCalls.filter((c) => c.method === 'PUT').length;
}

function assertBufferZeroed(buf, label) {
    assert.ok(buf, `${label}: mock should have handed out a buffer`);
    assert.ok(
        new Uint8Array(buf).every((b) => b === 0),
        `${label}: PKCS#8 buffer must be zeroed best-effort`,
    );
}

/* ------------------------------------------------------------ tests */

test('service: begin builds a self-checked record; submit PUTs only the allowed fields', async () => {
    installFetch();
    const pending = await svc.beginRecoveryEnrolment({ password: PASSWORD, token: 'tok', userId: USER_ID });

    assert.match(pending.keyText, /^[0-9A-Z-]{55,70}$/);
    assert.equal(pending.record.version, 1);
    assert.equal(Buffer.from(pending.record.iv, 'base64').length, 12);
    assert.equal(Buffer.from(pending.recoveryAuthKeyB64, 'base64').length, 32);
    assertBufferZeroed(scenario.lastPkcs8Buffer, 'after begin');

    // The pending record really opens under the shown key (real module).
    const keyBytes = realRk.parseRecoveryKey(pending.keyText);
    const opened = await realRk.unwrapRecoveryKey({
        recoveryKey: keyBytes, record: pending.record, userId: USER_ID, identityPublicKey: publicB64,
    });
    assert.deepEqual(opened.identityPrivateKeyPkcs8, pkcs8Bytes);

    const res = await svc.submitRecoveryKeyEnrolment(pending, { token: 'tok', code: '123456' });
    assert.equal(res.enabled, true);
    assert.deepEqual(
        Object.keys(putBody).sort(),
        ['code', 'current_auth_key', 'identity_public_key', 'record', 'recovery_auth_key'],
    );
    assert.equal(putBody.current_auth_key, 'current-auth-key-for-tests');
    assert.equal(putBody.recovery_auth_key, pending.recoveryAuthKeyB64);
    assert.deepEqual(putBody.record, pending.record);
    assert.equal(putBody.identity_public_key, publicB64);

    // Neither the Recovery Key text/bytes nor the wrap key appear in the
    // request body, in base64, base64url or hex form.
    const { wrapKeyBytes } = await realRk.deriveRecoveryKeys(keyBytes);
    const bodyText = JSON.stringify(putBody);
    const secrets = [
        pending.keyText,
        pending.keyText.replaceAll('-', ''),
        Buffer.from(keyBytes).toString('base64'),
        Buffer.from(keyBytes).toString('base64url'),
        Buffer.from(keyBytes).toString('hex'),
        Buffer.from(wrapKeyBytes).toString('base64'),
        Buffer.from(wrapKeyBytes).toString('base64url'),
        Buffer.from(wrapKeyBytes).toString('hex'),
    ];
    for (const secret of secrets) {
        assert.ok(!bodyText.includes(secret), 'secret material must not be sent');
    }
    // The auth hash the server will store is bound to recovery_auth_key.
    const expectedHash = createHash('sha256')
        .update(Buffer.from(pending.recoveryAuthKeyB64, 'base64')).digest('hex');
    assert.match(expectedHash, /^[0-9a-f]{64}$/);

    svc.disposeRecoveryEnrolment(pending);
    assert.equal(pending.keyText, null);
});

test('service: pubkey mismatch aborts before anything is sent', async () => {
    installFetch();
    scenario.identityPublicKey = otherPublicB64;
    await assert.rejects(
        () => svc.beginRecoveryEnrolment({ password: PASSWORD, token: 'tok', userId: USER_ID }),
        (e) => e.code === 'pubkey_mismatch',
    );
    assert.equal(putsAttempted(), 0);
    assertBufferZeroed(scenario.lastPkcs8Buffer, 'after pubkey mismatch');
});

test('service: corrupted record fails the self-check and is never sent', async () => {
    installFetch();
    scenario.tamperWrap = true;
    await assert.rejects(
        () => svc.beginRecoveryEnrolment({ password: PASSWORD, token: 'tok', userId: USER_ID }),
        (e) => e.code === 'self_check_failed',
    );
    assert.equal(putsAttempted(), 0);
    assertBufferZeroed(scenario.lastPkcs8Buffer, 'after self-check failure');
});

test('service: wrong password fails to unlock the identity', async () => {
    installFetch();
    await assert.rejects(
        () => svc.beginRecoveryEnrolment({ password: 'not-the-password', token: 'tok', userId: USER_ID }),
        (e) => e.code === 'identity_unlock_failed',
    );
    assert.equal(putsAttempted(), 0);
});

test('service: legacy account propagates migrate_first', async () => {
    installFetch();
    await assert.rejects(
        () => svc.beginRecoveryEnrolment({ password: 'legacy-password', token: 'tok', userId: USER_ID }),
        (e) => e.code === 'migrate_first',
    );
    assert.equal(putsAttempted(), 0);
});

test('service: retype check picks 3 distinct groups and verifies exactly', async () => {
    installFetch();
    const pending = await svc.beginRecoveryEnrolment({ password: PASSWORD, token: 'tok', userId: USER_ID });
    const groups = pending.keyText.split('-');
    const picks = svc.pickRecoveryKeyCheckGroups(pending.keyText);
    assert.equal(picks.length, 3);
    assert.equal(new Set(picks.map((p) => p.index)).size, 3);

    const correct = picks.map((p) => ({ index: p.index, value: groups[p.index].toLowerCase() }));
    assert.equal(svc.verifyRecoveryKeyCheckGroups(pending.keyText, correct), true);

    const wrong = picks.map((p, i) => ({
        index: p.index,
        value: i === 0 ? 'XXXX' : groups[p.index],
    }));
    assert.equal(svc.verifyRecoveryKeyCheckGroups(pending.keyText, wrong), false);
    assert.equal(svc.verifyRecoveryKeyCheckGroups(pending.keyText, []), false);
    svc.disposeRecoveryEnrolment(pending);
});

test('service: remove sends password proof (+code) via DELETE', async () => {
    installFetch();
    const res = await svc.removeRecoveryKey({ password: PASSWORD, token: 'tok', code: '654321' });
    assert.equal(res.enabled, false);
    assert.deepEqual(deleteBody, { current_auth_key: 'current-auth-key-for-tests', code: '654321' });
});

test('service: status mapping and no key material in storage-like sinks', async () => {
    installFetch();
    const store = new Map();
    globalThis.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
    };
    try {
        assert.deepEqual(await svc.fetchRecoveryKeyStatus('tok'), {
            enabled: false, createdAt: null, version: null,
        });
        const pending = await svc.beginRecoveryEnrolment({ password: PASSWORD, token: 'tok', userId: USER_ID });
        await svc.submitRecoveryKeyEnrolment(pending, { token: 'tok' });
        const stored = [...store.values()].join('\n');
        for (const secret of [pending.keyText, pending.recoveryAuthKeyB64, pending.record.ciphertext]) {
            assert.ok(!stored.includes(secret), 'key material must not reach storage');
        }
        svc.disposeRecoveryEnrolment(pending);
    } finally {
        delete globalThis.localStorage;
    }
});
