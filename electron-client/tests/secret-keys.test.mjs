// Unit tests for ROADMAP 13.3a: bundled Secret Key storage handlers.
//
// Drives electron-client/secret-keys.js with an in-memory store and fake
// safeStorage. No real userData, keyring or Electron runtime is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createSecretKeyHandlers,
  secretKeyRecordId,
  clearSecretKeysForOrigin,
  SECURE_STORAGE_UNAVAILABLE,
} = require('../secret-keys.js');
const { bundledSecretKeySenderIsTrusted } = require('../security-policy.js');

const ORIGIN = 'https://server.example';
const OTHER_ORIGIN = 'https://other.example';
const APP_ORIGIN = 'wire-bundled://app';
const EVENT = {
  senderFrame: { url: APP_ORIGIN + '/index.html' },
  sender: { mainFrame: { url: APP_ORIGIN + '/index.html' } },
};
const KEY = 'WSK1-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HH';
const STORED_PREFIX = 'enc'; // 3 bytes, same length as the Linux 'v10' marker

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function errorWithName(name, message) {
  const err = new Error(message || 'mock failure');
  err.name = name;
  return err;
}

/** Base64 ciphertext matching the harness's default encryptStringAsync. */
function ciphertextFor(text, prefix = STORED_PREFIX) {
  return Buffer.concat([Buffer.from(prefix), Buffer.from(text)]).toString('base64');
}

async function captureConsole(fn) {
  const lines = [];
  const original = { error: console.error, warn: console.warn, log: console.log };
  const push = (...args) => lines.push(args.map(String).join(' '));
  console.error = push;
  console.warn = push;
  console.log = push;
  try {
    const value = await fn();
    return { value, lines };
  } finally {
    console.error = original.error;
    console.warn = original.warn;
    console.log = original.log;
  }
}

function createHarness(options = {}) {
  const state = {
    trusted: options.trusted !== false,
    available: options.available !== false,
    unprotected: !!options.unprotected,
    origin: options.origin === undefined ? ORIGIN : options.origin,
    failLoad: false,
    failSave: false,
    failEncrypt: null,
    failDecrypt: null,
    shouldReEncrypt: !!options.shouldReEncrypt,
    encryptPrefix: options.encryptPrefix || (() => STORED_PREFIX),
    invalidDecryptResult: false,
  };
  const calls = {
    load: 0,
    save: 0,
    encrypt: 0,
    decrypt: 0,
    savedStores: [],
    decryptBuffers: [],
  };
  let disk = clone(options.initialStore || {});

  const safeStorage = {
    async isAsyncEncryptionAvailable() {
      return state.available;
    },
    async encryptStringAsync(text) {
      calls.encrypt += 1;
      if (state.failEncrypt) {
        // The mock error message deliberately contains the plaintext so leak
        // tests can prove only a sanitized error name ever reaches logs.
        throw errorWithName(state.failEncrypt, 'encrypt failed for ' + text);
      }
      const prefix = state.encryptPrefix(calls.encrypt);
      return Buffer.concat([Buffer.from(prefix), Buffer.from(text)]);
    },
    async decryptStringAsync(buffer) {
      calls.decrypt += 1;
      calls.decryptBuffers.push(Buffer.from(buffer));
      if (state.failDecrypt) {
        throw errorWithName(state.failDecrypt, 'decrypt failed for ' + buffer.toString('base64'));
      }
      if (state.invalidDecryptResult) {
        return { result: null, shouldReEncrypt: false };
      }
      const result = Buffer.from(buffer).subarray(3).toString('utf8');
      return { result, shouldReEncrypt: state.shouldReEncrypt };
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

  let debugLog;
  if (options.debugLog) debugLog = options.debugLog;

  const handlers = createSecretKeyHandlers({
    safeStorage,
    platform: options.platform || 'linux',
    loadStore,
    saveStore,
    getStoreOrigin: () => state.origin,
    isTrustedSender: () => {
      if (state.trusted === 'throw') throw new Error('trust check failed');
      return !!state.trusted;
    },
    hasUnprotectedStorage: () => {
      if (state.unprotected === 'throw') throw new Error('backend probe failed');
      return !!state.unprotected;
    },
    debugLog,
  });

  return {
    state,
    calls,
    handlers,
    getDisk: () => clone(disk),
    setDisk: (next) => { disk = clone(next); },
  };
}

// ---------------------------------------------------------------------------
// Required roadmap test titles
// ---------------------------------------------------------------------------

test('secret key storage: nothing is stored on an unprotected backend and the key is typed every launch', async () => {
  const debug = [];
  const h = createHarness({ unprotected: true, debugLog: (line) => debug.push(line) });

  const stored = await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
  assert.deepEqual(stored, { success: false, error: SECURE_STORAGE_UNAVAILABLE });
  assert.equal(h.calls.encrypt, 0, 'must refuse before calling safeStorage.encryptStringAsync');
  assert.equal(h.calls.save, 0, 'nothing may be written anywhere');
  assert.deepEqual(h.getDisk(), {});

  const got = await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  assert.equal(got, null);
  assert.equal(h.calls.decrypt, 0, 'must refuse before calling safeStorage.decryptStringAsync');
  assert.equal(h.calls.save, 0, 'get must not write anything either');
  assert.deepEqual(h.getDisk(), {});

  // Typing the key every launch: even if the backend becomes protected
  // later, the earlier refusal stored nothing, so there is nothing to read.
  h.state.unprotected = false;
  h.state.available = true;
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), null);
  assert.deepEqual(h.getDisk(), {});

  assert.deepEqual(debug, [
    'identity-store-secret-key-false reason=unprotected-storage',
    'identity-get-secret-key-null reason=unprotected-storage',
    'identity-get-secret-key-null reason=no-record',
  ]);
});

