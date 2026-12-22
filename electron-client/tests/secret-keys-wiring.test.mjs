// Integration tests for ROADMAP 13.3a: bundled Secret Key storage wired
// through the REAL electron-client/main.js with the mocked Electron module,
// plus the preload bridge contract.
//
// Covers:
//   * exactly the three `identity:*-secret-key` channels are registered;
//   * bundled mode: only a top frame at wire-bundled://app with the current
//     server origin can store/read/clear a Secret Key, and the store is
//     `<userData>/identity-secret-keys.json` (never identity-unlock-keys.json);
//   * server pages, the connect screen, foreign/non-main frames and claimed
//     origin mismatches are refused without touching an existing record;
//   * non-bundled (server-loaded) mode refuses every sender, including the
//     app-origin URL, and writes nothing;
//   * unprotected Linux backends (basic_text/unknown) refuse storage, prune
//     stale v10 records, and never create a store file;
//   * Linux v10 ciphertext from safeStorage is refused even if the backend
//     reports protected;
//   * erase-local-data removes only the current origin's Secret Key records
//     and reports removed_secret_keys; plain forget keeps them;
//   * preload exposes storeSecretKey/getSecretKey/clearSecretKey on
//     electronAPI (never on wireClient/connect screen) with exact channel args;
//   * E2E reason logging is wired only for WIRE_E2E=1 + unpackaged.
//
// Run with: node --test tests/secret-keys-wiring.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.WIRE_PIN_RELAUNCH_DELAY_MS = '0';

const require = createRequire(import.meta.url);
const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');
const MOCK_ELECTRON_PATH = path.join(import.meta.dirname, '__mock_electron.cjs');
const mockElectron = require(MOCK_ELECTRON_PATH);
const { secretKeyRecordId, SECURE_STORAGE_UNAVAILABLE } = require('../secret-keys.js');
const { unlockKeyRecordId } = require('../identity-unlock-keys.js');
const { clearSessionRegistry } = require('../server-session.js');

const ORIGIN = 'https://server.example';
const OTHER_ORIGIN = 'https://other.example';
const APP_ORIGIN = 'wire-bundled://app';
const KEY = 'WSK1-MAIN-WIRING-AAAA-BBBB-CCCC';
const SECRET_FILE = 'identity-secret-keys.json';
const UNLOCK_FILE = 'identity-unlock-keys.json';
const CONFIG_FILE = 'server-config.json';
const PINS_FILE = 'pins.json';
const VALID_PIN = 'sha256/' + 'A'.repeat(43) + '=';

function senderEvent(url, isMainFrame = true) {
  const frame = url ? { url } : null;
  return {
    senderFrame: frame,
    sender: { mainFrame: isMainFrame ? frame : { url: 'about:blank' } },
  };
}

const APP_EVENT = senderEvent(APP_ORIGIN + '/index.html');
const APP_JS_EVENT = senderEvent(APP_ORIGIN + '/js/app.js');
const SERVER_EVENT = senderEvent(ORIGIN + '/index.html');
const OTHER_SERVER_EVENT = senderEvent(OTHER_ORIGIN + '/index.html');
const CONNECT_SCREEN_PATH = path.join(CLIENT_ROOT, 'renderer', 'connect.html');
const CONNECT_EVENT = senderEvent(pathToFileURL(CONNECT_SCREEN_PATH).href);

