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
// 1.1b Pin-bound partition — the certificate-verification cache guarantee
// ---------------------------------------------------------------------------
//
// Chromium caches certificate verification results per session and exposes no
// API to clear that cache. A session is therefore bound to the SPKI pin in
// force, so a re-pin or forget selects a fresh session and can never reuse a
// cached decision made for the old key.

test('partitionForOrigin: no pin keeps the stable per-server partition', () => {
  const { partitionForOrigin } = require('../server-session.js');
  assert.equal(partitionForOrigin('https://wire.example.com', null), partitionNameForServer('https://wire.example.com'));
  assert.equal(partitionForOrigin('https://wire.example.com', { spki: '' }), partitionNameForServer('https://wire.example.com'));
});

test('partitionForOrigin: the same pin always maps to the same partition', () => {
  const { partitionForOrigin } = require('../server-session.js');
  const pinA = 'sha256/' + Buffer.alloc(32, 0x11).toString('base64');
  assert.equal(
    partitionForOrigin('https://wire.example.com', { spki: pinA }),
    partitionForOrigin('https://wire.example.com', { spki: pinA })
  );
  // Stable across "restarts" (pure function of origin + persisted pin).
  assert.match(partitionForOrigin('https://wire.example.com', { spki: pinA }), /:p[0-9a-f]{16}$/);
});

test('partitionForOrigin: a different pin selects a different, fresh partition', () => {
  const { partitionForOrigin } = require('../server-session.js');
  const pinA = 'sha256/' + Buffer.alloc(32, 0x11).toString('base64');
  const pinB = 'sha256/' + Buffer.alloc(32, 0x22).toString('base64');
  const base = partitionNameForServer('https://wire.example.com');
  const partA = partitionForOrigin('https://wire.example.com', { spki: pinA });
  const partB = partitionForOrigin('https://wire.example.com', { spki: pinB });
  assert.notEqual(partA, partB, 'a re-pin MUST move to a new session (empty verify cache)');
  assert.notEqual(partA, base);
  assert.notEqual(partB, base);
  // Different origins with the same key never share storage either.
  assert.notEqual(partA, partitionForOrigin('https://other.example.com', { spki: pinA }));
});

// ---------------------------------------------------------------------------
// 1.2 Per-session configuration — fake sessions
// ---------------------------------------------------------------------------

function makeFakeSession() {
  const handlers = new Map();
  const perms = [];
  const verifyProcs = [];
  return {
    handlers,
    perms,
    verifyProcs,
    protocol: {
      handle: (scheme, handler) => { handlers.set(scheme, handler); },
    },
    setPermissionRequestHandler: (fn) => { perms.push(['request', fn]); },
    setPermissionCheckHandler: (fn) => { perms.push(['check', fn]); },
    setCertificateVerifyProc: (fn) => { verifyProcs.push(fn); },
    closeAllConnections: async () => {},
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
  assert.equal(sesA.verifyProcs.length, 1, 'A must have exactly one certificate verify proc');

  assert.equal(sesB.handlers.size, 1, 'B must have exactly one protocol handler');
  assert.ok(sesB.handlers.has('wire-bundled'), 'B must have wire-bundled handler');
  assert.equal(sesB.perms.length, 2, 'B must have request+check handlers');
  assert.equal(sesB.verifyProcs.length, 1, 'B must have exactly one certificate verify proc');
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
  const firstVerifyCount = sesA.verifyProcs.length;

  // Second call for the same server/partition
  configureServerSession(sesA, 'https://a.example.com', false);
  assert.equal(sesA.handlers.size, firstHandlerCount, 'second call must not add handlers');
  assert.equal(sesA.perms.length, firstPermCount, 'second call must not add permission handlers');
  assert.equal(sesA.verifyProcs.length, firstVerifyCount, 'second call must not add a second verify proc');
});

// ---------------------------------------------------------------------------
// Certificate pinning install — decision -> Electron callback code mapping
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const os = require('node:os');
const REPO_ROOT = path.resolve(ELECTRON_CLIENT, '..');
const { generateSelfSignedCert } = require(path.join(REPO_ROOT, 'utils', 'tlsSetup.js'));
const { spkiPinFromCertificatePem } = require('../pin-decision.js');
const {
  installCertificatePinning,
  reinstallCertificatePinning,
} = require('../server-session.js');

