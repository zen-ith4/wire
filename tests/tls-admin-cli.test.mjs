// tests/tls-admin-cli.test.mjs
//
// Roadmap 10.1: admin commands for the self-signed TLS material. Every test
// spawns the REAL scripts/admin-cli.mjs against a throwaway WIRE_TLS_DIR and a
// nonexistent DB_PATH, so it also proves the tls commands work without a
// database and without the server running.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const tls = require('../utils/tlsSetup.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'admin-cli.mjs');
const IP = '10.10.0.7';
const GOOD_NOW = Date.parse('2026-06-01T00:00:00Z');

const dirs = [];
function tmpDir(prefix = 'wire-tls-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function cliEnv(dir) {
  return {
    ...process.env,
    NODE_ENV: 'development',
    DB_PATH: path.join(dir, 'db', 'never-opened.db'),
    WIRE_TLS_DIR: path.join(dir, 'tls'),
    // Non-tls commands load config/constants.js (and its secret checks);
    // tls commands must not need any of these (roadmap 10.4 lazy imports).
    JWT_SECRET: 'j'.repeat(48),
    KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
    TOTP_ENC_KEY: 't'.repeat(48),
    EMAIL_VERIFICATION_SECRET: 'e'.repeat(48),
    SETUP_COMPLETED: 'true',
    EMAIL_ENABLED: 'false',
  };
}

function runCli(env, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
}

async function material(dir, ip = IP) {
  return tls.generateSelfSignedCert(ip, { tlsDir: path.join(dir, 'tls'), nowMs: GOOD_NOW });
}

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

test('tls fingerprint --json prints both fingerprints and works without a database', async () => {
  const dir = tmpDir();
  const made = await material(dir);
  const env = cliEnv(dir);

  const result = runCli(env, ['tls', 'fingerprint', '--json']);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.equal(result.stderr, '');

  const json = JSON.parse(result.stdout);
  assert.equal(json.spkiPin, made.spki.base64);
  assert.equal(json.spkiPinHex, made.spki.hex);
  assert.equal(json.certFingerprintSha256, made.fingerprint);
  assert.notEqual(json.spkiPin, `sha256/${json.certFingerprintSha256}`);
  assert.equal(json.keyMode, '600');
  assert.equal(json.keyPresent, true);
  assert.equal(json.keyMatchesCert, true);
  assert.equal(json.expired, false);
  assert.ok(Array.isArray(json.subjectAltNames));
  assert.ok(json.subjectAltNames.some((s) => s.type === 'IP Address' && s.value === IP));
  assert.deepEqual(json.warnings, []);
  assert.equal(fs.existsSync(env.DB_PATH), false, 'the tls commands must not open/create the database');
});