test('secret key storage: a protected backend stores automatically and Forget on this device clears only the local record', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const bobId = secretKeyRecordId(ORIGIN, 'bob');
  const otherOriginAliceId = secretKeyRecordId(OTHER_ORIGIN, 'alice');
  const h = createHarness({
    initialStore: {
      [bobId]: ciphertextFor('bob-key'),
      [otherOriginAliceId]: ciphertextFor('other-server-key'),
    },
  });

  // No opt-in argument or flag: a successful store is automatic on a
  // protected backend. The username is ASCII-trimmed and lowercased.
  const stored = await h.handlers.storeSecretKey(EVENT, ORIGIN, '  Alice  ', KEY);
  assert.deepEqual(stored, { success: true });
  assert.equal(h.calls.save, 1);
  assert.equal(
    h.getDisk()[aliceId],
    ciphertextFor(KEY),
    'record is base64 of the safeStorage ciphertext'
  );
  assert.equal(h.getDisk()[aliceId].includes(KEY), false, 'ciphertext record is not plaintext');

  const got = await h.handlers.getSecretKey(EVENT, ORIGIN, '\tALICE\n');
  assert.deepEqual(got, { secretKey: KEY });
  assert.equal(h.calls.decrypt, 1);

  // "Forget on this device" clears only this (origin, username) record.
  const cleared = await h.handlers.clearSecretKey(EVENT, ORIGIN, ' aLiCe ');
  assert.equal(cleared, true);
  assert.equal(h.getDisk()[aliceId], undefined);
  assert.equal(h.getDisk()[bobId], ciphertextFor('bob-key'));
  assert.equal(h.getDisk()[otherOriginAliceId], ciphertextFor('other-server-key'));
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), null);

  // Clearing an already absent record succeeds without touching the store.
  const savesBefore = h.calls.save;
  assert.equal(await h.handlers.clearSecretKey(EVENT, ORIGIN, 'nobody'), true);
  assert.equal(h.calls.save, savesBefore);
});

test('secret key storage: pruneUnprotectedRecords removes records when the backend is no longer protected', async () => {
  const legacyId = secretKeyRecordId(ORIGIN, 'legacy');
  const protectedId = secretKeyRecordId(ORIGIN, 'protected');
  const initialStore = {
    [legacyId]: ciphertextFor('legacy-key', 'v10'),
    [protectedId]: ciphertextFor('protected-key'),
  };

  // With the backend unprotected, load/read drops the stale v10 record and
  // persists the deletion; the protected-backend record is left alone (and is
  // not returned).
  const h = createHarness({ initialStore, unprotected: true });
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'legacy'), null);
  assert.equal(h.calls.save, 1);
  assert.equal(h.getDisk()[legacyId], undefined);
  assert.equal(h.getDisk()[protectedId], ciphertextFor('protected-key'));
  assert.equal(h.calls.decrypt, 0);

  // The backend becomes protected; the key must be typed again (no record).
  h.state.unprotected = false;
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'legacy'), null);
  assert.equal(h.getDisk()[legacyId], undefined);

  // A stale v10 record is also pruned on read once the backend is protected.
  const h2 = createHarness({
    initialStore: {
      [legacyId]: ciphertextFor('stale-v10', 'v10'),
      [protectedId]: ciphertextFor('protected-key'),
    },
  });
  assert.equal(await h2.handlers.getSecretKey(EVENT, ORIGIN, 'legacy'), null);
  assert.equal(h2.calls.save, 1, 'prune on read persists the removal');
  assert.equal(h2.getDisk()[legacyId], undefined);
  assert.equal(h2.getDisk()[protectedId], ciphertextFor('protected-key'));
  assert.deepEqual(await h2.handlers.getSecretKey(EVENT, ORIGIN, 'protected'), {
    secretKey: 'protected-key',
  });
});

