// Unit tests for bundled mode wiring in main.js (Task A.1, A.2, A.4, A.5).
//
// Loads the real main.js with the mocked electron module.
//   * without --wire-bundled-client the app behaves exactly as the current
//     server-loaded client (connect screen, no wire-bundled load),
//   * with the flag it loads wire-bundled://app/index.html, passes the
//     validated endpoint to the preload via additionalArguments, and
//     registers the protocol handler with the per-server CSP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const ELECTRON_CLIENT = path.resolve(import.meta.dirname, '..');
const MOCK_ELECTRON_PATH = path.join(import.meta.dirname, '__mock_electron.cjs');
const mockElectron = require(MOCK_ELECTRON_PATH);

function installMockElectron() {
  const electronResolve = require.resolve('electron', { paths: [ELECTRON_CLIENT] });
  require.cache[electronResolve] = {
    id: electronResolve,
    filename: electronResolve,
    loaded: true,
    exports: mockElectron,
  };
}

function clearMainCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.endsWith('main.js') || key.endsWith('security-policy.js') || key.endsWith('identity-unlock-keys.js')) {
      delete require.cache[key];
    }
  }
}

const {
  partitionNameForServer,
  configureServerSession,
  getServerSession,
  clearSessionRegistry,
} = require('../server-session.js');

function freshUserData(serverUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-bundled-main-'));
  if (serverUrl !== undefined) {
    fs.writeFileSync(path.join(dir, 'server-config.json'), JSON.stringify({ serverUrl }, null, 2));
  }
  mockElectron.app.getPath = () => dir;
  return dir;
}

function getSessionProtocolHandlers(serverOrigin) {
  const partitionName = partitionNameForServer(serverOrigin);
  const session = mockElectron.session._fromPartitionData.sessions.get(partitionName);
  return session?.protocol?.handlers;
}

