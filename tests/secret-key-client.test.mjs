// tests/secret-key-client.test.mjs
//
// ROADMAP 13.2b client: unit tests for public/js/crypto/secret-key-service.js
// plus threading coverage for public/js/core/auth.js.
//
// Real crypto throughout (WebCrypto in Node 22): generateSecretKey,
// deriveCredentials, encrypt/decryptIdentityPkcs8 are the real modules, so the
// wrappers and derivations are genuinely verified. Only I/O is stubbed: fetch,
// window.electronAPI, localStorage. Runs with
//   node --experimental-test-module-mocks --env-file=tests/test.env --test tests/secret-key-client.test.mjs

import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

// Stub window/localStorage before any module load (auth.js and server.js read
// them at module evaluation time), exactly as recovery-login-client.test.mjs.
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
const SK_URL = new URL('./js/crypto/secret-key.js', PUBLIC).href;
const AUTH_URL = new URL('./js/core/auth.js', PUBLIC).href;

const USER_ID = 42;
const USERNAME = 'alice';
const PASSWORD = 'correct horse battery staple';
const KDF_ITERATIONS = 600000;
const CURRENT_SALT_B64 = 'AAECAwQFBgcICQoLDA0ODw==';

// Fixed generated Secret Key (16 bytes, non-zero) so tests can predict the new
// slot and verify the re-wrapped identity opens under it.
const FIXED_KEY_HEX = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
const FIXED_KEY = Uint8Array.from(Buffer.from(FIXED_KEY_HEX, 'hex'));

/* ------------------------------------------------------------ module mocks (all top-level) */

// realSk is needed only to spread the real secret-key.js exports into the mock.
const realSk = await import(SK_URL);

mock.module(SK_URL, {
    namedExports: {
        ...realSk,
        generateSecretKey: () => new Uint8Array(FIXED_KEY),
    },
});

mock.module(new URL('./js/core/server.js', PUBLIC).href, {
    namedExports: {
        resolveServerUrl: (url) => url,
        getServerEndpoint: () => 'https://example.test',
        setServerEndpoint: () => {},
        isNativeApp: () => false,
        isRemoteServerMode: () => false,
    },
});

let apiCalls = [];
let apiImpl = async (_url, _options) => {
    apiCalls.push({});
    const u = String(_url);
    if (u.includes('/api/me/identity-key')) return { exists: true, publicKey: 'pk' };
    if (u.includes('/api/me')) return { id: USER_ID, groups_enabled: false };
    return {};
};
let createIdentitySlot = null;

mock.module(new URL('./js/core/api.js', PUBLIC).href, {
    namedExports: { api: async (url, options) => apiImpl(url, options) },
});mock.module(new URL('./js/crypto/account-kdf.js', PUBLIC).href, {
    namedExports: {
        MIN_PASSWORD_LENGTH: 12,
        fetchPublicKdfParams: async () => ({ scheme: 3, salt: CURRENT_SALT_B64, iterations: KDF_ITERATIONS }),
        deriveOwnAuthKey: async () => 'current-auth-key-for-tests',
    },
});
mock.module(new URL('./js/core/utils.js', PUBLIC).href, { namedExports: { escapeHtml: (s) => String(s) } });
mock.module(new URL('./js/media/attachment-e2ee.js', PUBLIC).href, { namedExports: { clearAllAttachmentSecrets: async () => {} } });
mock.module(new URL('./js/media/mediaToken.js', PUBLIC).href, { namedExports: { clearMediaTokenCache: async () => {} } });
mock.module(new URL('./js/media/lazy-e2ee-media.js', PUBLIC).href, { namedExports: { purgeMediaStreams: async () => {} } });
mock.module(new URL('./js/crypto/keys/session.js', PUBLIC).href, { namedExports: { clearSessionKeys: async () => {} } });
mock.module(new URL('./js/crypto/identity-service.js', PUBLIC).href, {
    namedExports: {
        createIdentity: async (_password, _token, secretKeyBytes) => { createIdentitySlot = secretKeyBytes; return { publicKey: 'pk', unlockKey: 'uk' }; },
        restoreIdentity: async () => ({ publicKey: 'pk', unlockKey: 'uk' }),
        restoreIdentityWithUnlockKey: async () => ({ publicKey: 'pk' }),
        prepareCredentialChange: async () => ({}),
        lockIdentity: () => {},
    },
});
mock.module(new URL('./js/crypto/keys/unlock-key-store.js', PUBLIC).href, {
    namedExports: { idbStoreUnlockKey: async () => {}, idbGetUnlockKey: async () => null, idbClearUnlockKey: async () => {} },
});

/* ------------------------------------------------------------ real modules (imported after mocks) */

const rk = await import(new URL('./js/crypto/recovery-key.js', PUBLIC).href);
const identity = await import(new URL('./js/crypto/identity.js', PUBLIC).href);
const credentials = await import(new URL('./js/crypto/credentials.js', PUBLIC).href);
const recoveryService = await import(new URL('./js/crypto/recovery-service.js', PUBLIC).href);
const svc = await import(new URL('./js/crypto/secret-key-service.js', PUBLIC).href);
const { login, initializeIdentity, setToken } = await import(AUTH_URL);

/* ------------------------------------------------------------ fixture identity */

async function wrapIdentity(password, pkcs8, saltB64, iterations, slotBytes) {
    return identity.encryptIdentityPkcs8(pkcs8, password, { salt: saltB64, iterations }, slotBytes);
}

const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
const pkcs8Bytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
const publicB64 = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');

const currentWrapper = await wrapIdentity(PASSWORD, pkcs8Bytes, CURRENT_SALT_B64, KDF_ITERATIONS, null);