// ---------------------------------------------------------------------------
// Shape validation, isolation and pointer/trust rules
// ---------------------------------------------------------------------------

test('secret key storage: shape-only validation accepts non-checksum text and rejects bad shape without overwriting', async () => {
  const existingId = secretKeyRecordId(ORIGIN, 'alice');
  const initialStore = { [existingId]: ciphertextFor('existing-key') };
  const h = createHarness({ initialStore });

  // Main validates shape only: no checksum, Crockford alphabet or WSK1 prefix
  // parsing. Lowercase and arbitrary hyphen/alnum payloads pass the shape and
  // are stored byte-for-byte (the renderer parser is authoritative).
  const shapeOnly = 'not-a-real-checksum-123';
  assert.deepEqual(await h.handlers.storeSecretKey(EVENT, ORIGIN, 'shape-only', shapeOnly), {
    success: true,
  });
  assert.deepEqual(await h.handlers.getSecretKey(EVENT, ORIGIN, 'shape-only'), {
    secretKey: shapeOnly,
  });
  const maxLength = 'A'.repeat(64);
  assert.deepEqual(await h.handlers.storeSecretKey(EVENT, ORIGIN, 'max-length', maxLength), {
    success: true,
  });
  assert.deepEqual(await h.handlers.getSecretKey(EVENT, ORIGIN, 'max-length'), {
    secretKey: maxLength,
  });

  // Restore the original in-memory record to prove rejected attempts leave it
  // byte-for-byte unchanged.
  h.setDisk(initialStore);
  const callsBefore = { ...h.calls };
  const invalidKeys = [
    null,
    undefined,
    123,
    {},
    '',
    'A'.repeat(65),
    'WSK1-AAAA BBBB',
    'WSK1-AAAA_BBBB',
    'WSK1-AAAA:BBBB',
    'WSK1-ÄÄÄÄ-BBBB',
  ];
  for (const invalid of invalidKeys) {
    const result = await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', invalid);
    assert.deepEqual(result, { success: false, error: 'Invalid secret key' }, String(invalid));
    assert.deepEqual(h.getDisk(), initialStore, 'invalid key must not overwrite an existing record');
  }
  assert.equal(h.calls.load, callsBefore.load, 'invalid key is rejected before storage access');
  assert.equal(h.calls.save, callsBefore.save);
  assert.equal(h.calls.encrypt, callsBefore.encrypt);

  const invalidUsernames = [null, undefined, 123, '', '   ', '\t\n'];
  for (const invalid of invalidUsernames) {
    assert.deepEqual(await h.handlers.storeSecretKey(EVENT, ORIGIN, invalid, KEY), {
      success: false,
      error: 'Invalid username',
    });
    assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, invalid), null);
    assert.equal(await h.handlers.clearSecretKey(EVENT, ORIGIN, invalid), false);
    assert.deepEqual(h.getDisk(), initialStore);
  }
  assert.equal(h.calls.save, callsBefore.save);
});

