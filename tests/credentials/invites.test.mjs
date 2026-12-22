// tests/credentials/invites.test.mjs
//
// Roadmap 07.3: registration modes (`open` / `invite` / `closed`), admin
// invites, and accounts without an email address (email feature OFF).
//
// Everything below drives the REAL server.js over HTTP on a fresh temp
// database, exactly like a browser would. The database is inspected only
// to prove what is (and is not) stored.

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Database, cleanupTmp, freshDbPath, tmpDir } from './_fixture.mjs';
import { bootServer, cred } from './_server.mjs';
import { scheme3Credentials } from '../helpers/scheme3.mjs';

let srv;
let dbPath;
let dbDir;
let adminToken;
let adminId;

const PASSWORD = 'invite-test-password';

let ipCounter = 10;
/** A fresh loopback address per registration (rate limits are per IP). */
const nextIp = () => `127.0.1.${ipCounter++}`;

let userCounter = 0;
const uniq = (base) => `${base}-${Date.now().toString(36)}-${userCounter++}`;

const writeDb = (fn) => {
  const d = new Database(dbPath, { timeout: 10000 });
  try {
    return fn(d);
  } finally {
    d.close();
  }
};

/** Register over HTTP the way the browser does (scheme-3 credentials). */
async function register(username, { email, inviteCode, password = PASSWORD, ip } = {}) {
  const c = scheme3Credentials(password);

  const body = {
    username,
    auth_key: c.authKey,
    kdf_salt: c.salt,
    kdf_iterations: c.iterations,
  };

  if (email !== undefined) body.email = email;
  if (inviteCode !== undefined) body.invite_code = inviteCode;

  const res = await srv.call('POST', '/api/auth/register', {
    body,
    headers: { 'x-forwarded-for': ip || nextIp() },
  });

  return { ...res, username, authKey: c.authKey, salt: c.salt, password, ip };
}

async function login(username, authKey, ip) {
  return srv.call('POST', '/api/auth/login', {
    body: { username, auth_key: authKey },
    headers: { 'x-forwarded-for': ip || nextIp() },
  });
}

async function createInvite(body = {}) {
  return srv.call('POST', '/api/admin/invites', {
    token: adminToken,
    body,
  });
}

