// tests/tls-stable-key.test.mjs
//
// Roadmap 10.1: the self-signed TLS private key must be stable.
//
// The security-critical property: re-running setup (or renewing a certificate
// for a new IP / an expired date) must NOT change the private key, because the
// SPKI fingerprint derived from it is what a client will pin (roadmap 10.2).
// Anything we cannot read or that does not match the certificate is a loud
// failure that changes no file - never a silent regeneration.
//
// Every test uses its own throwaway directory; nothing here reads or writes the
// repository's tls/ directory or Caddyfile (WIRE_TLS_DIR / WIRE_CADDYFILE are
// per-call overrides passed as opts.tlsDir / opts.caddyfilePath).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tls = require('../utils/tlsSetup.js');

const dirs = [];
function tmpDir(prefix = 'wire-tls-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

const GOOD_NOW = Date.parse('2026-06-01T00:00:00Z');
const IP = '10.10.0.7';

function readPair(dir) {
  return {
    key: fs.readFileSync(path.join(dir, 'key.pem')),
    cert: fs.readFileSync(path.join(dir, 'cert.pem')),
  };
}

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

async function makePair(dir, ip = IP, nowMs = GOOD_NOW, extra = {}) {
  return tls.generateSelfSignedCert(ip, { tlsDir: dir, nowMs, ...extra });
}

// Independent SPKI computation: parse the certificate with node:crypto only,
// export the SubjectPublicKeyInfo DER and hash it. Deliberately does not call
// any tlsSetup.js helper (the module's own code is what is under test), and
// additionally checks that it equals the SPKI derived from the private key.
function independentSpkiFromCert(certPem) {
  const x509 = new crypto.X509Certificate(certPem);
  const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(spkiDer).digest();
  return {
    hex: digest.toString('hex').toUpperCase().match(/.{2}/g).join(':'),
    base64: `sha256/${digest.toString('base64')}`,
  };
}

function independentSpkiFromKey(keyPem) {
  const key = crypto.createPrivateKey(keyPem);
  const spkiDer = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(spkiDer).digest();
  return {
    hex: digest.toString('hex').toUpperCase().match(/.{2}/g).join(':'),
    base64: `sha256/${digest.toString('base64')}`,
  };
}

test('re-running setup keeps the key, the SPKI pin and both files byte-identical', async () => {
  const dir = tmpDir();

  const first = await makePair(dir);
  const firstBytes = readPair(dir);

  // A day later, same IP: this is the normal "butter-fingered setup twice" case.
  const second = await makePair(dir, IP, GOOD_NOW + 24 * 60 * 60 * 1000);
  const secondBytes = readPair(dir);

  assert.equal(first.certReused, false);
  assert.equal(second.certReused, true, 'a current certificate for the same IP must be reused untouched');
  assert.equal(second.keyReused, true);
  assert.deepEqual(secondBytes.key, firstBytes.key, 'key.pem must not change on a re-run');
  assert.deepEqual(secondBytes.cert, firstBytes.cert, 'cert.pem must not change on a re-run');
  assert.equal(second.spki.base64, first.spki.base64);
  assert.equal(second.fingerprint, first.fingerprint);
  assert.deepEqual(second.spki, first.spki);
});

test('a new IP re-issues the certificate for the same key: SPKI pin unchanged, certificate fingerprint changes', async () => {
  const dir = tmpDir();
  const first = await makePair(dir);
  const firstKeyBytes = fs.readFileSync(path.join(dir, 'key.pem'));
  const firstCertBytes = fs.readFileSync(path.join(dir, 'cert.pem'));

  const second = await makePair(dir, '10.10.9.9', GOOD_NOW + 60 * 1000);

  assert.equal(second.keyReused, true, 'the existing key must be reused for a SAN change');
  assert.equal(second.certReused, false, 'a certificate without the new IP in its SANs must be renewed');
  assert.equal(second.spki.base64, first.spki.base64, 'SPKI pin must survive renewal');
  assert.notEqual(second.fingerprint, first.fingerprint, 'the certificate fingerprint must change on renewal');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'key.pem')), firstKeyBytes, 'key.pem bytes must be untouched');
  assert.notDeepEqual(fs.readFileSync(path.join(dir, 'cert.pem')), firstCertBytes);

  const x509 = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'cert.pem')));
  assert.match(x509.subjectAltName, /IP Address:10\.10\.9\.9/);
  assert.match(x509.subjectAltName, /IP Address:127\.0\.0\.1/);
  assert.match(x509.subjectAltName, /DNS:localhost/);
});