test('secret key storage: records are isolated per origin and normalised username', async () => {
  const h = createHarness();
  const aliceA = 'alice-key-on-a';
  const aliceB = 'alice-key-on-b';
  assert.deepEqual(await h.handlers.storeSecretKey(EVENT, ORIGIN, '  Alice ', aliceA), { success: true });
  assert.deepEqual(await h.handlers.storeSecretKey(EVENT, ORIGIN, 'bob', 'bob-key'), { success: true });

  h.state.origin = OTHER_ORIGIN;
  assert.deepEqual(await h.handlers.storeSecretKey(EVENT, OTHER_ORIGIN, 'ALICE', aliceB), {
    success: true,
  });
  assert.equal(h.getDisk()[secretKeyRecordId(ORIGIN, 'alice')], ciphertextFor(aliceA));
  assert.equal(h.getDisk()[secretKeyRecordId(ORIGIN, 'bob')], ciphertextFor('bob-key'));
  assert.equal(h.getDisk()[secretKeyRecordId(OTHER_ORIGIN, 'alice')], ciphertextFor(aliceB));

  assert.deepEqual(await h.handlers.getSecretKey(EVENT, OTHER_ORIGIN, ' alice '), {
    secretKey: aliceB,
  });
  // A claimed origin that does not equal the current store origin is refused,
  // so the other origin's record cannot be read.
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), null);
  assert.equal(await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice'), false);
  assert.equal(h.getDisk()[secretKeyRecordId(ORIGIN, 'alice')], ciphertextFor(aliceA));

  h.state.origin = ORIGIN;
  assert.deepEqual(await h.handlers.getSecretKey(EVENT, ORIGIN, '  ALICE\t'), {
    secretKey: aliceA,
  });
});

test('secret key storage: untrusted sender, missing origin and origin mismatch are refused without storage access', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const initialStore = { [aliceId]: ciphertextFor('existing-key') };
  const h = createHarness({ initialStore });

  // Untrusted sender.
  h.state.trusted = false;
  assert.deepEqual(await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY), {
    success: false,
    error: 'Origin mismatch',
  });
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), null);
  assert.equal(await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice'), false);
  assert.deepEqual(h.getDisk(), initialStore);
  assert.equal(h.calls.load, 0);
  assert.equal(h.calls.save, 0);
  assert.equal(h.calls.encrypt, 0);
  assert.equal(h.calls.decrypt, 0);

  // Trusted sender but claimed origin differs (including trailing slash,
  // case, prefix and null/undefined/empty claims) — all refused.
  h.state.trusted = true;
  const badOrigins = [
    OTHER_ORIGIN,
    ORIGIN + '/',
    ORIGIN.toUpperCase(),
    ORIGIN + '.evil',
    '',
    null,
    undefined,
    123,
  ];
  for (const claimed of badOrigins) {
    assert.deepEqual(await h.handlers.storeSecretKey(EVENT, claimed, 'alice', KEY), {
      success: false,
      error: 'Origin mismatch',
    });
    assert.equal(await h.handlers.getSecretKey(EVENT, claimed, 'alice'), null);
    assert.equal(await h.handlers.clearSecretKey(EVENT, claimed, 'alice'), false);
  }
  assert.deepEqual(h.getDisk(), initialStore, 'refused attempts never overwrite or delete');
  assert.equal(h.calls.load, 0);
  assert.equal(h.calls.save, 0);

  // No connected server origin: everything is refused.
  h.state.origin = null;
  assert.equal(
    (await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY)).success,
    false
  );
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), null);
  assert.equal(await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice'), false);
  assert.equal(h.calls.load, 0);
  assert.equal(h.calls.save, 0);

  // A throwing trust check or backend probe fails closed.
  h.state.origin = ORIGIN;
  h.state.trusted = 'throw';
  assert.equal(
    (await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY)).success,
    false
  );
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), null);
  assert.equal(await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice'), false);
  h.state.trusted = true;
  h.state.unprotected = 'throw';
  assert.deepEqual(await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY), {
    success: false,
    error: SECURE_STORAGE_UNAVAILABLE,
  });
  assert.equal(await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), null);
  assert.deepEqual(h.getDisk(), initialStore);

  // The existing record survived every refused attempt and is still readable
  // once a valid trusted call is made.
  h.state.unprotected = false;
  assert.deepEqual(await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), {
    secretKey: 'existing-key',
  });
});

test('secret key trust: bundled-app-only sender check accepts only the top frame at the exact app origin', () => {
  const eventFor = (url, isMainFrame = true) => {
    const frame = url == null ? null : { url };
    return {
      senderFrame: frame,
      sender: { mainFrame: isMainFrame ? frame : { url: 'about:blank' } },
    };
  };

  assert.equal(bundledSecretKeySenderIsTrusted(eventFor(APP_ORIGIN + '/index.html'), APP_ORIGIN), true);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor(APP_ORIGIN + '/js/app.js'), APP_ORIGIN), true);

  // Remote-server page, connect screen, other wire-bundled hosts/ports and
  // arbitrary pages are never trusted by this gate.
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor('https://server.example/'), APP_ORIGIN), false);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor('file:///tmp/renderer/connect.html'), APP_ORIGIN), false);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor('wire-bundled://evil/index.html'), APP_ORIGIN), false);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor('wire-bundled://app:8443/index.html'), APP_ORIGIN), false);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor('wire-bundled://app/index.html', false), APP_ORIGIN), false);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor('not-a-url'), APP_ORIGIN), false);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor(null), APP_ORIGIN), false);
  assert.equal(bundledSecretKeySenderIsTrusted(null, APP_ORIGIN), false);

  // Server-loaded mode passes no app origin: everything is denied, including
  // a frame whose URL happens to be the bundled app origin.
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor(APP_ORIGIN + '/index.html'), null), false);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor(APP_ORIGIN + '/index.html'), undefined), false);
  assert.equal(bundledSecretKeySenderIsTrusted(eventFor('https://server.example/'), null), false);
});

