// Roadmap 14.3c: E2E reason logging for silent null/false returns in the
// identity unlock-key handlers.
//
// These tests pin the optional debugLog hook:
//   - each null return from getUnlockKey logs its fixed reason token;
//   - clearUnlockKey's two false returns log their fixed tokens;
//   - error paths log the error NAME only, never its message or stack;
//   - no line contains the key, ciphertext, user id, origin, or error text;
//   - omitting debugLog changes neither return values nor output;
//   - main.js wires the E2E logger only when WIRE_E2E=1 and unpackaged, and
//     adds milliseconds since app-ready to async-unavailable only.
//
// Run with: node --test tests/unlock-key-null-reason.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ELECTRON_CLIENT = path.resolve(import.meta.dirname, '..');
const MOCK_ELECTRON_PATH = path.join(import.meta.dirname, '__mock_electron.cjs');
const { createUnlockKeyHandlers, unlockKeyRecordId } = require(path.join(
  ELECTRON_CLIENT,
  'identity-unlock-keys.js'
));

const mockElectron = require(MOCK_ELECTRON_PATH);

const ORIGIN = 'https://origin-secret.example:8443';
const CLAIMED_ORIGIN = 'https://claimed-origin-secret.example:9443';
const USER_ID = 'user-secret-42';
const UNLOCK_KEY = 'unlock-key-secret-abc123';
const CIPHERTEXT = Buffer.from(
  'v11|' + Buffer.from(UNLOCK_KEY, 'utf8').toString('base64'),
  'utf8'
).toString('base64');
const RECORD_ID = unlockKeyRecordId(ORIGIN, USER_ID);
const ERROR_MESSAGE =
  'decrypt-failure secret-message key=' + UNLOCK_KEY + ' origin=' + ORIGIN + ' user=' + USER_ID;
const SECRET_STACK_MARKER = 'SECRET_STACK_FRAME';

function assertNoSecrets(lines, extra = []) {
  const text = lines.join('\n');
  for (const secret of [
    ORIGIN,
    CLAIMED_ORIGIN,
    USER_ID,
    UNLOCK_KEY,
    CIPHERTEXT,
    RECORD_ID,
    ERROR_MESSAGE,
    ...extra,
  ]) {
    assert.equal(text.includes(secret), false, `reason log leaked ${JSON.stringify(secret)}: ${text}`);
  }
}

function makeHarness({
  debugLog,
  available = true,
  trusted = true,
  unprotected = false,
  store = {},
  decryptError = null,
  saveError = null,
} = {}) {
  const state = { store: { ...store } };
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (plain) => Buffer.from('v11|' + Buffer.from(String(plain), 'utf8').toString('base64')),
    decryptStringAsync: async (buf) => {
      if (decryptError) throw decryptError;
      const text = Buffer.from(buf).toString('utf8');
      assert.ok(text.startsWith('v11|'), 'decrypt only receives protected ciphertext');
      return {
        result: Buffer.from(text.slice(4), 'base64').toString('utf8'),
        shouldReEncrypt: false,
      };
    },
  };
  const handlers = createUnlockKeyHandlers({
    safeStorage,
    platform: 'linux',
    loadStore: () => ({ ...state.store }),
    saveStore: (next) => {
      if (saveError) throw saveError;
      state.store = { ...next };
    },
    getStoreOrigin: () => ORIGIN,
    isTrustedSender: () => trusted,
    hasUnprotectedStorage: () => unprotected,
    debugLog,
  });
  return { handlers, state };
}

async function callGet(handlers) {
  return handlers.getUnlockKey({}, CLAIMED_ORIGIN, USER_ID);
}

async function callClear(handlers) {
  return handlers.clearUnlockKey({}, CLAIMED_ORIGIN, USER_ID);
}

async function captureConsoleError(fn) {
  const original = console.error;
  const errors = [];
  console.error = (...args) => { errors.push(args); };
  try {
    const result = await fn();
    return { result, errors };
  } finally {
    console.error = original;
  }
}

// ---------------------------------------------------------------------------
// getUnlockKey: one test per fixed reason token
// ---------------------------------------------------------------------------

