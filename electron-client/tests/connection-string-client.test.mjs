// Unit tests for roadmap 10.3 desktop behaviour, driven through the REAL
// main.js with the mocked Electron module:
//   * the client copy of the connection-string format agrees with the server
//     copy (shared vectors, cross-check),
//   * one input accepts a full connection string and pins exactly the key it
//     carries; a wrong pin stores nothing and never restarts,
//   * an invite survives the pin restart through inherited environment only:
//     it is loaded once as #invite=, never written to any userData file and
//     never logged,
//   * PIN_NOT_NEEDED: a public-CA certificate is never pinned,
//   * TOFU confirmation is bound to the displayed key (a re-key between display
//     and confirmation is refused),
//   * "forget and erase local data" clears the stable partition storage,
//     the pin/config and only this origin's unlock keys, then restarts once;
//     plain forget keeps everything but the pin/config,
//   * AppImage relaunch goes through $APPIMAGE, because the inner execPath is
//     gone after exit.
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
const REPO_ROOT = path.resolve(CLIENT_ROOT, '..');
const MOCK_ELECTRON_PATH = path.join(import.meta.dirname, '__mock_electron.cjs');
const mockElectron = require(MOCK_ELECTRON_PATH);
const clientConnectionString = require('../connection-string.js');
const {
  buildConnectionString,
  parseConnectionString,
  parseServerInput,
  formatReadableSpkiPin,
} = clientConnectionString;
const { partitionNameForServer, clearSessionRegistry } = require('../server-session.js');
const { spkiPinFromCertificatePem } = require('../pin-decision.js');
const { clearUnlockKeysForOrigin, unlockKeyRecordId } = require('../identity-unlock-keys.js');
const { generateSelfSignedCert } = require(path.join(REPO_ROOT, 'utils', 'tlsSetup.js'));

const VECTORS = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'tests', 'fixtures', 'connection-string-vectors.json'), 'utf8')
);
const ORIGIN = 'https://127.0.0.1:9443';
const PARTITION = partitionNameForServer(ORIGIN);
const OTHER_ORIGIN = 'https://other.example.test:8443';
const INVITE = 'A'.repeat(43);

async function makeCertificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-10c-cert-'));
  const generated = await generateSelfSignedCert('127.0.0.1', { tlsDir: dir });
  const pem = fs.readFileSync(generated.certPath, 'utf8');
  return { dir, pem, pin: spkiPinFromCertificatePem(pem) };
}

const CERT_A = await makeCertificate();
const CERT_B = await makeCertificate();

function installMockElectron() {
  const electronResolve = require.resolve('electron', { paths: [CLIENT_ROOT] });
  require.cache[electronResolve] = {
    id: electronResolve,
    filename: electronResolve,
    loaded: true,
    exports: mockElectron,
  };
}

function clearMainCache() {
  for (const key of Object.keys(require.cache)) {
    if (
      key.endsWith('main.js') ||
      key.endsWith('security-policy.js') ||
      key.endsWith('identity-unlock-keys.js')
    ) {
      delete require.cache[key];
    }
  }
}

function freshUserData({ serverUrl, pins, unlockKeys } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-10c-userdata-'));
  if (serverUrl !== undefined) {
    fs.writeFileSync(path.join(dir, 'server-config.json'), JSON.stringify({ serverUrl }, null, 2));
  }
  if (pins !== undefined) {
    fs.writeFileSync(path.join(dir, 'pins.json'), JSON.stringify(pins, null, 2));
  }
  if (unlockKeys !== undefined) {
    fs.writeFileSync(path.join(dir, 'identity-unlock-keys.json'), JSON.stringify(unlockKeys, null, 2));
  }
  return dir;
}

function pinEntry(spki) {
  return { spki, pinnedAt: '2026-01-01T00:00:00.000Z', source: 'manual' };
}

