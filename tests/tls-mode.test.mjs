// tests/tls-mode.test.mjs
//
// Roadmap 10.3: the documented self-signed detection rule behind every server
// surface (CLI, admin Connect card, invite links):
//   no tls/cert.pem -> domain (Caddy-managed public CA; no pin);
//   cert.pem present and self-issued (subject == issuer, self-signature
//   verifies) -> self-signed (pin advertised);
//   cert.pem present but CA-issued -> domain (no pin);
//   unreadable cert.pem -> unknown (never guessed).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tls = require('../utils/tlsSetup.js');

const dirs = [];
function tmpDir(prefix = 'wire-tls-mode-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('TLS mode: no cert.pem means domain mode (public CA, no pin)', () => {
  const dir = tmpDir();
  const mode = tls.detectTlsMode({ tlsDir: dir });
  assert.equal(mode.mode, 'domain');
  assert.equal(mode.selfSigned, false);
  assert.equal(mode.certFingerprint, null);
  assert.equal(mode.spki, null);
});

test('TLS mode: a generated self-signed certificate is detected as self-signed', async () => {
  const dir = path.join(tmpDir(), 'tls');
  const made = await tls.generateSelfSignedCert('127.0.0.1', { tlsDir: dir });
  const mode = tls.detectTlsMode({ tlsDir: dir });
  assert.equal(mode.mode, 'self-signed');
  assert.equal(mode.selfSigned, true);
  assert.equal(mode.spki.base64, made.spki.base64);
  assert.equal(mode.certFingerprint, made.fingerprint);
});

test('TLS mode: a CA-issued certificate in cert.pem is domain mode (no pin)', () => {
  const dir = tmpDir();
  const caKey = path.join(dir, 'ca.key');
  const caCert = path.join(dir, 'ca.pem');
  const leafKey = path.join(dir, 'leaf.key');
  const leafCsr = path.join(dir, 'leaf.csr');
  const leafCert = path.join(dir, 'leaf.pem');
  const ext = path.join(dir, 'leaf.ext');
  fs.writeFileSync(ext, 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '2', '-subj', '/CN=Test CA'], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', leafKey, '-out', leafCsr, '-subj', '/CN=wire.example.com'], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-req', '-in', leafCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', leafCert, '-days', '2', '-extfile', ext], { stdio: 'ignore' });

  const tlsDir = path.join(dir, 'tls');
  fs.mkdirSync(tlsDir);
  fs.copyFileSync(leafCert, path.join(tlsDir, 'cert.pem'));
  fs.copyFileSync(leafKey, path.join(tlsDir, 'key.pem'));

  const mode = tls.detectTlsMode({ tlsDir });
  assert.equal(mode.mode, 'domain');
  assert.equal(mode.selfSigned, false);
  assert.ok(mode.certFingerprint, 'certificate hash is still available for the card');
  assert.ok(mode.spki && mode.spki.base64.startsWith('sha256/'), 'SPKI can still be rendered for display');
});

test('TLS mode: an unreadable certificate is reported as unknown, not guessed', () => {
  const dir = path.join(tmpDir(), 'tls');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cert.pem'), 'not a certificate\n');
  const mode = tls.detectTlsMode({ tlsDir: dir });
  assert.equal(mode.mode, 'unknown');
  assert.equal(mode.selfSigned, false);
  assert.ok(mode.warning);
});