test('getUnlockKey reason log: untrusted-sender', async () => {
  const lines = [];
  const { handlers } = makeHarness({ debugLog: (line) => lines.push(line), trusted: false });
  assert.equal(await callGet(handlers), null);
  assert.deepEqual(lines, ['identity-unlock-key-null reason=untrusted-sender']);
  assertNoSecrets(lines);
});

test('getUnlockKey reason log: unprotected-storage', async () => {
  const lines = [];
  const { handlers } = makeHarness({
    debugLog: (line) => lines.push(line),
    unprotected: true,
    store: { [RECORD_ID]: CIPHERTEXT },
  });
  assert.equal(await callGet(handlers), null);
  assert.deepEqual(lines, ['identity-unlock-key-null reason=unprotected-storage']);
  assertNoSecrets(lines);
});

test('getUnlockKey reason log: async-unavailable includes the boolean result', async () => {
  const lines = [];
  const { handlers } = makeHarness({
    debugLog: (line) => lines.push(line),
    available: false,
    store: { [RECORD_ID]: CIPHERTEXT },
  });
  assert.equal(await callGet(handlers), null);
  assert.deepEqual(lines, ['identity-unlock-key-null reason=async-unavailable available=false']);
  assertNoSecrets(lines);
});

test('getUnlockKey reason log: no-record', async () => {
  const lines = [];
  const { handlers } = makeHarness({ debugLog: (line) => lines.push(line) });
  assert.equal(await callGet(handlers), null);
  assert.deepEqual(lines, ['identity-unlock-key-null reason=no-record']);
  assertNoSecrets(lines);
});

test('getUnlockKey reason log: decrypt-error records the error name only', async () => {
  const lines = [];
  const decryptError = new TypeError(ERROR_MESSAGE);
  decryptError.stack = 'TypeError: ' + ERROR_MESSAGE + '\n    at ' + SECRET_STACK_MARKER;
  const { handlers } = makeHarness({
    debugLog: (line) => lines.push(line),
    store: { [RECORD_ID]: CIPHERTEXT },
    decryptError,
  });
  const { result, errors } = await captureConsoleError(() => callGet(handlers));
  assert.equal(result, null);
  assert.deepEqual(lines, ['identity-unlock-key-null reason=decrypt-error error=TypeError']);
  assertNoSecrets(lines, [SECRET_STACK_MARKER]);
  assert.equal(errors.length, 1, 'existing decrypt console.error is still emitted once');
  assert.match(String(errors[0][0]), /Failed to decrypt identity unlock key:/);

  // A non-conforming error name is replaced, so name text cannot leak either.
  const malformedName = new Error(ERROR_MESSAGE);
  malformedName.name = 'Evil\nname ' + UNLOCK_KEY;
  const secondLines = [];
  const second = makeHarness({
    debugLog: (line) => secondLines.push(line),
    store: { [RECORD_ID]: CIPHERTEXT },
    decryptError: malformedName,
  });
  const secondCall = await captureConsoleError(() => callGet(second.handlers));
  assert.equal(secondCall.result, null);
  assert.deepEqual(secondLines, ['identity-unlock-key-null reason=decrypt-error error=unknown']);
  assertNoSecrets(secondLines, [SECRET_STACK_MARKER]);
});

test('getUnlockKey logs no reason line on a successful read', async () => {
  const lines = [];
  const { handlers } = makeHarness({
    debugLog: (line) => lines.push(line),
    store: { [RECORD_ID]: CIPHERTEXT },
  });
  assert.deepEqual(await callGet(handlers), { unlockKey: UNLOCK_KEY });
  assert.deepEqual(lines, []);
});

// ---------------------------------------------------------------------------
// Sibling handler: clearUnlockKey has the same silent guard/catch-to-false
// structure, so its two false returns are instrumented with fixed tokens.
// storeUnlockKey has no null/false return (it returns explicit error objects)
// and is deliberately left unchanged.
// ---------------------------------------------------------------------------

