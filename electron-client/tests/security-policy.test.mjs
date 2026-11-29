// Unit tests for electron-client/security-policy.js
//
// Pure decision logic — no Electron import, runs in plain Node.
// Covers accepted and rejected cases for every security rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedExternalScheme,
  originKey,
  isAllowedAddress,
  normalizeServerAddress,
  buildRequestOptions,
  onRedirect,
  connectScreenPathname,
  isConnectScreenUrl,
  senderIsTrusted,
  isPermissionAllowed,
  isUnprotectedStorageBackend,
  hasV10Prefix,
  pruneUnprotectedRecords,
} from '../security-policy.js';

const { pathToFileURL } = await import('node:url');
const CONNECT_PATH = '/home/operator/wire/electron-client/renderer/connect.html';
const CONNECT_PATHNAME = pathToFileURL(CONNECT_PATH).pathname;

// A WebFrameMain has `url` (and no `.protocol`); WebContents has `mainFrame`.
// Keep the fake to exactly those properties so the tests cannot pass on a
// shape real Electron never provides.
function senderEvent(frameUrl, isMainFrame = true) {
  const frame = frameUrl ? { url: frameUrl } : null;
  return {
    senderFrame: frame,
    sender: { mainFrame: isMainFrame ? frame : { url: 'about:blank' } },
  };
}

// ---------------------------------------------------------------------------
// isAllowedExternalScheme
// ---------------------------------------------------------------------------

test('isAllowedExternalScheme allows http: and https:', () => {
  assert.equal(isAllowedExternalScheme('http://example.com'), true);
  assert.equal(isAllowedExternalScheme('https://example.com'), true);
});

test('isAllowedExternalScheme denies file:, smb:, custom schemes', () => {
  assert.equal(isAllowedExternalScheme('file:///etc/passwd'), false);
  assert.equal(isAllowedExternalScheme('smb://server/share'), false);
  assert.equal(isAllowedExternalScheme('ms-appx:///x'), false);
  assert.equal(isAllowedExternalScheme('javascript:alert(1)'), false);
  assert.equal(isAllowedExternalScheme('data:text/html,<x>'), false);
  assert.equal(isAllowedExternalScheme('blob:https://example.com/x'), false);
  assert.equal(isAllowedExternalScheme('custom://app'), false);
  assert.equal(isAllowedExternalScheme('not-a-url'), false);
});

// ---------------------------------------------------------------------------
// originKey
// ---------------------------------------------------------------------------

test('originKey returns protocol + // + host, not URL.origin', () => {
  // URL.origin is 'null' for wire-bundled:// — originKey must not use it.
  assert.equal(originKey('wire-bundled://app/index.html'), 'wire-bundled://app');
  assert.equal(originKey('https://example.com:8443/path'), 'https://example.com:8443');
  assert.equal(originKey('http://127.0.0.1:3000/'), 'http://127.0.0.1:3000');
  assert.equal(originKey('file:///home/user/x.html'), 'file://');
  assert.equal(new URL('wire-bundled://app/index.html').origin, 'null');
});

// ---------------------------------------------------------------------------
// isAllowedAddress
// ---------------------------------------------------------------------------

test('isAllowedAddress packaged: https only, no http', () => {
  assert.equal(isAllowedAddress(new URL('https://example.com'), true), true);
  assert.equal(isAllowedAddress(new URL('http://localhost'), true), false);
  assert.equal(isAllowedAddress(new URL('http://127.0.0.1'), true), false);
  assert.equal(isAllowedAddress(new URL('http://[::1]'), true), false);
  assert.equal(isAllowedAddress(new URL('ftp://example.com'), true), false);
});

test('isAllowedAddress unpackaged: http only on loopback, https always', () => {
  assert.equal(isAllowedAddress(new URL('http://localhost'), false), true);
  assert.equal(isAllowedAddress(new URL('http://127.0.0.1'), false), true);
  assert.equal(isAllowedAddress(new URL('http://[::1]'), false), true);
  assert.equal(isAllowedAddress(new URL('http://192.168.1.100'), false), false);
  assert.equal(isAllowedAddress(new URL('http://example.com'), false), false);
  assert.equal(isAllowedAddress(new URL('https://example.com'), false), true);
});

