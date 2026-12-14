// Certificate fixtures for the SPKI-pinning acceptance suite (roadmap 10.2).
//
// All "normal" variants are issued for the SAME key pair, so their SPKI pin is
// identical to the pin the admin would hand out for a healthy server. Only the
// `differentKey` variant has a different key (and therefore a different pin).
//
// Dates are explicit (relative to the run) so the expired / not-yet-valid
// cases are real X.509 failures, not mocked flags.
'use strict';

const crypto = require('crypto');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
// The repo root owns the server-side TLS tooling and the selfsigned dependency.
const selfsigned = require(path.join(REPO_ROOT, 'node_modules', 'selfsigned'));
const tlsSetup = require(path.join(REPO_ROOT, 'utils', 'tlsSetup.js'));

const DAY_MS = 24 * 60 * 60 * 1000;

function makeKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

async function generateFor(key, { notBefore, notAfter, ips = [], dns = [], commonName }) {
  const generated = await selfsigned.generate(
    [{ name: 'commonName', value: commonName || ips[0] || dns[0] || 'wire-test' }],
    {
      algorithm: 'sha256',
      keyPair: { privateKey: key.privateKey, publicKey: key.publicKey },
      notBeforeDate: notBefore,
      notAfterDate: notAfter,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        {
          name: 'subjectAltName',
          altNames: [
            ...ips.map((ip) => ({ type: 7, ip })),
            ...dns.map((name) => ({ type: 2, value: name })),
          ],
        },
      ],
    }
  );
  return { cert: generated.cert, key: key.privateKey };
}

/**
 * @returns {Promise<{pins: {valid, expired, notYetValid, wrongHost, otherIp, differentKey}, variants: object}>}
 */
async function makeCertificates() {
  const now = Date.now();
  const keyA = makeKeyPair();
  const keyB = makeKeyPair();

  const valid = await generateFor(keyA, {
    notBefore: new Date(now - 1 * DAY_MS),
    notAfter: new Date(now + 365 * DAY_MS),
    ips: ['127.0.0.1'],
  });
  const expired = await generateFor(keyA, {
    notBefore: new Date(now - 400 * DAY_MS),
    notAfter: new Date(now - 2 * DAY_MS),
    ips: ['127.0.0.1'],
  });
  const notYetValid = await generateFor(keyA, {
    notBefore: new Date(now + 5 * DAY_MS),
    notAfter: new Date(now + 400 * DAY_MS),
    ips: ['127.0.0.1'],
  });
  // Correct key, certificate issued for a DIFFERENT IP: hostname/IP validation
  // fails, but the pin matches.
  const wrongHost = await generateFor(keyA, {
    notBefore: new Date(now - 1 * DAY_MS),
    notAfter: new Date(now + 365 * DAY_MS),
    ips: ['127.0.0.2'],
    commonName: '127.0.0.2',
  });
  // Same as wrongHost, but also used as the second origin's own server
  // (https://127.0.0.2:port), which is NOT pinned in the pinned origin's session.
  const otherIp = wrongHost;
  const differentKey = await generateFor(keyB, {
    notBefore: new Date(now - 1 * DAY_MS),
    notAfter: new Date(now + 365 * DAY_MS),
    ips: ['127.0.0.1'],
  });

  // The pin is exactly what `npm run admin -- tls fingerprint` prints (the
  // server-side helper is the source of truth), computed independently of the
  // client implementation.
  const pinOf = (pem) => tlsSetup.spkiFingerprint(pem).base64;

  return {
    variants: { valid, expired, notYetValid, wrongHost, otherIp, differentKey },
    pins: {
      valid: pinOf(valid.cert),
      expired: pinOf(expired.cert),
      notYetValid: pinOf(notYetValid.cert),
      wrongHost: pinOf(wrongHost.cert),
      otherIp: pinOf(otherIp.cert),
      differentKey: pinOf(differentKey.cert),
    },
  };
}

module.exports = { makeCertificates };