const CURRENT_IDENTITY = {
    exists: true,
    publicKey: publicB64,
    encryptedPrivateKey: currentWrapper.encryptedPrivateKey,
    kdf: credentials.KDF_NAME,
    kdfParams: { iterations: KDF_ITERATIONS, hash: 'SHA-256' },
    salt: CURRENT_SALT_B64,
    iv: currentWrapper.iv,
    version: credentials.IDENTITY_VERSION,
};

const LOGIN_RESPONSE = {
    success: true,
    id: USER_ID,
    username: USERNAME,
    email: null,
    email_verified: false,
    is_admin: false,
    accent_color: null,
    auth_scheme: 3,
    token: 'fresh-session-token',
};

/* ------------------------------------------------------------ fetch stub */

const realFetch = globalThis.fetch;
let calls = [];
let postBody = null;
let putBody = null;
let deleteBody = null;
let completeBody = null;

function installFetch(replies = {}) {
    calls = [];
    postBody = null; putBody = null; deleteBody = null; completeBody = null;
    const kdfReply = replies.kdfParams || { status: 200, body: { scheme: 3, salt: CURRENT_SALT_B64, iterations: KDF_ITERATIONS } };
    const identityReply = replies.identity || { status: 200, body: CURRENT_IDENTITY };
    const recoveryReply = replies.recoveryKey || { status: 200, body: { enabled: true } };
    const meReply = replies.me || { status: 200, body: { id: USER_ID } };
    const secretKeyReply = replies.secretKey || { status: 200, body: { ...LOGIN_RESPONSE } };

    globalThis.fetch = async (url, opts = {}) => {
        const path = String(url);
        const method = opts.method || 'GET';
        const body = opts.body ? JSON.parse(opts.body) : null;
        calls.push({ path, method, body, headers: opts.headers || {} });
        const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
            status, headers: { 'Content-Type': 'application/json' },
        });
        if (path.endsWith('/api/me/kdf-params')) return json(kdfReply.body, kdfReply.status);
        if (path.endsWith('/api/me/identity-key')) return json(identityReply.body, identityReply.status);
        if (path.endsWith('/api/me/recovery-key')) return json(recoveryReply.body, recoveryReply.status);
        if (path.endsWith('/api/me')) return json(meReply.body, meReply.status);
        if (path.endsWith('/api/me/secret-key')) {
            if (method === 'POST') { postBody = body; return json(secretKeyReply.body, secretKeyReply.status); }
            if (method === 'PUT') { putBody = body; return json(secretKeyReply.body, secretKeyReply.status); }
            if (method === 'DELETE') { deleteBody = body; return json(secretKeyReply.body, secretKeyReply.status); }
        }
        if (path.endsWith('/recovery/complete')) {
            completeBody = body;
            return json({ token: 'recovered-token', id: USER_ID, username: USERNAME });
        }
        return json({ error: 'not found' }, 404);
    };
}

function assertNoPost() {
    assert.equal(calls.filter((c) => c.path.endsWith('/api/me/secret-key')).length, 0, 'no secret-key request may be sent');
}

/* ------------------------------------------------------------ storage/console spies */

let storageWrites = [];
let consoleWrites = [];

function installStorageSpies() {
    storageWrites = [];
    const map = new Map();
    globalThis.localStorage = {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { storageWrites.push({ k, v }); map.set(k, String(v)); },
        removeItem: (k) => { storageWrites.push({ k: k, v: null }); map.delete(k); },
    };
    consoleWrites = [];
    const realLog = console.log;
    const realWarn = console.warn;
    const realError = console.error;
    console.log = (...args) => consoleWrites.push(args.map(String).join(' '));
    console.warn = (...args) => consoleWrites.push(args.map(String).join(' '));
    console.error = (...args) => consoleWrites.push(args.map(String).join(' '));
    return {
        restore: () => {
            const m2 = new Map();
            globalThis.localStorage = {
                getItem: (k) => (m2.has(k) ? m2.get(k) : null),
                setItem: (k, v) => m2.set(k, String(v)),
                removeItem: (k) => m2.delete(k),
            };
            console.log = realLog;
            console.warn = realWarn;
            console.error = realError;
        },
    };
}

function windowElectron(spy) {
    globalThis.window = {
        location: { hash: '', pathname: '/', search: '', origin: 'https://example.test' },
        history: { replaceState: () => {} },
        dispatchEvent: () => {},
        electronAPI: { isElectron: true, clearIdentityUnlockKey: spy },
    };
}

/* ------------------------------------------------------------ hooks */

afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.window = globalThis;
    const m = new Map();
    globalThis.localStorage = {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
        removeItem: (k) => m.delete(k),
    };
    calls = []; postBody = null; putBody = null; deleteBody = null; completeBody = null;
    apiCalls = [];
    apiImpl = async (_url, _options) => { apiCalls.push({}); return {}; };
    createIdentitySlot = null;
    storageWrites = []; consoleWrites = [];
});

/* ------------------------------------------------------------ tests */

test('secret-key service: enable with no confirmSecretKey throws and never POSTs', async () => {
    installFetch();
    await assert.rejects(
        () => svc.enableSecretKey({ password: PASSWORD, token: 'tok', userId: USER_ID }),
        (e) => e instanceof svc.SecretKeyServiceError && e.code === 'confirmation_required'
    );
    assertNoPost();
});

test('secret-key service: enable with wrong re-typed key throws confirmation_mismatch and never POSTs', async () => {
    installFetch();
    await assert.rejects(
        () => svc.enableSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            confirmSecretKey: async () => 'WRONG-KEY-TEXT',
        }),
        (e) => e instanceof svc.SecretKeyServiceError && e.code === 'confirmation_mismatch'
    );
    assertNoPost();
});