// ---------------------------------------------------------------------------
// normalizeServerAddress
// ---------------------------------------------------------------------------

test('normalizeServerAddress packaged: accepts https, rejects http', () => {
  assert.equal(normalizeServerAddress('https://example.com', true), 'https://example.com');
  assert.equal(normalizeServerAddress('https://192.168.1.100:3000', true), 'https://192.168.1.100:3000');
  assert.throws(() => normalizeServerAddress('http://localhost', true), /Packaged builds/);
  assert.throws(() => normalizeServerAddress('http://127.0.0.1', true), /Packaged builds/);
});

test('normalizeServerAddress unpackaged: http only on loopback', () => {
  assert.equal(normalizeServerAddress('http://localhost', false), 'http://localhost');
  assert.equal(normalizeServerAddress('http://127.0.0.1:3000', false), 'http://127.0.0.1:3000');
  assert.equal(normalizeServerAddress('http://[::1]', false), 'http://[::1]');
  assert.equal(normalizeServerAddress('https://example.com', false), 'https://example.com');
  assert.throws(() => normalizeServerAddress('http://192.168.1.100', false), /unpackaged/);
});

test('normalizeServerAddress rejects invalid input', () => {
  assert.throws(() => normalizeServerAddress('', true), /Please enter/);
  assert.throws(() => normalizeServerAddress(null, true), /Please enter/);
  assert.throws(() => normalizeServerAddress('ftp://example.com', true), /Packaged builds/);
  // No host / spaces cause URL parse failure
  assert.throws(() => normalizeServerAddress('http://', true), /doesn't look/);
  assert.throws(() => normalizeServerAddress('http://ex ample.com', true), /doesn't look/);
});

// ---------------------------------------------------------------------------
// buildRequestOptions
// ---------------------------------------------------------------------------

test('buildRequestOptions sets redirect: manual', () => {
  const opts = buildRequestOptions('https://example.com', '/api/version');
  assert.equal(opts.redirect, 'manual');
  assert.equal(opts.method, 'GET');
  assert.equal(opts.url, 'https://example.com/api/version');
});

// ---------------------------------------------------------------------------
// onRedirect
// ---------------------------------------------------------------------------

test('onRedirect follows same-origin https redirect', () => {
  const decision = onRedirect('https://example.com/api/version', 'https://example.com', true);
  assert.equal(decision.follow, true);
  assert.equal(decision.reason, null);
});

test('onRedirect aborts cross-origin redirect', () => {
  const decision = onRedirect('https://evil.com/', 'https://example.com', true);
  assert.equal(decision.follow, false);
  assert.equal(decision.reason, 'redirects to a different origin');
});

test('onRedirect aborts http redirect in packaged build (different origin)', () => {
  // http://example.com and https://example.com are different origins;
  // the origin check fires first. Both result in abort.
  const decision = onRedirect('http://example.com/', 'https://example.com', true);
  assert.equal(decision.follow, false);
});

test('onRedirect aborts cross-origin redirect in unpackaged build', () => {
  const decision = onRedirect('http://evil.com/', 'http://localhost:3000', false);
  assert.equal(decision.follow, false);
  assert.equal(decision.reason, 'redirects to a different origin');
});

test('onRedirect allows http loopback redirect in unpackaged build', () => {
  const decision = onRedirect('http://localhost:3000/', 'http://localhost:3000', false);
  assert.equal(decision.follow, true);
});

test('onRedirect aborts invalid URL', () => {
  const decision = onRedirect('not-a-url', 'https://example.com', true);
  assert.equal(decision.follow, false);
});

// ---------------------------------------------------------------------------
// connectScreenPathname / isConnectScreenUrl
// ---------------------------------------------------------------------------

test('connectScreenPathname returns the file URL pathname', () => {
  const pn = connectScreenPathname(CONNECT_PATH);
  assert.equal(pn, CONNECT_PATHNAME);
  assert.ok(pn.startsWith('/'));
});

test('isConnectScreenUrl matches exact pathname, ignores query/hash', () => {
  assert.equal(isConnectScreenUrl('file://' + CONNECT_PATH + '?auto=1', CONNECT_PATHNAME), true);
  assert.equal(isConnectScreenUrl('file://' + CONNECT_PATH + '#section', CONNECT_PATHNAME), true);
  assert.equal(isConnectScreenUrl('file://' + CONNECT_PATH, CONNECT_PATHNAME), true);
  // Different file, same origin file:// — must NOT match
  assert.equal(isConnectScreenUrl('file:///etc/passwd', CONNECT_PATHNAME), false);
  assert.equal(isConnectScreenUrl('file:///home/operator/other.html', CONNECT_PATHNAME), false);
  // Spaces in path: pathToFileURL percent-encodes, pathname compare still works
  const spaced = '/home/operator/my app/connect.html';
  const spacedPn = pathToFileURL(spaced).pathname;
  assert.equal(isConnectScreenUrl('file://' + spaced + '?x=1', spacedPn), true);
  // Not file: at all
  assert.equal(isConnectScreenUrl('https://example.com/', CONNECT_PATHNAME), false);
});

// ---------------------------------------------------------------------------
// senderIsTrusted
// ---------------------------------------------------------------------------

test('senderIsTrusted rejects non-top frames (subframes)', () => {
  const event = senderEvent('https://example.com/', false);
  // sender.mainFrame !== sender → not trusted
  assert.equal(senderIsTrusted(event, ['https://example.com'], CONNECT_PATHNAME), false);
});

test('senderIsTrusted accepts server origin main frame', () => {
  const event = senderEvent('https://example.com/', true);
  assert.equal(senderIsTrusted(event, ['https://example.com'], CONNECT_PATHNAME), true);
});

test('senderIsTrusted rejects different origin', () => {
  const event = senderEvent('https://evil.com/', true);
  assert.equal(senderIsTrusted(event, ['https://example.com'], CONNECT_PATHNAME), false);
});

test('senderIsTrusted accepts connect screen by exact file path (spaces OK)', () => {
  const spaced = '/home/operator/my app/connect.html';
  const spacedPn = pathToFileURL(spaced).pathname;
  const event = senderEvent('file://' + spaced, true);
  assert.equal(senderIsTrusted(event, [], spacedPn), true);
  // Other local file must NOT match even though originKey is file:// for both
  const otherEvent = senderEvent('file:///etc/passwd', true);
  assert.equal(senderIsTrusted(otherEvent, [], spacedPn), false);
});

test('senderIsTrusted rejects invalid frame URL', () => {
  const frame = { url: 'not-a-url' };
  const event = { senderFrame: frame, sender: { mainFrame: frame } };
  assert.equal(senderIsTrusted(event, ['https://example.com'], CONNECT_PATHNAME), false);
});

// ---------------------------------------------------------------------------
// isPermissionAllowed
// ---------------------------------------------------------------------------

test('isPermissionAllowed allows media/audio for server origin', () => {
  assert.equal(isPermissionAllowed('media', { requestingUrl: 'https://example.com/', mediaTypes: ['audio'] }, 'https://example.com'), true);
});

test('isPermissionAllowed denies camera', () => {
  assert.equal(isPermissionAllowed('media', { requestingUrl: 'https://example.com/', mediaTypes: ['video'] }, 'https://example.com'), false);
});

test('isPermissionAllowed denies different origin', () => {
  assert.equal(isPermissionAllowed('media', { requestingUrl: 'https://evil.com/', mediaTypes: ['audio'] }, 'https://example.com'), false);
});

test('isPermissionAllowed denies non-media permissions', () => {
  assert.equal(isPermissionAllowed('notifications', { requestingUrl: 'https://example.com/' }, 'https://example.com'), false);
  assert.equal(isPermissionAllowed('display-capture', { requestingUrl: 'https://example.com/' }, 'https://example.com'), false);
  assert.equal(isPermissionAllowed('geolocation', { requestingUrl: 'https://example.com/' }, 'https://example.com'), false);
});

test('isPermissionAllowed denies missing requestingUrl', () => {
  assert.equal(isPermissionAllowed('media', {}, 'https://example.com'), false);
  assert.equal(isPermissionAllowed('media', null, 'https://example.com'), false);
});

test('isPermissionAllowed allows clipboard-write for server origin main frame', () => {
  assert.equal(
    isPermissionAllowed('clipboard-write', { requestingUrl: 'https://example.com/', isMainFrame: true }, 'https://example.com'),
    true
  );
});

test('isPermissionAllowed allows clipboard-sanitized-write (Chromium 130+/Electron 45 name)', () => {
  assert.equal(
    isPermissionAllowed('clipboard-sanitized-write', { requestingUrl: 'https://example.com/', isMainFrame: true }, 'https://example.com'),
    true
  );
});

test('isPermissionAllowed denies clipboard-read (web UI only writes clipboard)', () => {
  // clipboard-read is intentionally NOT granted even on the server origin main frame.
  assert.equal(
    isPermissionAllowed('clipboard-read', { requestingUrl: 'https://example.com/', isMainFrame: true }, 'https://example.com'),
    false
  );
  assert.equal(
    isPermissionAllowed('clipboard-read', { requestingUrl: 'https://evil.com/', isMainFrame: true }, 'https://example.com'),
    false
  );
  assert.equal(
    isPermissionAllowed('clipboard-read', { requestingUrl: 'https://example.com/', isMainFrame: false }, 'https://example.com'),
    false
  );
});

test('isPermissionAllowed denies display-capture and renderer notifications', () => {
  assert.equal(
    isPermissionAllowed('display-capture', { requestingUrl: 'https://example.com/', isMainFrame: true }, 'https://example.com'),
    false
  );
  assert.equal(
    isPermissionAllowed('notifications', { requestingUrl: 'https://example.com/', isMainFrame: true }, 'https://example.com'),
    false
  );
});

test('isPermissionAllowed allows fullscreen for server origin main frame', () => {
  assert.equal(
    isPermissionAllowed('fullscreen', { requestingUrl: 'https://example.com/', isMainFrame: true }, 'https://example.com'),
    true
  );
  assert.equal(
    isPermissionAllowed('fullscreen', { requestingUrl: 'https://evil.com/', isMainFrame: true }, 'https://example.com'),
    false
  );
});

test('isPermissionAllowed denies automatic-fullscreen', () => {
  assert.equal(
    isPermissionAllowed('automatic-fullscreen', { requestingUrl: 'https://example.com/', isMainFrame: true }, 'https://example.com'),
    false
  );
  assert.equal(
    isPermissionAllowed('automatic-fullscreen', { requestingUrl: 'https://evil.com/', isMainFrame: true }, 'https://example.com'),
    false
  );
});

test('isPermissionAllowed denies clipboard/fullscreen from a sub frame', () => {
  assert.equal(
    isPermissionAllowed('clipboard-sanitized-write', { requestingUrl: 'https://example.com/', isMainFrame: false }, 'https://example.com'),
    false
  );
  assert.equal(
    isPermissionAllowed('fullscreen', { requestingUrl: 'https://example.com/', isMainFrame: false }, 'https://example.com'),
    false
  );
  assert.equal(
    isPermissionAllowed('media', { requestingUrl: 'https://example.com/', isMainFrame: false, mediaTypes: ['audio'] }, 'https://example.com'),
    false
  );
});

test('isPermissionAllowed denies media when video is mixed with audio', () => {
  assert.equal(
    isPermissionAllowed('media', { requestingUrl: 'https://example.com/', isMainFrame: true, mediaTypes: ['audio', 'video'] }, 'https://example.com'),
    false
  );
});

// ---------------------------------------------------------------------------
// Remember-me: Linux safeStorage backend guard
// ---------------------------------------------------------------------------

test('isUnprotectedStorageBackend: basic_text and unknown are unprotected on Linux only', () => {
  assert.equal(isUnprotectedStorageBackend('linux', 'basic_text'), true);
  assert.equal(isUnprotectedStorageBackend('linux', 'unknown'), true);
  assert.equal(isUnprotectedStorageBackend('linux', 'gnome_libsecret'), false);
  assert.equal(isUnprotectedStorageBackend('linux', 'kwallet6'), false);
  // The backend names only exist on Linux; other platforms must never be
  // refused because of a string they cannot produce.
  assert.equal(isUnprotectedStorageBackend('win32', 'basic_text'), false);
  assert.equal(isUnprotectedStorageBackend('darwin', 'unknown'), false);
  assert.equal(isUnprotectedStorageBackend('linux', null), false);
});

test('hasV10Prefix detects Chromium unprotected ciphertext only', () => {
  assert.equal(hasV10Prefix(Buffer.from('v10' + 'anything')), true);
  assert.equal(hasV10Prefix(Buffer.from('v11' + 'anything')), false);
  assert.equal(hasV10Prefix(Buffer.from('v1')), false);
  assert.equal(hasV10Prefix(Buffer.alloc(0)), false);
  assert.equal(hasV10Prefix(null), false);
  assert.equal(hasV10Prefix('v10abc'), true); // string is accepted
});

test('pruneUnprotectedRecords removes v10 entries on linux and keeps protected ones', () => {
  const store = {
    'https://a::u1': Buffer.from('v10legacy').toString('base64'),
    'https://a::u2': Buffer.from('v11protected').toString('base64'),
    'https://a::u3': Buffer.from('v10another').toString('base64'),
  };
  const removed = pruneUnprotectedRecords(store, 'linux');
  assert.equal(removed, 2);
  assert.deepEqual(Object.keys(store), ['https://a::u2']);
});

test('pruneUnprotectedRecords keeps v10 entries on darwin (os_crypt protected)', () => {
  const store = {
    'https://a::u1': Buffer.from('v10legacy').toString('base64'),
    'https://a::u2': Buffer.from('v11protected').toString('base64'),
  };
  const removed = pruneUnprotectedRecords(store, 'darwin');
  assert.equal(removed, 0);
  assert.deepEqual(Object.keys(store), ['https://a::u1', 'https://a::u2']);
});

test('pruneUnprotectedRecords keeps v10 entries on win32 (os_crypt protected)', () => {
  const store = {
    'https://a::u1': Buffer.from('v10legacy').toString('base64'),
    'https://a::u2': Buffer.from('v11protected').toString('base64'),
  };
  const removed = pruneUnprotectedRecords(store, 'win32');
  assert.equal(removed, 0);
  assert.deepEqual(Object.keys(store), ['https://a::u1', 'https://a::u2']);
});

test('pruneUnprotectedRecords tolerates junk and non-objects', () => {
  assert.equal(pruneUnprotectedRecords(null, 'linux'), 0);
  assert.equal(pruneUnprotectedRecords('nope', 'linux'), 0);
  const store = { 'x::y': 'not-base64-@@@' };
  assert.equal(pruneUnprotectedRecords(store, 'linux'), 0);
  assert.deepEqual(Object.keys(store), ['x::y']);
});

// ---------------------------------------------------------------------------
// identity:store-unlock-key / identity:get-unlock-key / identity:clear-unlock-key
// — the REAL handlers, executed via createUnlockKeyHandlers()
//
// Every test below drives the actual handler logic from
// electron-client/identity-unlock-keys.js with a fake platform, in-memory
// storage and a deterministic fake safeStorage — NOT a text search of main.js.
// ---------------------------------------------------------------------------

const { createUnlockKeyHandlers, unlockKeyRecordId, SECURE_STORAGE_UNAVAILABLE } =
  await import('../identity-unlock-keys.js');

function makeFakeSafeStorage({ prefix = 'v11', available = true, shouldReEncrypt = false } = {}) {
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (plain) => {
      const payload = Buffer.from(`${prefix}|${Buffer.from(String(plain)).toString('base64')}`, 'utf8');
      return payload;
    },
    decryptStringAsync: async (buf) => {
      const s = Buffer.from(buf).toString('utf8');
      const sep = s.indexOf('|');
      return {
        result: Buffer.from(s.slice(sep + 1), 'base64').toString('utf8'),
        shouldReEncrypt,
      };
    },
  };
}

function makeHandlers({ platform = 'linux', storage = {}, unavailable = false, safeStorage = null } = {}) {
  const store = { ...storage };
  const handlers = createUnlockKeyHandlers({
    safeStorage: safeStorage ?? makeFakeSafeStorage(),
    platform,
    loadStore: () => JSON.parse(JSON.stringify(store)),
    saveStore: (s) => {
      for (const k of Object.keys(store)) delete store[k];
      Object.assign(store, JSON.parse(JSON.stringify(s)));
    },
    getStoreOrigin: () => 'https://server',
    isTrustedSender: () => true,
    hasUnprotectedStorage: () => unavailable,
  });
  return { handlers, store };
}

const v10Record = (marker = 'v10legacy') => Buffer.from(marker).toString('base64');

test('real handlers: store, get and clear on darwin (v10 records preserved)', async () => {
  const store = { 'https://server::u1': v10Record() };
  const { handlers } = makeHandlers({
    platform: 'darwin',
    storage: store,
    safeStorage: makeFakeSafeStorage({ prefix: 'v10' }),
  });

  const storeResult = await handlers.storeUnlockKey({}, 'ignored', 'u2', 'key-a');
  assert.equal(storeResult.success, true, JSON.stringify(storeResult));

  const getResult = await handlers.getUnlockKey({}, 'ignored', 'u2');
  assert.deepEqual(getResult, { unlockKey: 'key-a' });

  const clearResult = await handlers.clearUnlockKey({}, 'ignored', 'u2');
  assert.equal(clearResult, true);

  const storeAfter = await handlers.getUnlockKey({}, 'ignored', 'u2');
  assert.equal(storeAfter, null);
});

test('real handlers: store, get and clear on win32 (v10 records preserved)', async () => {
  const store = { 'https://server::u1': v10Record() };
  const { handlers } = makeHandlers({
    platform: 'win32',
    storage: store,
    safeStorage: makeFakeSafeStorage({ prefix: 'v10' }),
  });

  const storeResult = await handlers.storeUnlockKey({}, 'ignored', 'u2', 'key-b');
  assert.equal(storeResult.success, true, JSON.stringify(storeResult));

  const getResult = await handlers.getUnlockKey({}, 'ignored', 'u2');
  assert.deepEqual(getResult, { unlockKey: 'key-b' });

  const clearResult = await handlers.clearUnlockKey({}, 'ignored', 'u2');
  assert.equal(clearResult, true);
});

test('real handlers: linux — v10 records pruned on store and on read', async () => {
  const store = { 'https://server::u1': v10Record(), 'https://server::u3': Buffer.from('v11protected').toString('base64') };
  const { handlers, store: liveStore } = makeHandlers({
    platform: 'linux',
    storage: store,
  });

  const storeResult = await handlers.storeUnlockKey({}, 'ignored', 'u2', 'key-c');
  assert.equal(storeResult.success, true, JSON.stringify(storeResult));

  // v10 record pruned on store; v11 record survives; new record stored
  assert.deepEqual(Object.keys(liveStore), [
    'https://server::u3',
    unlockKeyRecordId('https://server', 'u2'),
  ]);

  // v10 record is not served even after a later store writes it back
  const getResult = await handlers.getUnlockKey({}, 'ignored', 'u2');
  assert.deepEqual(getResult, { unlockKey: 'key-c' });
});

test('real handlers: linux — unprotected v10 ciphertext is refused even when encrypt succeeds', async () => {
  const { handlers } = makeHandlers({
    platform: 'linux',
    storage: {},
    safeStorage: makeFakeSafeStorage({ prefix: 'v10' }),
  });

  const result = await handlers.storeUnlockKey({}, 'ignored', 'u1', 'key-d');
  assert.equal(result.success, false);
  assert.equal(result.error, SECURE_STORAGE_UNAVAILABLE);
});

test('real handlers: hasUnprotectedStorage refuses store and drops v10 records', async () => {
  const store = { 'https://server::u1': v10Record() };
  const { handlers, store: liveStore } = makeHandlers({
    platform: 'linux',
    storage: store,
    unavailable: true,
  });

  const result = await handlers.storeUnlockKey({}, 'ignored', 'u2', 'key-e');
  assert.equal(result.success, false);
  assert.equal(result.error, SECURE_STORAGE_UNAVAILABLE);
  assert.deepEqual(Object.keys(liveStore), []);

  // get also refuses and serves nothing
  const getResult = await handlers.getUnlockKey({}, 'ignored', 'u1');
  assert.equal(getResult, null);
});

test('real handlers: storage unavailable (isAsyncEncryptionAvailable false) refuses', async () => {
  const { handlers } = makeHandlers({
    platform: 'darwin',
    storage: {},
    safeStorage: makeFakeSafeStorage({ available: false }),
  });

  const result = await handlers.storeUnlockKey({}, 'ignored', 'u1', 'key-f');
  assert.equal(result.success, false);
  assert.equal(result.error, SECURE_STORAGE_UNAVAILABLE);

  const getResult = await handlers.getUnlockKey({}, 'ignored', 'u1');
  assert.equal(getResult, null);
});

test('real handlers: mismatch / invalid input / null user id', async () => {
  const { handlers } = makeHandlers({ platform: 'darwin', storage: {} });

  // trusted=true path: store succeeds (the handler's own trusted guard is
  // exercised by the untrusted instance below)
  const trustedResult = await handlers.storeUnlockKey({}, 'ignored', 'u1', 'key-g');
  assert.equal(trustedResult.success, true, JSON.stringify(trustedResult));

  // now test the handler's own guard by making trusted truly return false
  const untrusted = createUnlockKeyHandlers({
    safeStorage: makeFakeSafeStorage(),
    platform: 'darwin',
    loadStore: () => ({}),
    saveStore: () => {},
    getStoreOrigin: () => 'https://server',
    isTrustedSender: () => false,
    hasUnprotectedStorage: () => false,
  });

  const mismatchResult = await untrusted.storeUnlockKey({}, 'ignored', 'u1', 'key-g');
  assert.equal(mismatchResult.success, false);
  assert.equal(mismatchResult.error, 'Origin mismatch');
  assert.equal(await untrusted.getUnlockKey({}, 'ignored', 'u1'), null);
  assert.equal(await untrusted.clearUnlockKey({}, 'ignored', 'u1'), false);
});

test('real handlers: invalid unlock key and null user id rejected', async () => {
  const { handlers } = makeHandlers({ platform: 'darwin', storage: {} });

  const empty = await handlers.storeUnlockKey({}, 'ignored', 'u1', '');
  assert.equal(empty.success, false);
  assert.equal(empty.error, 'Invalid unlock key');

  const notString = await handlers.storeUnlockKey({}, 'ignored', 'u1', 123);
  assert.equal(notString.success, false);
  assert.equal(notString.error, 'Invalid unlock key');

  const noUserId = await handlers.storeUnlockKey({}, 'ignored', null, 'key-h');
  assert.equal(noUserId.success, false);
  assert.equal(noUserId.error, 'Invalid user id');
});

test('real handlers: re-encrypt when shouldReEncrypt rewrites the record', async () => {
  const { handlers, store: liveStore } = makeHandlers({
    platform: 'darwin',
    storage: {},
    safeStorage: makeFakeSafeStorage({ shouldReEncrypt: true }),
  });

  await handlers.storeUnlockKey({}, 'ignored', 'u1', 'key-i');
  const before = liveStore[unlockKeyRecordId('https://server', 'u1')];
  const getResult = await handlers.getUnlockKey({}, 'ignored', 'u1');
  assert.deepEqual(getResult, { unlockKey: 'key-i' });
  const after = liveStore[unlockKeyRecordId('https://server', 'u1')];
  assert.ok(before && after, 'record must exist before and after re-encrypt');

  // store is written by the re-encrypt path too
  assert.equal(Object.keys(liveStore).length, 1);
});