async function setMode(mode) {
  const res = await srv.call('PUT', '/api/admin/registration', {
    token: adminToken,
    body: { mode },
  });
  assert.equal(res.status, 200, `set mode ${mode}: ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}

const INVITE_CODE_RE = /^[A-Za-z0-9_-]{43}$/;

before(async () => {
  dbDir = tmpDir('wire-07c-invites-');
  dbPath = path.join(dbDir, 'fresh.db');
  srv = await bootServer(dbPath, dbDir);

  // The harness boots with EMAIL_ENABLED=false, so this account has no email
  // verification step: register, promote to admin in the DB, sign in.
  const salt = cred.newKdfSalt();
  const { authKey } = cred.deriveCredentialsNode(PASSWORD, salt);
  const created = await srv.call('POST', '/api/auth/register', {
    body: {
      username: 'boss',
      email: 'boss@x.invalid',
      auth_key: authKey,
      kdf_salt: salt,
      kdf_iterations: cred.KDF_ITERATIONS,
    },
    headers: { 'x-forwarded-for': nextIp() },
  });
  assert.equal(created.status, 201, `admin register: ${created.status} ${JSON.stringify(created.body)}`);

  adminId = writeDb((d) => {
    const row = d.prepare("SELECT id FROM users WHERE username = 'boss'").get();
    d.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(row.id);
    return row.id;
  });

  const signedIn = await login('boss', authKey);
  assert.equal(signedIn.status, 200, `admin login: ${signedIn.status} ${JSON.stringify(signedIn.body)}`);
  adminToken = signedIn.body.token;
  assert.ok(adminToken, 'admin token issued');
});

after(async () => {
  await srv?.stop();
  cleanupTmp();
});

afterEach(async () => {
  // Modes are global state; every test starts from the documented default.
  const res = await srv.call('PUT', '/api/admin/registration', {
    token: adminToken,
    body: { mode: 'open' },
  });
  assert.equal(res.status, 200);
});

/* ------------------------------------------------------------------ */
/* Auth config                                                         */
/* ------------------------------------------------------------------ */

test('config: open by default, email optional while the email feature is off', async () => {
  const res = await srv.call('GET', '/api/auth/config');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    registration_mode: 'open',
    registration_open: true,
    invite_required: false,
    email_enabled: false,
    email_required: false,
  });

  // The unauthenticated config must never leak error wording that would
  // tell a caller how registration can be unlocked.
  const text = JSON.stringify(res.body);
  assert.equal(text.includes('Invalid invite'), false);
  assert.equal(text.includes('Registration is closed'), false);
});

/* ------------------------------------------------------------------ */
/* Email-optional accounts (email feature OFF)                         */
/* ------------------------------------------------------------------ */

test('email-optional: an account without an email registers, signs in and stores NULL', async () => {
  const username = uniq('noemail');
  const created = await register(username);
  assert.equal(created.status, 201, `register without email: ${created.status} ${JSON.stringify(created.body)}`);

  // Email OFF means the account is usable immediately (no verification step).
  assert.equal(created.body.requiresEmailVerification, false);
  assert.equal(created.body.email_verified, true);
  assert.equal(created.body.email, null);
  assert.ok(created.body.token, 'a session token is issued right away');

  const stored = writeDb((d) => d.prepare('SELECT email, email_verified FROM users WHERE username = ?').get(username));
  assert.equal(stored.email, null, 'the column stays NULL, never the empty string');
  assert.equal(stored.email_verified, 1);

  // A second email-less account must coexist (NULL is not a UNIQUE collision).
  const second = await register(uniq('noemail'));
  assert.equal(second.status, 201, `second email-less account: ${second.status} ${JSON.stringify(second.body)}`);

  // The session works and never invents an email.
  const me = await srv.call('GET', '/api/me', { token: created.body.token });
  assert.equal(me.status, 200, `GET /api/me: ${me.status} ${JSON.stringify(me.body)}`);
  assert.equal(me.body.email ?? null, null, 'GET /api/me never invents an email');

  const security = await srv.call('GET', '/api/settings/security', { token: created.body.token });
  assert.equal(security.status, 200);
  assert.equal(security.body.email ?? null, null, 'security settings never invent an email');
  assert.equal(security.body.email_enabled, false);

  const signedIn = await login(username, created.authKey);
  assert.equal(signedIn.status, 200, `login without email: ${signedIn.status} ${JSON.stringify(signedIn.body)}`);
  assert.ok(signedIn.body.token);
  assert.equal(signedIn.body.email, null);
});

test('email-optional: an empty-string email is accepted and stored as NULL', async () => {
  const username = uniq('emptyemail');
  const created = await register(username, { email: '' });
  assert.equal(created.status, 201, `${created.status} ${JSON.stringify(created.body)}`);
  assert.equal(writeDb((d) => d.prepare('SELECT email FROM users WHERE username = ?').get(username)).email, null);
});

test('email-optional: the admin user list shows the missing email as null', async () => {
  const username = uniq('listed');
  const created = await register(username);
  assert.equal(created.status, 201);

  const res = await srv.call('GET', '/api/admin/users', { token: adminToken });
  assert.equal(res.status, 200);
  const row = res.body.find((u) => u.username === username);
  assert.ok(row, 'email-less account appears in the admin list');
  assert.equal(row.email, null);
});

test('email-optional: TOTP can be enrolled by an account with no email', async () => {
  const username = uniq('totpnoemail');
  const created = await register(username);
  assert.equal(created.status, 201);
  const token = created.body.token;
  const { authKey } = created;

  const begin = await srv.call('POST', '/api/settings/2fa/totp/enable', {
    token,
    body: { current_auth_key: authKey },
  });
  assert.equal(begin.status, 200, `totp enable: ${begin.status} ${JSON.stringify(begin.body)}`);
  assert.match(begin.body.secretBase32, /^[A-Z2-7]{16,}$/);
  assert.ok(
    String(begin.body.qrDataUrl).startsWith('data:image/svg+xml;base64,'),
    'QR is a locally generated data: URL (no external service)'
  );

  const code = totpCode(begin.body.secretBase32);
  const confirm = await srv.call('POST', '/api/settings/2fa/totp/confirm', {
    token,
    body: { current_auth_key: authKey, code },
  });
  assert.equal(confirm.status, 200, `totp confirm: ${confirm.status} ${JSON.stringify(confirm.body)}`);
  assert.equal(confirm.body.recoveryCodes.length, 10);

  const security = await srv.call('GET', '/api/settings/security', { token });
  assert.equal(security.status, 200);
  assert.equal(security.body.totp_enabled, true);
  assert.equal(security.body.email ?? null, null);

  /*
   * 07.2 regression, same account: with TOTP enrolled, a password-only
   * sign-in must still stop at the second factor. Nothing about the new
   * registration modes weakened the fail-closed 2FA path.
   */
  const challenged = await login(username, authKey);
  assert.equal(challenged.status, 200, `${challenged.status} ${JSON.stringify(challenged.body)}`);
  assert.equal(challenged.body.token ?? null, null, 'no session token before the second factor');
  assert.equal(challenged.body.requiresTwoFactor, true);
  assert.equal(challenged.body.twoFactorMethod, 'totp');
});

test('email-optional: Email 2FA is refused for an email-less account with the documented message', async () => {
  const username = uniq('email2fa');
  const created = await register(username);
  assert.equal(created.status, 201);

  const res = await srv.call('POST', '/api/settings/2fa/email/enable', {
    token: created.body.token,
    body: { current_auth_key: created.authKey },
  });
  assert.equal(res.status, 409, `${res.status} ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body, {
    error: 'Email 2FA is unavailable because the email feature is disabled',
  });
});