test('tls fingerprint prints the two clearly labelled values in human form', async () => {
  const dir = tmpDir();
  const made = await material(dir);

  const result = runCli(cliEnv(dir), ['tls', 'fingerprint']);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.match(result.stdout, /SPKI pin \(SHA-256 of the public key/);
  assert.match(result.stdout, /Certificate SHA-256/);
  assert.ok(result.stdout.includes(made.spki.base64));
  assert.ok(result.stdout.includes(made.spki.hex));
  assert.ok(result.stdout.includes(made.fingerprint));
  assert.match(result.stdout, /subject alternative names: .*IP Address:10\.10\.0\.7/);
  assert.match(result.stdout, /private key: .*mode 0600/);
});

test('tls backup writes a 0600 key copy and refuses to overwrite without --yes', async () => {
  const dir = tmpDir();
  await material(dir);
  const env = cliEnv(dir);
  const target = path.join(dir, 'backup');

  const first = runCli(env, ['tls', 'backup', '--to', target]);
  assert.equal(first.status, 0, `stderr: ${first.stderr}`);
  assert.match(first.stdout, /SENSITIVE: key\.pem is the server's private key/);
  assert.equal(fs.existsSync(path.join(target, 'cert.pem')), true);
  assert.equal(fs.existsSync(path.join(target, 'key.pem')), true);
  if (process.platform !== 'win32') {
    assert.equal(modeOf(path.join(target, 'key.pem')), 0o600, 'backup key copy must be 0600');
    assert.equal(modeOf(path.join(target, 'cert.pem')), 0o644);
  }
  const originalKey = fs.readFileSync(path.join(target, 'key.pem'));

  const second = runCli(env, ['tls', 'backup', '--to', target]);
  assert.notEqual(second.status, 0, 'backup must refuse to overwrite without --yes');
  assert.match(second.stderr, /refusing to overwrite/);
  assert.deepEqual(fs.readFileSync(path.join(target, 'key.pem')), originalKey, 'refused backup must change nothing');

  const forced = runCli(env, ['tls', 'backup', '--to', target, '--yes']);
  assert.equal(forced.status, 0, `stderr: ${forced.stderr}`);
  assert.deepEqual(fs.readFileSync(path.join(target, 'key.pem')), originalKey);

  // No tls/ backup command elsewhere: database/backup.js covers the DB only,
  // which is why this command exists. (Documented in docs/TLS_PINNING_DESIGN.md.)
});

test('tls rotate requires --yes, archives the old key, and changes the SPKI pin', async () => {
  const dir = tmpDir();
  const made = await material(dir);
  const env = cliEnv(dir);
  const tlsDir = path.join(dir, 'tls');
  const oldKey = fs.readFileSync(path.join(tlsDir, 'key.pem'));

  const refused = runCli(env, ['tls', 'rotate']);
  assert.notEqual(refused.status, 0, 'rotate without --yes must be non-zero');
  assert.match(refused.stderr, /--yes/);
  assert.deepEqual(fs.readFileSync(path.join(tlsDir, 'key.pem')), oldKey, 'refused rotate must change nothing');
  assert.equal(fs.existsSync(path.join(tlsDir, 'archive')), false);

  const rotated = runCli(env, ['tls', 'rotate', '--yes']);
  assert.equal(rotated.status, 0, `stderr: ${rotated.stderr}`);
  assert.match(rotated.stdout, /Archived the previous key and certificate/);
  assert.match(rotated.stdout, /every pinned client must pin the new SPKI fingerprint again/);
  assert.match(rotated.stdout, /Reload Caddy/);
  assert.ok(rotated.stdout.includes(made.spki.base64), 'the old SPKI pin is printed for comparison');

  const archiveDir = fs.readdirSync(path.join(tlsDir, 'archive'))[0];
  const archive = path.join(tlsDir, 'archive', archiveDir);
  assert.ok(archiveDir);
  assert.ok(fs.existsSync(path.join(archive, 'key.pem')));
  assert.ok(fs.existsSync(path.join(archive, 'cert.pem')));
  assert.deepEqual(fs.readFileSync(path.join(archive, 'key.pem')), oldKey, 'archived key is the old key');
  if (process.platform !== 'win32') {
    assert.equal(modeOf(path.join(archive, 'key.pem')), 0o600);
    assert.equal(modeOf(archive) & 0o077, 0);
  }

  const now = tls.inspectTls({ tlsDir });
  assert.notEqual(now.spki.base64, made.spki.base64, 'rotation must change the SPKI pin');
  assert.notEqual(fs.readFileSync(path.join(tlsDir, 'key.pem')).toString(), oldKey.toString());
  // The rotated certificate is (re)issued for the same address taken from the
  // previous certificate.
  assert.ok(now.subjectAltNames.some((s) => s.type === 'IP Address' && s.value === IP));
  assert.equal(now.keyMatchesCert, true);
});

test('tls rotate --ip works when there is no material yet; plain rotate without a cert explains --ip', async () => {
  const dir = tmpDir();
  const env = cliEnv(dir);

  const noIp = runCli(env, ['tls', 'rotate', '--yes']);
  assert.notEqual(noIp.status, 0);
  assert.match(noIp.stderr, /--ip/);

  const withIp = runCli(env, ['tls', 'rotate', '--yes', '--ip', '10.10.7.7']);
  assert.equal(withIp.status, 0, `stderr: ${withIp.stderr}`);
  const info = tls.inspectTls({ tlsDir: path.join(dir, 'tls') });
  assert.ok(info.subjectAltNames.some((s) => s.type === 'IP Address' && s.value === '10.10.7.7'));
  assert.equal(info.keyMatchesCert, true);
  assert.match(JSON.parse(JSON.stringify({ pin: info.spki.base64 })).pin, /^sha256\//);
});

test('tls fingerprint on a missing directory fails loudly (exit non-zero)', () => {
  const dir = tmpDir();
  const result = runCli(cliEnv(dir), ['tls', 'fingerprint']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no TLS material/);
});

test('tls without a subcommand lists the subcommands and exits non-zero', () => {
  const dir = tmpDir();
  const result = runCli(cliEnv(dir), ['tls']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /tls needs a subcommand/);
});

test('tls fingerprint works with no application secrets and no .env (roadmap 10.4 lazy imports)', async () => {
  const dir = tmpDir('wire-tls-nosecrets-');
  const made = await material(dir);
  // No usable JWT/KDF/TOTP/email secrets, and a cwd with no .env in it. The
  // CLI loads <repo>/.env with dotenv, which does not override keys already
  // present in process.env — so set them to the EMPTY STRING (roadmap 10.5):
  // deleting them would let a developer machine's real .env silently refill
  // them and the test could never fail there. Empty is present-but-invalid:
  // if the lazy imports regress, config/constants fatals on these.
  const env = cliEnv(dir);
  for (const key of ['JWT_SECRET', 'KDF_FAKE_SALT_SECRET', 'TOTP_ENC_KEY', 'EMAIL_VERIFICATION_SECRET']) {
    env[key] = '';
  }
  const result = spawnSync(process.execPath, [CLI, 'tls', 'fingerprint', '--json'], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.equal(result.status, 0, `stdout: ${result.stdout} stderr: ${result.stderr}`);
  assert.equal(result.stderr.includes('KDF_FAKE_SALT_SECRET'), false, 'tls commands must not hit the server secret checks');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.spkiPin, made.spki.base64);
});