test('clearUnlockKey false paths log untrusted-sender and clear-error', async () => {
  const lines = [];
  const debugLog = (line) => lines.push(line);

  const untrusted = makeHarness({ debugLog, trusted: false });
  assert.equal(await callClear(untrusted.handlers), false);

  const clearError = new TypeError('clear failure ' + ERROR_MESSAGE);
  clearError.stack = 'TypeError: ' + ERROR_MESSAGE + '\n    at ' + SECRET_STACK_MARKER;
  const failing = makeHarness({
    debugLog,
    store: { [RECORD_ID]: CIPHERTEXT },
    saveError: clearError,
  });
  const { result, errors } = await captureConsoleError(() => callClear(failing.handlers));
  assert.equal(result, false);
  assert.deepEqual(lines, [
    'identity-clear-unlock-key-false reason=untrusted-sender',
    'identity-clear-unlock-key-false reason=clear-error error=TypeError',
  ]);
  assertNoSecrets(lines, [SECRET_STACK_MARKER]);
  assert.equal(errors.length, 1, 'existing clear console.error is still emitted once');
  assert.match(String(errors[0][0]), /Failed to clear identity unlock key:/);
});

test('clearUnlockKey logs no reason line on a successful clear', async () => {
  const lines = [];
  const { handlers } = makeHarness({
    debugLog: (line) => lines.push(line),
    store: { [RECORD_ID]: CIPHERTEXT },
  });
  assert.equal(await callClear(handlers), true);
  assert.deepEqual(lines, []);
});

// ---------------------------------------------------------------------------
// All reason lines: fixed shape and no secret material
// ---------------------------------------------------------------------------

test('unlock-key reason lines contain no key, ciphertext, user id, origin, error message, or stack', async () => {
  const lines = [];
  const debugLog = (line) => lines.push(line);
  const failingDecrypt = new TypeError(ERROR_MESSAGE);
  failingDecrypt.stack = 'TypeError: ' + ERROR_MESSAGE + '\n    at ' + SECRET_STACK_MARKER;
  const failingClear = new TypeError(ERROR_MESSAGE);
  failingClear.stack = 'TypeError: ' + ERROR_MESSAGE + '\n    at ' + SECRET_STACK_MARKER;

  assert.equal(await callGet(makeHarness({ debugLog, trusted: false }).handlers), null);
  assert.equal(await callGet(makeHarness({ debugLog, unprotected: true, store: { [RECORD_ID]: CIPHERTEXT } }).handlers), null);
  assert.equal(await callGet(makeHarness({ debugLog, available: false, store: { [RECORD_ID]: CIPHERTEXT } }).handlers), null);
  assert.equal(await callGet(makeHarness({ debugLog }).handlers), null);
  await captureConsoleError(() => callGet(makeHarness({
    debugLog,
    store: { [RECORD_ID]: CIPHERTEXT },
    decryptError: failingDecrypt,
  }).handlers));
  assert.equal(await callClear(makeHarness({ debugLog, trusted: false }).handlers), false);
  await captureConsoleError(() => callClear(makeHarness({
    debugLog,
    store: { [RECORD_ID]: CIPHERTEXT },
    saveError: failingClear,
  }).handlers));

  assert.deepEqual(lines, [
    'identity-unlock-key-null reason=untrusted-sender',
    'identity-unlock-key-null reason=unprotected-storage',
    'identity-unlock-key-null reason=async-unavailable available=false',
    'identity-unlock-key-null reason=no-record',
    'identity-unlock-key-null reason=decrypt-error error=TypeError',
    'identity-clear-unlock-key-false reason=untrusted-sender',
    'identity-clear-unlock-key-false reason=clear-error error=TypeError',
  ]);
  assertNoSecrets(lines, [SECRET_STACK_MARKER]);
  for (const line of lines) {
    assert.match(
      line,
      /^identity-(?:unlock-key-null|clear-unlock-key-false) reason=[a-z-]+(?: (?:available=false|error=[A-Za-z][A-Za-z0-9_.-]*))?$/
    );
  }
});

// ---------------------------------------------------------------------------
// Optional debugLog: absent means no reason output and identical return values
// ---------------------------------------------------------------------------