test('secret-key service: enable callback returning true is not a valid re-type (confirmation_mismatch)', async () => {
    installFetch();
    await assert.rejects(
        () => svc.enableSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            confirmSecretKey: async () => true,
        }),
        (e) => e instanceof svc.SecretKeyServiceError && e.code === 'confirmation_mismatch'
    );
    assertNoPost();
});

test('secret-key service: enable happy path - allowed body shape, no secrets, new wrapper opens under new slot, purge via electron', async () => {
    installFetch();
    const clearCalls = [];
    windowElectron(async (origin, userId) => { clearCalls.push({ origin, userId }); });
    const sk = realSk.formatSecretKey(FIXED_KEY);

    const res = await svc.enableSecretKey({
        password: PASSWORD, token: 'tok', userId: USER_ID,
        confirmSecretKey: async ({ keyText }) => keyText,
    });

    assert.equal(res.success, true);
    assert.equal(res.token, LOGIN_RESPONSE.token);
    assert.equal(res.secretKeyText, sk, 'returns keyText so 13.3 can save it');
    assert.equal(typeof res.secretKeyText, 'string');

    const postCall = calls.find((c) => c.path.endsWith('/api/me/secret-key') && c.method === 'POST');
    assert.ok(postCall, 'POST /api/me/secret-key was sent');
    assert.equal(Object.keys(postBody).sort().join(','),
        ['current_auth_key','expected_identity_public_key','identity','new_auth_key','new_kdf_iterations','new_kdf_salt'].join(','));
    assert.equal(postBody.expected_identity_public_key, publicB64);
    assert.equal(postBody.new_kdf_iterations, KDF_ITERATIONS);
    assert.equal(postBody.identity.kdfParams.iterations, KDF_ITERATIONS);
    assert.equal(postBody.identity.salt, postBody.new_kdf_salt);
    assert.equal(postBody.identity.version, credentials.IDENTITY_VERSION);

    // No raw password, Secret Key text/bytes, or wrap key anywhere in the body.
    const bodyText = JSON.stringify(postBody);
    for (const secret of [PASSWORD, sk, sk.replaceAll('-', ''),
        Buffer.from(FIXED_KEY).toString('base64'), Buffer.from(FIXED_KEY).toString('hex')]) {
        assert.ok(!bodyText.includes(secret), `body leaked secret: ${String(secret).slice(0, 12)}`);
    }
    // The wrap key (32 bytes) must not appear in base64/hex.
    const expectedWrap = await credentials.deriveCredentials(PASSWORD, postBody.new_kdf_salt, KDF_ITERATIONS, FIXED_KEY);
    expectedWrap.wrapKeyBytes.fill(0);
    for (const enc of [Buffer.from(expectedWrap.wrapKeyBytes).toString('base64'),
        Buffer.from(expectedWrap.wrapKeyBytes).toString('hex')]) {
        assert.ok(!bodyText.includes(enc), 'wrap key must not be sent');
    }

    // Old credentials derive from the zero slot.
    const expectedOld = await credentials.deriveCredentials(PASSWORD, CURRENT_SALT_B64, KDF_ITERATIONS, null);
    expectedOld.wrapKeyBytes.fill(0);
    assert.equal(postBody.current_auth_key, expectedOld.authKey);

    // The new wrapper decrypts under the NEW Secret Key slot to the exact PKCS#8.
    const decrypted = await identity.decryptIdentityPkcs8(
        postBody.identity.encryptedPrivateKey, PASSWORD,
        postBody.identity.salt, postBody.identity.iv,
        postBody.identity.kdfParams, postBody.identity.version, FIXED_KEY
    );
    assert.deepEqual(new Uint8Array(decrypted), pkcs8Bytes);

    // The old (zero-slot) credentials must NOT open the new wrapper.
    await assert.rejects(
        () => identity.decryptIdentityPkcs8(
            postBody.identity.encryptedPrivateKey, PASSWORD,
            postBody.identity.salt, postBody.identity.iv,
            postBody.identity.kdfParams, postBody.identity.version, null
        )
    );

    // Purge invoked via fake Electron.
    assert.equal(clearCalls.length, 1);
    assert.deepEqual(clearCalls[0], { origin: 'https://example.test', userId: USER_ID });
});

test('secret-key service: rotate happy path - current SK slot, new wrapper under new SK, purge', async () => {
    installFetch();
    const clearCalls = [];
    windowElectron(async (origin, userId) => { clearCalls.push({ origin, userId }); });

    const currentKey = realSk.generateSecretKey(); // real current Secret Key
    const currentWrapperSk = await wrapIdentity(PASSWORD, pkcs8Bytes, CURRENT_SALT_B64, KDF_ITERATIONS, currentKey);
    const identityWithSk = { ...CURRENT_IDENTITY, encryptedPrivateKey: currentWrapperSk.encryptedPrivateKey, iv: currentWrapperSk.iv, salt: CURRENT_SALT_B64 };
    installFetch({ identity: { status: 200, body: identityWithSk } });

    const res = await svc.rotateSecretKey({
        password: PASSWORD, token: 'tok', userId: USER_ID,
        currentSecretKeyBytes: currentKey,
        confirmSecretKey: async ({ keyText }) => keyText,
    });

    assert.equal(res.success, true);
    assert.equal(res.secretKeyText, realSk.formatSecretKey(FIXED_KEY));

    const putCall = calls.find((c) => c.path.endsWith('/api/me/secret-key') && c.method === 'PUT');
    assert.ok(putCall, 'PUT /api/me/secret-key was sent');
    // Old auth key derives from the current Secret Key slot.
    const expectedOld = await credentials.deriveCredentials(PASSWORD, CURRENT_SALT_B64, KDF_ITERATIONS, currentKey);
    expectedOld.wrapKeyBytes.fill(0);
    assert.equal(putBody.current_auth_key, expectedOld.authKey);
    // New auth key derives from the new (fixed) Secret Key slot.
    const expectedNew = await credentials.deriveCredentials(PASSWORD, putBody.new_kdf_salt, KDF_ITERATIONS, FIXED_KEY);
    expectedNew.wrapKeyBytes.fill(0);
    assert.equal(putBody.new_auth_key, expectedNew.authKey);
    assert.notEqual(putBody.new_auth_key, putBody.current_auth_key);

    // New wrapper opens under the new Secret Key slot to the exact PKCS#8.
    const decrypted = await identity.decryptIdentityPkcs8(
        putBody.identity.encryptedPrivateKey, PASSWORD,
        putBody.identity.salt, putBody.identity.iv,
        putBody.identity.kdfParams, putBody.identity.version, FIXED_KEY
    );
    assert.deepEqual(new Uint8Array(decrypted), pkcs8Bytes);

    // Old Secret Key no longer opens the new wrapper.
    await assert.rejects(
        () => identity.decryptIdentityPkcs8(
            putBody.identity.encryptedPrivateKey, PASSWORD,
            putBody.identity.salt, putBody.identity.iv,
            putBody.identity.kdfParams, putBody.identity.version, currentKey
        )
    );
    assert.equal(clearCalls.length, 1);
    assert.deepEqual(clearCalls[0], { origin: 'https://example.test', userId: USER_ID });
    currentKey.fill(0);
});