function tmpUserData(prefix = 'wire-13-3a-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Base64 ciphertext in the shape the default mock safeStorage produces. */
function encCipher(text) {
  return Buffer.from('enc:' + text).toString('base64');
}

/** Linux-unprotected v10 ciphertext (base64). */
function v10Cipher(text) {
  return Buffer.concat([Buffer.from('v10'), Buffer.from(text)]).toString('base64');
}

function pinEntry(spki = VALID_PIN) {
  return { spki, pinnedAt: '2026-01-01T00:00:00.000Z', source: 'manual' };
}

async function settle(ms = 5) {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

function installMockElectron() {
  const electronResolve = require.resolve('electron', { paths: [CLIENT_ROOT] });
  require.cache[electronResolve] = {
    id: electronResolve,
    filename: electronResolve,
    loaded: true,
    exports: mockElectron,
  };
}

function uninstallMockElectron() {
  const electronResolve = require.resolve('electron', { paths: [CLIENT_ROOT] });
  delete require.cache[electronResolve];
}

function clearMainCache() {
  for (const key of Object.keys(require.cache)) {
    if (
      key.endsWith('main.js') ||
      key.endsWith('security-policy.js') ||
      key.endsWith('identity-unlock-keys.js') ||
      key.endsWith('secret-keys.js')
    ) {
      delete require.cache[key];
    }
  }
}

/**
 * Load the real main.js against a fresh mock Electron state and run `fn`.
 * Restores argv/env/mock fields and the require cache even on failure.
 */
async function withMain(
  { bundled = true, userData, safeStorage = {}, e2e = false, packaged = false },
  fn
) {
  const previousArgv = process.argv;
  const hadWireE2E = Object.prototype.hasOwnProperty.call(process.env, 'WIRE_E2E');
  const previousWireE2E = process.env.WIRE_E2E;
  const previousPackaged = mockElectron.app.isPackaged;
  const previousGetPath = mockElectron.app.getPath;
  const previousSafeStorage = { ...mockElectron.safeStorage };
  const previousConsoleLog = console.log;
  const logs = [];

  try {
    process.argv = bundled ? ['electron', '--wire-bundled-client'] : ['electron'];
    if (e2e) process.env.WIRE_E2E = '1';
    else delete process.env.WIRE_E2E;
    mockElectron.app.isPackaged = packaged;
    mockElectron.app.getPath = () => userData;
    Object.assign(mockElectron.safeStorage, safeStorage);

    mockElectron.ipcMain.handlers.clear();
    mockElectron.BrowserWindow.instances.length = 0;
    mockElectron.protocol.handlers.clear();
    mockElectron.session.resetSessions();
    mockElectron.net.requests.length = 0;
    mockElectron.net._autoVerify = null;
    mockElectron.app.relaunchCalls.length = 0;
    mockElectron.app.exitCalls.length = 0;
    clearSessionRegistry();
    installMockElectron();
    clearMainCache();

    console.log = (...args) => logs.push(args.map(String).join(' '));
    const mainModule = require(path.join(CLIENT_ROOT, 'main.js'));
    await settle(5);
    const handlers = new Map(mockElectron.ipcMain.handlers);
    const setOrigin = mainModule.setCurrentServerOriginForTest;
    return await fn({ handlers, setOrigin, mainModule, logs });
  } finally {
    console.log = previousConsoleLog;
    uninstallMockElectron();
    process.argv = previousArgv;
    if (hadWireE2E) process.env.WIRE_E2E = previousWireE2E;
    else delete process.env.WIRE_E2E;
    mockElectron.app.isPackaged = previousPackaged;
    mockElectron.app.getPath = previousGetPath;
    Object.assign(mockElectron.safeStorage, previousSafeStorage);
  }
}

function handler(handlers, name) {
  const fn = handlers.get(name);
  assert.equal(typeof fn, 'function', `${name} handler must be registered`);
  return fn;
}

// ---------------------------------------------------------------------------
// IPC registration and filename separation
// ---------------------------------------------------------------------------

test('wiring: main.js registers exactly the three Secret Key IPC channels', async () => {
  const userData = tmpUserData();
  try {
    await withMain({ userData }, async ({ handlers, mainModule }) => {
      assert.equal(mainModule.isBundledMode(), true);
      const secretChannels = [...handlers.keys()].filter((name) => /secret/i.test(name)).sort();
      assert.deepEqual(secretChannels, [
        'identity:clear-secret-key',
        'identity:get-secret-key',
        'identity:store-secret-key',
      ]);
      for (const name of secretChannels) {
        assert.equal(typeof handlers.get(name), 'function', name);
      }
      // The sibling unlock-key channels remain registered and unchanged.
      for (const name of [
        'identity:store-unlock-key',
        'identity:get-unlock-key',
        'identity:clear-unlock-key',
      ]) {
        assert.equal(typeof handlers.get(name), 'function', name);
      }
    });
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('wiring bundled: trusted app frame stores, reads and clears only its origin/username record; unlock-key file untouched', async () => {
  const userData = tmpUserData();
  try {
    await withMain(
      {
        userData,
        safeStorage: { getSelectedStorageBackend: () => 'gnome_libsecret' },
      },
      async ({ handlers, setOrigin }) => {
        setOrigin(ORIGIN);
        const secretFile = path.join(userData, SECRET_FILE);
        const unlockFile = path.join(userData, UNLOCK_FILE);
        const unlockSeed = { [unlockKeyRecordId(ORIGIN, '7')]: 'unlock-cipher-sentinel' };
        writeJson(unlockFile, unlockSeed);

        const store = handler(handlers, 'identity:store-secret-key');
        const get = handler(handlers, 'identity:get-secret-key');
        const clear = handler(handlers, 'identity:clear-secret-key');

        const stored = await store(APP_EVENT, ORIGIN, '  Alice  ', KEY);
        assert.deepEqual(stored, { success: true });

        const aliceId = secretKeyRecordId(ORIGIN, 'alice');
        assert.deepEqual(readJson(secretFile), { [aliceId]: encCipher(KEY) });
        assert.equal(
          fs.readFileSync(secretFile, 'utf8').includes(KEY),
          false,
          'the raw store never contains the plaintext Secret Key'
        );
        // The secret store never reuses or modifies identity-unlock-keys.json.
        assert.deepEqual(readJson(unlockFile), unlockSeed);

        // Seeds for other usernames/origins prove clear only removes the target.
        const bobId = secretKeyRecordId(ORIGIN, 'bob');
        const otherAliceId = secretKeyRecordId(OTHER_ORIGIN, 'alice');
        writeJson(secretFile, {
          [aliceId]: encCipher(KEY),
          [bobId]: encCipher('bob-key'),
          [otherAliceId]: encCipher('other-origin-key'),
        });

        assert.deepEqual(await get(APP_JS_EVENT, ORIGIN, 'ALICE'), { secretKey: KEY });

        const cleared = await clear(APP_EVENT, ORIGIN, ' aLiCe\t');
        assert.equal(cleared, true);
        assert.deepEqual(readJson(secretFile), {
          [bobId]: encCipher('bob-key'),
          [otherAliceId]: encCipher('other-origin-key'),
        });
        assert.equal(await get(APP_EVENT, ORIGIN, 'alice'), null);
        assert.deepEqual(readJson(unlockFile), unlockSeed);
      }
    );
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Trust model: bundled mode refusals
// ---------------------------------------------------------------------------

test('wiring bundled: server pages, connect screen, foreign hosts, subframes and origin mismatches are refused without store access', async () => {
  const userData = tmpUserData();
  try {
    await withMain(
      {
        userData,
        safeStorage: { getSelectedStorageBackend: () => 'gnome_libsecret' },
      },
      async ({ handlers, setOrigin }) => {
        setOrigin(ORIGIN);
        const secretFile = path.join(userData, SECRET_FILE);
        const aliceId = secretKeyRecordId(ORIGIN, 'alice');
        const otherAliceId = secretKeyRecordId(OTHER_ORIGIN, 'alice');
        const initialStore = {
          [aliceId]: encCipher('existing-alice'),
          [otherAliceId]: encCipher('other-origin-alice'),
        };
        writeJson(secretFile, initialStore);
        const rawBefore = fs.readFileSync(secretFile, 'utf8');

        const store = handler(handlers, 'identity:store-secret-key');
        const get = handler(handlers, 'identity:get-secret-key');
        const clear = handler(handlers, 'identity:clear-secret-key');

        const untrustedEvents = [
          ['server page root', SERVER_EVENT],
          ['server page nested', senderEvent(ORIGIN + '/js/app.js')],
          ['server page other host', OTHER_SERVER_EVENT],
          ['connect screen', CONNECT_EVENT],
          ['foreign wire-bundled host', senderEvent('wire-bundled://evil/index.html')],
          ['bundled app with port', senderEvent('wire-bundled://app:8443/index.html')],
          ['non-main app frame', senderEvent(APP_ORIGIN + '/index.html', false)],
          ['malformed sender URL', senderEvent('not-a-url')],
          ['missing sender frame', senderEvent(null)],
        ];
        for (const [label, event] of untrustedEvents) {
          assert.deepEqual(
            await store(event, ORIGIN, 'alice', KEY),
            { success: false, error: 'Origin mismatch' },
            `${label}: store`
          );
          assert.equal(await get(event, ORIGIN, 'alice'), null, `${label}: get`);
          assert.equal(await clear(event, ORIGIN, 'alice'), false, `${label}: clear`);
          assert.equal(
            fs.readFileSync(secretFile, 'utf8'),
            rawBefore,
            `${label}: refused calls must not overwrite or delete the record`
          );
        }

        // Trusted top frame, but the claimed origin does not exactly match
        // the server main is connected to.
        const badClaims = [
          OTHER_ORIGIN,
          ORIGIN + '/',
          ORIGIN.toUpperCase(),
          ORIGIN + '.evil',
          '',
          null,
          undefined,
          123,
        ];
        for (const claimed of badClaims) {
          assert.deepEqual(
            await store(APP_EVENT, claimed, 'alice', KEY),
            { success: false, error: 'Origin mismatch' },
            `claim ${String(claimed)}: store`
          );
          assert.equal(await get(APP_EVENT, claimed, 'alice'), null, `claim ${String(claimed)}: get`);
          assert.equal(
            await clear(APP_EVENT, claimed, 'alice'),
            false,
            `claim ${String(claimed)}: clear`
          );
          assert.equal(fs.readFileSync(secretFile, 'utf8'), rawBefore);
        }

        // No connected server origin: refused even for the app frame.
        setOrigin(null);
        assert.deepEqual(await store(APP_EVENT, ORIGIN, 'alice', KEY), {
          success: false,
          error: 'Origin mismatch',
        });
        assert.equal(await get(APP_EVENT, ORIGIN, 'alice'), null);
        assert.equal(await clear(APP_EVENT, ORIGIN, 'alice'), false);
        setOrigin(ORIGIN);

        // Shape validation is enforced before any store access; a refused
        // call must not overwrite the existing record.
        assert.deepEqual(await store(APP_EVENT, ORIGIN, '   ', KEY), {
          success: false,
          error: 'Invalid username',
        });
        assert.deepEqual(await store(APP_EVENT, ORIGIN, 'alice', 'not a valid key!'), {
          success: false,
          error: 'Invalid secret key',
        });
        assert.deepEqual(await store(APP_EVENT, ORIGIN, 'alice', 'A'.repeat(65)), {
          success: false,
          error: 'Invalid secret key',
        });
        assert.equal(fs.readFileSync(secretFile, 'utf8'), rawBefore);

        // The existing record survived every refused attempt and is readable
        // from the trusted app frame on the current origin.
        assert.deepEqual(await get(APP_EVENT, ORIGIN, 'alice'), {
          secretKey: 'existing-alice',
        });
      }
    );
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('wiring server-loaded mode: all three Secret Key handlers refuse every sender with matching origin and write nothing', async () => {
  const userData = tmpUserData();
  try {
    await withMain(
      {
        bundled: false,
        userData,
        safeStorage: { getSelectedStorageBackend: () => 'gnome_libsecret' },
      },
      async ({ handlers, setOrigin, mainModule }) => {
        assert.equal(mainModule.isBundledMode(), false);
        setOrigin(ORIGIN);
        const secretFile = path.join(userData, SECRET_FILE);
        const unlockFile = path.join(userData, UNLOCK_FILE);
        const initialStore = {
          [secretKeyRecordId(ORIGIN, 'alice')]: encCipher('existing-alice'),
          [secretKeyRecordId(OTHER_ORIGIN, 'alice')]: encCipher('other-origin-alice'),
        };
        const unlockSeed = { [unlockKeyRecordId(ORIGIN, '7')]: 'unlock-cipher-sentinel' };
        writeJson(secretFile, initialStore);
        writeJson(unlockFile, unlockSeed);
        const rawBefore = fs.readFileSync(secretFile, 'utf8');

        const store = handler(handlers, 'identity:store-secret-key');
        const get = handler(handlers, 'identity:get-secret-key');
        const clear = handler(handlers, 'identity:clear-secret-key');

        // Even an event whose URL is the bundled app origin is refused while
        // the app is not in bundled mode, and a remote server page with the
        // matching origin is refused too.
        const events = [
          ['app-origin URL', APP_EVENT],
          ['remote server page', SERVER_EVENT],
          ['connect screen', CONNECT_EVENT],
        ];
        for (const [label, event] of events) {
          assert.deepEqual(
            await store(event, ORIGIN, 'alice', KEY),
            { success: false, error: 'Origin mismatch' },
            `${label}: store existing`
          );
          assert.deepEqual(
            await store(event, ORIGIN, 'new-user', KEY),
            { success: false, error: 'Origin mismatch' },
            `${label}: store new`
          );
          assert.equal(await get(event, ORIGIN, 'alice'), null, `${label}: get`);
          assert.equal(await clear(event, ORIGIN, 'alice'), false, `${label}: clear`);
          assert.equal(
            fs.readFileSync(secretFile, 'utf8'),
            rawBefore,
            `${label}: server-loaded mode must write nothing`
          );
          assert.deepEqual(readJson(unlockFile), unlockSeed);
        }
      }
    );

    // Empty store: refused calls must not create identity-secret-keys.json.
    const emptyUserData = tmpUserData();
    try {
      await withMain(
        {
          bundled: false,
          userData: emptyUserData,
          safeStorage: { getSelectedStorageBackend: () => 'gnome_libsecret' },
        },
        async ({ handlers, setOrigin }) => {
          setOrigin(ORIGIN);
          const secretFile = path.join(emptyUserData, SECRET_FILE);
          const store = handler(handlers, 'identity:store-secret-key');
          assert.deepEqual(await store(APP_EVENT, ORIGIN, 'alice', KEY), {
            success: false,
            error: 'Origin mismatch',
          });
          assert.equal(fs.existsSync(secretFile), false);
        }
      );
    } finally {
      fs.rmSync(emptyUserData, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Unprotected backends and v10 ciphertext
// ---------------------------------------------------------------------------

test(
  'wiring bundled: basic_text and unknown backends refuse storage, prune stale v10 records and never create a store',
  { skip: process.platform !== 'linux' },
  async () => {
    for (const backend of ['basic_text', 'unknown']) {
      const userData = tmpUserData();
      try {
        await withMain(
          {
            userData,
            safeStorage: { getSelectedStorageBackend: () => backend },
          },
          async ({ handlers, setOrigin }) => {
            setOrigin(ORIGIN);
            const secretFile = path.join(userData, SECRET_FILE);
            const legacyId = secretKeyRecordId(ORIGIN, 'legacy');
            const bobId = secretKeyRecordId(ORIGIN, 'bob');
            writeJson(secretFile, {
              [legacyId]: v10Cipher('legacy-key'),
              [bobId]: encCipher('bob-key'),
            });

            const store = handler(handlers, 'identity:store-secret-key');
            const get = handler(handlers, 'identity:get-secret-key');
            const clear = handler(handlers, 'identity:clear-secret-key');

            // A read prunes stale v10 records and refuses to serve anything
            // from an unprotected backend (the non-v10 record stays on disk
            // but is never returned).
            assert.equal(await get(APP_EVENT, ORIGIN, 'legacy'), null, backend);
            assert.deepEqual(readJson(secretFile), { [bobId]: encCipher('bob-key') }, backend);
            assert.equal(await get(APP_EVENT, ORIGIN, 'bob'), null, backend);

            // No new record is written anywhere on an unprotected backend.
            assert.deepEqual(await store(APP_EVENT, ORIGIN, 'carol', KEY), {
              success: false,
              error: SECURE_STORAGE_UNAVAILABLE,
            });
            assert.deepEqual(readJson(secretFile), { [bobId]: encCipher('bob-key') }, backend);
            assert.equal(readJson(secretFile)[secretKeyRecordId(ORIGIN, 'carol')], undefined);

            // Forget (clear) does not need the backend; it removes only the
            // requested local record.
            assert.equal(await clear(APP_EVENT, ORIGIN, 'bob'), true, backend);
            assert.deepEqual(readJson(secretFile), {}, backend);
          }
        );
      } finally {
        fs.rmSync(userData, { recursive: true, force: true });
      }

      // With no existing store, a refused store/get must not create the file.
      const emptyUserData = tmpUserData();
      try {
        await withMain(
          {
            userData: emptyUserData,
            safeStorage: { getSelectedStorageBackend: () => backend },
          },
          async ({ handlers, setOrigin }) => {
            setOrigin(ORIGIN);
            const secretFile = path.join(emptyUserData, SECRET_FILE);
            const store = handler(handlers, 'identity:store-secret-key');
            const get = handler(handlers, 'identity:get-secret-key');
            assert.deepEqual(await store(APP_EVENT, ORIGIN, 'alice', KEY), {
              success: false,
              error: SECURE_STORAGE_UNAVAILABLE,
            });
            assert.equal(await get(APP_EVENT, ORIGIN, 'alice'), null);
            assert.equal(fs.existsSync(secretFile), false, backend);
          }
        );
      } finally {
        fs.rmSync(emptyUserData, { recursive: true, force: true });
      }
    }
  }
);

test(
  'wiring bundled: Linux v10 ciphertext from safeStorage is refused even when the backend reports protected',
  { skip: process.platform !== 'linux' },
  async () => {
    const userData = tmpUserData();
    try {
      await withMain(
        {
          userData,
          safeStorage: {
            getSelectedStorageBackend: () => 'gnome_libsecret',
            encryptStringAsync: async (plain) =>
              Buffer.concat([Buffer.from('v10'), Buffer.from(String(plain))]),
          },
        },
        async ({ handlers, setOrigin }) => {
          setOrigin(ORIGIN);
          const secretFile = path.join(userData, SECRET_FILE);
          const store = handler(handlers, 'identity:store-secret-key');
          const get = handler(handlers, 'identity:get-secret-key');
          assert.deepEqual(await store(APP_EVENT, ORIGIN, 'alice', KEY), {
            success: false,
            error: SECURE_STORAGE_UNAVAILABLE,
          });
          assert.equal(fs.existsSync(secretFile), false);
          assert.equal(await get(APP_EVENT, ORIGIN, 'alice'), null);
          assert.equal(fs.existsSync(secretFile), false);
        }
      );
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  }
);

// ---------------------------------------------------------------------------
// Preload bridge
// ---------------------------------------------------------------------------

const PRELOAD_PATH = path.join(CLIENT_ROOT, 'preload.js');

function loadPreload({ protocol, argv = ['electron'] }) {
  const exposed = new Map();
  const invokes = [];
  const electronResolve = require.resolve('electron', { paths: [CLIENT_ROOT] });
  const previousElectronCache = require.cache[electronResolve];
  const previousPreloadCache = require.cache[PRELOAD_PATH];
  const previousWindow = global.window;
  const previousArgv = process.argv;

  require.cache[electronResolve] = {
    id: electronResolve,
    filename: electronResolve,
    loaded: true,
    exports: {
      contextBridge: {
        exposeInMainWorld: (key, value) => exposed.set(key, value),
      },
      ipcRenderer: {
        invoke: (channel, ...args) => {
          invokes.push([channel, ...args]);
          return Promise.resolve({ channel, args });
        },
        send: () => {},
        sendSync: () => null,
        on: () => {},
      },
    },
  };
  delete require.cache[PRELOAD_PATH];
  global.window = { location: { protocol } };
  process.argv = argv;
  try {
    require(PRELOAD_PATH);
  } finally {
    process.argv = previousArgv;
    global.window = previousWindow;
    delete require.cache[PRELOAD_PATH];
    if (previousPreloadCache) require.cache[PRELOAD_PATH] = previousPreloadCache;
    if (previousElectronCache) require.cache[electronResolve] = previousElectronCache;
    else delete require.cache[electronResolve];
  }
  return { exposed, invokes };
}

test('preload: electronAPI exposes the three Secret Key methods on their exact channels; connect screen and wireHost expose none', async () => {
  for (const protocol of ['wire-bundled:', 'https:']) {
    const { exposed, invokes } = loadPreload({ protocol });
    const api = exposed.get('electronAPI');
    assert.ok(api, `${protocol}: electronAPI must be exposed`);

    const secretMethods = Object.keys(api).filter((key) => /secret/i.test(key)).sort();
    assert.deepEqual(
      secretMethods,
      ['clearSecretKey', 'getSecretKey', 'storeSecretKey'],
      `${protocol}: only the three Secret Key methods are added`
    );
    for (const existing of [
      'storeIdentityUnlockKey',
      'getIdentityUnlockKey',
      'clearIdentityUnlockKey',
    ]) {
      assert.equal(typeof api[existing], 'function', `${protocol}: ${existing} intact`);
    }

    assert.deepEqual(await api.storeSecretKey(ORIGIN, 'alice', KEY), {
      channel: 'identity:store-secret-key',
      args: [ORIGIN, 'alice', KEY],
    });
    assert.deepEqual(await api.getSecretKey(ORIGIN, 'alice'), {
      channel: 'identity:get-secret-key',
      args: [ORIGIN, 'alice'],
    });
    assert.deepEqual(await api.clearSecretKey(ORIGIN, 'alice'), {
      channel: 'identity:clear-secret-key',
      args: [ORIGIN, 'alice'],
    });
    assert.deepEqual(invokes, [
      ['identity:store-secret-key', ORIGIN, 'alice', KEY],
      ['identity:get-secret-key', ORIGIN, 'alice'],
      ['identity:clear-secret-key', ORIGIN, 'alice'],
    ]);
  }

  // The local connect screen (file:) gets only wireClient; Secret Key IPC is
  // never exposed there. The e2e wireHost surface also adds no Secret Key API.
  const fileBridge = loadPreload({
    protocol: 'file:',
    argv: ['electron', '--wire-bundled-client', '--wire-server-endpoint=' + ORIGIN],
  });
  assert.equal(fileBridge.exposed.has('electronAPI'), false);
  assert.equal(fileBridge.exposed.has('wireHost'), false);
  assert.equal(fileBridge.exposed.has('wireClient'), true);
  const wireClient = fileBridge.exposed.get('wireClient');
  assert.deepEqual(Object.keys(wireClient).filter((key) => /secret/i.test(key)), []);
  for (const [name, value] of fileBridge.exposed) {
    if (value && typeof value === 'object') {
      assert.deepEqual(
        Object.keys(value).filter((key) => /secret/i.test(key)),
        [],
        `${name} must not expose Secret Key methods`
      );
    }
  }

  const bundledHost = loadPreload({
    protocol: 'wire-bundled:',
    argv: [
      'electron',
      '--wire-bundled-client',
      '--wire-server-endpoint=' + ORIGIN,
      '--wire-e2e',
    ],
  });
  assert.equal(bundledHost.exposed.has('wireHost'), true);
  assert.equal(bundledHost.exposed.has('electronAPI'), true);
  assert.deepEqual(
    Object.keys(bundledHost.exposed.get('wireHost')).filter((key) => /secret/i.test(key)),
    []
  );
});

// ---------------------------------------------------------------------------
// E2E reason logging wiring
// ---------------------------------------------------------------------------

test('wiring: Secret Key refusal reasons go through e2eLog only when WIRE_E2E=1 and unpackaged', async () => {
  const userData = tmpUserData();
  const unavailableStorage = {
    getSelectedStorageBackend: () => 'gnome_libsecret',
    isAsyncEncryptionAvailable: async () => false,
  };
  try {
    const unpackagedLogs = await withMain(
      { userData, e2e: true, packaged: false, safeStorage: unavailableStorage },
      async ({ handlers, setOrigin, logs }) => {
        setOrigin(ORIGIN);
        const store = handler(handlers, 'identity:store-secret-key');
        const get = handler(handlers, 'identity:get-secret-key');
        const clear = handler(handlers, 'identity:clear-secret-key');
        await store(SERVER_EVENT, ORIGIN, 'alice', KEY);
        await get(SERVER_EVENT, ORIGIN, 'alice');
        await clear(SERVER_EVENT, ORIGIN, 'alice');
        await store(APP_EVENT, ORIGIN, 'alice', KEY);
        await get(APP_EVENT, ORIGIN, 'alice');
        return logs.slice();
      }
    );
    const secretLines = unpackagedLogs.filter(
      (line) =>
        line.includes('identity-store-secret-key-false') ||
        line.includes('identity-get-secret-key-null') ||
        line.includes('identity-clear-secret-key-false')
    );
    assert.equal(secretLines.length, 5, JSON.stringify(unpackagedLogs));
    assert.equal(
      secretLines[0],
      '[e2e] identity-store-secret-key-false reason=untrusted-sender'
    );
    assert.equal(
      secretLines[1],
      '[e2e] identity-get-secret-key-null reason=untrusted-sender'
    );
    assert.equal(
      secretLines[2],
      '[e2e] identity-clear-secret-key-false reason=untrusted-sender'
    );
    assert.match(
      secretLines[3],
      /^\[e2e\] identity-store-secret-key-false reason=async-unavailable available=false ms_since_app_ready=\d+$/
    );
    assert.match(
      secretLines[4],
      /^\[e2e\] identity-get-secret-key-null reason=async-unavailable available=false ms_since_app_ready=\d+$/
    );
    const elapsed = Number(secretLines[3].match(/ms_since_app_ready=(\d+)$/)[1]);
    assert.ok(Number.isInteger(elapsed) && elapsed >= 0);
    for (const line of secretLines) {
      assert.equal(line.includes(KEY), false, 'reason line leaks key');
      // Host/scheme markers separately (CodeQL-safe, as in unlock-key tests).
      assert.equal(line.includes('server'), false, 'reason line leaks origin host');
      assert.equal(line.includes('://'), false, 'reason line leaks origin scheme');
      assert.equal(line.includes('alice'), false, 'reason line leaks username');
    }

    // Packaged app: WIRE_E2E=1 alone must not enable reason logging.
    const packagedLogs = await withMain(
      { userData, e2e: true, packaged: true, safeStorage: unavailableStorage },
      async ({ handlers, setOrigin, logs }) => {
        setOrigin(ORIGIN);
        const store = handler(handlers, 'identity:store-secret-key');
        const get = handler(handlers, 'identity:get-secret-key');
        await store(SERVER_EVENT, ORIGIN, 'alice', KEY);
        await get(APP_EVENT, ORIGIN, 'alice');
        return logs.slice();
      }
    );
    assert.deepEqual(
      packagedLogs.filter(
        (line) => /secret-key/.test(line) || line.includes('[e2e]')
      ),
      []
    );

    // WIRE_E2E unset: unpackaged app must not enable reason logging either.
    const offLogs = await withMain(
      { userData, e2e: false, packaged: false, safeStorage: unavailableStorage },
      async ({ handlers, setOrigin, logs }) => {
        setOrigin(ORIGIN);
        const store = handler(handlers, 'identity:store-secret-key');
        const get = handler(handlers, 'identity:get-secret-key');
        await store(SERVER_EVENT, ORIGIN, 'alice', KEY);
        await get(APP_EVENT, ORIGIN, 'alice');
        return logs.slice();
      }
    );
    assert.deepEqual(
      offLogs.filter((line) => /secret-key/.test(line) || line.includes('[e2e]')),
      []
    );
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Erase-local-data and plain forget integration
// ---------------------------------------------------------------------------

test('wiring bundled erase: removes only this origin Secret Key records, reports removed_secret_keys, keeps other origins', async () => {
  const userData = tmpUserData();
  try {
    await withMain(
      {
        userData,
        safeStorage: { getSelectedStorageBackend: () => 'gnome_libsecret' },
      },
      async ({ handlers, setOrigin }) => {
        setOrigin(ORIGIN);
        const secretFile = path.join(userData, SECRET_FILE);
        const unlockFile = path.join(userData, UNLOCK_FILE);
        const configFile = path.join(userData, CONFIG_FILE);
        const pinsFile = path.join(userData, PINS_FILE);

        writeJson(configFile, { serverUrl: ORIGIN });
        writeJson(pinsFile, {
          [ORIGIN]: pinEntry(),
          [OTHER_ORIGIN]: pinEntry('sha256/' + 'B'.repeat(43) + '='),
        });
        const seedSecrets = {
          [secretKeyRecordId(ORIGIN, 'alice')]: encCipher('alice-key'),
          [secretKeyRecordId(ORIGIN, 'bob')]: encCipher('bob-key'),
          [secretKeyRecordId(OTHER_ORIGIN, 'alice')]: encCipher('other-origin-key'),
          [secretKeyRecordId('https://server.example.evil', 'alice')]: encCipher('evil-prefix-key'),
        };
        const seedUnlock = {
          [unlockKeyRecordId(ORIGIN, 'u1')]: 'unlock-this-origin',
          [unlockKeyRecordId(OTHER_ORIGIN, 'u1')]: 'unlock-other-origin',
        };
        writeJson(secretFile, seedSecrets);
        writeJson(unlockFile, seedUnlock);
        const rawBefore = fs.readFileSync(secretFile, 'utf8');

        const erase = handler(handlers, 'server:erase-local-data');

        // Typed-host mismatch must change nothing, including the secret store.
        const refused = await erase(CONNECT_EVENT, 'wrong.example');
        assert.equal(refused.success, false);
        assert.equal(refused.code, 'CONFIRMATION_MISMATCH');
        assert.equal(fs.readFileSync(secretFile, 'utf8'), rawBefore);
        assert.deepEqual(readJson(unlockFile), seedUnlock);
        assert.equal(mockElectron.app.relaunchCalls.length, 0);

        mockElectron.app.relaunchCalls.length = 0;
        mockElectron.app.exitCalls.length = 0;
        const result = await erase(CONNECT_EVENT, 'server.example');
        await settle(20);

        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(result.erased, true);
        assert.equal(result.removed_secret_keys, 2);
        assert.equal(result.removed_unlock_keys, 1);
        assert.equal(result.removed_pins, 1);
        assert.ok(
          result.data_destroyed.some((item) => /remembered secret keys/i.test(item)),
          JSON.stringify(result.data_destroyed)
        );

        // Current origin's records gone; other origin and prefix-collision
        // hosts kept byte-for-byte.
        const remainingSecrets = readJson(secretFile);
        assert.deepEqual(remainingSecrets, {
          [secretKeyRecordId(OTHER_ORIGIN, 'alice')]: encCipher('other-origin-key'),
          [secretKeyRecordId('https://server.example.evil', 'alice')]: encCipher('evil-prefix-key'),
        });
        assert.deepEqual(readJson(unlockFile), {
          [unlockKeyRecordId(OTHER_ORIGIN, 'u1')]: 'unlock-other-origin',
        });
        assert.equal(fs.existsSync(configFile), false);
        assert.deepEqual(Object.keys(readJson(pinsFile)), [OTHER_ORIGIN]);
        assert.equal(mockElectron.app.relaunchCalls.length, 1);
        assert.equal(mockElectron.app.exitCalls.length, 1);
      }
    );
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('wiring bundled: plain forget keeps stored Secret Key records (only erase removes them)', async () => {
  const userData = tmpUserData();
  try {
    await withMain(
      {
        userData,
        safeStorage: { getSelectedStorageBackend: () => 'gnome_libsecret' },
      },
      async ({ handlers, setOrigin }) => {
        setOrigin(ORIGIN);
        const secretFile = path.join(userData, SECRET_FILE);
        const unlockFile = path.join(userData, UNLOCK_FILE);
        const configFile = path.join(userData, CONFIG_FILE);
        const pinsFile = path.join(userData, PINS_FILE);
        writeJson(configFile, { serverUrl: ORIGIN });
        writeJson(pinsFile, {
          [ORIGIN]: pinEntry(),
          [OTHER_ORIGIN]: pinEntry('sha256/' + 'B'.repeat(43) + '='),
        });
        const seedSecrets = {
          [secretKeyRecordId(ORIGIN, 'alice')]: encCipher('alice-key'),
          [secretKeyRecordId(OTHER_ORIGIN, 'alice')]: encCipher('other-origin-key'),
        };
        const seedUnlock = {
          [unlockKeyRecordId(ORIGIN, 'u1')]: 'unlock-this-origin',
        };
        writeJson(secretFile, seedSecrets);
        writeJson(unlockFile, seedUnlock);
        const rawSecretsBefore = fs.readFileSync(secretFile, 'utf8');

        const result = await handler(handlers, 'server:forget')(CONNECT_EVENT);
        await settle(20);
        assert.equal(result.forgotten, true);
        assert.equal(result.restarting, true);
        assert.deepEqual(readJson(secretFile), seedSecrets);
        assert.equal(fs.readFileSync(secretFile, 'utf8'), rawSecretsBefore);
        assert.deepEqual(readJson(unlockFile), seedUnlock);
        assert.equal(fs.existsSync(configFile), false);
        assert.deepEqual(Object.keys(readJson(pinsFile)), [OTHER_ORIGIN]);
      }
    );
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});