async function loadMain({ bundled, serverUrl }) {
  const prevArgv = process.argv;
  process.argv = bundled
    ? ['electron', '--wire-bundled-client']
    : ['electron'];
  installMockElectron();
  clearMainCache();
  mockElectron.BrowserWindow.instances.length = 0;
  mockElectron.protocol.handlers.clear();
  mockElectron.session._fromPartitionData.sessions.clear();
  mockElectron.session._fromPartitionData.handlers.clear();
  mockElectron.session._fromPartitionData.readyPromises.clear();
  mockElectron.session._fromPartitionData.readyResolvers.clear();
  console.log('DEBUG: calling clearSessionRegistry');
  clearSessionRegistry();
  console.log('DEBUG: clearSessionRegistry done');
  try {
    require(path.join(ELECTRON_CLIENT, 'main.js'));
    // let app.whenReady().then(...) run
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // In bundled mode, wait for the protocol handler to be registered
    if (bundled && serverUrl) {
      const partitionName = partitionNameForServer(serverUrl);
      const readyPromise = mockElectron.session._fromPartitionData.readyPromises.get(partitionName);
      if (readyPromise) {
        // Wait with a timeout so a failed configuration doesn't hang the test
        await Promise.race([
          readyPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('ready promise timeout')), 5000)),
        ]).catch(() => {});
      }
    }
  } finally {
    process.argv = prevArgv;
  }
  return mockElectron.BrowserWindow.instances;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('bundled: without the flag the app stays in server-loaded mode', async () => {
  const dir = freshUserData('https://wire.example.com');
  try {
    const wins = await loadMain({ bundled: false, serverUrl: 'https://wire.example.com' });
    assert.equal(wins.length, 1);
    // The connect screen is shown; nothing loads wire-bundled://app.
    assert.ok(wins[0].loadFileCalls.length >= 1, 'connect screen must be shown');
    assert.equal(wins[0].loadURLCalls.length, 0, 'server-loaded mode must not load the bundled app');
    assert.equal(wins[0].opts.webPreferences.additionalArguments, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundled: with the flag the app loads wire-bundled://app/index.html', async () => {
  const dir = freshUserData('https://wire.example.com');
  try {
    const wins = await loadMain({ bundled: true, serverUrl: 'https://wire.example.com' });
    assert.equal(wins.length, 1);
    assert.deepEqual(wins[0].loadURLCalls[0], ['wire-bundled://app/index.html']);
    assert.deepEqual(wins[0].opts.webPreferences.additionalArguments, [
      '--wire-server-endpoint=https://wire.example.com',
    ]);
    const handlers = getSessionProtocolHandlers('https://wire.example.com');
    assert.ok(handlers?.has('wire-bundled'), 'protocol handler must be registered on session');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundled: the registered handler sets the per-server CSP on every response', async () => {
  const dir = freshUserData('https://wire.example.com');
  try {
    await loadMain({ bundled: true, serverUrl: 'https://wire.example.com' });
    const handlers = getSessionProtocolHandlers('https://wire.example.com');
    const handler = handlers?.get('wire-bundled');
    assert.ok(handler, 'handler must exist on session');
    const res = await handler({ url: 'wire-bundled://app/index.html' });
    const csp = res.headers.get('content-security-policy');
    assert.ok(csp, 'CSP header must be present');
    assert.ok(csp.includes('https://wire.example.com'), 'CSP must include the server origin');
    assert.ok(csp.includes('wss://wire.example.com'), 'CSP must include the wss origin');
    // Error responses carry it too.
    const missing = await handler({ url: 'wire-bundled://app/nope.js' });
    assert.ok(missing.headers.get('content-security-policy'), '404 must carry the CSP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundled: an invalid saved endpoint shows the connect screen and loads nothing', async () => {
  const dir = freshUserData('http://example.com');
  try {
    const wins = await loadMain({ bundled: true, serverUrl: 'http://example.com' });
    assert.equal(wins.length, 1);
    assert.equal(wins[0].loadURLCalls.length, 0, 'nothing may be loaded');
    assert.ok(wins[0].loadFileCalls.length >= 1, 'the connect screen must be shown');
    const handlers = getSessionProtocolHandlers('http://example.com');
    assert.ok(!handlers?.has('wire-bundled'), 'protocol handler must not be registered for invalid endpoint');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundled: a protocol.handle failure shows a visible error and loads no app', async () => {
  const dir = freshUserData('https://wire.example.com');
  const { configureServerSession } = require('../server-session.js');
  const originalConfigure = configureServerSession;
  // Mock configureServerSession to throw an error
  const serverSession = require('../server-session.js');
  serverSession.configureServerSession = () => { throw new Error('boom'); };
  try {
    const wins = await loadMain({ bundled: true, serverUrl: 'https://wire.example.com' });
    assert.equal(wins.length, 1);
    assert.equal(wins[0].loadURLCalls.length, 0, 'the app must not load');
    assert.ok(wins[0].loadFileCalls.length >= 1, 'a visible error screen must be shown');
    const query = wins[0].loadFileCalls[wins[0].loadFileCalls.length - 1][1];
    assert.ok(query && query.query && query.query.error, 'the error must be visible');
  } finally {
    serverSession.configureServerSession = originalConfigure;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Connect flow (Task 2)
// ---------------------------------------------------------------------------

const CONNECT_PATH = pathToFileURL(path.join(ELECTRON_CLIENT, 'renderer', 'connect.html')).pathname;
const connectEvent = () => {
  const frame = { url: 'file://' + CONNECT_PATH };
  return { senderFrame: frame, sender: { mainFrame: frame } };
};

test('bundled: server:connect switches the bundled window to the new server', async () => {
  const dir = freshUserData('http://127.0.0.1:3001');
  try {
    const wins = await loadMain({ bundled: true, serverUrl: 'http://127.0.0.1:3001' });
    assert.equal(wins.length, 1);
    const connect = mockElectron.ipcMain.handlers.get('server:connect');
    const res = await connect(connectEvent(), 'http://127.0.0.1:3002');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(wins.length, 2, 'a new window must be created');
    assert.deepEqual(wins[1].opts.webPreferences.additionalArguments, [
      '--wire-server-endpoint=http://127.0.0.1:3002',
    ]);
    assert.deepEqual(wins[1].loadURLCalls[0], ['wire-bundled://app/index.html']);
    const handlers = getSessionProtocolHandlers('http://127.0.0.1:3002');
    const page = await handlers.get('wire-bundled')({ url: 'wire-bundled://app/index.html' });
    const csp = page.headers.get('content-security-policy');
    assert.ok(csp.includes('http://127.0.0.1:3002'), 'CSP must belong to the new server');
    assert.ok(!csp.includes('3001'), 'CSP must not keep the old server');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundled: without the flag server:connect loads the server UI (unchanged)', async () => {
  const dir = freshUserData(undefined);
  try {
    const wins = await loadMain({ bundled: false, serverUrl: undefined });
    const connect = mockElectron.ipcMain.handlers.get('server:connect');
    const res = await connect(connectEvent(), 'http://127.0.0.1:3003');
    await new Promise((r) => setImmediate(r));
    assert.equal(res.success, true, JSON.stringify(res));
    assert.deepEqual(wins[0].loadURLCalls[0], ['http://127.0.0.1:3003']);
    assert.equal(mockElectron.protocol.handlers.has('wire-bundled'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});