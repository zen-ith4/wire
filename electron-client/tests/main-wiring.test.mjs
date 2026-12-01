// A1: main.js wiring protection tests.
//
// Loads the real electron-client/main.js with a mocked electron module
// (via require.cache interception). The mock's safeStorage encryption mode
// is controlled by mockElectron.setV10Mode(bool).
//
// Calls the registered IPC handlers on darwin / win32 / linux and from
// trusted / untrusted senders.
//
// These tests must FAIL under both mutations:
//   * platform: process.platform  →  platform: 'linux'
//   * isTrustedSender: (...) => senderIsTrusted(...)  →  () => true
//
// Run with: node --test tests/main-wiring.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ELECTRON_CLIENT = path.resolve(import.meta.dirname, '..');
const MOCK_ELECTRON_PATH = path.join(import.meta.dirname, '__mock_electron.cjs');
const SERVER_ORIGIN = 'https://server.example';

const mockElectron = require(MOCK_ELECTRON_PATH);

// ---------------------------------------------------------------------------
// Intercept require('electron') so main.js loads with our mock.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Fake IPC event.
// ---------------------------------------------------------------------------

function senderEvent(frameUrl, isMainFrame = true) {
  const frame = frameUrl ? { url: frameUrl } : null;
  return {
    senderFrame: frame,
    sender: { mainFrame: isMainFrame ? frame : { url: 'about:blank' } },
  };
}

// ---------------------------------------------------------------------------
// Load main.js via require() with a given platform value.
// Returns handlers map and setCurrentServerOriginForTest.
// ---------------------------------------------------------------------------

async function loadMainWithPlatform(platform) {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    writable: false,
  });

  installMockElectron();

  // Clear cached modules so main.js re-runs with the new platform.
  for (const key of Object.keys(require.cache)) {
    if (key.endsWith('main.js') || key.endsWith('security-policy.js') || key.endsWith('identity-unlock-keys.js')) {
      delete require.cache[key];
    }
  }

  // Load via require() (not import) so we get direct access to exports.
  const mainModule = require(path.join(ELECTRON_CLIENT, 'main.js'));

  uninstallMockElectron();

  const handlers = new Map(mockElectron.__handlers);
  const setOrigin = mainModule.setCurrentServerOriginForTest;
  const isAllowed = mainModule.isAllowedNavigationUrl;
  return { handlers, setOrigin, isAllowed };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('main.js wiring: registers all three unlock-key IPC handlers', async () => {
  const { handlers } = await loadMainWithPlatform('linux');
  assert.ok(handlers.has('identity:store-unlock-key'), 'store handler registered');
  assert.ok(handlers.has('identity:get-unlock-key'), 'get handler registered');
  assert.ok(handlers.has('identity:clear-unlock-key'), 'clear handler registered');
});

test('main.js wiring: trusted sender on current server origin stores key (darwin)', async () => {
  const { handlers, setOrigin } = await loadMainWithPlatform('darwin');
  setOrigin(SERVER_ORIGIN);
  const storeHandler = handlers.get('identity:store-unlock-key');

  const event = senderEvent(SERVER_ORIGIN + '/');
  const result = await storeHandler(event, SERVER_ORIGIN, 'u1', 'key-darwin');
  assert.equal(result.success, true, JSON.stringify(result));
});

test('main.js wiring: trusted sender on current server origin stores key (win32)', async () => {
  const { handlers, setOrigin } = await loadMainWithPlatform('win32');
  setOrigin(SERVER_ORIGIN);
  const storeHandler = handlers.get('identity:store-unlock-key');

  const event = senderEvent(SERVER_ORIGIN + '/');
  const result = await storeHandler(event, SERVER_ORIGIN, 'u1', 'key-win32');
  assert.equal(result.success, true, JSON.stringify(result));
});

test('main.js wiring: linux rejects keys on unprotected storage (platform guard)', async () => {
  const { handlers, setOrigin } = await loadMainWithPlatform('linux');
  setOrigin(SERVER_ORIGIN);
  const storeHandler = handlers.get('identity:store-unlock-key');

  const event = senderEvent(SERVER_ORIGIN + '/');
  const result = await storeHandler(event, SERVER_ORIGIN, 'u1', 'key-linux');
  assert.equal(result.success, false, 'should fail on unprotected storage');
  assert.equal(result.error, 'OS-level secure storage is not available on this system.');
});