test('secret-key service: rotate wrong current Secret Key -> local failure, no POST', async () => {
    installFetch();
    const currentKey = realSk.generateSecretKey();
    const currentWrapperSk = await wrapIdentity(PASSWORD, pkcs8Bytes, CURRENT_SALT_B64, KDF_ITERATIONS, currentKey);
    const identityWithSk = { ...CURRENT_IDENTITY, encryptedPrivateKey: currentWrapperSk.encryptedPrivateKey, iv: currentWrapperSk.iv, salt: CURRENT_SALT_B64 };
    installFetch({ identity: { status: 200, body: identityWithSk } });

    const wrongKey = Uint8Array.from(Buffer.from('0123456789abcdef0123456789abcdef', 'hex'));
    await assert.rejects(
        () => svc.rotateSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            currentSecretKeyBytes: wrongKey,
            confirmSecretKey: async ({ keyText }) => keyText,
        }),
        (e) => e.code === 'identity_unlock_failed'
    );
    assertNoPost();
    wrongKey.fill(0);
    currentKey.fill(0);
});

test('secret-key service: disable happy path - old SK slot to zero slot, DELETE with body, purge', async () => {
    installFetch();
    const clearCalls = [];
    windowElectron(async (origin, userId) => { clearCalls.push({ origin, userId }); });

    const currentKey = realSk.generateSecretKey();
    const currentWrapperSk = await wrapIdentity(PASSWORD, pkcs8Bytes, CURRENT_SALT_B64, KDF_ITERATIONS, currentKey);
    const identityWithSk = { ...CURRENT_IDENTITY, encryptedPrivateKey: currentWrapperSk.encryptedPrivateKey, iv: currentWrapperSk.iv, salt: CURRENT_SALT_B64 };
    installFetch({ identity: { status: 200, body: identityWithSk } });

    const res = await svc.disableSecretKey({
        password: PASSWORD, token: 'tok', userId: USER_ID,
        currentSecretKeyBytes: currentKey,
    });

    assert.equal(res.success, true);
    assert.equal(res.secretKeyText, undefined, 'disable returns no secretKeyText');

    const delCall = calls.find((c) => c.path.endsWith('/api/me/secret-key') && c.method === 'DELETE');
    assert.ok(delCall, 'DELETE /api/me/secret-key was sent with a body');
    assert.equal(deleteBody.current_auth_key, (await credentials.deriveCredentials(PASSWORD, CURRENT_SALT_B64, KDF_ITERATIONS, currentKey)).authKey);
    // New (zero-slot) auth key differs and derives from zero slot.
    const expectedZero = await credentials.deriveCredentials(PASSWORD, deleteBody.new_kdf_salt, KDF_ITERATIONS, null);
    expectedZero.wrapKeyBytes.fill(0);
    assert.equal(deleteBody.new_auth_key, expectedZero.authKey);
    assert.notEqual(deleteBody.new_auth_key, deleteBody.current_auth_key);

    // New wrapper opens under the zero slot to the exact PKCS#8.
    const decrypted = await identity.decryptIdentityPkcs8(
        deleteBody.identity.encryptedPrivateKey, PASSWORD,
        deleteBody.identity.salt, deleteBody.identity.iv,
        deleteBody.identity.kdfParams, deleteBody.identity.version, null
    );
    assert.deepEqual(new Uint8Array(decrypted), pkcs8Bytes);

    assert.equal(clearCalls.length, 1);
    assert.deepEqual(clearCalls[0], { origin: 'https://example.test', userId: USER_ID });
    currentKey.fill(0);
});

test('secret-key service: disable wrong current Secret Key -> local failure, no POST', async () => {
    installFetch();
    const currentKey = realSk.generateSecretKey();
    const currentWrapperSk = await wrapIdentity(PASSWORD, pkcs8Bytes, CURRENT_SALT_B64, KDF_ITERATIONS, currentKey);
    const identityWithSk = { ...CURRENT_IDENTITY, encryptedPrivateKey: currentWrapperSk.encryptedPrivateKey, iv: currentWrapperSk.iv, salt: CURRENT_SALT_B64 };
    installFetch({ identity: { status: 200, body: identityWithSk } });

    const wrongKey = Uint8Array.from(Buffer.from('0123456789abcdef0123456789abcdef', 'hex'));
    await assert.rejects(
        () => svc.disableSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            currentSecretKeyBytes: wrongKey,
        }),
        (e) => e.code === 'identity_unlock_failed'
    );
    assertNoPost();
    wrongKey.fill(0);
    currentKey.fill(0);
});