// ---------------------------------------------------------------------------
// Backend/availability/error paths
// ---------------------------------------------------------------------------

test('secret key storage: async unavailable, Linux v10 ciphertext and non-Linux v10 rules', async () => {
  // Async safeStorage unavailable: refuse without loading/writing.
  const unavailable = createHarness({ available: false });
  assert.deepEqual(await unavailable.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY), {
    success: false,
    error: SECURE_STORAGE_UNAVAILABLE,
  });
  assert.equal(await unavailable.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), null);
  assert.equal(unavailable.calls.load, 0);
  assert.equal(unavailable.calls.save, 0);
  assert.equal(unavailable.calls.encrypt, 0);
  assert.equal(unavailable.calls.decrypt, 0);

  // Linux second line of defence: unprotected v10 format is never persisted,
  // even if hasUnprotectedStorage() was fooled.
  const v10 = createHarness();
  v10.state.encryptPrefix = () => 'v10';
  assert.deepEqual(await v10.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY), {
    success: false,
    error: SECURE_STORAGE_UNAVAILABLE,
  });
  assert.equal(v10.calls.save, 0);
  assert.deepEqual(v10.getDisk(), {});

  // On Linux, a successful store prunes stale v10 records before writing the
  // new protected record.
  const staleId = secretKeyRecordId(ORIGIN, 'stale');
  const pruningStore = createHarness({
    initialStore: { [staleId]: ciphertextFor('stale-key', 'v10') },
  });
  assert.deepEqual(await pruningStore.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY), {
    success: true,
  });
  assert.equal(pruningStore.getDisk()[staleId], undefined);
  assert.equal(pruningStore.getDisk()[secretKeyRecordId(ORIGIN, 'alice')], ciphertextFor(KEY));

  // On darwin/win32, the v10 prefix is os_crypt's protected format: store and
  // get keep it and pruneUnprotectedRecords must not remove it.
  const darwin = createHarness({ platform: 'darwin' });
  darwin.state.encryptPrefix = () => 'v10';
  assert.deepEqual(await darwin.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY), {
    success: true,
  });
  assert.equal(darwin.getDisk()[secretKeyRecordId(ORIGIN, 'alice')], ciphertextFor(KEY, 'v10'));
  assert.deepEqual(await darwin.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), {
    secretKey: KEY,
  });
});

test('secret key storage: shouldReEncrypt updates only the target record and re-encrypt failure keeps the old one', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const bobId = secretKeyRecordId(ORIGIN, 'bob');
  const initialStore = {
    [aliceId]: ciphertextFor('alice-old'),
    [bobId]: ciphertextFor('bob-key'),
  };

  // Successful re-encrypt replaces only alice's record.
  const reencrypt = createHarness({ initialStore, shouldReEncrypt: true });
  reencrypt.state.encryptPrefix = () => 'new';
  assert.deepEqual(await reencrypt.handlers.getSecretKey(EVENT, ORIGIN, ' alice '), {
    secretKey: 'alice-old',
  });
  assert.equal(reencrypt.getDisk()[aliceId], ciphertextFor('alice-old', 'new'));
  assert.equal(reencrypt.getDisk()[bobId], initialStore[bobId]);
  assert.equal(reencrypt.calls.save, 1);

  // Re-encrypt failure returns the decrypted key and preserves the old record.
  const failing = createHarness({ initialStore, shouldReEncrypt: true });
  failing.state.failEncrypt = 'TypeError';
  const capturedFail = await captureConsole(async () =>
    failing.handlers.getSecretKey(EVENT, ORIGIN, 'alice')
  );
  assert.deepEqual(capturedFail.value, { secretKey: 'alice-old' });
  assert.deepEqual(failing.getDisk(), initialStore);
  assert.equal(failing.calls.save, 0);
  assert.ok(capturedFail.lines.every((line) => !line.includes('alice-old')));

  // A re-encrypt that would produce Linux v10 is refused; the old record and
  // the returned key are kept.
  const v10 = createHarness({ initialStore, shouldReEncrypt: true });
  v10.state.encryptPrefix = () => 'v10';
  assert.deepEqual(await v10.handlers.getSecretKey(EVENT, ORIGIN, 'alice'), {
    secretKey: 'alice-old',
  });
  assert.deepEqual(v10.getDisk(), initialStore);
  assert.equal(v10.calls.save, 0);

  // Re-encrypt save failure must not lose the key.
  const saveFail = createHarness({ initialStore, shouldReEncrypt: true });
  saveFail.state.failSave = true;
  const capturedSave = await captureConsole(async () =>
    saveFail.handlers.getSecretKey(EVENT, ORIGIN, 'alice')
  );
  assert.deepEqual(capturedSave.value, { secretKey: 'alice-old' });
  assert.deepEqual(saveFail.getDisk(), initialStore);
  assert.ok(capturedSave.lines.every((line) => !line.includes('alice-old')));
});