// ---------------------------------------------------------------------------
// Mutation detection: platform: process.platform  →  platform: 'linux'
// ---------------------------------------------------------------------------

test('MUTATION: darwin stores v10-encrypted key via real main.js wiring', async () => {
  // With v10Mode ON, mock safeStorage encrypts with 'v10|' prefix.
  // Without mutation: platform = process.platform = 'darwin', so:
  //   - hasUnprotectedStorage() = isUnprotectedStorageBackend('darwin', ...) = false
  //   - platform === 'linux' && hasV10Prefix() = false
  //   → key is stored successfully
  // With mutation: platform = 'linux' hardcoded, so:
  //   - platform === 'linux' && hasV10Prefix(encrypted) = true
  //   → key is rejected
  mockElectron.setV10Mode(true);
  try {
    const { handlers, setOrigin } = await loadMainWithPlatform('darwin');
    setOrigin(SERVER_ORIGIN);
    const storeHandler = handlers.get('identity:store-unlock-key');

    const event = senderEvent(SERVER_ORIGIN + '/');
    const result = await storeHandler(event, SERVER_ORIGIN, 'u1', 'key-v10-darwin');
    assert.equal(result.success, true, 'v10 key should be stored on darwin: ' + JSON.stringify(result));
  } finally {
    mockElectron.setV10Mode(false);
  }
});

// ---------------------------------------------------------------------------
// Mutation detection: isTrustedSender → () => true
// ---------------------------------------------------------------------------

test('MUTATION: untrusted sender is rejected via real main.js wiring (darwin)', async () => {
  // On darwin, hasUnprotectedStorage() = false, so the key passes the
  // keyring check and reaches isTrustedSender. An untrusted sender must
  // be rejected. With mutation (isTrustedSender = () => true), it would
  // be accepted instead.
  const { handlers, setOrigin } = await loadMainWithPlatform('darwin');
  setOrigin(SERVER_ORIGIN);
  const storeHandler = handlers.get('identity:store-unlock-key');

  const badEvent = senderEvent('https://evil.example.com/');
  const result = await storeHandler(badEvent, SERVER_ORIGIN, 'u1', 'key-evil');
  assert.equal(result.success, false, 'untrusted sender should be rejected');
  assert.equal(result.error, 'Origin mismatch');

  const getHandler = handlers.get('identity:get-unlock-key');
  assert.equal(await getHandler(badEvent, SERVER_ORIGIN, 'u1'), null);

  const clearHandler = handlers.get('identity:clear-unlock-key');
  assert.equal(await clearHandler(badEvent, SERVER_ORIGIN, 'u1'), false);
});

test('MUTATION: trusted sender is accepted via real main.js wiring (darwin)', async () => {
  const { handlers, setOrigin } = await loadMainWithPlatform('darwin');
  setOrigin(SERVER_ORIGIN);
  const storeHandler = handlers.get('identity:store-unlock-key');

  const event = senderEvent(SERVER_ORIGIN + '/');
  const result = await storeHandler(event, SERVER_ORIGIN, 'u1', 'key-trusted');
  assert.equal(result.success, true, JSON.stringify(result));
});

test('will-navigate: allows bundled app URL', async () => {
  const { isAllowed } = await loadMainWithPlatform('linux');
  assert.equal(isAllowed('wire-bundled://app/index.html', SERVER_ORIGIN), true);
});

test('will-navigate: blocks different wire-bundled host', async () => {
  const { isAllowed } = await loadMainWithPlatform('linux');
  assert.equal(isAllowed('wire-bundled://evil/index.html', SERVER_ORIGIN), false);
});

test('will-navigate: blocks http(s) URL', async () => {
  const { isAllowed } = await loadMainWithPlatform('linux');
  assert.equal(isAllowed('https://evil.example.com/', SERVER_ORIGIN), false);
  assert.equal(isAllowed('http://evil.example.com/', SERVER_ORIGIN), false);
});

test('will-navigate: blocks file: URL', async () => {
  const { isAllowed } = await loadMainWithPlatform('linux');
  assert.equal(isAllowed('file:///etc/passwd', SERVER_ORIGIN), false);
});

test('will-navigate: allows server origin', async () => {
  const { isAllowed } = await loadMainWithPlatform('linux');
  assert.equal(isAllowed(SERVER_ORIGIN + '/some/path', SERVER_ORIGIN), true);
});