test('secret-key service: disable accepts currentSecretKeyText and rejects invalid text', async () => {
    installFetch();
    const currentKey = realSk.generateSecretKey();
    const currentKeyText = realSk.formatSecretKey(currentKey);
    const currentWrapperSk = await wrapIdentity(PASSWORD, pkcs8Bytes, CURRENT_SALT_B64, KDF_ITERATIONS, currentKey);
    const identityWithSk = { ...CURRENT_IDENTITY, encryptedPrivateKey: currentWrapperSk.encryptedPrivateKey, iv: currentWrapperSk.iv, salt: CURRENT_SALT_B64 };
    installFetch({ identity: { status: 200, body: identityWithSk } });

    // Valid text path.
    await svc.disableSecretKey({
        password: PASSWORD, token: 'tok', userId: USER_ID,
        currentSecretKeyText: currentKeyText.replaceAll('-', ' - '),
    });
    assert.ok(deleteBody, 'DELETE sent when key given as text');
    currentKey.fill(0);

    // Invalid text is rejected locally (parseSecretKey throws -> invalid_input).
    installFetch({ identity: { status: 200, body: identityWithSk } });
    await assert.rejects(
        () => svc.disableSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            currentSecretKeyText: 'NOT-A-VALID-KEY',
        }),
        (e) => e.code === 'invalid_input'
    );
    assertNoPost();
});

test('secret-key service: rotate/disable reject the zero sentinel and malformed current keys locally', async () => {
    installFetch();
    const zeroKey = new Uint8Array(16);

    await assert.rejects(
        () => svc.rotateSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            currentSecretKeyBytes: zeroKey,
            confirmSecretKey: async ({ keyText }) => keyText,
        }),
        (e) => e instanceof svc.SecretKeyServiceError && e.code === 'invalid_input'
    );
    assertNoPost();

    await assert.rejects(
        () => svc.disableSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            currentSecretKeyBytes: zeroKey,
        }),
        (e) => e instanceof svc.SecretKeyServiceError && e.code === 'invalid_input'
    );
    assertNoPost();

    // Malformed current-key text maps to the same public error on rotate.
    await assert.rejects(
        () => svc.rotateSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            currentSecretKeyText: 'NOT-A-VALID-KEY',
            confirmSecretKey: async ({ keyText }) => keyText,
        }),
        (e) => e instanceof svc.SecretKeyServiceError && e.code === 'invalid_input'
    );
    assertNoPost();

    // Missing current key is invalid_input too.
    await assert.rejects(
        () => svc.disableSecretKey({ password: PASSWORD, token: 'tok', userId: USER_ID }),
        (e) => e instanceof svc.SecretKeyServiceError && e.code === 'invalid_input'
    );
    assertNoPost();
});

test('secret-key service: a committed change succeeds when the unlock-key purge fails, and falls back to the fresh token for the user id', async () => {
    const { restore } = installStorageSpies();
    try {
        const clearCalls = [];
        windowElectron(async (origin, userId) => {
            clearCalls.push({ origin, userId });
            throw new Error('purge failed');
        });
        // Response without id: the service must resolve it via GET /api/me
        // using the NEW token (the old one is already revoked).
        installFetch({
            secretKey: { status: 200, body: { success: true, token: 'fresh-session-token' } },
        });

        const res = await svc.enableSecretKey({
            password: PASSWORD, token: 'old-token',
            confirmSecretKey: async ({ keyText }) => keyText,
        });
        assert.equal(res.success, true, 'purge failure must not turn a commit into a failure');
        assert.equal(clearCalls.length, 1);
        assert.deepEqual(clearCalls[0], { origin: 'https://example.test', userId: USER_ID });

        const meCall = calls.find((c) => c.path.endsWith('/api/me'));
        assert.ok(meCall, 'falls back to GET /api/me for the id');
        assert.equal(meCall.headers.Authorization, 'Bearer fresh-session-token');
        assert.ok(
            calls.filter((c) => c.path.endsWith('/api/me/secret-key')).every(
                (c) => c.headers.Authorization === 'Bearer old-token'
            ),
            'the change itself still uses the caller token'
        );
    } finally {
        restore();
    }

    // The standalone purge helper is best effort as well.
    const { restore: restore2 } = installStorageSpies();
    try {
        windowElectron(async () => { throw new Error('purge failed'); });
        await svc.clearLocalUnlockKeyAfterSecretKeyChange(USER_ID);
    } finally {
        restore2();
    }
});

test('secret-key service: no Secret Key material in storage or console', async () => {
    const { restore } = installStorageSpies();
    installFetch();
    windowElectron(() => {});

    try {
        await svc.enableSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            confirmSecretKey: async ({ keyText }) => keyText,
        });
    } finally {
        restore();
    }

    const allStorage = storageWrites.map((s) => s.v).join('\n');
    const allConsole = consoleWrites.join('\n');
    const sk = realSk.formatSecretKey(FIXED_KEY);
    for (const secret of [PASSWORD, sk, sk.replaceAll('-', ''),
        Buffer.from(FIXED_KEY).toString('base64'), Buffer.from(FIXED_KEY).toString('hex')]) {
        assert.ok(!allStorage.includes(secret), 'secret must not reach storage');
        assert.ok(!allConsole.includes(secret), 'secret must not be logged');
    }
});

