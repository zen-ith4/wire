// Concurrency tests for the Electron identity unlock-key store (ROADMAP 13.3e).
//
// storeUnlockKey must encrypt before loading the store: a clear, logout or
// origin-record erase that completes while safeStorage.encryptStringAsync is
// pending must not be undone by a stale store copy saved afterwards, and a
// sender/origin that is no longer trusted after the await must write nothing.
// getUnlockKey's shouldReEncrypt write must happen only while the stored
// ciphertext still equals what was read, so it cannot recreate a cleared
// record or overwrite a replacement written while re-encryption was pending.
//
// Drives electron-client/identity-unlock-keys.js with an in-memory store and a
// fake safeStorage whose encryption can be held open at a gate. No real
// userData, keyring or Electron runtime is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createUnlockKeyHandlers,
  unlockKeyRecordId,
  clearUnlockKeysForOrigin,
} = require('../identity-unlock-keys.js');

const ORIGIN = 'https://server.example';
const OTHER_ORIGIN = 'https://other.example';
const ALICE = 'alice';
const BOB = 'bob';
const EVENT = {
  senderFrame: { url: 'wire-bundled://app/index.html' },
  sender: { mainFrame: { url: 'wire-bundled://app/index.html' } },
};
const STORED_PREFIX = 'enc'; // 3 bytes, matching the fake decrypt's slice

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function ciphertextFor(text, prefix = STORED_PREFIX) {
  return Buffer.concat([Buffer.from(prefix), Buffer.from(text)]).toString('base64');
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
  };
  const calls = {
    load: 0,
    save: 0,
    encrypt: 0,
    decrypt: 0,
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
        const err = new Error('mock encrypt failure');
        err.name = state.failEncrypt;
        throw err;
      }
      const prefix = state.encryptPrefix(calls.encrypt);
      return Buffer.concat([Buffer.from(prefix), Buffer.from(String(text))]);
    },
    async decryptStringAsync(buffer) {
      calls.decrypt += 1;
      if (state.failDecrypt) {
        const err = new Error('mock decrypt failure');
        err.name = state.failDecrypt;
        throw err;
      }
      return {
        result: Buffer.from(buffer).subarray(3).toString('utf8'),
        shouldReEncrypt: state.shouldReEncrypt,
      };
    },
  };

  const loadStore = () => {
    calls.load += 1;
    return clone(disk);
  };
  const saveStore = (store) => {
    calls.save += 1;
    disk = clone(store);
  };

  const handlers = createUnlockKeyHandlers({
    safeStorage,
    platform: 'linux',
    loadStore,
    saveStore,
    getStoreOrigin: () => state.origin,
    isTrustedSender: () => state.trusted,
    hasUnprotectedStorage: () => state.unprotected,
  });

  // Mirrors the unlock-key cleanup in main.js server:erase-local-data: load
  // the current store, remove every record with the exact origin prefix, and
  // save only when a record was removed.
  const eraseOriginRecords = (origin) => {
    const store = loadStore();
    const removed = clearUnlockKeysForOrigin(store, origin);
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

test('unlock key storage: clear during a pending store does not bring the cleared record back', async () => {
  const aliceId = unlockKeyRecordId(ORIGIN, ALICE);
  const bobId = unlockKeyRecordId(ORIGIN, BOB);
  const otherId = unlockKeyRecordId(OTHER_ORIGIN, ALICE);
  const h = createHarness({
    initialStore: {
      [aliceId]: ciphertextFor('alice-key'),
      [otherId]: ciphertextFor('other-key'),
    },
  });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingStore = h.handlers.storeUnlockKey(EVENT, ORIGIN, BOB, 'bob-key');
  await gate.started;

  // The store is suspended inside encryptStringAsync; clear alice meanwhile.
  const cleared = await h.handlers.clearUnlockKey(EVENT, ORIGIN, ALICE);
  assert.equal(cleared, true, 'clear must complete while the store is pending');
  assert.equal(h.getDisk()[aliceId], undefined, 'precondition: alice is cleared before the store resumes');

  gate.release();
  assert.deepEqual(await pendingStore, { success: true });

  const disk = h.getDisk();
  assert.equal(disk[aliceId], undefined, 'pending store must not restore the cleared record');
  assert.equal(disk[bobId], ciphertextFor('bob-key'));
  assert.equal(disk[otherId], ciphertextFor('other-key'));
});

test('unlock key storage: origin-record erase during a pending store does not resurrect erased records', async () => {
  const aliceId = unlockKeyRecordId(ORIGIN, ALICE);
  const bobId = unlockKeyRecordId(ORIGIN, BOB);
  const otherId = unlockKeyRecordId(OTHER_ORIGIN, ALICE);
  const h = createHarness({
    initialStore: {
      [aliceId]: ciphertextFor('alice-key'),
      [otherId]: ciphertextFor('other-key'),
    },
  });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingStore = h.handlers.storeUnlockKey(EVENT, ORIGIN, BOB, 'bob-key');
  await gate.started;

  // The store is suspended inside encryptStringAsync; erase ORIGIN's records.
  const removed = h.eraseOriginRecords(ORIGIN);
  assert.equal(removed, 1, 'erase removes the existing ORIGIN record while the store is pending');
  assert.equal(h.getDisk()[aliceId], undefined, 'precondition: ORIGIN records are erased before the store resumes');

  gate.release();
  assert.deepEqual(await pendingStore, { success: true });

  const disk = h.getDisk();
  assert.equal(disk[aliceId], undefined, 'pending store must not resurrect an erased origin record');
  assert.equal(disk[bobId], ciphertextFor('bob-key'));
  assert.equal(disk[otherId], ciphertextFor('other-key'), 'other origin records stay intact');
});

test('unlock key storage: clear during a pending re-encrypt does not recreate the cleared record', async () => {
  const aliceId = unlockKeyRecordId(ORIGIN, ALICE);
  const bobId = unlockKeyRecordId(ORIGIN, BOB);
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
  const pendingGet = h.handlers.getUnlockKey(EVENT, ORIGIN, ALICE);
  await gate.started;

  // Decrypt returned shouldReEncrypt; clear alice while re-encryption is pending.
  const cleared = await h.handlers.clearUnlockKey(EVENT, ORIGIN, ALICE);
  assert.equal(cleared, true, 'clear must complete while re-encryption is pending');
  assert.equal(h.getDisk()[aliceId], undefined, 'precondition: alice is cleared before re-encrypt resumes');
  const savesAfterClear = h.calls.save;

  gate.release();
  assert.deepEqual(await pendingGet, { unlockKey: 'alice-old' });

  assert.equal(h.calls.save, savesAfterClear, 'pending re-encrypt must not write after the record was cleared');
  const disk = h.getDisk();
  assert.equal(disk[aliceId], undefined, 're-encrypt must not recreate a cleared record');
  assert.equal(disk[bobId], ciphertextFor('bob-key'));
});

test('unlock key storage: re-encrypt does not overwrite a record replaced while its write was pending', async () => {
  const aliceId = unlockKeyRecordId(ORIGIN, ALICE);
  const initialStore = { [aliceId]: ciphertextFor('alice-old') };
  const h = createHarness({
    initialStore,
    shouldReEncrypt: true,
    encryptPrefix: () => 'new',
  });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingGet = h.handlers.getUnlockKey(EVENT, ORIGIN, ALICE);
  await gate.started;

  // Decrypt returned shouldReEncrypt; replace alice's record while the
  // re-encryption write is pending. The replacement must survive.
  h.state.encryptPrefix = () => 'rep';
  assert.deepEqual(await h.handlers.storeUnlockKey(EVENT, ORIGIN, ALICE, 'alice-new'), {
    success: true,
  });
  assert.equal(h.getDisk()[aliceId], ciphertextFor('alice-new', 'rep'));
  const savesAfterReplacement = h.calls.save;

  gate.release();
  assert.deepEqual(await pendingGet, { unlockKey: 'alice-old' });

  assert.equal(h.calls.save, savesAfterReplacement, 'stale re-encrypt must not save');
  assert.equal(
    h.getDisk()[aliceId],
    ciphertextFor('alice-new', 'rep'),
    're-encrypt must not overwrite a record replaced while it was pending'
  );
});

test('unlock key storage: origin change during a pending store writes nothing', async () => {
  const aliceId = unlockKeyRecordId(ORIGIN, ALICE);
  const bobId = unlockKeyRecordId(ORIGIN, BOB);
  const initialStore = {
    [aliceId]: ciphertextFor('alice-key'),
    [bobId]: ciphertextFor('bob-old'),
  };
  const h = createHarness({ initialStore });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingStore = h.handlers.storeUnlockKey(EVENT, ORIGIN, BOB, 'bob-key');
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
});

test('unlock key storage: sender becoming untrusted during a pending store writes nothing', async () => {
  const initialStore = {
    [unlockKeyRecordId(ORIGIN, ALICE)]: ciphertextFor('alice-key'),
  };
  const h = createHarness({ initialStore });

  const gate = createEncryptGate();
  h.state.nextEncryptGate = gate;
  const pendingStore = h.handlers.storeUnlockKey(EVENT, ORIGIN, BOB, 'bob-key');
  await gate.started;

  h.state.trusted = false;
  gate.release();

  assert.deepEqual(await pendingStore, { success: false, error: 'Origin mismatch' });
  assert.deepEqual(h.getDisk(), initialStore, 'late trust refusal must write nothing');
  assert.equal(h.calls.encrypt, 1, 'encryption really was in flight before trust was lost');
  assert.equal(h.calls.load, 0, 'late trust refusal happens before loadStore()');
  assert.equal(h.calls.save, 0, 'late trust refusal happens before saveStore()');
});
