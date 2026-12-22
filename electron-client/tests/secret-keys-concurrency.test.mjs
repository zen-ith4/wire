// Concurrency tests for ROADMAP 13.3a: bundled Secret Key storage handlers.
//
// The store must be encrypted before the read-modify-write section: a clear or
// origin-record erase that completes while safeStorage.encryptStringAsync is
// pending must not be undone by a stale store copy saved afterwards. Re-encrypt
// writes must not recreate a record cleared while re-encryption was pending.
// A server-origin change while encryption is pending writes nothing.
//
// Drives electron-client/secret-keys.js with an in-memory store and a fake
// safeStorage whose encryption can be held open at a gate. No real userData,
// keyring or Electron runtime is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createSecretKeyHandlers,
  secretKeyRecordId,
  clearSecretKeysForOrigin,
} = require('../secret-keys.js');

const ORIGIN = 'https://server.example';
const OTHER_ORIGIN = 'https://other.example';
const APP_ORIGIN = 'wire-bundled://app';
const EVENT = {
  senderFrame: { url: APP_ORIGIN + '/index.html' },
  sender: { mainFrame: { url: APP_ORIGIN + '/index.html' } },
};
const BOB_KEY = 'WSK1-CONCURRENT-BOB-AAAA-BBBB-CCCC-DDDD';
const STORED_PREFIX = 'enc'; // 3 bytes, same length as the Linux 'v10' marker

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function ciphertextFor(text, prefix = STORED_PREFIX) {
  return Buffer.concat([Buffer.from(prefix), Buffer.from(text)]).toString('base64');
}

function errorWithName(name, message) {
  const err = new Error(message || 'mock failure');
  err.name = name;
  return err;
}

/** A gate that holds safeStorage.encryptStringAsync open until release(). */
function createEncryptGate() {
  let resolveStarted;
  let resolveRelease;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  const wait = new Promise((resolve) => { resolveRelease = resolve; });
  return {
    started,
    wait,
    signalStarted: () => resolveStarted(),
    release: () => resolveRelease(),
  };
}

function createHarness(options = {}) {
  const state = {
    trusted: true,
    available: true,
    unprotected: false,
    origin: ORIGIN,
    shouldReEncrypt: !!options.shouldReEncrypt,
    encryptPrefix: options.encryptPrefix || (() => STORED_PREFIX),
    nextEncryptGate: null,
    failEncrypt: null,
    failDecrypt: null,
    failLoad: false,
    failSave: false,
  };
  const calls = {
    load: 0,
    save: 0,
    encrypt: 0,
    decrypt: 0,
    savedStores: [],
  };
  let disk = clone(options.initialStore || {});

  const safeStorage = {
    async isAsyncEncryptionAvailable() {
      return state.available;
    },
    async encryptStringAsync(text) {
      calls.encrypt += 1;
      const gate = state.nextEncryptGate;
      if (gate) {
        state.nextEncryptGate = null;
        gate.signalStarted();
        await gate.wait;
      }
      if (state.failEncrypt) {
        throw errorWithName(state.failEncrypt, 'encrypt failed for ' + text);
      }
      const prefix = state.encryptPrefix(calls.encrypt);
      return Buffer.concat([Buffer.from(prefix), Buffer.from(text)]);
    },
    async decryptStringAsync(buffer) {
      calls.decrypt += 1;
      if (state.failDecrypt) {
        throw errorWithName(state.failDecrypt, 'decrypt failed for ' + buffer.toString('base64'));
      }
      return {
        result: Buffer.from(buffer).subarray(3).toString('utf8'),
        shouldReEncrypt: state.shouldReEncrypt,
      };
    },
  };

  const loadStore = () => {
    calls.load += 1;
    if (state.failLoad) throw errorWithName('TypeError', 'load failed');
    return clone(disk);
  };
  const saveStore = (store) => {
    calls.save += 1;
    if (state.failSave) throw errorWithName('TypeError', 'save failed');
    const next = clone(store);
    calls.savedStores.push(clone(next));
    disk = next;
  };

  const handlers = createSecretKeyHandlers({
    safeStorage,
    platform: 'linux',
    loadStore,
    saveStore,
    getStoreOrigin: () => state.origin,
    isTrustedSender: () => state.trusted,
    hasUnprotectedStorage: () => state.unprotected,
    debugLog: options.debugLog,
  });

  // Mirrors the secret-key cleanup in main.js server:erase-local-data: load
  // the current store, remove every record with the exact origin prefix, and
  // save only when a record was removed.
  const eraseOriginRecords = (origin) => {
    const store = loadStore();
    const removed = clearSecretKeysForOrigin(store, origin);
    if (removed > 0) saveStore(store);
    return removed;
  };

  return {
    state,
    calls,
    handlers,
    eraseOriginRecords,
    getDisk: () => clone(disk),
  };
}

test('secret key storage: clear during a pending store does not bring the cleared record back', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const bobId = secretKeyRecordId(ORIGIN, 'bob');
  const otherId = secretKeyRecordId(OTHER_ORIGIN, 'alice');
  const h = createHarness({
    initialStore: {
      [aliceId]: ciphertextFor('alice-key'),
      [otherId]: ciphertextFor('other-key'),
    },
  });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingStore = h.handlers.storeSecretKey(EVENT, ORIGIN, 'bob', BOB_KEY);
  await gate.started;

  // The store is suspended inside encryptStringAsync; clear alice meanwhile.
  const cleared = await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice');
  assert.equal(cleared, true, 'clear must complete while the store is pending');
  assert.equal(h.getDisk()[aliceId], undefined, 'precondition: alice is cleared before the store resumes');

  gate.release();
  assert.deepEqual(await pendingStore, { success: true });

  const disk = h.getDisk();
  assert.equal(disk[aliceId], undefined, 'pending store must not restore the cleared record');
  assert.equal(disk[bobId], ciphertextFor(BOB_KEY));
  assert.equal(disk[otherId], ciphertextFor('other-key'));
});

