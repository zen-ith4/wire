// Table tests for the bundled-mode trust model (Task 1, Task 3).
//
// senderIsTrusted / isPermissionAllowed must accept the top frame at exactly
// wire-bundled://app ONLY in bundled mode, and deny everything else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  senderIsTrusted,
  isPermissionAllowed,
  originKey,
} = require('../security-policy.js');
const { createUnlockKeyHandlers } = require('../identity-unlock-keys.js');

const APP = 'wire-bundled://app';
const SERVER = 'https://server.example';
const CONNECT_PATH = '/renderer/connect.html';

function ev(frameUrl, isMainFrame = true) {
  const frame = frameUrl ? { url: frameUrl } : null;
  return {
    senderFrame: frame,
    sender: { mainFrame: isMainFrame ? frame : { url: 'about:blank' } },
  };
}

test('trust: bundled mode accepts only the exact app origin (top frame)', () => {
  const cases = [
    ['wire-bundled://app/index.html', true],
    ['wire-bundled://app/js/core/app.js', true],
    ['wire-bundled://evil/index.html', false],
    ['https://server.example/', false],
    ['file:///etc/passwd', false],
    ['not-a-url', false],
  ];
  for (const [url, expected] of cases) {
    assert.equal(senderIsTrusted(ev(url), [SERVER], CONNECT_PATH, APP), expected, url);
  }
});

test('trust: bundled mode accepts the connect screen by exact path', () => {
  assert.equal(
    senderIsTrusted(ev('file://' + CONNECT_PATH), [], CONNECT_PATH, APP),
    true
  );
  assert.equal(
    senderIsTrusted(ev('file:///etc/passwd'), [], CONNECT_PATH, APP),
    false
  );
});

test('trust: non-main frames are denied in bundled mode', () => {
  assert.equal(
    senderIsTrusted(ev('wire-bundled://app/index.html', false), [], CONNECT_PATH, APP),
    false
  );
});

test('trust: server-loaded mode is unchanged (bundled page denied)', () => {
  assert.equal(senderIsTrusted(ev('https://server.example/'), [SERVER], CONNECT_PATH), true);
  assert.equal(senderIsTrusted(ev('wire-bundled://app/index.html'), [SERVER], CONNECT_PATH), false);
  assert.equal(senderIsTrusted(ev('wire-bundled://evil/index.html'), [SERVER], CONNECT_PATH), false);
});

test('permission: bundled mode allows audio, clipboard-write and fullscreen for the app origin', () => {
  const details = (url, mediaTypes = ['audio']) => ({ requestingUrl: url, isMainFrame: true, mediaTypes });
  assert.equal(isPermissionAllowed('media', details('wire-bundled://app/index.html'), SERVER, APP), true);
  assert.equal(isPermissionAllowed('clipboard-write', details('wire-bundled://app/index.html'), SERVER, APP), true);
  assert.equal(isPermissionAllowed('fullscreen', details('wire-bundled://app/index.html'), SERVER, APP), true);
});

test('permission: bundled mode denies camera, display-capture, notifications and the server origin', () => {
  const details = (url, mediaTypes = ['audio']) => ({ requestingUrl: url, isMainFrame: true, mediaTypes });
  assert.equal(isPermissionAllowed('media', details('wire-bundled://app/index.html', ['video']), SERVER, APP), false);
  assert.equal(isPermissionAllowed('media', details('wire-bundled://app/index.html', ['audio', 'video']), SERVER, APP), false);
  assert.equal(isPermissionAllowed('display-capture', details('wire-bundled://app/index.html'), SERVER, APP), false);
  assert.equal(isPermissionAllowed('notifications', details('wire-bundled://app/index.html'), SERVER, APP), false);
  assert.equal(isPermissionAllowed('clipboard-read', details('wire-bundled://app/index.html'), SERVER, APP), false);
  assert.equal(isPermissionAllowed('media', details('https://server.example/'), SERVER, APP), false);
});

test('permission: server-loaded mode is unchanged', () => {
  const details = (url, mediaTypes = ['audio']) => ({ requestingUrl: url, isMainFrame: true, mediaTypes });
  assert.equal(isPermissionAllowed('media', details('https://server.example/'), SERVER), true);
  assert.equal(isPermissionAllowed('media', details('wire-bundled://app/index.html'), SERVER), false);
});

test('identity store: records are keyed by the main-process server origin, not the page value', async () => {
  const store = {};
  let origin = 'https://server-a.example';
  const handlers = createUnlockKeyHandlers({
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (s) => Buffer.from('enc:' + s),
      decryptStringAsync: async (b) => ({ result: Buffer.from(String(b).slice(4)), shouldReEncrypt: false }),
    },
    platform: 'linux',
    loadStore: () => store,
    saveStore: (s) => Object.assign(store, s),
    getStoreOrigin: () => origin,
    isTrustedSender: () => true,
    hasUnprotectedStorage: () => false,
  });

  const ok = await handlers.storeUnlockKey(ev('wire-bundled://app/index.html'), 'https://spoofed.example', 7, 'secret-key');
  assert.equal(ok.success, true);
  assert.ok(Object.keys(store).some((k) => k.startsWith('https://server-a.example::7')), 'key must be the server origin');

  origin = 'https://server-b.example';
  const other = await handlers.getUnlockKey(ev('wire-bundled://app/index.html'), 'https://server-a.example', 7);
  assert.equal(other, null, 'server B must not read server A key');

  origin = 'https://server-a.example';
  const back = await handlers.getUnlockKey(ev('wire-bundled://app/index.html'), 'https://spoofed.example', 7);
  assert.equal(back.unlockKey.toString(), 'secret-key');
});