test('debugLog absent: no reason output and identical return values', async () => {
  const cases = [
    { label: 'untrusted-sender', call: 'get', options: { trusted: false }, expected: null },
    { label: 'unprotected-storage', call: 'get', options: { unprotected: true }, expected: null },
    { label: 'async-unavailable', call: 'get', options: { available: false }, expected: null },
    { label: 'no-record', call: 'get', options: {}, expected: null },
    {
      label: 'decrypt-error',
      call: 'get',
      options: { store: { [RECORD_ID]: CIPHERTEXT }, decryptError: new Error('decrypt failed') },
      expected: null,
    },
    { label: 'clear-untrusted', call: 'clear', options: { trusted: false }, expected: false },
    {
      label: 'clear-error',
      call: 'clear',
      options: { store: { [RECORD_ID]: CIPHERTEXT }, saveError: new Error('save failed') },
      expected: false,
    },
  ];
  const returns = { absent: [], present: [] };

  for (const scenario of cases) {
    for (const withDebug of [false, true]) {
      const lines = [];
      const { handlers } = makeHarness({
        ...scenario.options,
        debugLog: withDebug ? (line) => lines.push(line) : undefined,
      });
      const originalLog = console.log;
      const originalWarn = console.warn;
      const originalError = console.error;
      const output = [];
      console.log = (...args) => { output.push(args.map(String).join(' ')); };
      console.warn = (...args) => { output.push(args.map(String).join(' ')); };
      console.error = (...args) => { output.push(args.map(String).join(' ')); };
      let result;
      try {
        result = scenario.call === 'get' ? await callGet(handlers) : await callClear(handlers);
      } finally {
        console.log = originalLog;
        console.warn = originalWarn;
        console.error = originalError;
      }
      assert.deepEqual(result, scenario.expected, scenario.label + ' return value');
      returns[withDebug ? 'present' : 'absent'].push(result);
      if (withDebug) {
        assert.equal(lines.length, 1, scenario.label + ' emits one reason line');
      } else {
        assert.equal(lines.length, 0);
        assert.equal(
          output.some((line) => line.includes('identity-unlock-key-null') || line.includes('identity-clear-unlock-key-false')),
          false,
          scenario.label + ' emits no reason line without debugLog'
        );
      }
    }
  }
  assert.deepEqual(returns.absent, returns.present);
});

// ---------------------------------------------------------------------------
// main.js E2E wiring: pass the logger (and timing) only when enabled
// ---------------------------------------------------------------------------

const SERVER_ORIGIN = 'https://server.example';
const MAIN_USER_ID = 'main-user-secret-77';

function installMockElectron() {
  const electronResolve = require.resolve('electron', { paths: [ELECTRON_CLIENT] });
  require.cache[electronResolve] = {
    id: electronResolve,
    filename: electronResolve,
    loaded: true,
    exports: mockElectron,
  };
}

function uninstallMockElectron() {
  const electronResolve = require.resolve('electron', { paths: [ELECTRON_CLIENT] });
  delete require.cache[electronResolve];
}

function senderEvent(frameUrl) {
  const frame = frameUrl ? { url: frameUrl } : null;
  return {
    senderFrame: frame,
    sender: { mainFrame: frame },
  };
}

async function withLoadedMain({ e2e, packaged, asyncAvailable }, fn) {
  const hadWireE2E = Object.prototype.hasOwnProperty.call(process.env, 'WIRE_E2E');
  const previousWireE2E = process.env.WIRE_E2E;
  const previousPackaged = mockElectron.app.isPackaged;
  const previousBackend = mockElectron.safeStorage.getSelectedStorageBackend;
  const previousAvailable = mockElectron.safeStorage.isAsyncEncryptionAvailable;
  const originalLog = console.log;
  const logs = [];

  try {
    if (e2e) process.env.WIRE_E2E = '1';
    else delete process.env.WIRE_E2E;
    mockElectron.app.isPackaged = packaged;
    mockElectron.safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
    mockElectron.safeStorage.isAsyncEncryptionAvailable = async () => asyncAvailable;
    console.log = (...args) => { logs.push(args.map(String).join(' ')); };

    installMockElectron();
    for (const key of Object.keys(require.cache)) {
      if (key.endsWith('main.js') || key.endsWith('security-policy.js') || key.endsWith('identity-unlock-keys.js')) {
        delete require.cache[key];
      }
    }
    const mainModule = require(path.join(ELECTRON_CLIENT, 'main.js'));
    // Let app.whenReady().then(...) record appReadyAtMs and finish startup.
    await new Promise((resolve) => setImmediate(resolve));
    const handler = mockElectron.__handlers.get('identity:get-unlock-key');
    assert.equal(typeof handler, 'function');
    const outcome = await fn({
      handler,
      setOrigin: mainModule.setCurrentServerOriginForTest,
    });
    return { logs, outcome };
  } finally {
    console.log = originalLog;
    uninstallMockElectron();
    if (hadWireE2E) process.env.WIRE_E2E = previousWireE2E;
    else delete process.env.WIRE_E2E;
    mockElectron.app.isPackaged = previousPackaged;
    mockElectron.safeStorage.getSelectedStorageBackend = previousBackend;
    mockElectron.safeStorage.isAsyncEncryptionAvailable = previousAvailable;
  }
}