test('secret key storage: forget works even on an unprotected backend and only removes the requested record', async () => {
  const aliceId = secretKeyRecordId(ORIGIN, 'alice');
  const bobId = secretKeyRecordId(ORIGIN, 'bob');
  const h = createHarness({
    unprotected: true,
    initialStore: {
      [aliceId]: ciphertextFor('alice-key'),
      [bobId]: ciphertextFor('bob-key'),
    },
  });
  assert.equal(await h.handlers.clearSecretKey(EVENT, ORIGIN, 'ALICE'), true);
  assert.equal(h.getDisk()[aliceId], undefined);
  assert.equal(h.getDisk()[bobId], ciphertextFor('bob-key'));
  assert.equal(h.calls.decrypt, 0);
});

test('secret key storage: debugLog emits fixed reason tokens for every refusal and null path', async () => {
  const lines = [];
  const debug = (line) => lines.push(line);
  const expectLines = (expected) => assert.deepEqual(lines, expected);

  let h = createHarness({ debugLog: debug });
  h.state.trusted = false;
  await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
  await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice');
  expectLines([
    'identity-store-secret-key-false reason=untrusted-sender',
    'identity-get-secret-key-null reason=untrusted-sender',
    'identity-clear-secret-key-false reason=untrusted-sender',
  ]);

  lines.length = 0;
  h = createHarness({ debugLog: debug });
  h.state.origin = OTHER_ORIGIN;
  await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
  await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice');
  expectLines([
    'identity-store-secret-key-false reason=origin-mismatch',
    'identity-get-secret-key-null reason=origin-mismatch',
    'identity-clear-secret-key-false reason=origin-mismatch',
  ]);

  lines.length = 0;
  h = createHarness({ debugLog: debug });
  await h.handlers.storeSecretKey(EVENT, ORIGIN, '   ', KEY);
  await h.handlers.getSecretKey(EVENT, ORIGIN, '   ');
  await h.handlers.clearSecretKey(EVENT, ORIGIN, '   ');
  expectLines([
    'identity-store-secret-key-false reason=invalid-username',
    'identity-get-secret-key-null reason=invalid-username',
    'identity-clear-secret-key-false reason=invalid-username',
  ]);

  lines.length = 0;
  h = createHarness({ debugLog: debug });
  await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', 'bad key!');
  expectLines(['identity-store-secret-key-false reason=invalid-secret-key']);

  lines.length = 0;
  h = createHarness({ debugLog: debug, unprotected: true });
  await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
  await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  expectLines([
    'identity-store-secret-key-false reason=unprotected-storage',
    'identity-get-secret-key-null reason=unprotected-storage',
  ]);

  lines.length = 0;
  h = createHarness({ debugLog: debug, available: false });
  await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
  await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  expectLines([
    'identity-store-secret-key-false reason=async-unavailable available=false',
    'identity-get-secret-key-null reason=async-unavailable available=false',
  ]);

  lines.length = 0;
  h = createHarness({ debugLog: debug });
  h.state.encryptPrefix = () => 'v10';
  await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
  expectLines(['identity-store-secret-key-false reason=v10-ciphertext']);

  lines.length = 0;
  const storedId = secretKeyRecordId(ORIGIN, 'alice');
  h = createHarness({ debugLog: debug, initialStore: { [storedId]: ciphertextFor(KEY) } });
  await h.handlers.getSecretKey(EVENT, ORIGIN, 'nobody');
  expectLines(['identity-get-secret-key-null reason=no-record']);

  lines.length = 0;
  h = createHarness({ debugLog: debug, initialStore: { [storedId]: ciphertextFor(KEY) } });
  h.state.failDecrypt = 'TypeError';
  await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  expectLines(['identity-get-secret-key-null reason=decrypt-error error=TypeError']);

  lines.length = 0;
  h = createHarness({ debugLog: debug, initialStore: { [storedId]: ciphertextFor(KEY) } });
  h.state.invalidDecryptResult = true;
  await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  expectLines(['identity-get-secret-key-null reason=decrypt-error error=InvalidDecryptedSecretKey']);

  lines.length = 0;
  h = createHarness({ debugLog: debug });
  h.state.failEncrypt = 'TypeError';
  await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
  expectLines(['identity-store-secret-key-false reason=store-error error=TypeError']);

  lines.length = 0;
  h = createHarness({ debugLog: debug, initialStore: { [storedId]: ciphertextFor(KEY) } });
  h.state.failSave = true;
  await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice');
  expectLines(['identity-clear-secret-key-false reason=clear-error error=TypeError']);

  lines.length = 0;
  h = createHarness({ debugLog: debug });
  h.state.failLoad = true;
  await h.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
  await h.handlers.getSecretKey(EVENT, ORIGIN, 'alice');
  await h.handlers.clearSecretKey(EVENT, ORIGIN, 'alice');
  expectLines([
    'identity-store-secret-key-false reason=store-error error=TypeError',
    'identity-get-secret-key-null reason=store-error error=TypeError',
    'identity-clear-secret-key-false reason=clear-error error=TypeError',
  ]);

  // Every token is fixed and contains no key, username, origin or other
  // caller-supplied value; error names are sanitized.
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.match(
      line,
      /^identity-(?:store-secret-key-false|get-secret-key-null|clear-secret-key-false) reason=[a-z-]+(?: (?:available=false|error=[A-Za-z][A-Za-z0-9_.-]*))?$/
    );
    assert.equal(line.includes('alice'), false);
    // Assert host/scheme markers separately: a URL substring assertion trips
    // CodeQL's js/incomplete-url-substring-sanitization query even in tests
    // (same pattern as unlock-key-null-reason.test.mjs).
    assert.equal(line.includes('server'), false);
    assert.equal(line.includes('://'), false);
    assert.equal(line.includes(KEY), false);
  }

  // Omitting debugLog changes neither results nor output.
  const quiet = createHarness({ trusted: false });
  const captured = await captureConsole(async () => {
    const value = await quiet.handlers.storeSecretKey(EVENT, ORIGIN, 'alice', KEY);
    assert.deepEqual(value, { success: false, error: 'Origin mismatch' });
    return value;
  });
  assert.deepEqual(captured.lines, []);
});