/* ------------------------------------------------------------------ */
/* Registration modes                                                  */
/* ------------------------------------------------------------------ */

test('modes: closed refuses registration and never hints that invites exist', async () => {
  await setMode('closed');

  const config = await srv.call('GET', '/api/auth/config');
  assert.equal(config.body.registration_mode, 'closed');
  assert.equal(config.body.registration_open, false);

  const withoutCode = await register(uniq('closed'));
  assert.equal(withoutCode.status, 403, `${withoutCode.status} ${JSON.stringify(withoutCode.body)}`);
  assert.deepEqual(withoutCode.body, { error: 'Registration is closed' });

  // A perfectly valid invite changes nothing in closed mode — and the
  // response must not reveal that invites are a thing.
  const invite = await createInvite();
  assert.equal(invite.status, 201);
  const withCode = await register(uniq('closed'), { inviteCode: invite.body.code });
  assert.equal(withCode.status, 403);
  assert.deepEqual(withCode.body, withoutCode.body);

  // Closed mode rejects before any username check: an existing username
  // gets the same body as a fresh one.
  const existing = await register('boss');
  assert.equal(existing.status, 403);
  assert.deepEqual(existing.body, withoutCode.body);
});

test('modes: invite requires a valid code; open ignores codes without consuming them', async () => {
  await setMode('invite');

  const missing = await register(uniq('inv'));
  assert.equal(missing.status, 403);
  assert.deepEqual(missing.body, { error: 'Invalid invite' });

  const bogus = await register(uniq('inv'), { inviteCode: crypto.randomBytes(32).toString('base64url') });
  assert.equal(bogus.status, 403);
  assert.deepEqual(bogus.body, missing.body, 'unknown code is indistinguishable from a missing one');

  const invite = await createInvite({ max_uses: 1 });
  assert.equal(invite.status, 201);

  const ok = await register(uniq('inv'), { inviteCode: invite.body.code });
  assert.equal(ok.status, 201, `${ok.status} ${JSON.stringify(ok.body)}`);

  const afterUse = writeDb((d) => d.prepare('SELECT uses, max_uses FROM invites WHERE id = ?').get(invite.body.id));
  assert.equal(afterUse.uses, 1);

  // Back to open: a code is ignored, so a used-up invite does not matter
  // and its counter must not move.
  await setMode('open');
  const open = await register(uniq('inv'), { inviteCode: invite.body.code });
  assert.equal(open.status, 201, `open mode ignores the code: ${open.status} ${JSON.stringify(open.body)}`);
  const stillUsed = writeDb((d) => d.prepare('SELECT uses FROM invites WHERE id = ?').get(invite.body.id));
  assert.equal(stillUsed.uses, 1, 'open mode does not consume invites');
});

test('modes: in invite mode a missing code cannot reveal whether a username exists', async () => {
  await setMode('invite');

  const existingName = await register('boss');
  assert.equal(existingName.status, 403);
  assert.deepEqual(existingName.body, { error: 'Invalid invite' });

  const freshName = await register(uniq('probe'));
  assert.deepEqual(freshName.body, existingName.body);

  // With a valid code the ordinary duplicate-name error applies — and the
  // failed registration must leave the invite untouched (ONE transaction).
  const invite = await createInvite();
  const duplicate = await register('boss', { inviteCode: invite.body.code });
  assert.equal(duplicate.status, 409, `${duplicate.status} ${JSON.stringify(duplicate.body)}`);
  assert.deepEqual(duplicate.body, { error: 'Username already exists' });

  const row = writeDb((d) => d.prepare('SELECT uses FROM invites WHERE id = ?').get(invite.body.id));
  assert.equal(row.uses, 0, 'a rolled-back registration does not consume the invite');

  // The same code still works afterwards.
  const ok = await register(uniq('probe'), { inviteCode: invite.body.code });
  assert.equal(ok.status, 201, `${ok.status} ${JSON.stringify(ok.body)}`);
});