function readPins(userData) {
  try {
    return JSON.parse(fs.readFileSync(path.join(userData, 'pins.json'), 'utf8'));
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function assertNoInviteAnywhere(userData, invite) {
  for (const file of walkFiles(userData)) {
    const content = fs.readFileSync(file);
    assert.equal(
      content.includes(Buffer.from(invite)),
      false,
      `invite code must never be written to ${path.relative(userData, file)}`
    );
  }
}

async function settle(times = 20) {
  for (let i = 0; i < times; i++) {
    await new Promise((r) => setImmediate(r));
  }
  await new Promise((r) => setTimeout(r, 10));
}

async function loadMain({ bundled = true, userData, autoVerify = null } = {}) {
  const prevArgv = process.argv;
  process.argv = bundled ? ['electron', '--wire-bundled-client'] : ['electron'];
  installMockElectron();
  clearMainCache();
  mockElectron.BrowserWindow.instances.length = 0;
  mockElectron.protocol.handlers.clear();
  mockElectron.session.resetSessions();
  mockElectron.net.requests.length = 0;
  mockElectron.net._autoVerify = autoVerify;
  mockElectron.app.relaunchCalls.length = 0;
  mockElectron.app.exitCalls.length = 0;
  clearSessionRegistry();
  mockElectron.app.getPath = () => userData;
  try {
    require(path.join(CLIENT_ROOT, 'main.js'));
    await settle();
  } finally {
    process.argv = prevArgv;
  }
  return mockElectron.BrowserWindow.instances;
}

const CONNECT_EVENT = (() => {
  const frame = {
    url: 'file://' + pathToFileURL(path.join(CLIENT_ROOT, 'renderer', 'connect.html')).pathname,
  };
  return { senderFrame: frame, sender: { mainFrame: frame } };
})();

function connectHandler() {
  const handler = mockElectron.ipcMain.handlers.get('server:connect');
  assert.equal(typeof handler, 'function', 'server:connect handler must be registered');
  return handler;
}

function handler(name) {
  const fn = mockElectron.ipcMain.handlers.get(name);
  assert.equal(typeof fn, 'function', name + ' handler must be registered');
  return fn;
}

function lastWindow() {
  const wins = mockElectron.BrowserWindow.instances;
  return wins[wins.length - 1];
}

// ---------------------------------------------------------------------------
// Connection string: client copy + readable fingerprint
// ---------------------------------------------------------------------------

test('client connection-string copy matches the shared server vectors', () => {
  for (const vector of VECTORS.valid) {
    const parsed = parseConnectionString(vector.input);
    assert.equal(parsed.origin, vector.origin, vector.input);
    assert.equal(parsed.pin, vector.pin === null ? null : vector.pin, vector.input);
    assert.equal(parsed.invite, vector.invite, vector.input);
    const rebuilt = buildConnectionString({ origin: parsed.origin, pin: parsed.pin, invite: parsed.invite });
    assert.equal(rebuilt, vector.canonical, vector.input);
  }
  for (const vector of VECTORS.invalid) {
    assert.throws(
      () => parseConnectionString(vector.input),
      (err) => err.code === vector.code,
      `${vector.input} should fail with ${vector.code}`
    );
  }
});

test('plain address defaults to https and readable fingerprint round-trips', () => {
  const parsed = parseServerInput('192.168.1.100:3000');
  assert.equal(parsed.origin, 'https://192.168.1.100:3000');
  assert.equal(parsed.pin, null);
  assert.equal(parsed.invite, null);

  const readable = formatReadableSpkiPin(CERT_A.pin);
  assert.equal(readable.lines.length, 2);
  assert.equal(readable.hex.length, 64);
  assert.equal(readable.lines.join(' '), readable.hex.match(/.{8}/g).join(' '));
  assert.match(readable.lines[0], /^([0-9A-F]{8} ){3}[0-9A-F]{8}$/);
  assert.match(readable.lines[1], /^([0-9A-F]{8} ){3}[0-9A-F]{8}$/);
  assert.equal(clientConnectionString.spkiPinFromReadableHex(readable.hex), CERT_A.pin);
});

// ---------------------------------------------------------------------------
// One input: connection string / wrong pin
// ---------------------------------------------------------------------------

test('bundled: a connection string pins exactly the key it carries and restarts once', async () => {
  const userData = freshUserData();
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = { certificatePem: CERT_A.pem, hostname: '127.0.0.1' };
    const connectionString = buildConnectionString({ origin: ORIGIN, pin: CERT_A.pin });

    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();

    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(res.restarting, true);
    assert.equal(readPins(userData)[ORIGIN].spki, CERT_A.pin);
    assert.equal(readJson(path.join(userData, 'server-config.json')).serverUrl, ORIGIN);
    assert.deepEqual(mockElectron.app.relaunchCalls[0].args, ['--wire-bundled-client']);
    assert.equal(lastWindow().loadURLCalls.length, 0, 'the app loads after the restart only');
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('bundled: a connection string with the wrong pin is refused and stores nothing', async () => {
  const userData = freshUserData();
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = { certificatePem: CERT_A.pem, hostname: '127.0.0.1' };
    const connectionString = buildConnectionString({ origin: ORIGIN, pin: CERT_B.pin });

    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();

    assert.equal(res.success, false);
    assert.equal(res.code, 'PIN_MISMATCH');
    assert.equal(res.presentedPin, CERT_A.pin);
    assert.equal(readPins(userData), null);
    assert.equal(fs.existsSync(path.join(userData, 'server-config.json')), false);
    assert.equal(mockElectron.app.relaunchCalls.length, 0);
    assert.equal(lastWindow().loadURLCalls.length, 0);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// PIN_NOT_NEEDED
// ---------------------------------------------------------------------------

test('bundled: a pin is refused for a certificate the public CA system already trusts', async () => {
  const userData = freshUserData();
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = {
      certificatePem: CERT_A.pem,
      hostname: '127.0.0.1',
      trustedByDefault: true,
    };
    const connectionString = buildConnectionString({ origin: ORIGIN, pin: CERT_A.pin });

    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();

    assert.equal(res.success, false);
    assert.equal(res.code, 'PIN_NOT_NEEDED');
    assert.match(res.error, /public CA/i);
    assert.match(res.error, /lock you out/i);
    assert.equal(readPins(userData), null, 'nothing may be stored');
    assert.equal(fs.existsSync(path.join(userData, 'server-config.json')), false);
    assert.equal(mockElectron.app.relaunchCalls.length, 0, 'no restart for a refused pin');
    assert.equal(lastWindow().loadURLCalls.length, 0);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('bundled: an already-saved pin is not re-refused for a now CA-trusted server', async () => {
  const userData = freshUserData({ pins: { [ORIGIN]: pinEntry(CERT_A.pin) } });
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = {
      certificatePem: CERT_A.pem,
      hostname: '127.0.0.1',
      trustedByDefault: true,
    };
    const connectionString = buildConnectionString({ origin: ORIGIN, pin: CERT_A.pin });

    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();
    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(res.restarting, false, 'storing nothing means no restart');
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Invite handoff (never persisted, never logged, loaded once)
// ---------------------------------------------------------------------------

test('bundled: an invite survives the pin restart only in memory and loads once as #invite=', async () => {
  const userData = freshUserData();
  const logged = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...args) => logged.push(args.join(' '));
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = { certificatePem: CERT_A.pem, hostname: '127.0.0.1' };
    const connectionString = buildConnectionString({ origin: ORIGIN, pin: CERT_A.pin, invite: INVITE });

    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();

    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(res.restarting, true);
    // Carried across the restart through the inherited environment, not disk.
    assert.equal(process.env.WIRE_PENDING_INVITE, INVITE);
    assertNoInviteAnywhere(userData, INVITE);
    assert.equal(logged.join('\n').includes(INVITE), false, 'the invite must never be logged');

    // Simulate the relaunched process: same userData, same environment.
    const wins = await loadMain({
      userData,
      autoVerify: { certificatePem: CERT_A.pem, hostname: '127.0.0.1' },
    });
    await settle(40);
    assert.equal(process.env.WIRE_PENDING_INVITE, undefined, 'the env var is consumed immediately');

    const appWindow = wins[wins.length - 1];
    const loads = appWindow.loadURLCalls.map((args) => args[0]);
    assert.ok(
      loads.includes('wire-bundled://app/index.html#invite=' + INVITE),
      'first app load must carry the invite fragment: ' + JSON.stringify(loads)
    );
    assertNoInviteAnywhere(userData, INVITE);
    assert.equal(logged.join('\n').includes(INVITE), false, 'the invite must never be logged');

    // A later window (e.g. reload) must NOT get the invite again.
    const winAgain = await loadMain({
      userData,
      autoVerify: { certificatePem: CERT_A.pem, hostname: '127.0.0.1' },
    });
    await settle(40);
    const loadsAgain = winAgain[winAgain.length - 1].loadURLCalls.map((args) => args[0]);
    assert.ok(loadsAgain.includes('wire-bundled://app/index.html'), JSON.stringify(loadsAgain));
    assert.ok(
      loadsAgain.every((url) => !url.includes('invite=')),
      'the invite is used once, then gone: ' + JSON.stringify(loadsAgain)
    );
  } finally {
    console.log = realLog;
    console.error = realError;
    delete process.env.WIRE_PENDING_INVITE;
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('bundled: an invite without a pin is accepted (domain mode) and never written to disk', async () => {
  const userData = freshUserData();
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = {
      certificatePem: CERT_A.pem,
      hostname: '127.0.0.1',
      trustedByDefault: true,
    };
    const connectionString = buildConnectionString({ origin: ORIGIN, invite: INVITE });

    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();

    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(res.restarting, false);
    assertNoInviteAnywhere(userData, INVITE);
    const loads = lastWindow().loadURLCalls.map((args) => args[0]);
    assert.ok(
      loads.includes('wire-bundled://app/index.html#invite=' + INVITE),
      JSON.stringify(loads)
    );
  } finally {
    delete process.env.WIRE_PENDING_INVITE;
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// TOFU: confirmation bound to the displayed key
// ---------------------------------------------------------------------------

test('bundled TOFU: confirming the displayed pin stores it and restarts once', async () => {
  const userData = freshUserData();
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = {
      certificatePem: CERT_A.pem,
      hostname: '127.0.0.1',
      defaultRejects: true,
    };

    const first = await connectHandler()(CONNECT_EVENT, ORIGIN);
    await settle();
    assert.equal(first.success, false);
    assert.equal(first.code, 'CERT_UNTRUSTED_NO_PIN');
    assert.equal(first.presentedPin, CERT_A.pin);
    assert.equal(readPins(userData), null);

    // The UI binds the confirmation to exactly first.presentedPin.
    const confirmed = await connectHandler()(CONNECT_EVENT, ORIGIN, first.presentedPin);
    await settle();
    assert.equal(confirmed.success, true, JSON.stringify(confirmed));
    assert.equal(readPins(userData)[ORIGIN].spki, CERT_A.pin);
    assert.equal(mockElectron.app.relaunchCalls.length, 1);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('bundled TOFU: a server that re-keys between display and confirmation is refused', async () => {
  const userData = freshUserData();
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = {
      certificatePem: CERT_A.pem,
      hostname: '127.0.0.1',
      defaultRejects: true,
    };

    const first = await connectHandler()(CONNECT_EVENT, ORIGIN);
    await settle();
    assert.equal(first.presentedPin, CERT_A.pin);

    // The server now presents a different key; the user confirms the OLD one.
    mockElectron.net._autoVerify = {
      certificatePem: CERT_B.pem,
      hostname: '127.0.0.1',
      defaultRejects: true,
    };
    const race = await connectHandler()(CONNECT_EVENT, ORIGIN, first.presentedPin);
    await settle();

    assert.equal(race.success, false);
    assert.equal(race.code, 'PIN_MISMATCH');
    assert.equal(race.presentedPin, CERT_B.pin, 'the UI must be able to show the new value');
    assert.equal(readPins(userData), null, 'nothing may be stored after a re-key race');
    assert.equal(mockElectron.app.relaunchCalls.length, 0);
    assert.equal(lastWindow().loadURLCalls.length, 0);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Forget vs forget-and-erase
// ---------------------------------------------------------------------------

test('unlock keys: clearUnlockKeysForOrigin removes only that origin, incl. IPv6/ports', () => {
  const store = {
    [unlockKeyRecordId(ORIGIN, 'u1')]: 'cipher-1',
    [unlockKeyRecordId(ORIGIN, 'u2')]: 'cipher-2',
    [unlockKeyRecordId('https://[::1]:3000', 'u1')]: 'cipher-3',
    [unlockKeyRecordId(OTHER_ORIGIN, 'u1')]: 'cipher-4',
  };
  assert.equal(clearUnlockKeysForOrigin(store, ORIGIN), 2);
  assert.deepEqual(Object.keys(store).sort(), [
    unlockKeyRecordId('https://[::1]:3000', 'u1'),
    unlockKeyRecordId(OTHER_ORIGIN, 'u1'),
  ].sort());
  assert.equal(clearUnlockKeysForOrigin(store, 'https://[::1]:3000'), 1);
  assert.equal(clearUnlockKeysForOrigin(store, ORIGIN), 0);
  assert.deepEqual(Object.keys(store), [unlockKeyRecordId(OTHER_ORIGIN, 'u1')]);
});

test('bundled: plain forget keeps storage and other-origin unlock keys (regression)', async () => {
  const unlockKeys = {
    [unlockKeyRecordId(ORIGIN, 'u1')]: 'cipher-this-origin',
    [unlockKeyRecordId(OTHER_ORIGIN, 'u1')]: 'cipher-other-origin',
  };
  const userData = freshUserData({
    serverUrl: ORIGIN,
    pins: { [ORIGIN]: pinEntry(CERT_A.pin) },
    unlockKeys,
  });
  try {
    await loadMain({
      userData,
      autoVerify: { certificatePem: CERT_A.pem, hostname: '127.0.0.1' },
    });
    await settle(40);
    const ses = mockElectron.session._fromPartitionData.sessions.get(PARTITION);
    assert.ok(ses, 'the stable partition exists');

    const result = await handler('server:forget')(CONNECT_EVENT);
    await settle();

    assert.equal(result.forgotten, true);
    assert.equal(result.restarting, true);
    assert.equal(readPins(userData)[ORIGIN], undefined);
    assert.equal(fs.existsSync(path.join(userData, 'server-config.json')), false);
    // Regression (roadmap 10.2): forget does NOT erase data...
    assert.equal(ses.clearStorageDataCalls || 0, 0, 'plain forget must keep storage');
    assert.equal(ses.clearCacheCalls || 0, 0, 'plain forget must keep the cache');
    // ...and it does not touch remembered unlock keys either.
    assert.deepEqual(readJson(path.join(userData, 'identity-unlock-keys.json')), unlockKeys);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('bundled: erase requires the typed host and changes nothing on mismatch', async () => {
  const userData = freshUserData({
    serverUrl: ORIGIN,
    pins: { [ORIGIN]: pinEntry(CERT_A.pin) },
  });
  try {
    await loadMain({
      userData,
      autoVerify: { certificatePem: CERT_A.pem, hostname: '127.0.0.1' },
    });
    await settle(40);

    const bad = await handler('server:erase-local-data')(CONNECT_EVENT, 'evil.example');
    await settle();
    assert.equal(bad.success, false);
    assert.equal(bad.code, 'CONFIRMATION_MISMATCH');
    assert.ok(readPins(userData)[ORIGIN]);
    assert.ok(fs.existsSync(path.join(userData, 'server-config.json')));
    assert.equal(mockElectron.app.relaunchCalls.length, 0);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('bundled: erase wipes storage, pin/config and this origin only, then restarts once', async () => {
  const unlockKeys = {
    [unlockKeyRecordId(ORIGIN, 'u1')]: 'cipher-this-origin',
    [unlockKeyRecordId(OTHER_ORIGIN, 'u1')]: 'cipher-other-origin',
  };
  const userData = freshUserData({
    serverUrl: ORIGIN,
    pins: { [ORIGIN]: pinEntry(CERT_A.pin) },
    unlockKeys,
  });
  try {
    await loadMain({
      userData,
      autoVerify: { certificatePem: CERT_A.pem, hostname: '127.0.0.1' },
    });
    await settle(40);
    const ses = mockElectron.session._fromPartitionData.sessions.get(PARTITION);
    assert.ok(ses, 'the stable partition exists');

    mockElectron.app.relaunchCalls.length = 0;
    mockElectron.app.exitCalls.length = 0;
    const result = await handler('server:erase-local-data')(CONNECT_EVENT, '127.0.0.1');
    await settle();

    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.erased, true);
    assert.equal(result.restarting, true);
    assert.match(result.message, /cannot be undone/i);
    assert.ok(Array.isArray(result.data_destroyed));
    assert.ok(result.data_destroyed.some((item) => /device identity keys/i.test(item)));
    assert.ok(result.data_destroyed.some((item) => /group encryption keys/i.test(item)));
    assert.ok(result.data_destroyed.some((item) => /message history/i.test(item)));

    // Pin + config are gone.
    assert.deepEqual(readPins(userData), {});
    assert.equal(fs.existsSync(path.join(userData, 'server-config.json')), false);

    // The stable partition is actually cleared (this is the difference from
    // plain forget): storage, HTTP cache and in-flight sockets.
    assert.ok((ses.clearStorageDataCalls || 0) >= 1, 'stable storage must be cleared');
    assert.ok((ses.clearCacheCalls || 0) >= 1, 'HTTP cache must be cleared');
    assert.ok((ses.closeAllConnectionsCalls || 0) >= 1);

    // Unlock keys: this origin gone, the other origin byte-for-byte intact.
    const remainingKeys = readJson(path.join(userData, 'identity-unlock-keys.json'));
    assert.deepEqual(remainingKeys, { [unlockKeyRecordId(OTHER_ORIGIN, 'u1')]: 'cipher-other-origin' });
    assert.equal(result.removed_unlock_keys, 1);

    // Exactly one restart, with the AppImage-safe relaunch options (no
    // APPIMAGE in this test, so plain args).
    assert.equal(mockElectron.app.relaunchCalls.length, 1);
    assert.deepEqual(mockElectron.app.relaunchCalls[0].args, ['--wire-bundled-client']);
    assert.equal(mockElectron.app.exitCalls.length, 1);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AppImage relaunch
// ---------------------------------------------------------------------------

test('AppImage: pin restart uses $APPIMAGE as execPath and keeps the args', async () => {
  const userData = freshUserData();
  const appImage = path.join(os.tmpdir(), 'Wire-10.3-x86_64.AppImage');
  process.env.APPIMAGE = appImage;
  mockElectron.app.isPackaged = true;
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = { certificatePem: CERT_A.pem, hostname: '127.0.0.1' };
    const connectionString = buildConnectionString({ origin: ORIGIN, pin: CERT_A.pin });

    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();

    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(mockElectron.app.relaunchCalls.length, 1);
    assert.equal(mockElectron.app.relaunchCalls[0].execPath, appImage);
    assert.deepEqual(mockElectron.app.relaunchCalls[0].args, ['--wire-bundled-client']);
  } finally {
    mockElectron.app.isPackaged = false;
    delete process.env.APPIMAGE;
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('AppImage: the plain app:relaunch path also relaunches through $APPIMAGE', async () => {
  const userData = freshUserData({ serverUrl: ORIGIN, pins: { [ORIGIN]: pinEntry(CERT_A.pin) } });
  const appImage = path.join(os.tmpdir(), 'Wire-10.3-x86_64.AppImage');
  process.env.APPIMAGE = appImage;
  mockElectron.app.isPackaged = true;
  try {
    await loadMain({ userData, autoVerify: { certificatePem: CERT_A.pem, hostname: '127.0.0.1' } });
    await settle(40);
    assert.notEqual(handler('app:relaunch')(CONNECT_EVENT), false);
    assert.equal(mockElectron.app.relaunchCalls[0].execPath, appImage);
    assert.deepEqual(mockElectron.app.relaunchCalls[0].args, ['--wire-bundled-client']);
  } finally {
    mockElectron.app.isPackaged = false;
    delete process.env.APPIMAGE;
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('AppImage: unpackaged run ignores an inherited $APPIMAGE (no execPath override)', async () => {
  const userData = freshUserData();
  const appImage = path.join(os.tmpdir(), 'Wire-10.3-x86_64.AppImage');
  process.env.APPIMAGE = appImage;
  mockElectron.app.isPackaged = false;
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = { certificatePem: CERT_A.pem, hostname: '127.0.0.1' };
    const connectionString = buildConnectionString({ origin: ORIGIN, pin: CERT_A.pin });

    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();

    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(mockElectron.app.relaunchCalls.length, 1);
    assert.equal(mockElectron.app.relaunchCalls[0].execPath, undefined, 'an inherited $APPIMAGE must never hijack an unpackaged relaunch');
    assert.deepEqual(mockElectron.app.relaunchCalls[0].args, ['--wire-bundled-client']);
  } finally {
    delete process.env.APPIMAGE;
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('non-AppImage: packaged relaunch without $APPIMAGE does not override execPath', async () => {
  const userData = freshUserData();
  delete process.env.APPIMAGE;
  mockElectron.app.isPackaged = true;
  try {
    await loadMain({ userData });
    mockElectron.net._autoVerify = { certificatePem: CERT_A.pem, hostname: '127.0.0.1' };
    const connectionString = buildConnectionString({ origin: ORIGIN, pin: CERT_A.pin });
    const res = await connectHandler()(CONNECT_EVENT, connectionString);
    await settle();
    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(mockElectron.app.relaunchCalls[0].execPath, undefined);
    assert.deepEqual(mockElectron.app.relaunchCalls[0].args, ['--wire-bundled-client']);
  } finally {
    mockElectron.app.isPackaged = false;
    fs.rmSync(userData, { recursive: true, force: true });
  }
});