test('secret key storage: sentinel Secret Key, username and ciphertext never appear in logs, errors or non-get returns', async () => {
  const SENTINEL_KEY = 'WSK1-SENTINEL-KEY-DO-NOT-LOG';
  const SENTINEL_USER = 'sentinel-user-do-not-log';
  const debug = [];

  // Store failure: safeStorage error message contains the key text.
  const h = createHarness({ debugLog: (line) => debug.push(line) });
  h.state.failEncrypt = 'TypeError';
  const storeFailure = await captureConsole(() =>
    h.handlers.storeSecretKey(EVENT, ORIGIN, SENTINEL_USER, SENTINEL_KEY)
  );
  assert.equal(storeFailure.value.success, false);
  assert.equal(JSON.stringify(storeFailure.value).includes(SENTINEL_KEY), false);
  assert.equal(JSON.stringify(storeFailure.value).includes(SENTINEL_USER), false);
  assert.ok(storeFailure.lines.every((line) => !line.includes(SENTINEL_KEY)));
  assert.ok(storeFailure.lines.every((line) => !line.includes(SENTINEL_USER)));
  assert.equal(h.getDisk()[secretKeyRecordId(ORIGIN, SENTINEL_USER)], undefined);

  // Successful store followed by a decrypt failure whose error message
  // contains both ciphertext and key text.
  h.state.failEncrypt = null;
  assert.deepEqual(
    await h.handlers.storeSecretKey(EVENT, ORIGIN, SENTINEL_USER, SENTINEL_KEY),
    { success: true }
  );
  const storedRecord = h.getDisk()[secretKeyRecordId(ORIGIN, SENTINEL_USER)];
  const expectedCiphertext = ciphertextFor(SENTINEL_KEY);
  assert.equal(storedRecord, expectedCiphertext);
  h.state.failDecrypt = 'TypeError';
  const getFailure = await captureConsole(() =>
    h.handlers.getSecretKey(EVENT, ORIGIN, SENTINEL_USER)
  );
  assert.equal(getFailure.value, null);
  for (const line of [...getFailure.lines, ...debug]) {
    assert.equal(line.includes(SENTINEL_KEY), false);
    assert.equal(line.includes(SENTINEL_USER), false);
    assert.equal(line.includes(expectedCiphertext), false);
    assert.equal(line.includes('server'), false);
    assert.equal(line.includes('://'), false);
  }

  // Malicious error name with a secret and whitespace falls back to 'unknown'.
  const unsafe = createHarness({ debugLog: (line) => debug.push(line) });
  unsafe.state.failDecrypt = 'Evil name ' + SENTINEL_KEY;
  const unsafeResult = await captureConsole(() =>
    unsafe.handlers.storeSecretKey(EVENT, ORIGIN, SENTINEL_USER, SENTINEL_KEY).then(() =>
      unsafe.handlers.getSecretKey(EVENT, ORIGIN, SENTINEL_USER)
    )
  );
  assert.equal(unsafeResult.value, null);
  assert.ok(debug.some((line) => line.endsWith('reason=decrypt-error error=unknown')));
  for (const line of [...unsafeResult.lines, ...debug]) {
    assert.equal(line.includes(SENTINEL_KEY), false);
    assert.equal(line.includes(SENTINEL_USER), false);
  }

  // Clear with a save error whose message could contain the record must
  // return a fixed error and leak nothing.
  h.state.failDecrypt = null;
  h.state.failSave = true;
  const clearFailure = await captureConsole(() =>
    h.handlers.clearSecretKey(EVENT, ORIGIN, SENTINEL_USER)
  );
  assert.equal(clearFailure.value, false);
  assert.equal(h.getDisk()[secretKeyRecordId(ORIGIN, SENTINEL_USER)], expectedCiphertext);
  for (const line of [...clearFailure.lines, ...debug]) {
    assert.equal(line.includes(SENTINEL_KEY), false);
    assert.equal(line.includes(SENTINEL_USER), false);
    assert.equal(line.includes(expectedCiphertext), false);
    assert.equal(line.includes('server'), false);
    assert.equal(line.includes('://'), false);
  }

  // The successful get is the only place the key is returned, explicitly.
  h.state.failSave = false;
  assert.deepEqual(await h.handlers.getSecretKey(EVENT, ORIGIN, SENTINEL_USER), {
    secretKey: SENTINEL_KEY,
  });
});