test('secret-key service: enable with code includes code, without omits it', async () => {
    installFetch();
    await svc.enableSecretKey({
        password: PASSWORD, token: 'tok', userId: USER_ID, code: '123456',
        confirmSecretKey: async ({ keyText }) => keyText,
    });
    assert.equal(postBody.code, '123456');

    installFetch();
    await svc.enableSecretKey({
        password: PASSWORD, token: 'tok', userId: USER_ID,
        confirmSecretKey: async ({ keyText }) => keyText,
    });
    assert.equal(postBody.code, undefined);
});

test('secret-key service: enable requires a Recovery Key; without one -> recovery_key_required, no POST', async () => {
    installFetch({ recoveryKey: { status: 200, body: { enabled: false } } });
    await assert.rejects(
        () => svc.enableSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            confirmSecretKey: async ({ keyText }) => keyText,
        }),
        (e) => e.code === 'recovery_key_required'
    );
    assertNoPost();
});

test('secret-key service: enable requires an identity; without one -> no_identity, no POST', async () => {
    installFetch({ identity: { status: 200, body: { exists: false } } });
    await assert.rejects(
        () => svc.enableSecretKey({
            password: PASSWORD, token: 'tok', userId: USER_ID,
            confirmSecretKey: async ({ keyText }) => keyText,
        }),
        (e) => e.code === 'no_identity'
    );
    assertNoPost();
});

/* ------------------------------------------------------------ auth.js threading */

test('auth.js: login threads secretKeyBytes into deriveCredentials; omitted => zero slot', async () => {
    apiImpl = async (url, options) => {
        apiCalls.push({ url: String(url), body: options && options.body ? JSON.parse(options.body) : null });
        if (String(url).includes('/api/auth/login')) return LOGIN_RESPONSE;
        if (String(url).includes('/api/me')) return { groups_enabled: false };
        return {};
    };

    const sk = realSk.generateSecretKey(); // a real 16-byte non-zero key

    await login(USERNAME, PASSWORD, { secretKeyBytes: sk });
    const withSlot = apiCalls.find((c) => c.url.includes('/api/auth/login'));
    assert.ok(withSlot, 'login request made');
    const expectedWith = await credentials.deriveCredentials(PASSWORD, CURRENT_SALT_B64, KDF_ITERATIONS, sk);
    expectedWith.wrapKeyBytes.fill(0);
    assert.equal(withSlot.body.auth_key, expectedWith.authKey);

    apiCalls.length = 0;
    await login(USERNAME, PASSWORD); // omitted => zero slot
    const withoutSlot = apiCalls.find((c) => c.url.includes('/api/auth/login'));
    assert.ok(withoutSlot);
    const expectedZero = await credentials.deriveCredentials(PASSWORD, CURRENT_SALT_B64, KDF_ITERATIONS, null);
    expectedZero.wrapKeyBytes.fill(0);
    assert.equal(withoutSlot.body.auth_key, expectedZero.authKey);
    assert.notEqual(withSlot.body.auth_key, withoutSlot.body.auth_key, 'slot changes the auth key');

    sk.fill(0);
});

test('auth.js: initializeIdentity passes secretKeyBytes through to createIdentity', async () => {
    apiImpl = async (_url, _options) => {
        apiCalls.push({});
        if (String(_url).includes('/api/me/identity-key')) return { exists: false };
        return {};
    };
    setToken('existing-token');
    createIdentitySlot = null;
    const sk = realSk.generateSecretKey();
    await initializeIdentity(PASSWORD, null, { secretKeyBytes: sk });
    assert.ok(createIdentitySlot instanceof Uint8Array && createIdentitySlot.length === 16, 'initializeIdentity passed secretKeyBytes to createIdentity');
    sk.fill(0);

    // Omitted slot: createIdentity receives null.
    createIdentitySlot = null;
    await initializeIdentity(PASSWORD);
    assert.equal(createIdentitySlot, null, 'omitted secretKeyBytes => null slot');
});

/* ------------------------------------------------------------ recovery forced-flow */

test('recovery: zero-slot initial prepare submits without new_secret_key', async () => {
    const recoveryKeyBytes = rk.generateRecoveryKeyBytes();
    const recoveryKeyText = rk.formatRecoveryKeyText(recoveryKeyBytes);
    const record = await rk.wrapRecoveryContainer({
        recoveryKeyBytes, userId: USER_ID, identityPublicKey: publicB64, identityPrivateKeyPkcs8: pkcs8Bytes,
    });
    const ticket = {
        ticket: 'T'.repeat(43), userId: USER_ID, identityPublicKey: publicB64,
        record: { version: record.version, iv: record.iv, ciphertext: record.ciphertext },
    };

    installFetch({ complete: { status: 200, body: { token: 'rec-token', id: USER_ID, username: USERNAME } } });
    const pending = await recoveryService.prepareRecoveryLogin({ recoveryKeyText, ticket, newPassword: 'a-brand-new-password-1' });
    assert.equal(pending.newSecretKey, undefined, 'initial pending has no newSecretKey flag');
    assert.equal(pending.secretKeyConfirmed, undefined);
    assert.ok(pending.keyText, 'initial pending carries recovery key text');

    await recoveryService.submitRecoveryLogin(pending);
    const call = calls.find((c) => c.path.endsWith('/recovery/complete'));
    assert.ok(call, '/complete was sent');
    assert.equal(completeBody.new_secret_key, undefined, 'zero-slot submit omits new_secret_key entirely');
    assert.equal(completeBody.new_recovery_key.recovery_auth_key, pending.newRecoveryKey.recovery_auth_key);

    recoveryKeyBytes.fill(0);
    recoveryService.disposeRecoveryLogin(pending);
});