/* ------------------------------------------------------------------ */
/* Admin invite API                                                    */
/* ------------------------------------------------------------------ */

test('admin invites: create returns the code once; DB, logs and audit never store it', async () => {
  const label = '<b>batch & "one"</b>';
  const expiresAt = Date.now() + 60 * 60 * 1000;
  const res = await createInvite({
    label,
    max_uses: 3,
    expires_at: expiresAt,
    link_base: 'https://chat.example.test/',
  });

  assert.equal(res.status, 201, `${res.status} ${JSON.stringify(res.body)}`);
  const invite = res.body;
  assert.ok(Number.isInteger(invite.id) && invite.id > 0);
  assert.match(invite.code, INVITE_CODE_RE);
  assert.equal(invite.label, label, 'label is stored verbatim (it is escaped on render, not mangled)');
  assert.equal(invite.max_uses, 3);
  assert.equal(invite.expires_at, expiresAt);

  // Link is a client-side fragment: the code never reaches the server path.
  assert.equal(invite.invite_link, `https://chat.example.test/#invite=${invite.code}`);
  assert.ok(String(invite.qr_data_url).startsWith('data:image/svg+xml;base64,'), 'QR is generated locally');

  const stored = writeDb((d) => d.prepare('SELECT * FROM invites WHERE id = ?').get(invite.id));
  assert.equal(stored.code_hash, crypto.createHash('sha256').update(invite.code).digest('hex'));
  assert.notEqual(stored.code_hash, invite.code);

  // No plaintext code anywhere in the database files or the server log.
  const digest = crypto.createHash('sha256').update(invite.code).digest();
  assert.equal(digest.length, 32);
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!fs.existsSync(file)) continue;
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.includes(Buffer.from(invite.code)), false, `no plaintext code in ${path.basename(file)}`);
  }
  assert.equal(srv.log().includes(invite.code), false, 'no plaintext code in the server log');

  // The audit row names the invite by id and never by code.
  const audit = writeDb((d) =>
    d.prepare("SELECT * FROM admin_audit_log WHERE action = 'invite_create' AND target_id = ? ORDER BY id DESC").get(invite.id)
  );
  assert.ok(audit, 'invite_create audited');
  assert.equal(audit.admin_id, adminId);
  assert.equal(audit.target_type, 'invite');
  assert.equal(audit.details_json.includes(invite.code), false);

  // Listing never returns the code (it is not recoverable).
  const list = await srv.call('GET', '/api/admin/invites', { token: adminToken });
  assert.equal(list.status, 200);
  const listed = list.body.invites.find((i) => i.id === invite.id);
  assert.ok(listed);
  assert.equal(JSON.stringify(list.body).includes(invite.code), false);
  assert.equal(listed.label, label);

  // A successful registration with the code audits the invite id only.
  // (Only invite mode consumes codes, so switch modes for this step.)
  await setMode('invite');
  const created = await register(uniq('audited'), { inviteCode: invite.code });
  assert.equal(created.status, 201);
  const regAudit = writeDb((d) =>
    d.prepare("SELECT * FROM admin_audit_log WHERE action = 'invite_register' AND target_id = ? ORDER BY id DESC").get(invite.id)
  );
  assert.ok(regAudit, 'invite_register audited against the invite id');
  assert.equal(regAudit.admin_id, null, 'self-registration is not an admin action');
  assert.equal(regAudit.details_json.includes(invite.code), false);
});