test('secret key storage: clearSecretKeysForOrigin removes only the exact origin prefix', () => {
  const store = {
    [secretKeyRecordId(ORIGIN, 'alice')]: 'a',
    [secretKeyRecordId(ORIGIN, 'bob')]: 'b',
    [secretKeyRecordId('https://[::1]:3000', 'alice')]: 'c',
    [secretKeyRecordId('https://server.example.evil', 'alice')]: 'd',
    [secretKeyRecordId(OTHER_ORIGIN, 'alice')]: 'e',
  };
  assert.equal(clearSecretKeysForOrigin(store, ORIGIN), 2);
  assert.deepEqual(Object.keys(store).sort(), [
    secretKeyRecordId('https://[::1]:3000', 'alice'),
    secretKeyRecordId('https://server.example.evil', 'alice'),
    secretKeyRecordId(OTHER_ORIGIN, 'alice'),
  ].sort());
  assert.equal(clearSecretKeysForOrigin(store, 'https://[::1]:3000'), 1);
  assert.equal(clearSecretKeysForOrigin(store, ORIGIN), 0);
  assert.deepEqual(Object.keys(store).sort(), [
    secretKeyRecordId('https://server.example.evil', 'alice'),
    secretKeyRecordId(OTHER_ORIGIN, 'alice'),
  ].sort());
  assert.equal(clearSecretKeysForOrigin(null, ORIGIN), 0);
  assert.equal(clearSecretKeysForOrigin(store, ''), 0);
  assert.equal(clearSecretKeysForOrigin(store, null), 0);
});