test('recovery: forced new Secret Key retry reuses the same Recovery Key and requires confirmation', async () => {
    const recoveryKeyBytes = rk.generateRecoveryKeyBytes();
    const recoveryKeyText = rk.formatRecoveryKeyText(recoveryKeyBytes);
    const record = await rk.wrapRecoveryContainer({
        recoveryKeyBytes, userId: USER_ID, identityPublicKey: publicB64, identityPrivateKeyPkcs8: pkcs8Bytes,
    });
    const ticket = {
        ticket: 'T'.repeat(43), userId: USER_ID, identityPublicKey: publicB64,
        record: { version: record.version, iv: record.iv, ciphertext: record.ciphertext },
    };

    const newPassword = 'a-brand-new-password-1';
    const newSk = Uint8Array.from(Buffer.from('fedcba9876543210fedcba9876543210', 'hex'));

    // 1. Initial zero-slot attempt (no new_secret_key).
    installFetch({ complete: { status: 200, body: { token: 'rec-token', id: USER_ID, username: USERNAME } } });
    const initial = await recoveryService.prepareRecoveryLogin({ recoveryKeyText, ticket, newPassword });
    const initialRecoveryKey = JSON.stringify(initial.newRecoveryKey);
    const initialKeyText = initial.keyText;

    // 2. Simulate 409 secret_key_required by preparing a retry with the new
    //    Secret Key, reusing the initial pending's Recovery Key.
    installFetch({ complete: { status: 200, body: { token: 'rec-token', id: USER_ID, username: USERNAME } } });
    const skText = realSk.formatSecretKey(newSk);
    let confirmCalls = 0;
    const retry = await recoveryService.prepareRecoveryLogin({
        recoveryKeyText, ticket, newPassword,
        secretKeyBytes: newSk,
        reuseRecoveryKey: initial,
        confirmSecretKey: async ({ keyText }) => {
            confirmCalls++;
            assert.equal(keyText, skText, 'confirmation callback receives the new Secret Key text');
            return keyText;
        },
    });

    assert.equal(retry.newSecretKey, true);
    assert.equal(retry.secretKeyConfirmed, true);
    assert.equal(retry.secretKeyText, skText);
    assert.equal(retry.keyText, initialKeyText, 'reused pending carries the same recovery key text');
    assert.equal(JSON.stringify(retry.newRecoveryKey), initialRecoveryKey, 'retry sends the SAME new_recovery_key');
    assert.equal(confirmCalls, 1, 'confirmation invoked exactly once before send');

    // The retry wrapper opens under the new Secret Key slot to the original PKCS#8.
    const decrypted = await identity.decryptIdentityPkcs8(
        retry.identityWrapper.encryptedPrivateKey, newPassword,
        retry.identityWrapper.salt, retry.identityWrapper.iv,
        retry.identityWrapper.kdfParams, retry.identityWrapper.version, newSk
    );
    assert.deepEqual(new Uint8Array(decrypted), pkcs8Bytes);

    // 3. submitRecoveryLogin sends new_secret_key: true.
    await recoveryService.submitRecoveryLogin(retry);
    const call = calls.find((c) => c.path.endsWith('/recovery/complete'));
    assert.ok(call);
    assert.equal(completeBody.new_secret_key, true, 'forced retry sends new_secret_key: true');

    // 4. Wrong re-type confirmation throws before anything is sent.
    installFetch({ complete: { status: 200, body: { token: 'rec-token', id: USER_ID, username: USERNAME } } });
    await assert.rejects(
        () => recoveryService.prepareRecoveryLogin({
            recoveryKeyText, ticket, newPassword,
            secretKeyBytes: newSk,
            reuseRecoveryKey: initial,
            confirmSecretKey: async () => 'WRONG-KEY-TEXT',
        }),
        (e) => e.code === 'confirmation_mismatch'
    );
    assert.equal(calls.filter((c) => c.path.endsWith('/recovery/complete')).length, 0, 'no /complete sent during the failed confirmation attempt');

    // 5. Initial pending untouched by the reuse.
    assert.equal(initial.keyText, initialKeyText);
    assert.equal(JSON.stringify(initial.newRecoveryKey), initialRecoveryKey);
    assert.equal(initial.newSecretKey, undefined);

    recoveryKeyBytes.fill(0);
    newSk.fill(0);
    recoveryService.disposeRecoveryLogin(initial);
    recoveryService.disposeRecoveryLogin(retry);
});

test('recovery: missing confirmSecretKey in forced flow throws confirmation_required and sends nothing', async () => {
    const recoveryKeyBytes = rk.generateRecoveryKeyBytes();
    const recoveryKeyText = rk.formatRecoveryKeyText(recoveryKeyBytes);
    const record = await rk.wrapRecoveryContainer({
        recoveryKeyBytes, userId: USER_ID, identityPublicKey: publicB64, identityPrivateKeyPkcs8: pkcs8Bytes,
    });
    const ticket = {
        ticket: 'T'.repeat(43), userId: USER_ID, identityPublicKey: publicB64,
        record: { version: record.version, iv: record.iv, ciphertext: record.ciphertext },
    };

    const newSk = Uint8Array.from(Buffer.from('fedcba9876543210fedcba9876543210', 'hex'));
    await assert.rejects(
        () => recoveryService.prepareRecoveryLogin({
            recoveryKeyText, ticket, newPassword: 'a-brand-new-password-1',
            secretKeyBytes: newSk,
        }),
        (e) => e.code === 'confirmation_required'
    );
    assert.equal(calls.filter((c) => c.path.endsWith('/recovery/complete')).length, 0, 'no request sent');
    newSk.fill(0);
    recoveryKeyBytes.fill(0);
});