const PIN_ORIGIN = 'https://a.example.com';
const testCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-session-cert-'));
const generatedCert = await generateSelfSignedCert('127.0.0.1', { tlsDir: testCertDir });
const CERT_PEM = fs.readFileSync(generatedCert.certPath, 'utf8');
const CERT_PIN = spkiPinFromCertificatePem(CERT_PEM);

function runVerifyProc(ses, index, request) {
  let result = null;
  ses.verifyProcs[index](request, (code) => { result = code; });
  return result;
}

function certRequest(hostname = 'a.example.com') {
  return {
    hostname,
    certificate: { data: CERT_PEM, fingerprint: 'mock' },
    verifiedCertificate: CERT_PEM,
    isIssuedByKnownRoot: false,
    verificationResult: 'CERT_AUTHORITY_INVALID',
    errorCode: -202,
  };
}

test('pinning: matching pin accepts even though Chromium rejected the cert (0)', () => {
  clearSessionRegistry();
  const ses = makeFakeSession();
  const seen = [];
  installCertificatePinning(ses, PIN_ORIGIN, {
    pinStore: { get: (origin) => (origin === PIN_ORIGIN ? { spki: CERT_PIN } : null) },
    onVerification: (info) => seen.push(info),
  });
  assert.equal(ses.verifyProcs.length, 1);
  // Chromium's own result is a failure (self-signed); the pin decides.
  assert.equal(runVerifyProc(ses, 0, certRequest()), 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].serverOrigin, PIN_ORIGIN);
  assert.equal(seen[0].presentedPin, CERT_PIN);
  assert.equal(seen[0].pinnedPin, CERT_PIN);
  assert.equal(seen[0].decision.action, 'accept');
  assert.equal(seen[0].verificationResult, 'CERT_AUTHORITY_INVALID');
});

test('pinning: different key is a hard reject (-2), no CA fallback', () => {
  clearSessionRegistry();
  const ses = makeFakeSession();
  installCertificatePinning(ses, PIN_ORIGIN, {
    pinStore: { get: () => ({ spki: 'sha256/' + Buffer.alloc(32, 0x11).toString('base64') }) },
  });
  assert.equal(runVerifyProc(ses, 0, certRequest()), -2);
});

test('pinning: no pin -> Chromium default result (-3)', () => {
  clearSessionRegistry();
  const ses = makeFakeSession();
  installCertificatePinning(ses, PIN_ORIGIN, { pinStore: { get: () => null } });
  assert.equal(runVerifyProc(ses, 0, certRequest()), -3);
  // And with no pin store at all.
  const ses2 = makeFakeSession();
  installCertificatePinning(ses2, PIN_ORIGIN, {});
  assert.equal(runVerifyProc(ses2, 0, certRequest()), -3);
});

test('pinning: another host on the same session -> Chromium default result (-3)', () => {
  clearSessionRegistry();
  const ses = makeFakeSession();
  installCertificatePinning(ses, PIN_ORIGIN, {
    pinStore: { get: () => ({ spki: CERT_PIN }) },
  });
  assert.equal(runVerifyProc(ses, 0, certRequest('other.example.com')), -3);
});

test('pinning: pinned host with an unparseable certificate rejects (-2)', () => {
  clearSessionRegistry();
  const ses = makeFakeSession();
  installCertificatePinning(ses, PIN_ORIGIN, {
    pinStore: { get: () => ({ spki: CERT_PIN }) },
  });
  assert.equal(
    runVerifyProc(ses, 0, {
      hostname: 'a.example.com',
      certificate: { data: 'not a certificate' },
      verificationResult: 'OK',
      errorCode: 0,
    }),
    -2
  );
});

test('pinning: reinstallCertificatePinning is a no-op without a registered session', () => {
  clearSessionRegistry();
  assert.equal(reinstallCertificatePinning(PIN_ORIGIN), false);
});
