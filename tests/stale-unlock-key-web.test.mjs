// Roadmap 13.2a: stale web "remember me" unlock key from scheme 2.
//
// A browser that logged in under scheme 2 has a scheme-2 wrapKey cached in
// IndexedDB. After the upgrade that key cannot decrypt the scheme-3 identity
// wrapper. attemptAutoUnlock must ignore the failure (no crash), purge the
// stale IndexedDB record through clearPersistedUnlockKey, and let the user
// sign in again with the password; a fresh scheme-3 cached key then unlocks.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pbkdf2Sync, hkdfSync } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const js = (rel) => pathToFileURL(path.join(ROOT, 'public', 'js', rel)).href;

const ORIGIN = 'https://wire.test';
const USER = { id: 41, username: 'stale-user' };
const PASSWORD = 'correct horse battery staple';
const SALT_B64 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex').toString('base64');
const ITERATIONS = 600000;

// Browser globals auth.js reads at import / call time.
const storage = new Map();
globalThis.window = {
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {} },
};
globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear(),
};
globalThis.indexedDB = new IDBFactory();

// A scheme-2 cached unlock key: PBKDF2-SHA-256 then HKDF under the old
// Wrap-v1 label (see pre-13.2 public/js/crypto/credentials.js).
function legacyScheme2WrapKeyB64() {
    const master = pbkdf2Sync(Buffer.from(PASSWORD, 'utf8'), Buffer.from(SALT_B64, 'base64'), ITERATIONS, 32, 'sha256');
    const wrap = hkdfSync('sha256', master, Buffer.alloc(32), Buffer.from('Wire-Identity-Wrap-v1'), 32);
    return Buffer.from(wrap).toString('base64');
}

let serverIdentity = null;
globalThis.fetch = async (url) => {
    if (String(url).endsWith('/api/me/identity-key')) {
        return new Response(JSON.stringify(serverIdentity), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
    }
    throw new Error(`unexpected fetch ${url}`);
};

// Replace only what auth.js / identity-service.js pull from the app:
// navigation, network and unrelated key caches. Credentials, identity,
// identity-service, account-kdf and the IndexedDB unlock-key store are real.
mock.module(js('core/api.js'), { namedExports: { api: async () => ({}) } });
mock.module(js('core/utils.js'), { namedExports: { escapeHtml: (s) => String(s) } });
mock.module(js('core/server.js'), {
    namedExports: {
        getServerEndpoint: () => ORIGIN,
        setServerEndpoint: () => {},
        isNativeApp: () => false,
        resolveServerUrl: (url) => `${ORIGIN}${url}`,
        isRemoteServerMode: () => false,
    },
});
mock.module(js('media/attachment-e2ee.js'), {
    namedExports: { clearAllAttachmentSecrets: () => {} },
});
mock.module(js('media/mediaToken.js'), {
    namedExports: { clearMediaTokenCache: () => {} },
});
mock.module(js('media/lazy-e2ee-media.js'), {
    namedExports: { purgeMediaStreams: () => {} },
});
mock.module(js('crypto/keys/session.js'), {
    namedExports: { clearSessionKeys: () => {} },
});
mock.module(js('crypto/groups/local-wrap-key.js'), {
    namedExports: { clearLocalWrapKeyCache: () => {} },
});
mock.module(js('crypto/groups/sender-key.js'), {
    namedExports: { clearSenderKeyCache: () => {} },
});

const { attemptAutoUnlock } = await import(js('core/auth.js'));
const { idbStoreUnlockKey, idbGetUnlockKey } = await import(js('crypto/keys/unlock-key-store.js'));
const identity = await import(js('crypto/identity.js'));
const { lockIdentity } = await import(js('crypto/identity-service.js'));

test('stale scheme-2 web IndexedDB unlock key fails v3 decrypt, is purged, and scheme-3 re-login unlocks', async () => {
    // The server account has a scheme-3 identity wrapper (zero slot).
    const keyPair = await identity.generateIdentityKeyPair();
    const publicKey = await identity.exportPublicKey(keyPair);
    const wrapper = await identity.encryptIdentityPrivateKey(keyPair.privateKey, PASSWORD, {
        salt: SALT_B64,
        iterations: ITERATIONS,
    });
    serverIdentity = { exists: true, publicKey, ...wrapper };
    assert.equal(serverIdentity.version, 3);
    assert.equal(serverIdentity.kdf, 'PBKDF2-SHA-256+HKDF-SHA-256+SK-v1');

    const staleKey = legacyScheme2WrapKeyB64();
    await idbStoreUnlockKey(ORIGIN, USER.id, staleKey);
    assert.equal((await idbGetUnlockKey(ORIGIN, USER.id)).unlockKey, staleKey);

    assert.equal(
        await attemptAutoUnlock(USER, 'token-after-login'),
        false,
        'a scheme-2 unlock key must not unlock a scheme-3 identity'
    );
    assert.equal(
        await idbGetUnlockKey(ORIGIN, USER.id),
        null,
        'the failing stale IndexedDB reading is purged by clearPersistedUnlockKey'
    );

    // The user signs in again: the browser re-derives the scheme-3 unlock key
    // and caches it; the next automatic unlock succeeds.
    const freshKey = await identity.deriveIdentityUnlockKey(PASSWORD, SALT_B64, {
        iterations: ITERATIONS,
        hash: 'SHA-256',
    });
    assert.notEqual(freshKey, staleKey);
    await idbStoreUnlockKey(ORIGIN, USER.id, freshKey);

    assert.equal(await attemptAutoUnlock(USER, 'token-after-login'), true);
    lockIdentity();
});