test('secret key storage: origin-records erase during a pending store does not resurrect erased records', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const bobId = secretKeyRecordId(ORIGIN, 'bob');
  const otherId = secretKeyRecordId(OTHER_ORIGIN, 'alice');
  const h = createHarness({
    initialStore: {
      [aliceId]: ciphertextFor('alice-key'),
      [otherId]: ciphertextFor('other-key'),
    },
  });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingStore = h.handlers.storeSecretKey(EVENT, ORIGIN, 'bob', BOB_KEY);
  await gate.started;

  // The store is suspended inside encryptStringAsync; erase ORIGIN's records.
  const removed = h.eraseOriginRecords(ORIGIN);
  assert.equal(removed, 1, 'erase removes the existing ORIGIN record while the store is pending');
  assert.equal(h.getDisk()[aliceId], undefined, 'precondition: ORIGIN records are erased before the store resumes');

  gate.release();
  assert.deepEqual(await pendingStore, { success: true });

  const disk = h.getDisk();
  assert.equal(disk[aliceId], undefined, 'pending store must not resurrect an erased origin record');
  assert.equal(disk[bobId], ciphertextFor(BOB_KEY));
  assert.equal(disk[otherId], ciphertextFor('other-key'), 'other origin records stay intact');
});

test('secret key storage: clear during a pending re-encrypt does not recreate the cleared record', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const bobId = secretKeyRecordId(ORIGIN, 'bob');
  const initialStore = {
    [aliceId]: ciphertextFor('alice-old'),
    [bobId]: ciphertextFor('bob-key'),
  };
  const h = createHarness({
    initialStore,
    shouldReEncrypt: true,
    encryptPrefix: () => 'new',
  });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingGet = h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  await gate.started;

  // Decrypt returned shouldReEncrypt; clear alice while re-encryption is pending.
  const cleared = await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice');
  assert.equal(cleared, true, 'clear must complete while re-encryption is pending');
  assert.equal(h.getDisk()[aliceId], undefined, 'precondition: alice is cleared before re-encrypt resumes');
  const savesAfterClear = h.calls.save;

  gate.release();
  assert.deepEqual(await pendingGet, { secretKey: 'alice-old' });

  assert.equal(h.calls.save, savesAfterClear, 'pending re-encrypt must not write after the record was cleared');
  const disk = h.getDisk();
  assert.equal(disk[aliceId], undefined, 're-encrypt must not recreate a cleared record');
  assert.equal(disk[bobId], ciphertextFor('bob-key'));
});

test('secret key storage: re-encrypt does not overwrite a record replaced while its write was pending', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const initialStore = { [aliceId]: ciphertextFor('alice-old') };
  const replacementKey = 'WSK1-REPLACEMENT-ALICE-AAAA-BBBB';
  const h = createHarness({
    initialStore,
    shouldReEncrypt: true,
    encryptPrefix: () => 'new',
  });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingGet = h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  await gate.started;

  // Decrypt returned shouldReEncrypt; replace alice's record while the
  // re-encryption write is pending. The replacement must survive.
  h.state.encryptPrefix = () => STORED_PREFIX;
  assert.deepEqual(await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', replacementKey), {
    success: true,
  });
  assert.equal(h.getDisk()[aliceId], ciphertextFor(replacementKey));
  const savesAfterReplacement = h.calls.save;

  gate.release();
  assert.deepEqual(await pendingGet, { secretKey: 'alice-old' });

  assert.equal(h.calls.save, savesAfterReplacement, 'stale re-encrypt must not save');
  assert.equal(
    h.getDisk()[aliceId],
    ciphertextFor(replacementKey),
    're-encrypt must not overwrite a record replaced while it was pending'
  );
});

test('secret key storage: origin change during a pending store writes nothing', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const bobId = secretKeyRecordId(ORIGIN, 'bob');
  const initialStore = {
    [aliceId]: ciphertextFor('alice-key'),
    [bobId]: ciphertextFor('bob-old'),
  };
  const debug = [];
  const h = createHarness({
    initialStore,
    debugLog: (line) => debug.push(line),
  });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingStore = h.handlers.storeSecretKey(EVENT, ORIGIN, 'bob', BOB_KEY);
  await gate.started;

  // The server origin changes while encryption is pending; the post-await
  // trust/origin re-check must refuse before any store access or write.
  h.state.origin = OTHER_ORIGIN;
  gate.release();

  assert.deepEqual(await pendingStore, { success: false, error: 'Origin mismatch' });
  assert.deepEqual(h.getDisk(), initialStore, 'origin change during a pending store must write nothing');
  assert.equal(h.calls.encrypt, 1, 'encryption really was in flight before the origin changed');
  assert.equal(h.calls.load, 0, 'late origin refusal happens before loadStore()');
  assert.equal(h.calls.save, 0, 'late origin refusal happens before saveStore()');
  assert.deepEqual(debug, ['identity-store-secret-key-false reason=origin-mismatch']);
});