test('admin invites: validation, revoke, double revoke, unknown id and auth checks', async () => {
  const badMax = await createInvite({ max_uses: 0 });
  assert.equal(badMax.status, 400, `${badMax.status} ${JSON.stringify(badMax.body)}`);
  assert.deepEqual(badMax.body, { error: 'Invalid invite max uses' });

  const badExpiry = await createInvite({ expires_at: 'not-a-date' });
  assert.equal(badExpiry.status, 400);
  assert.deepEqual(badExpiry.body, { error: 'Invalid invite expiry' });

  const longLabel = await createInvite({ label: 'x'.repeat(101) });
  assert.equal(longLabel.status, 400);
  assert.deepEqual(longLabel.body, { error: 'Invalid invite label' });

  const invite = await createInvite({ label: 'to revoke' });
  assert.equal(invite.status, 201);

  const revoked = await srv.call('POST', `/api/admin/invites/${invite.body.id}/revoke`, { token: adminToken });
  assert.equal(revoked.status, 200, `${revoked.status} ${JSON.stringify(revoked.body)}`);
  assert.ok(writeDb((d) => d.prepare('SELECT revoked_at FROM invites WHERE id = ?').get(invite.body.id)).revoked_at > 0);

  const again = await srv.call('POST', `/api/admin/invites/${invite.body.id}/revoke`, { token: adminToken });
  assert.equal(again.status, 409, `${again.status} ${JSON.stringify(again.body)}`);
  assert.deepEqual(again.body, { error: 'Invite already revoked' });

  const unknown = await srv.call('POST', '/api/admin/invites/999999/revoke', { token: adminToken });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body, { error: 'Invite not found' });

  const malformed = await srv.call('POST', '/api/admin/invites/abc/revoke', { token: adminToken });
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.body, { error: 'Invalid invite id' });

  // Revoked code is refused like any other invalid code.
  await setMode('invite');
  const refused = await register(uniq('revoked'), { inviteCode: invite.body.code });
  assert.equal(refused.status, 403);
  assert.deepEqual(refused.body, { error: 'Invalid invite' });

  // Auth: no token or a non-admin token gets nowhere near the invite API.
  for (const [method, url] of [
    ['GET', '/api/admin/invites'],
    ['POST', '/api/admin/invites'],
    ['GET', '/api/admin/registration'],
    ['PUT', '/api/admin/registration'],
  ]) {
    const anon = await srv.call(method, url, method === 'GET' ? {} : { body: {} });
    assert.ok([401, 403].includes(anon.status), `${method} ${url} anonymous -> ${anon.status}`);
  }

  await setMode('open');
  const plainUser = await register(uniq('plain'));
  assert.equal(plainUser.status, 201);
  const denied = await srv.call('GET', '/api/admin/invites', { token: plainUser.body.token });
  assert.equal(denied.status, 403, `${denied.status} ${JSON.stringify(denied.body)}`);
});

/* ------------------------------------------------------------------ */
/* Concurrency                                                         */
/* ------------------------------------------------------------------ */

test('concurrency: max_uses = 1 admits exactly one of two racing registrations', async () => {
  await setMode('invite');
  const invite = await createInvite({ max_uses: 1 });

  const [a, b] = await Promise.all([
    register(uniq('race'), { inviteCode: invite.body.code }),
    register(uniq('race'), { inviteCode: invite.body.code }),
  ]);

  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 403], `exactly one success, one refusal (got ${JSON.stringify([a.status, b.status, a.body, b.body])})`);

  const row = writeDb((d) => d.prepare('SELECT uses, max_uses FROM invites WHERE id = ?').get(invite.body.id));
  assert.equal(row.uses, 1, 'uses never exceeds max_uses');
  for (const attempt of [a, b]) {
    const exists = writeDb((d) => d.prepare('SELECT COUNT(*) AS n FROM users WHERE username = ?').get(attempt.username)).n;
    assert.equal(exists, attempt.status === 201 ? 1 : 0, `${attempt.username}: status ${attempt.status} matches account existence`);
  }
});

