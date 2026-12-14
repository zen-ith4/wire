// tests/tls-connection-string-cli.test.mjs
//
// Roadmap 10.3 server-side CLI:
//   tls connection-string [--origin <https origin>] [--json]
//   invite create in a self-signed deployment (pin-bearing link) vs domain
//
// Every test spawns the REAL scripts/admin-cli.mjs against a throwaway
// WIRE_TLS_DIR / DB_PATH, so this also proves the tls commands work without
// the server or database. The connection-string format itself is covered by
// tests/connection-string.test.mjs; here we check the operator-facing output,
// origin resolution, exit codes and the invite DB row.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import { tmpDir, cleanupTmp, Database, ROOT } from './credentials/_fixture.mjs';

const require = createRequire(import.meta.url);
const tls = require('../utils/tlsSetup.js');
const connectionString = require('../utils/connectionString.js');

const CLI = path.join(ROOT, 'scripts', 'admin-cli.mjs');
const ADMIN_USERNAME = 'cliadmin';

after(() => cleanupTmp());

function cliEnv(dir, { tlsDir, extraEnv = {} } = {}) {
  const env = {
    ...process.env,
    DB_PATH: path.join(dir, 'data.db'),
    NODE_ENV: 'development',
    JWT_SECRET: 'j'.repeat(48),
    KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
    TOTP_ENC_KEY: 't'.repeat(48),
    EMAIL_VERIFICATION_SECRET: 'e'.repeat(48),
    SETUP_COMPLETED: 'true',
    EMAIL_ENABLED: 'false',
    DEFAULT_ADMIN_USER: '',
    DEFAULT_ADMIN_PASS: '',
    USER_DATA_ROOT: path.join(dir, 'user-data'),
    CHAT_UPLOAD_DIR: path.join(dir, 'chat'),
    DM_UPLOAD_DIR: path.join(dir, 'dm'),
    GROUP_UPLOAD_DIR: path.join(dir, 'group'),
    AVATAR_DIR: path.join(dir, 'avatars'),
    BANNER_DIR: path.join(dir, 'banners'),
    TMPDIR: path.join(dir, 'tmp'),
  };
  if (tlsDir) env.WIRE_TLS_DIR = tlsDir;
  return { ...env, ...extraEnv };
}

function runCli(env, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
}

function setupDb(env) {
  const init = runCli(env, ['list-users']);
  assert.equal(init.status, 0, `CLI schema init failed: ${init.stdout} ${init.stderr}`);
  const db = new Database(path.join(env.DB_PATH));
  try {
    db.prepare(`
      INSERT INTO users (username, password_hash, is_admin, auth_scheme, kdf_salt, kdf_iterations, is_active, token_version)
      VALUES (?, 'hash', 1, 1, 'salt', 600000, 1, 0)
    `).run(ADMIN_USERNAME);
  } finally {
    db.close();
  }
}

test('tls connection-string: self-signed cert yields a pinned string + readable fingerprint + cert SHA-256', async () => {
  const dir = tmpDir('wire-conn-cli-');
  const tlsDir = path.join(dir, 'tls');
  const made = await tls.generateSelfSignedCert('127.0.0.1', { tlsDir });
  const env = cliEnv(dir, { tlsDir });

  const json = runCli(env, ['tls', 'connection-string', '--origin', 'https://chat.example.com', '--json']);
  assert.equal(json.status, 0, `stderr: ${json.stderr}`);
  const body = JSON.parse(json.stdout);
  assert.equal(body.mode, 'self-signed');
  assert.equal(body.selfSigned, true);
  assert.equal(body.origin, 'https://chat.example.com');
  assert.equal(body.spkiPin, made.spki.base64);
  assert.deepEqual(body.spkiPinReadable, connectionString.formatReadableSpkiPin(made.spki.base64).lines);
  assert.equal(body.certFingerprintSha256, made.fingerprint);

  const parsed = connectionString.parseConnectionString(body.connectionString);
  assert.equal(parsed.origin, 'https://chat.example.com');
  assert.equal(parsed.pin, made.spki.base64);
  assert.equal(parsed.invite, null, 'tls connection-string never includes an invite');

  const text = runCli(env, ['tls', 'connection-string', '--origin', 'https://chat.example.com']);
  assert.equal(text.status, 0, `stderr: ${text.stderr}`);
  assert.match(text.stdout, /Connection string/);
  assert.ok(text.stdout.includes(body.connectionString), 'text output shows the same string');
  assert.ok(text.stdout.includes(connectionString.formatReadableSpkiPin(made.spki.base64).lines[0]));
  assert.ok(text.stdout.includes(made.fingerprint));

  assert.equal(fs.existsSync(env.DB_PATH), false, 'the tls commands must not open/create the database');
});

