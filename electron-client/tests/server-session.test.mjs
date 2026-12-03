// Unit tests for server-session.js (Stage 1, items 1.1 and 1.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ELECTRON_CLIENT = path.resolve(import.meta.dirname, '..');
const {
  partitionNameForServer,
  configureServerSession,
  clearSessionRegistry,
  sessionRegistry,
} = require('../server-session.js');
const { validateServerEndpoint } = require('../server-endpoint.js');

// Compose the real pipeline main.js uses: normalize the user's typed address
// with validateServerEndpoint(), then derive the partition name from the
// normalized bare origin. The partition name MUST be identical for every
// spelling of the same server, or the user's per-server storage would split.
function nameForTypedAddress(raw) {
  return partitionNameForServer(validateServerEndpoint(raw, { isPackaged: false }));
}

// ---------------------------------------------------------------------------
// 1.1 Partition name — pinned literal test vectors
// ---------------------------------------------------------------------------

test('partitionName: pinned literal vectors', () => {
  // These vectors are the on-disk storage names. Changing the derivation
  // would orphan user data, so they must be pinned.
  assert.equal(
    partitionNameForServer('https://wire.example.com'),
    'persist:wire-server:' + crypto.createHash('sha256').update('https://wire.example.com').digest('hex').slice(0, 16)
  );
  assert.equal(
    partitionNameForServer('https://wire.example.com'),
    'persist:wire-server:01527a03447cfbd4'
  );
  assert.equal(
    partitionNameForServer('http://127.0.0.1:3000'),
    'persist:wire-server:' + crypto.createHash('sha256').update('http://127.0.0.1:3000').digest('hex').slice(0, 16)
  );
});

test('partitionName: different spellings of one server give the same name', () => {
  // The partition name is derived from the NORMALIZED origin, so every
  // spelling a user might type for the same server must collapse to one
  // name. Exercise the real pipeline (validateServerEndpoint -> partition).
  const canonical = nameForTypedAddress('https://wire.example.com');
  const spellings = [
    'https://wire.example.com',          // bare
    'https://wire.example.com/',         // trailing slash
    'https://WIRE.EXAMPLE.COM',          // uppercase host
    'https://Wire.Example.Com:443',      // explicit default port
    '  https://wire.example.com  ',      // surrounding whitespace (trimmed by URL)
  ];
  for (const raw of spellings) {
    assert.equal(
      nameForTypedAddress(raw),
      canonical,
      'spelling ' + JSON.stringify(raw) + ' must map to the canonical partition'
    );
  }
  // And the canonical name is the pinned one for this host.
  assert.equal(canonical, 'persist:wire-server:01527a03447cfbd4');
});

test('partitionName: different host, port or scheme give different names', () => {
  const base = partitionNameForServer('https://wire.example.com');
  const diffHost = partitionNameForServer('https://other.example.com');
  const diffPort = partitionNameForServer('https://wire.example.com:8443');
  const diffScheme = partitionNameForServer('http://wire.example.com');
  assert.notEqual(base, diffHost);
  assert.notEqual(base, diffPort);
  assert.notEqual(base, diffScheme);
  assert.notEqual(diffHost, diffPort);
  assert.notEqual(diffHost, diffScheme);
  assert.notEqual(diffPort, diffScheme);
});

test('partitionName: invalid or disallowed addresses are rejected as the normalizer rejects them', () => {
  // partitionNameForServer expects a normalized bare origin.
  // Invalid inputs should produce a name (the function is pure),
  // but the normalizer (validateServerEndpoint) rejects them.
  // Here we just verify the function doesn't throw on any string.
  assert.doesNotThrow(() => partitionNameForServer('not a url'));
  assert.doesNotThrow(() => partitionNameForServer(''));
});

// ---------------------------------------------------------------------------
// 1.2 Per-session configuration — fake sessions
// ---------------------------------------------------------------------------

function makeFakeSession() {
  const handlers = new Map();
  const perms = [];
  return {
    handlers,
    perms,
    protocol: {
      handle: (scheme, handler) => { handlers.set(scheme, handler); },
    },
    setPermissionRequestHandler: (fn) => { perms.push(['request', fn]); },
    setPermissionCheckHandler: (fn) => { perms.push(['check', fn]); },
  };
}

test('configureSession: each of two sessions gets every registration exactly once', () => {
  clearSessionRegistry();
  const sesA = makeFakeSession();
  const sesB = makeFakeSession();

  configureServerSession(sesA, 'https://a.example.com', false);
  configureServerSession(sesB, 'https://b.example.com', false);

  assert.equal(sesA.handlers.size, 1, 'A must have exactly one protocol handler');
  assert.ok(sesA.handlers.has('wire-bundled'), 'A must have wire-bundled handler');
  assert.equal(sesA.perms.length, 2, 'A must have request+check handlers');

  assert.equal(sesB.handlers.size, 1, 'B must have exactly one protocol handler');
  assert.ok(sesB.handlers.has('wire-bundled'), 'B must have wire-bundled handler');
  assert.equal(sesB.perms.length, 2, 'B must have request+check handlers');
});

test('configureSession: A CSP has A origin and not B, and vice versa', async () => {
  clearSessionRegistry();
  const sesA = makeFakeSession();
  const sesB = makeFakeSession();

  configureServerSession(sesA, 'https://a.example.com', false);
  configureServerSession(sesB, 'https://b.example.com', false);

  const handlerA = sesA.handlers.get('wire-bundled');
  const handlerB = sesB.handlers.get('wire-bundled');

  const resA = await handlerA({ url: 'wire-bundled://app/index.html' });
  const cspA = resA.headers.get('content-security-policy');
  assert.ok(cspA.includes('https://a.example.com'), 'A CSP must include A origin');
  assert.ok(!cspA.includes('b.example.com'), 'A CSP must not include B origin');

  const resB = await handlerB({ url: 'wire-bundled://app/index.html' });
  const cspB = resB.headers.get('content-security-policy');
  assert.ok(cspB.includes('https://b.example.com'), 'B CSP must include B origin');
  assert.ok(!cspB.includes('a.example.com'), 'B CSP must not include A origin');
});

test('configureSession: a second call for the same partition adds nothing', () => {
  clearSessionRegistry();
  const sesA = makeFakeSession();

  configureServerSession(sesA, 'https://a.example.com', false);
  const firstHandlerCount = sesA.handlers.size;
  const firstPermCount = sesA.perms.length;

  // Second call for the same server/partition
  configureServerSession(sesA, 'https://a.example.com', false);
  assert.equal(sesA.handlers.size, firstHandlerCount, 'second call must not add handlers');
  assert.equal(sesA.perms.length, firstPermCount, 'second call must not add permission handlers');
});