test('recovery: malformed reuse pending fails invalid_pending and does not mutate the old pending', async () => {
    const recoveryKeyBytes = rk.generateRecoveryKeyBytes();
    const recoveryKeyText = rk.formatRecoveryKeyText(recoveryKeyBytes);
    const record = await rk.wrapRecoveryContainer({
        recoveryKeyBytes, userId: USER_ID, identityPublicKey: publicB64, identityPrivateKeyPkcs8: pkcs8Bytes,
    });
    const ticket = {
        ticket: 'T'.repeat(43), userId: USER_ID, identityPublicKey: publicB64,
        record: { version: record.version, iv: record.iv, ciphertext: record.ciphertext },
    };
    const newSk = Uint8Array.from(Buffer.from('fedcba9876543210fedcba9876543210', 'hex'));

    const initial = await recoveryService.prepareRecoveryLogin({ recoveryKeyText, ticket, newPassword: 'a-brand-new-password-1' });
    const before = JSON.stringify(initial.newRecoveryKey);

    await assert.rejects(
        () => recoveryService.prepareRecoveryLogin({
            recoveryKeyText, ticket, newPassword: 'a-brand-new-password-1',
            secretKeyBytes: newSk,
            reuseRecoveryKey: { keyText: 'x' }, // malformed
            confirmSecretKey: async ({ keyText }) => keyText,
        }),
        (e) => e.code === 'invalid_pending'
    );
    assert.equal(JSON.stringify(initial.newRecoveryKey), before, 'old pending not mutated');

    newSk.fill(0);
    recoveryKeyBytes.fill(0);
    recoveryService.disposeRecoveryLogin(initial);
});

test('recovery: reuse pending with a malformed record, wrong account or wrong identity fails invalid_pending locally', async () => {
    const recoveryKeyBytes = rk.generateRecoveryKeyBytes();
    const recoveryKeyText = rk.formatRecoveryKeyText(recoveryKeyBytes);
    const record = await rk.wrapRecoveryContainer({
        recoveryKeyBytes, userId: USER_ID, identityPublicKey: publicB64, identityPrivateKeyPkcs8: pkcs8Bytes,
    });
    const ticket = {
        ticket: 'T'.repeat(43), userId: USER_ID, identityPublicKey: publicB64,
        record: { version: record.version, iv: record.iv, ciphertext: record.ciphertext },
    };
    const newSk = Uint8Array.from(Buffer.from('fedcba9876543210fedcba9876543210', 'hex'));
    const initial = await recoveryService.prepareRecoveryLogin({ recoveryKeyText, ticket, newPassword: 'a-brand-new-password-1' });
    const baseline = JSON.stringify(initial);

    const malformed = [
        { ...initial, newRecoveryKey: { ...initial.newRecoveryKey, record: null } },
        { ...initial, newRecoveryKey: { ...initial.newRecoveryKey, record: { ...initial.newRecoveryKey.record, version: 2 } } },
        { ...initial, newRecoveryKey: { ...initial.newRecoveryKey, recovery_auth_key: '' } },
        { ...initial, newRecoveryKey: { ...initial.newRecoveryKey, identity_public_key: 'other-identity' } },
        { ...initial, userId: USER_ID + 1 },
        { ...initial, identityPublicKeyB64: 'other-identity' },
    ];
    installFetch({ complete: { status: 200, body: { token: 'rec-token', id: USER_ID, username: USERNAME } } });
    for (const invalid of malformed) {
        await assert.rejects(
            () => recoveryService.prepareRecoveryLogin({
                recoveryKeyText, ticket, newPassword: 'a-brand-new-password-1',
                secretKeyBytes: newSk, reuseRecoveryKey: invalid,
                confirmSecretKey: async ({ keyText }) => keyText,
            }),
            (e) => e.code === 'invalid_pending',
            'malformed/cross-account reuse must fail locally as invalid_pending'
        );
    }
    assert.equal(calls.filter((c) => c.path.endsWith('/recovery/complete')).length, 0, 'nothing sent');
    assert.equal(JSON.stringify(initial), baseline, 'old pending is never mutated');

    newSk.fill(0);
    recoveryKeyBytes.fill(0);
    recoveryService.disposeRecoveryLogin(initial);
});

test('recovery: a forced pending without confirmation already recorded refuses to submit', async () => {
    const recoveryKeyBytes = rk.generateRecoveryKeyBytes();
    const recoveryKeyText = rk.formatRecoveryKeyText(recoveryKeyBytes);
    const record = await rk.wrapRecoveryContainer({
        recoveryKeyBytes, userId: USER_ID, identityPublicKey: publicB64, identityPrivateKeyPkcs8: pkcs8Bytes,
    });
    const ticket = {
        ticket: 'T'.repeat(43), userId: USER_ID, identityPublicKey: publicB64,
        record: { version: record.version, iv: record.iv, ciphertext: record.ciphertext },
    };
    const newSk = Uint8Array.from(Buffer.from('fedcba9876543210fedcba9876543210', 'hex'));
    installFetch({ complete: { status: 200, body: { token: 'rec-token', id: USER_ID, username: USERNAME } } });
    const pending = await recoveryService.prepareRecoveryLogin({
        recoveryKeyText, ticket, newPassword: 'a-brand-new-password-1',
        secretKeyBytes: newSk,
        confirmSecretKey: async ({ keyText }) => keyText,
    });
    assert.equal(pending.newSecretKey, true);

    pending.secretKeyConfirmed = false;
    await assert.rejects(
        () => recoveryService.submitRecoveryLogin(pending),
        (e) => e.code === 'confirmation_required'
    );
    assert.equal(calls.filter((c) => c.path.endsWith('/recovery/complete')).length, 0, 'nothing sent');

    newSk.fill(0);
    recoveryKeyBytes.fill(0);
    recoveryService.disposeRecoveryLogin(pending);
});