test('an expired certificate is renewed for the same key (SPKI pin survives)', async () => {
  const dir = tmpDir();
  const first = await makePair(dir, IP, GOOD_NOW);

  // Past the 10-year validity of the first certificate.
  const later = GOOD_NOW + 11 * 365 * 24 * 60 * 60 * 1000;
  const second = await makePair(dir, IP, later);

  assert.equal(second.keyReused, true);
  assert.equal(second.certReused, false);
  assert.equal(second.spki.base64, first.spki.base64);
  assert.ok(second.notAfter.getTime() > later, 'renewed certificate must be valid at mint time');
  assert.ok(second.notBefore.getTime() <= later);
});

test('a no-RTC boot reuses an existing current certificate instead of refusing', async () => {
  const dir = tmpDir();
  const first = await makePair(dir);
  const before = readPair(dir);

  // Raw clock at 1970: minting would be refused, but serving the existing,
  // real-world-valid certificate is exactly what a no-RTC reboot needs.
  const rebooted = await makePair(dir, IP, Date.parse('1970-01-01T00:00:01Z'));
  assert.equal(rebooted.certReused, true);
  assert.equal(rebooted.spki.base64, first.spki.base64);
  assert.deepEqual(readPair(dir), before);
});

test('TLS_ALLOW_BAD_CLOCK=1 is the documented wizard override for the clock floor', async () => {
  const dir = tmpDir();
  const beforeFloor = Date.parse('1970-01-01T00:00:01Z');
  const previous = process.env.TLS_ALLOW_BAD_CLOCK;
  process.env.TLS_ALLOW_BAD_CLOCK = '1';
  try {
    const result = await makePair(dir, IP, beforeFloor);
    assert.equal(result.notBefore.getTime(), beforeFloor - tls.TLS_CERT_NOT_BEFORE_MARGIN_DAYS * 24 * 60 * 60 * 1000);
  } finally {
    if (previous === undefined) delete process.env.TLS_ALLOW_BAD_CLOCK;
    else process.env.TLS_ALLOW_BAD_CLOCK = previous;
  }
});

test('invalid key: setup refuses, reports loudly, and leaves every byte on disk unchanged', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'key.pem'), 'this is not a private key\n', { mode: 0o600 });

  const before = fs.readFileSync(path.join(dir, 'key.pem'));
  await assert.rejects(
    () => makePair(dir),
    (err) => {
      assert.equal(err.code, 'KEY_INVALID');
      assert.match(err.message, /cannot be read as a private key/);
      assert.match(err.message, /would silently break every client pin/);
      return true;
    }
  );
  assert.deepEqual(fs.readFileSync(path.join(dir, 'key.pem')), before);
  assert.equal(fs.existsSync(path.join(dir, 'cert.pem')), false);
});

test('key/certificate mismatch: setup refuses and changes nothing', async () => {
  const dir = tmpDir();
  const otherDir = tmpDir();
  await makePair(dir);
  await makePair(otherDir, '10.10.4.4');
  // A restored backup that mixed up the two files: cert.pem belongs to another key.
  fs.copyFileSync(path.join(otherDir, 'cert.pem'), path.join(dir, 'cert.pem'));

  const before = readPair(dir);
  await assert.rejects(
    () => makePair(dir),
    (err) => {
      assert.equal(err.code, 'KEY_CERT_MISMATCH');
      assert.match(err.message, /does not match/);
      return true;
    }
  );
  assert.deepEqual(readPair(dir), before);
});