test('concurrency: max_uses = 3 admits exactly three of five racing registrations', async () => {
  await setMode('invite');
  const invite = await createInvite({ max_uses: 3 });

  const attempts = await Promise.all(
    Array.from({ length: 5 }, () => register(uniq('race3'), { inviteCode: invite.body.code }))
  );

  const ok = attempts.filter((r) => r.status === 201);
  const refused = attempts.filter((r) => r.status !== 201);
  assert.equal(ok.length, 3, `exactly three registrations succeeded (statuses ${attempts.map((r) => r.status).join(',')})`);
  assert.equal(refused.length, 2);
  for (const r of refused) {
    assert.equal(r.status, 403, `${r.status} ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body, { error: 'Invalid invite' });
  }

  const row = writeDb((d) => d.prepare('SELECT uses, max_uses FROM invites WHERE id = ?').get(invite.body.id));
  assert.equal(row.uses, 3);
  assert.equal(row.max_uses, 3);
});

/* ------------------------------------------------------------------ */
/* Distinguishable-in-no-way errors                                    */
/* ------------------------------------------------------------------ */

test('invalid invites: unknown, used-up, revoked and expired answers are byte-identical', async () => {
  await setMode('invite');

  const unknownCode = crypto.randomBytes(32).toString('base64url');

  const used = await createInvite({ max_uses: 1 });
  const consume = await register(uniq('used'), { inviteCode: used.body.code });
  assert.equal(consume.status, 201);

  const revoked = await createInvite();
  await srv.call('POST', `/api/admin/invites/${revoked.body.id}/revoke`, { token: adminToken });

  const expired = await createInvite({ expires_at: Date.now() - 60 * 1000 });

  const cases = [
    ['unknown', unknownCode],
    ['missing', undefined],
    ['used-up', used.body.code],
    ['revoked', revoked.body.code],
    ['expired', expired.body.code],
  ];

  const seen = [];
  for (const [name, code] of cases) {
    // Best-effort timing bound: five attempts per case, compare the medians.
    const times = [];
    let last;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      last = await register(uniq(`ident-${name}`), { inviteCode: code });
      times.push(performance.now() - t0);
      assert.equal(last.status, 403, `${name}: ${last.status} ${JSON.stringify(last.body)}`);
      assert.deepEqual(last.body, { error: 'Invalid invite' }, `${name} body`);
    }
    times.sort((x, y) => x - y);
    seen.push({ name, median: times[2], body: last.body });
  }

  // All five states are indistinguishable in body and status.
  for (const s of seen) assert.deepEqual(s.body, { error: 'Invalid invite' });

  /*
   * Timing is best-effort: network + bcrypt noise dominates. All five
   * paths hash the password first, then do ONE hash lookup and ONE guarded
   * UPDATE, so the bound below only catches gross early-return leaks.
   */
  const medians = seen.map((s) => s.median);
  const spread = Math.max(...medians) - Math.min(...medians);
  assert.ok(spread <= 250, `median spread across invalid-invite states: ${spread.toFixed(1)} ms (${JSON.stringify(seen.map((s) => [s.name, Number(s.median.toFixed(1))]))})`);
});

/* ------------------------------------------------------------------ */
/* Expiry uses the EFFECTIVE clock                                     */
/* ------------------------------------------------------------------ */

test('expiry: invites expire on the EFFECTIVE clock, not the raw wall clock', async () => {
  /*
   * CLOCK_MODEL: effective = max(raw, anchor + monotonic, last_seen). Seeding
   * server_clock.last_seen one hour into the future while the raw clock is
   * correct makes effective time ~1h ahead of raw — the documented
   * "raw clock went backwards" case.
   *
   * An invite that expires 30 minutes from *raw* now must therefore be
   * expired already, while one expiring 2 hours out is still valid. A raw
   * clock implementation would accept both.
   */
  const dir = tmpDir('wire-07c-clock-');
  const clockDb = path.join(dir, 'clock.db');

  // Boot #1: create the schema and an admin, then create the two invites.
  const first = await bootServer(clockDb, dir);
  let firstAdminToken;
  try {
    const salt = cred.newKdfSalt();
    const { authKey } = cred.deriveCredentialsNode(PASSWORD, salt);
    const created = await first.call('POST', '/api/auth/register', {
      body: {
        username: 'clockboss',
        email: 'clock@x.invalid',
        auth_key: authKey,
        kdf_salt: salt,
        kdf_iterations: cred.KDF_ITERATIONS,
      },
      headers: { 'x-forwarded-for': '127.0.2.1' },
    });
    assert.equal(created.status, 201, `${created.status} ${JSON.stringify(created.body)}`);
    {
      const d = new Database(clockDb);
      try {
        d.prepare("UPDATE users SET is_admin = 1 WHERE username = 'clockboss'").run();
      } finally {
        d.close();
      }
    }
    const signedIn = await first.call('POST', '/api/auth/login', {
      body: { username: 'clockboss', auth_key: authKey },
      headers: { 'x-forwarded-for': '127.0.2.2' },
    });
    assert.equal(signedIn.status, 200);
    firstAdminToken = signedIn.body.token;

    await first.call('PUT', '/api/admin/registration', { token: firstAdminToken, body: { mode: 'invite' } });

    const soon = await first.call('POST', '/api/admin/invites', {
      token: firstAdminToken,
      body: { label: 'expires 30 min from raw now', expires_at: Date.now() + 30 * 60 * 1000 },
    });
    assert.equal(soon.status, 201, `${soon.status} ${JSON.stringify(soon.body)}`);

    const later = await first.call('POST', '/api/admin/invites', {
      token: firstAdminToken,
      body: { label: 'expires 2 h from raw now', expires_at: Date.now() + 2 * 60 * 60 * 1000 },
    });
    assert.equal(later.status, 201, `${later.status} ${JSON.stringify(later.body)}`);

    // Persist the invites for the second boot.
    fs.writeFileSync(
      path.join(dir, 'invites.json'),
      JSON.stringify({ soon: soon.body.code, later: later.body.code })
    );
  } finally {
    await first.stop();
  }

  const codes = JSON.parse(fs.readFileSync(path.join(dir, 'invites.json'), 'utf8'));

  // Rewind the raw clock's memory: last_seen one hour in the future.
  {
    const d = new Database(clockDb);
    try {
      d.exec(`CREATE TABLE IF NOT EXISTS server_clock (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_seen INTEGER NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );`);
      const future = Date.now() + 60 * 60 * 1000;
      d.prepare(`
        INSERT INTO server_clock (id, last_seen, updated_at) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, updated_at = excluded.updated_at
      `).run(future, new Date(future).toISOString().slice(0, 19).replace('T', ' '));
    } finally {
      d.close();
    }
  }

  // Boot #2 sees effective time ~1h ahead of the raw clock.
  const second = await bootServer(clockDb, dir);
  try {
    const rawNow = Date.now();
    const soon = await second.call('POST', '/api/auth/register', {
      body: await v2Body('clocksoon', codes.soon),
      headers: { 'x-forwarded-for': '127.0.2.3' },
    });
    assert.equal(soon.status, 403, `expired-on-effective-clock invite must be refused: ${soon.status} ${JSON.stringify(soon.body)}`);
    assert.deepEqual(soon.body, { error: 'Invalid invite' });

    const later = await second.call('POST', '/api/auth/register', {
      body: await v2Body('clocklater', codes.later),
      headers: { 'x-forwarded-for': '127.0.2.4' },
    });
    assert.equal(later.status, 201, `still-valid invite must be accepted: ${later.status} ${JSON.stringify(later.body)}`);

    // The server's own view of the clock agrees (~1h ahead of raw).
    const d = new Database(clockDb, { readonly: true });
    let lastSeen;
    try {
      lastSeen = d.prepare('SELECT last_seen FROM server_clock WHERE id = 1').get().last_seen;
    } finally {
      d.close();
    }
    assert.ok(lastSeen >= rawNow + 55 * 60 * 1000, `last_seen stays in the future: ${new Date(lastSeen).toISOString()}`);
  } finally {
    await second.stop();
  }
});

/* ------------------------------------------------------------------ */
/* Validation and mode audit                                           */
/* ------------------------------------------------------------------ */

test('audit: registration-mode changes and invite lifecycle are recorded', async () => {
  const set = await setMode('invite');
  assert.equal(set.status, 200);

  const row = writeDb((d) =>
    d.prepare("SELECT * FROM admin_audit_log WHERE action = 'registration_mode_set' ORDER BY id DESC LIMIT 1").get()
  );
  assert.ok(row, 'mode change audited');
  assert.equal(row.admin_id, adminId);
  assert.equal(row.target_type, 'server_settings');
  assert.equal(row.target_id, 1);
  const details = JSON.parse(row.details_json);
  assert.equal(details.from, 'open');
  assert.equal(details.to, 'invite');

  const revoke = await createInvite();
  await srv.call('POST', `/api/admin/invites/${revoke.body.id}/revoke`, { token: adminToken });
  const revokeRow = writeDb((d) =>
    d.prepare("SELECT * FROM admin_audit_log WHERE action = 'invite_revoke' AND target_id = ?").get(revoke.body.id)
  );
  assert.ok(revokeRow);
  assert.equal(revokeRow.admin_id, adminId);
});

test('modes: PUT rejects an unknown mode and leaves the stored mode unchanged', async () => {
  const before = await srv.call('GET', '/api/admin/registration', { token: adminToken });
  const res = await srv.call('PUT', '/api/admin/registration', { token: adminToken, body: { mode: 'everyone' } });
  assert.equal(res.status, 400, `${res.status} ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body, { error: 'Invalid registration mode', code: 'INVALID_REGISTRATION_MODE' });
  const afterMode = await srv.call('GET', '/api/admin/registration', { token: adminToken });
  assert.equal(afterMode.body.registration_mode, before.body.registration_mode);
});

test('first-run admin never needs an invite, in every mode', async () => {
  // The seeded harness admin already exists; prove an existing admin can sign
  // in and administer while registration is closed, and that no admin path
  // goes through the invite machinery.
  await setMode('closed');
  const signedIn = await srv.call('POST', '/api/auth/login', {
    body: { username: 'boss', auth_key: await derivedAuthKeyFor('boss') },
    headers: { 'x-forwarded-for': nextIp() },
  });
  assert.equal(signedIn.status, 200, `${signedIn.status} ${JSON.stringify(signedIn.body)}`);
  assert.ok(signedIn.body.token);

  const invites = await srv.call('GET', '/api/admin/invites', { token: signedIn.body.token });
  assert.equal(invites.status, 200);
});

/* ------------------------------------------------------------------ */
/* Email ON keeps email required                                       */
/* ------------------------------------------------------------------ */

test('email ON: email stays required for registration and admin-created accounts', async () => {
  const dir = tmpDir('wire-07c-emailon-');
  const emailDb = path.join(dir, 'emailon.db');
  const server = await bootServer(emailDb, dir, { EMAIL_ENABLED: 'true' });
  try {
    const config = await server.call('GET', '/api/auth/config');
    assert.equal(config.status, 200);
    assert.equal(config.body.email_enabled, true);
    assert.equal(config.body.email_required, true);

    // Register without an email: refused before anything is created.
    const salt = cred.newKdfSalt();
    const { authKey } = cred.deriveCredentialsNode(PASSWORD, salt);
    const noEmail = await server.call('POST', '/api/auth/register', {
      body: {
        username: 'withemailoff',
        auth_key: authKey,
        kdf_salt: salt,
        kdf_iterations: cred.KDF_ITERATIONS,
      },
      headers: { 'x-forwarded-for': '127.0.3.1' },
    });
    assert.equal(noEmail.status, 400, `${noEmail.status} ${JSON.stringify(noEmail.body)}`);
    assert.deepEqual(noEmail.body, { error: 'Username, email and password required' });

    // Admin-created accounts keep demanding an email too. With email ON,
    // registration itself stops at email verification (no SMTP in the
    // sandbox), so the CLI is the only non-interactive admin path here.
    const { spawnSync } = await import('node:child_process');
    const createCli = spawnSync(
      process.execPath,
      ['scripts/admin-cli.mjs', 'create-user', 'cliuser'],
      {
        cwd: path.resolve(import.meta.dirname, '..', '..'),
        input: '',
        encoding: 'utf8',
        env: {
          ...process.env,
          DB_PATH: emailDb,
          EMAIL_ENABLED: 'true',
          JWT_SECRET: 'x'.repeat(48),
          KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
          TOTP_ENC_KEY: 't'.repeat(48),
          BCRYPT_ROUNDS: '4',
        },
      }
    );
    assert.notEqual(createCli.status, 0, 'create-user without --email must fail while email is ON');
    assert.match(`${createCli.stdout}${createCli.stderr}`, /--email/i);
  } finally {
    await server.stop();
  }
});

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

async function v2Body(username, inviteCode) {
  const salt = cred.newKdfSalt();
  const { authKey } = cred.deriveCredentialsNode(PASSWORD, salt);
  return {
    username,
    auth_key: authKey,
    kdf_salt: salt,
    kdf_iterations: cred.KDF_ITERATIONS,
    invite_code: inviteCode,
  };
}

async function derivedAuthKeyFor(username) {
  // The before() hook registered 'boss' with PASSWORD; derive its auth key again.
  assert.equal(username, 'boss');
  const stored = writeDb((d) => d.prepare("SELECT kdf_salt FROM users WHERE username = 'boss'").get());
  assert.ok(stored?.kdf_salt);
  const { authKey } = cred.deriveCredentialsNode(PASSWORD, stored.kdf_salt);
  return authKey;
}

/** HS256 TOTP code for the current 30-second step (matches services/totp.service.js). */
function totpCode(secretBase32, atMs = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of String(secretBase32).replace(/=+$/, '').toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    assert.notEqual(idx, -1, `invalid base32 character ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const secret = Buffer.from(out);

  const counter = Math.floor(atMs / 1000 / 30);
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  msg.writeUInt32BE(counter >>> 0, 4);

  const hmac = crypto.createHmac('sha1', secret).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(bin % 1_000_000).padStart(6, '0');
}
