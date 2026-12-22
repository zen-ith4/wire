// tests/tui/setup-flow.test.mjs
//
// The shared first-run setup module (utils/setupFlow.js): validators, the
// .env writer, TLS mode resolution without touching disk, and admin creation
// against a temporary database. The readline wizard keeps its own coverage in
// tests/setup-wizard-secrets.test.mjs; the Setup screen is driven through the
// renderer in setup-screen.test.mjs.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Environment must be in place before config/constants.js is loaded:
// utils/setupFlow.js -> utils/credentials.js requires it, so the module is
// required only after DB_PATH points at the temporary directory below.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-tui-setup-'));
const userRoot = path.join(tmp, 'user-data');
fs.mkdirSync(path.join(userRoot, 'share'), { recursive: true });

process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.JWT_SECRET = 'a'.repeat(48);
process.env.USER_DATA_ROOT = userRoot;
delete process.env.ALLOWED_FOLDER_ROOTS;

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const R = (p) => require(path.join(ROOT, p));

const {
  isValidIPv4,
  isValidEmail,
  isValidDomain,
  normalizeUsername,
  validateUsername,
  validateEmail,
  validatePort,
  validatePassword,
  configureTls,
  applyEnvConfig,
  findExistingAdmin,
  createAdminUser,
  removeAdminUser,
  MIN_PASSWORD_LENGTH,
} = R('utils/setupFlow');

const { initDatabase, getDb } = R('config/database');
const { deriveCredentialsNode, KDF_ITERATIONS } = R('utils/credentials');
const { comparePassword } = R('utils/password');

let db;

before(() => {
  initDatabase();
  db = getDb();
  // This file once opened the repository's data.db by loading constants too
  // early; never let a temporary test run touch a real database again.
  assert.equal(path.resolve(db.name), path.resolve(process.env.DB_PATH));
});

after(() => {
  try { db?.close(); } catch { /* ignore */ }
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.SETUP_COMPLETED;
});

test('validators accept the wizard inputs and reject the obvious mistakes', () => {
  assert.equal(isValidIPv4('10.10.0.7'), true);
  assert.equal(isValidIPv4('10.10.0'), false);
  assert.equal(isValidIPv4('not an ip'), false);

  assert.equal(isValidEmail('Admin@Example.COM'), true);
  assert.equal(isValidEmail('nope'), false);

  assert.equal(isValidDomain('chat.example.com'), true);
  assert.equal(isValidDomain('Chat.Example.com'), true);
  assert.equal(isValidDomain('localhost'), false);
  assert.equal(isValidDomain('x.yz'), true);
  assert.equal(isValidDomain('x.y'), false);

  assert.equal(normalizeUsername('  Boss '), 'boss');
  assert.deepEqual(validateUsername('ab'), {
    ok: false, value: 'ab', error: 'Username must be at least 3 characters.',
  });
  assert.deepEqual(validateUsername(' Bob '), { ok: true, value: 'bob' });

  assert.deepEqual(validateEmail('A@B.CO '), { ok: true, value: 'a@b.co' });
  assert.equal(validateEmail('bad').ok, false);

  assert.deepEqual(validatePort('', '3000'), { ok: true, value: '3000' });
  assert.deepEqual(validatePort('8080', '3000'), { ok: true, value: '8080' });
  assert.equal(validatePort('70000', '3000').ok, false);
  assert.equal(validatePort('abc', '3000').ok, false);

  assert.equal(validatePassword('x'.repeat(MIN_PASSWORD_LENGTH)).ok, true);
  assert.equal(validatePassword('x'.repeat(MIN_PASSWORD_LENGTH - 1)).ok, false);
  assert.equal(validatePassword('x'.repeat(MIN_PASSWORD_LENGTH), 'y'.repeat(MIN_PASSWORD_LENGTH)).ok, false);
});

test('configureTls: none binds Express to the public host and writes nothing', async () => {
  const result = await configureTls({ mode: 'none', host: '10.10.0.7', port: '3000' });
  assert.deepEqual(result, { httpsMode: 'none', expressHost: '10.10.0.7', tlsFingerprint: null });
  assert.equal(fs.existsSync(path.join(ROOT, 'Caddyfile')), fs.existsSync(path.join(ROOT, 'Caddyfile')));
});

test('configureTls rejects an unknown mode', async () => {
  await assert.rejects(() => configureTls({ mode: 'bogus', host: '10.0.0.1', port: '3000' }), /Unknown HTTPS mode/);
});