test('missing key with an existing certificate: setup refuses unless start-over is explicit', async () => {
  const dir = tmpDir();
  const first = await makePair(dir);
  const certBefore = fs.readFileSync(path.join(dir, 'cert.pem'));
  fs.unlinkSync(path.join(dir, 'key.pem'));

  await assert.rejects(
    () => makePair(dir),
    (err) => {
      assert.equal(err.code, 'KEY_MISSING');
      assert.match(err.message, /Refusing to generate a new key/);
      return true;
    }
  );
  assert.deepEqual(fs.readFileSync(path.join(dir, 'cert.pem')), certBefore);
  assert.equal(fs.existsSync(path.join(dir, 'key.pem')), false, 'a refused run must not create a key');

  // The only way past it is explicit: generate a new key and certificate.
  const restarted = await makePair(dir, IP, GOOD_NOW, { startOver: true });
  assert.equal(restarted.keyReused, false);
  assert.notEqual(restarted.spki.base64, first.spki.base64);
  assert.equal(fs.existsSync(path.join(dir, 'key.pem')), true);
});

test('minting refuses an unset clock; the override mints and sets notBefore one day in the past', async () => {
  const dir = tmpDir();
  const beforeFloor = Date.parse('1970-01-01T00:00:01Z');

  await assert.rejects(
    () => makePair(dir, IP, beforeFloor),
    (err) => {
      assert.equal(err.code, 'CLOCK_REFUSED');
      assert.match(err.message, /earlier than/);
      assert.match(err.message, /Set the OS clock first/);
      return true;
    }
  );
  assert.equal(fs.existsSync(path.join(dir, 'cert.pem')), false);
  assert.equal(fs.existsSync(path.join(dir, 'key.pem')), false);

  const override = await makePair(dir, IP, beforeFloor, { allowClockOverride: true });
  assert.equal(override.notBefore.getTime(), beforeFloor - tls.TLS_CERT_NOT_BEFORE_MARGIN_DAYS * 24 * 60 * 60 * 1000);

  // The normal path: notBefore is exactly one day back, so a client clock that
  // is slightly behind does not see "not yet valid".
  const dir2 = tmpDir();
  const normal = await makePair(dir2, IP, GOOD_NOW);
  assert.equal(normal.notBefore.getTime(), GOOD_NOW - 24 * 60 * 60 * 1000);
  const years = (normal.notAfter.getTime() - normal.notBefore.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
  assert.ok(years >= 9.9 && years <= 10.1, `validity should be ~10 years, got ${years}`);
});

test('atomic writes + modes: a fault after the key temp file leaves the live files untouched', async () => {
  const dir = tmpDir();
  for (const fault of ['after-key-temp', 'after-cert-temp', 'after-key-rename']) {
    await assert.rejects(
      () => makePair(dir, IP, GOOD_NOW, { fault }),
      /injected fault/
    );
    assert.equal(fs.existsSync(path.join(dir, 'key.pem')), false, `${fault}: no live key file may appear`);
    assert.equal(fs.existsSync(path.join(dir, 'cert.pem')), false, `${fault}: no live cert file may appear`);
    const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(leftovers, [], `${fault}: temp files must be cleaned up`);
  }

  const created = await makePair(dir);
  assert.equal(created.keyReused, false);
  if (process.platform !== 'win32') {
    assert.equal(modeOf(path.join(dir, 'key.pem')), 0o600, 'private key must be 0600');
    assert.equal(modeOf(path.join(dir, 'cert.pem')), 0o644, 'certificate is public: 0644');
    assert.equal(modeOf(dir) & 0o077, 0, 'tls directory must not be group/world readable');
  } else {
    assert.ok(true, 'POSIX modes are not enforced on Windows');
  }
});

test('a pre-existing loose key mode is fixed to 0600 with a warning', async () => {
  if (process.platform === 'win32') {
    assert.ok(true, 'POSIX modes are not enforced on Windows');
    return;
  }
  const dir = tmpDir();
  await makePair(dir);
  fs.chmodSync(path.join(dir, 'key.pem'), 0o644);

  const result = await makePair(dir, IP, GOOD_NOW + 60 * 1000);
  assert.equal(modeOf(path.join(dir, 'key.pem')), 0o600, 'loose key mode must be tightened');
  assert.ok(result.warnings.some((w) => /readable by others/.test(w)), `expected a mode warning, got: ${result.warnings.join('; ')}`);
});

test('SPKI fingerprint equals two independent node:crypto computations (key and certificate)', async () => {
  const dir = tmpDir();
  const result = await makePair(dir);
  const certPem = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
  const keyPem = fs.readFileSync(path.join(dir, 'key.pem'), 'utf8');

  const fromCert = independentSpkiFromCert(certPem);
  const fromKey = independentSpkiFromKey(keyPem);
  assert.deepEqual(fromCert, fromKey, 'the certificate must carry the private key\'s public key');
  assert.deepEqual(result.spki, fromCert);
  assert.match(result.spki.base64, /^sha256\/[A-Za-z0-9+/]{43}=$/);
  assert.match(result.spki.hex, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);

  // The certificate fingerprint is the whole-DER hash in the existing
  // "AA:BB:.." browser-dialog format.
  const der = Buffer.from(certPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const certHex = crypto.createHash('sha256').update(der).digest('hex').toUpperCase().match(/.{2}/g).join(':');
  assert.equal(tls.certFingerprint(certPem), certHex);
  assert.equal(result.fingerprint, certHex);
  assert.notEqual(result.spki.hex, certHex, 'SPKI pin and certificate fingerprint are different values');
});

test('openssl agrees with the SPKI pin (loudly skipped when openssl is absent)', async (t) => {
  const version = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (version.error || version.status !== 0) {
    t.diagnostic('openssl not found: SPKI cross-check against openssl SKIPPED (no openssl in this environment)');
    return;
  }

  const dir = tmpDir();
  const result = await makePair(dir);
  const certPath = path.join(dir, 'cert.pem');

  const pub = spawnSync('openssl', ['x509', '-in', certPath, '-noout', '-pubkey'], { encoding: 'utf8' });
  assert.equal(pub.status, 0, `openssl x509 failed: ${pub.stderr}`);
  const der = spawnSync('openssl', ['pkey', '-pubin', '-outform', 'DER'], { input: pub.stdout });
  assert.equal(der.status, 0, `openssl pkey failed: ${der.stderr}`);
  const hex = crypto.createHash('sha256').update(der.stdout).digest('hex').toUpperCase().match(/.{2}/g).join(':');
  assert.equal(result.spki.hex, hex, `openssl says ${hex}, module says ${result.spki.hex}`);
});

test('an install created by the previous release (key + cert written by selfsigned directly) is reused', async () => {
  // Emulate the pre-10.1 files exactly: a fresh key pair and a certificate for
  // it, written as key.pem 0600 / cert.pem 0644. The new code must adopt the
  // existing key instead of generating another one.
  const dir = tmpDir();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const notBefore = new Date(GOOD_NOW - 24 * 60 * 60 * 1000);
  const notAfter = new Date(notBefore);
  notAfter.setFullYear(notAfter.getFullYear() + 10);
  const selfsigned = require('selfsigned');
  const pems = await selfsigned.generate([{ name: 'commonName', value: IP }], {
    algorithm: 'sha256',
    keyPair: { privateKey: keyPem, publicKey: publicPem },
    notBeforeDate: notBefore,
    notAfterDate: notAfter,
    extensions: [{
      name: 'subjectAltName',
      altNames: [{ type: 7, ip: IP }, { type: 7, ip: '127.0.0.1' }, { type: 2, value: 'localhost' }],
    }],
  });
  fs.writeFileSync(path.join(dir, 'key.pem'), pems.private, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'cert.pem'), pems.cert, { mode: 0o644 });

  const result = await makePair(dir, IP, GOOD_NOW);

  assert.equal(result.keyReused, true);
  assert.equal(result.certReused, true);
  assert.deepEqual(result.spki, independentSpkiFromKey(pems.private));
  assert.equal(result.spki.hex, independentSpkiFromCert(pems.cert).hex);
});

test('domain mode Caddyfile is unchanged and touches no TLS directory', () => {
  const dir = tmpDir();
  const caddyfile = path.join(dir, 'Caddyfile');
  const written = tls.writeCaddyfileForDomain('chat.example.com', 3000, { caddyfilePath: caddyfile });

  assert.equal(written, caddyfile);
  const content = fs.readFileSync(caddyfile, 'utf8');
  assert.equal(
    content,
    'chat.example.com {\n' +
    '\treverse_proxy localhost:3000 {\n' +
    '\t\t# Overwrite, never append: the app trusts X-Forwarded-For only from loopback.\n' +
    '\t\theader_up X-Forwarded-For {remote_host}\n' +
    '\t}\n' +
    '}\n'
  );
  assert.equal(fs.existsSync(path.join(dir, 'tls')), false, 'domain mode must not create a TLS directory');
});