test('main.js logs null unlock-key reasons through e2eLog only when WIRE_E2E=1 and unpackaged', async () => {
  const { logs, outcome } = await withLoadedMain(
    { e2e: true, packaged: false, asyncAvailable: false },
    async ({ handler, setOrigin }) => {
      setOrigin(SERVER_ORIGIN);
      const asyncUnavailable = await handler(
        senderEvent(SERVER_ORIGIN + '/'),
        SERVER_ORIGIN,
        MAIN_USER_ID
      );
      const untrusted = await handler(
        senderEvent('https://untrusted.example/'),
        SERVER_ORIGIN,
        MAIN_USER_ID
      );
      return { asyncUnavailable, untrusted };
    }
  );

  assert.equal(outcome.asyncUnavailable, null);
  assert.equal(outcome.untrusted, null);

  const reasonLines = logs.filter((line) => line.includes('identity-unlock-key-null'));
  assert.equal(reasonLines.length, 2, JSON.stringify(logs));
  assert.match(
    reasonLines[0],
    /^\[e2e\] identity-unlock-key-null reason=async-unavailable available=false ms_since_app_ready=\d+$/
  );
  assert.match(
    reasonLines[1],
    /^\[e2e\] identity-unlock-key-null reason=untrusted-sender$/
  );
  const ms = Number(reasonLines[0].match(/ms_since_app_ready=(\d+)$/)[1]);
  assert.ok(Number.isInteger(ms) && ms >= 0, 'app-ready elapsed ms is a non-negative integer');
  for (const line of reasonLines) {
    assert.equal(line.includes('server'), false, 'reason line has no origin host');
    assert.equal(line.includes('://'), false, 'reason line has no origin scheme');
    assert.equal(line.includes(MAIN_USER_ID), false, 'reason line has no user id');
    assert.equal(line.includes('untrusted.example'), false, 'reason line has no sender origin');
  }
});

test('main.js logs no unlock-key reason in a packaged app even with WIRE_E2E=1', async () => {
  const { logs, outcome } = await withLoadedMain(
    { e2e: true, packaged: true, asyncAvailable: false },
    async ({ handler, setOrigin }) => {
      setOrigin(SERVER_ORIGIN);
      return handler(senderEvent(SERVER_ORIGIN + '/'), SERVER_ORIGIN, MAIN_USER_ID);
    }
  );
  assert.equal(outcome, null);
  assert.deepEqual(logs.filter((line) => line.includes('identity-unlock-key-null')), []);
  assert.deepEqual(logs.filter((line) => line.includes('[e2e]')), []);
});

test('main.js logs no unlock-key reason when WIRE_E2E is not set', async () => {
  const { logs, outcome } = await withLoadedMain(
    { e2e: false, packaged: false, asyncAvailable: false },
    async ({ handler, setOrigin }) => {
      setOrigin(SERVER_ORIGIN);
      return handler(senderEvent(SERVER_ORIGIN + '/'), SERVER_ORIGIN, MAIN_USER_ID);
    }
  );
  assert.equal(outcome, null);
  assert.deepEqual(logs.filter((line) => line.includes('identity-unlock-key-null')), []);
  assert.deepEqual(logs.filter((line) => line.includes('[e2e]')), []);
});