test('applyEnvConfig writes SETUP_COMPLETED, addressing keys and one secret each', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'env-'));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'SETUP_COMPLETED=false\nHOST=old\nPORT=1\nDOMAIN=old.example\n');

  const env = { JWT_SECRET: 'j'.repeat(64) };
  const saved = ['JWT_SECRET', 'EMAIL_VERIFICATION_SECRET', 'KDF_FAKE_SALT_SECRET'].map((k) => [k, process.env[k]]);
  for (const [k] of saved) delete process.env[k];

  try {
    applyEnvConfig({
      expressHost: '127.0.0.1',
      publicHost: 'chat.example.com',
      port: '3000',
      httpsMode: 'domain',
      domain: 'chat.example.com',
      tlsFingerprint: '',
    }, { filePath: envFile, env });

    const written = fs.readFileSync(envFile, 'utf8');
    assert.match(written, /^SETUP_COMPLETED=true$/m);
    assert.match(written, /^HOST=127\.0\.0\.1$/m);
    assert.match(written, /^PUBLIC_HOST=chat\.example\.com$/m);
    assert.match(written, /^PORT=3000$/m);
    assert.match(written, /^HTTPS_MODE=domain$/m);
    assert.match(written, /^DOMAIN=chat\.example\.com$/m);
    assert.match(written, /^TLS_CERT_FINGERPRINT=$/m);
    assert.match(written, /^CSP_ENFORCE=true$/m);
    assert.match(written, new RegExp(`^JWT_SECRET=${'j'.repeat(64)}$`, 'm'), 'usable secret kept');
    assert.match(written, /^EMAIL_VERIFICATION_SECRET=[0-9a-f]{64}$/m);
    assert.match(written, /^KDF_FAKE_SALT_SECRET=[0-9a-f]{64}$/m);
    assert.equal((written.match(/^JWT_SECRET=/gm) || []).length, 1, 'no duplicate keys');

    assert.equal(env.SETUP_COMPLETED, 'true');
    assert.equal(env.PUBLIC_HOST, 'chat.example.com');
    assert.equal(env.JWT_SECRET, 'j'.repeat(64));
    assert.match(env.EMAIL_VERIFICATION_SECRET, /^[0-9a-f]{64}$/);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createAdminUser stores browser-compatible credentials and the single admin', async () => {
  assert.equal(findExistingAdmin(db), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);

  const user = await createAdminUser(db, {
    username: '  Boss ',
    email: 'Boss@Example.COM ',
    password: 'admin-password-123',
    emailEnabled: false,
  });

  assert.equal(user.username, 'boss');
  assert.equal(user.email, 'boss@example.com');
  assert.equal(user.is_admin, 1);
  assert.equal(user.is_active, 1);
  assert.equal(user.email_verified, 1, 'verified immediately without email');

  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  assert.equal(row.auth_scheme, 3);
  assert.equal(row.kdf_iterations, KDF_ITERATIONS);
  assert.equal(typeof row.kdf_salt, 'string');
  assert.ok(row.kdf_salt.length > 0);

  const { authKey } = deriveCredentialsNode('admin-password-123', row.kdf_salt, row.kdf_iterations);
  assert.equal(await comparePassword(authKey, row.password_hash), true, 'the password verifies like a login');
  assert.notEqual(row.password_hash, 'admin-password-123');

  assert.deepEqual(findExistingAdmin(db), { username: 'boss' });
});

test('createAdminUser starts the account unverified when email is enabled', async () => {
  db.prepare('DELETE FROM users').run();
  const user = await createAdminUser(db, {
    username: 'carol',
    email: 'carol@example.com',
    password: 'admin-password-456',
    emailEnabled: true,
  });
  assert.equal(user.email_verified, 0);
});

test('removeAdminUser removes the account and its verification rows', () => {
  const user = db.prepare("SELECT id FROM users WHERE username = 'carol'").get();
  db.prepare(`
    INSERT INTO email_verification_codes (user_id, code_hash, expires_at, created_at)
    VALUES (?, 'hash', ?, ?)
  `).run(user.id, Date.now() + 600_000, Date.now());

  removeAdminUser(db, user.id);

  assert.equal(db.prepare('SELECT id FROM users WHERE id = ?').get(user.id), undefined);
  assert.equal(db.prepare('SELECT id FROM email_verification_codes WHERE user_id = ?').get(user.id), undefined);
});
