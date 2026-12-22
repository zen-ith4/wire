// Roadmap 13.2a: stale Electron "remember me" unlock key from scheme 2.
//
// Drives the real identity-unlock-keys handlers with an in-memory safeStorage
// store and the real browser scheme-3 identity module. A scheme-2 wrap key
// cached by an older desktop build still decrypts from safeStorage (it is an
// opaque string to the handler), fails to decrypt the account's scheme-3
// identity wrapper, is cleared through the clear handler, and after a fresh
// scheme-3 sign-in the new key caches and unwraps the identity again. Nothing
// throws out of the handlers; the stale record never blocks signing in.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { pbkdf2Sync, hkdfSync } from 'node:crypto';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { createUnlockKeyHandlers, unlockKeyRecordId } = require('../identity-unlock-keys.js');

const identity = await import(pathToFileURL(path.join(ROOT, 'public/js/crypto/identity.js')).href);

const ORIGIN = 'https://wire.test';
const USER_ID = 17;
const PASSWORD = 'correct horse battery staple';
const SALT_B64 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex').toString('base64');
const ITERATIONS = 600000;

// Protected v11-like fake: encrypting embeds a marker so records look like
// safeStorage ciphertext, never plaintext, and round-trip opaquely.
function makeSafeStorage() {
    return {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (plain) => Buffer.from(
            `v11|${Buffer.from(String(plain), 'utf8').toString('base64')}`,
            'utf8'
        ),
        decryptStringAsync: async (buf) => {
            const text = Buffer.from(buf).toString('utf8');
            assert.ok(text.startsWith('v11|'), 'records are stored encrypted');
            return {
                result: Buffer.from(text.slice(4), 'base64').toString('utf8'),
                shouldReEncrypt: false,
            };
        },
    };
}

// Scheme-2 cached unlock key: PBKDF2-SHA-256 then HKDF under the old
// Wire-Identity-Wrap-v1 label (pre-13.2 public/js/crypto/credentials.js).
function legacyScheme2UnlockKey() {
    const master = pbkdf2Sync(
        Buffer.from(PASSWORD, 'utf8'), Buffer.from(SALT_B64, 'base64'), ITERATIONS, 32, 'sha256'
    );
    return Buffer.from(
        hkdfSync('sha256', master, Buffer.alloc(32), Buffer.from('Wire-Identity-Wrap-v1'), 32)
    ).toString('base64');
}

function makeHandlers() {
    const store = {};
    return {
        store,
        handlers: createUnlockKeyHandlers({
            safeStorage: makeSafeStorage(),
            platform: 'linux',
            loadStore: () => JSON.parse(JSON.stringify(store)),
            saveStore: (next) => {
                for (const key of Object.keys(store)) delete store[key];
                Object.assign(store, JSON.parse(JSON.stringify(next)));
            },
            getStoreOrigin: () => ORIGIN,
            isTrustedSender: () => true,
            hasUnprotectedStorage: () => false,
        }),
    };
}

test('Electron handler: stale scheme-2 safeStorage key fails v3 unwrap, clears, then scheme-3 key works', async () => {
    // The server identity is a scheme-3 wrapper (zero slot) created when the
    // account was upgraded; its public key never changes.
    const keyPair = await identity.generateIdentityKeyPair();
    const wrapper = await identity.encryptIdentityPrivateKey(keyPair.privateKey, PASSWORD, {
        salt: SALT_B64,
        iterations: ITERATIONS,
    });
    assert.equal(wrapper.version, 3);

    const { handlers, store } = makeHandlers();
    const staleKey = legacyScheme2UnlockKey();

    const stored = await handlers.storeUnlockKey({}, ORIGIN, USER_ID, staleKey);
    assert.equal(stored.success, true);
    assert.ok(store[unlockKeyRecordId(ORIGIN, USER_ID)], 'record is scoped to origin::userId');
    assert.notEqual(
        store[unlockKeyRecordId(ORIGIN, USER_ID)],
        Buffer.from(staleKey).toString('base64'),
        'the unlock key is encrypted at rest'
    );

    const cached = await handlers.getUnlockKey({}, ORIGIN, USER_ID);
    assert.deepEqual(cached, { unlockKey: staleKey }, 'handler returns the cached key without crashing');

    await assert.rejects(
        () => identity.decryptIdentityPrivateKeyWithDerivedKey(
            wrapper.encryptedPrivateKey,
            cached.unlockKey,
            wrapper.iv
        ),
        /Unable to decrypt identity key|Invalid/,
        'a scheme-2 wrap key cannot unlock the scheme-3 identity wrapper'
    );

    // The web UI's clearPersistedUnlockKey path: clear the failed stale record.
    assert.equal(await handlers.clearUnlockKey({}, ORIGIN, USER_ID), true);
    assert.deepEqual(store, {});
    assert.equal(await handlers.getUnlockKey({}, ORIGIN, USER_ID), null);

    // The user signs in again with the password: the client derives and stores
    // the scheme-3 unlock key, and automatic unlock succeeds.
    const freshKey = await identity.deriveIdentityUnlockKey(
        PASSWORD,
        SALT_B64,
        { iterations: ITERATIONS, hash: 'SHA-256' }
    );
    assert.notEqual(freshKey, staleKey);

    assert.equal((await handlers.storeUnlockKey({}, ORIGIN, USER_ID, freshKey)).success, true);
    const afterLogin = await handlers.getUnlockKey({}, ORIGIN, USER_ID);
    assert.deepEqual(afterLogin, { unlockKey: freshKey });
    const privateKey = await identity.decryptIdentityPrivateKeyWithDerivedKey(
        wrapper.encryptedPrivateKey,
        afterLogin.unlockKey,
        wrapper.iv
    );
    assert.equal(privateKey.type, 'private');
});