test('tls connection-string: self-signed without a resolvable origin refuses and asks for --origin', async () => {
  const dir = tmpDir('wire-conn-cli-');
  const tlsDir = path.join(dir, 'tls');
  await tls.generateSelfSignedCert('127.0.0.1', { tlsDir });
  const env = cliEnv(dir, { tlsDir, extraEnv: { PUBLIC_BASE_URL: '', CLIENT_URL: '' } });

  const result = runCli(env, ['tls', 'connection-string']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--origin/);
  assert.match(result.stderr, /PUBLIC_BASE_URL/);
});

test('tls connection-string: domain mode (no cert.pem) yields the plain origin, no pin', () => {
  const dir = tmpDir('wire-conn-cli-');
  const env = cliEnv(dir, { tlsDir: path.join(dir, 'missing-tls') });

  const result = runCli(env, ['tls', 'connection-string', '--origin', 'https://chat.example.com', '--json']);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  const body = JSON.parse(result.stdout);
  assert.equal(body.mode, 'domain');
  assert.equal(body.selfSigned, false);
  assert.equal(body.spkiPin, null);
  assert.equal(body.spkiPinReadable, null);
  assert.equal(body.connectionString, 'https://chat.example.com');
});

test('tls connection-string: PUBLIC_BASE_URL supplies the origin when --origin is absent', async () => {
  const dir = tmpDir('wire-conn-cli-');
  const tlsDir = path.join(dir, 'tls');
  await tls.generateSelfSignedCert('127.0.0.1', { tlsDir });
  const env = cliEnv(dir, { tlsDir, extraEnv: { PUBLIC_BASE_URL: 'https://public.example.com/' } });

  const result = runCli(env, ['tls', 'connection-string', '--json']);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  const body = JSON.parse(result.stdout);
  assert.equal(body.origin, 'https://public.example.com');
  assert.ok(connectionString.parseConnectionString(body.connectionString).pin);
});

test('invite create: self-signed mode puts the pin in the link and prints it; no plaintext code in the DB', async () => {
  const dir = tmpDir('wire-invite-pin-');
  const tlsDir = path.join(dir, 'tls');
  const made = await tls.generateSelfSignedCert('127.0.0.1', { tlsDir });
  const env = cliEnv(dir, { tlsDir });
  setupDb(env);

  const result = runCli(env, ['invite', 'create', '--origin', 'https://chat.example.com']);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);

  const code = result.stdout.match(/code: ([A-Za-z0-9_-]{43})/)[1];
  const link = result.stdout.match(/link: (\S+)/)[1];
  const parsed = connectionString.parseConnectionString(link);
  assert.equal(parsed.origin, 'https://chat.example.com');
  assert.equal(parsed.pin, made.spki.base64);
  assert.equal(parsed.invite, code);
  assert.match(result.stdout, /fingerprint/);

  const db = new Database(env.DB_PATH, { readonly: true });
  try {
    const rows = db.prepare('SELECT code_hash FROM invites').all();
    assert.equal(rows.length, 1);
    assert.equal(JSON.stringify(rows).includes(code), false, 'the plaintext invite code is not stored');
    const audit = db.prepare('SELECT details_json FROM admin_audit_log').all();
    assert.equal(JSON.stringify(audit).includes(code), false, 'the audit log does not contain the code');
  } finally {
    db.close();
  }
});

test('invite create: self-signed mode without an origin refuses and asks for --origin', async () => {
  const dir = tmpDir('wire-invite-pin-');
  const tlsDir = path.join(dir, 'tls');
  await tls.generateSelfSignedCert('127.0.0.1', { tlsDir });
  const env = cliEnv(dir, { tlsDir, extraEnv: { PUBLIC_BASE_URL: '', CLIENT_URL: '' } });
  setupDb(env);

  const result = runCli(env, ['invite', 'create']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--origin/);
});

test('invite create: domain mode keeps the relative fragment-only link (no pin)', () => {
  const dir = tmpDir('wire-invite-domain-');
  const env = cliEnv(dir, { tlsDir: path.join(dir, 'missing-tls') });
  setupDb(env);

  const result = runCli(env, ['invite', 'create']);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  const code = result.stdout.match(/code: ([A-Za-z0-9_-]{43})/)[1];
  assert.equal(result.stdout.includes('#pin='), false);
  assert.ok(result.stdout.includes(`link: /#invite=${code}`));

  const withOrigin = runCli(env, ['invite', 'create', '--origin', 'https://chat.example.com']);
  assert.equal(withOrigin.status, 0, `stderr: ${withOrigin.stderr}`);
  const code2 = withOrigin.stdout.match(/code: ([A-Za-z0-9_-]{43})/)[1];
  assert.ok(withOrigin.stdout.includes(`link: https://chat.example.com/#invite=${code2}`));
  assert.equal(withOrigin.stdout.includes('#pin='), false);
});
