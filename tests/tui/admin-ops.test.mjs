// tests/tui/admin-ops.test.mjs
//
// The TUI's admin operations, driven against a temporary database with the
// real services (same setup style as tests/admin/admin-single-root.test.mjs).
// Every mutation must mirror scripts/admin-cli.mjs and leave an
// admin_audit_log row with details.source = "tui".

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAdminOps, AdminError, MIN_PASSWORD_LENGTH } from '../../scripts/tui/lib/admin-ops.mjs';

// Environment must be in place before config/constants.js is loaded.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-tui-admin-'));
const userRoot = path.join(tmp, 'user-data');
fs.mkdirSync(path.join(userRoot, 'share'), { recursive: true });

process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.JWT_SECRET = 'a'.repeat(48);
process.env.USER_DATA_ROOT = userRoot;
delete process.env.ALLOWED_FOLDER_ROOTS;

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const R = (p) => require(path.join(ROOT, p));

const { initDatabase, getDb } = R('config/database');
const userService = R('services/user.service');
const fileService = R('services/file.service');
const audit = R('services/adminAudit.service');
const clock = R('utils/clock');
const folderPolicy = R('utils/folderPolicy');
const credentials = R('utils/credentials');

let ops;
let db;

before(async () => {
  initDatabase();
  db = getDb();
  ops = createAdminOps({
    db,
    userService,
    fileService,
    audit,
    clock,
    folderPolicy,
    credentials,
    reports: R('services/report.service'),
  });

  // createAdmin was removed with the scheme 1/2 cleanup, and
  // createUser always makes a normal user (the admin role moves only
  // via transferAdmin/CLI), so seed the admin and promote directly.
  await userService.createUser(
    'boss',
    'boss@x.invalid',
    (() => {
      const salt = credentials.newKdfSalt();
      const { authKey } = credentials.deriveCredentialsNode('correct-horse-battery', salt, credentials.KDF_ITERATIONS);
      return { authKey, kdfSalt: salt, kdfIterations: credentials.KDF_ITERATIONS };
    })(),
    false,
  );
  db.prepare("UPDATE users SET is_admin = 1 WHERE username = 'boss'").run();
  await userService.createUser(
    'bob',
    'bob@x.invalid',
    (() => {
      const salt = credentials.newKdfSalt();
      const { authKey } = credentials.deriveCredentialsNode('bob-password-123', salt, credentials.KDF_ITERATIONS);
      return { authKey, kdfSalt: salt, kdfIterations: credentials.KDF_ITERATIONS };
    })(),
    false,
  );
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function auditRows() {
  return db.prepare('SELECT action, details_json FROM admin_audit_log ORDER BY id').all()
    .map((r) => ({ action: r.action, details: JSON.parse(r.details_json) }));
}

test('listUsers returns everyone in id order', () => {
  const users = ops.listUsers();
  assert.deepEqual(users.map((u) => u.username), ['boss', 'bob']);
  assert.equal(users[0].is_admin, 1);
  assert.equal(typeof users[0].created_at, 'string');
});

test('createUser enforces the minimum password length', async () => {
  await assert.rejects(
    () => ops.createUser({ username: 'shorty', email: 's@x.invalid', password: 'x'.repeat(MIN_PASSWORD_LENGTH - 1) }),
    (err) => err instanceof AdminError && /at least 12 characters/.test(err.message),
  );
  assert.equal(db.prepare("SELECT id FROM users WHERE username = 'shorty'").get(), undefined);
});

test('createUser creates a non-admin and audits it with source tui', async () => {
  const result = await ops.createUser({ username: 'carol', email: 'carol@x.invalid', password: 'temporary-pass-1' });
  assert.equal(result.user.username, 'carol');

  const row = db.prepare('SELECT is_admin, must_change_password FROM users WHERE username = ?').get('carol');
  assert.equal(row.is_admin, 0);
  assert.equal(row.must_change_password, 1);

  const entry = auditRows().find((r) => r.action === 'create_user');
  assert.ok(entry, 'audit row written');
  assert.equal(entry.details.source, 'tui');
  assert.equal(entry.details.username, 'carol');
  assert.doesNotMatch(JSON.stringify(entry), /temporary-pass-1/);
});

test('setAdmin transfers the single admin role and audits both sides', () => {
  const result = ops.setAdmin('carol');
  assert.equal(result.changed, true);
  assert.match(result.message, /moved from "boss" to "carol"/);

  const admins = db.prepare('SELECT username FROM users WHERE is_admin = 1').all().map((r) => r.username);
  assert.deepEqual(admins, ['carol']);

  const entry = auditRows().find((r) => r.action === 'transfer_admin');
  assert.equal(entry.details.source, 'tui');
  assert.equal(entry.details.from, 'boss');
  assert.equal(entry.details.to, 'carol');
});

test('setAdmin on the current admin is a no-op', () => {
  const result = ops.setAdmin('carol');
  assert.equal(result.changed, false);
  assert.match(result.message, /already the admin/);
});

test('setAdmin refuses an inactive account', () => {
  db.prepare("UPDATE users SET is_active = 0 WHERE username = 'bob'").run();
  assert.throws(() => ops.setAdmin('bob'), /inactive/);
  db.prepare("UPDATE users SET is_active = 1 WHERE username = 'bob'").run();
});

test('deleteUser refuses the current admin', () => {
  assert.throws(() => ops.deleteUser('carol'), /Transfer the admin role first/);
  assert.ok(db.prepare("SELECT id FROM users WHERE username = 'carol'").get());
});

test('deleteUser removes a normal user and audits it', () => {
  const result = ops.deleteUser('bob');
  assert.match(result.message, /Deleted "bob"/);
  assert.equal(db.prepare("SELECT id FROM users WHERE username = 'bob'").get(), undefined);

  const entry = auditRows().find((r) => r.action === 'delete_user');
  assert.equal(entry.details.source, 'tui');
  assert.equal(entry.details.username, 'bob');
  assert.ok(Array.isArray(entry.details.groups_changed));
});

test('addFolder validates the path and audits the share', () => {
  assert.throws(() => ops.addFolder({ folderPath: path.join(tmp, 'missing') }), /does not exist/);

  const result = ops.addFolder({ folderPath: path.join(userRoot, 'share') });
  assert.match(result.message, /as "share"/);
  assert.ok(db.prepare("SELECT id FROM folders WHERE display_name = 'share'").get());

  const entry = auditRows().find((r) => r.action === 'create_folder');
  assert.equal(entry.details.source, 'tui');
  assert.equal(entry.details.display_name, 'share');

  assert.throws(() => ops.addFolder({ folderPath: path.join(userRoot, 'share') }), /already shared/);
});

test('resetLastSeen moves the clock backwards and audits it', () => {
  db.prepare('DELETE FROM server_clock').run();
  const before = ops.resetLastSeen(Date.now());
  assert.equal(before.from, 0);

  const target = Date.parse('2020-01-02T03:04:05.000Z');
  const result = ops.resetLastSeen(target);
  assert.equal(result.to, target);
  assert.equal(clock.loadLastSeen(db), target);
  assert.equal(clock.clockStatus().lastSeenMs, target, 'the TUI clock adopts the reset');

  const entry = auditRows().filter((r) => r.action === 'clock_reset_last_seen').at(-1);
  assert.equal(entry.details.source, 'tui');
  assert.equal(entry.details.to_last_seen, target);
});

test('resetLastSeen rejects an unparseable target', () => {
  assert.throws(() => ops.resetLastSeen(Number.NaN), /Cannot parse/);
});

test('listAudit returns the newest entries with their source', () => {
  const rows = ops.listAudit({ limit: 10 });
  assert.ok(rows.length >= 4);
  const sources = new Set(rows.map((r) => r.details?.source));
  assert.deepEqual([...sources], ['tui']);
  assert.equal(rows[0].id > rows[rows.length - 1].id, true);
});

test('listReports returns reports newest-first with joined usernames', () => {
  const reports = R('services/report.service');
  const carol = db.prepare("SELECT id FROM users WHERE username = 'carol'").get();
  const boss = db.prepare("SELECT id FROM users WHERE username = 'boss'").get();
  const older = reports.createReport({ reporterId: carol.id, reportedId: boss.id, reason: 'spam', details: null });
  const newer = reports.createReport({ reporterId: carol.id, reportedId: boss.id, reason: 'harassment', details: 'text' });

  const rows = ops.listReports();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, newer, 'newest first');
  assert.equal(rows[1].id, older);
  assert.equal(rows[0].reporter_username, 'carol');
  assert.equal(rows[0].reported_username, 'boss');
  assert.equal(rows[0].reason, 'harassment');
});

test('dismissReport removes the report and audits it without reporter text', () => {
  const reports = R('services/report.service');
  const carol = db.prepare("SELECT id FROM users WHERE username = 'carol'").get();
  const boss = db.prepare("SELECT id FROM users WHERE username = 'boss'").get();
  const id = reports.createReport({ reporterId: carol.id, reportedId: boss.id, reason: 'illegal', details: 'secret note' });

  const result = ops.dismissReport(id);
  assert.match(result.message, /Dismissed report #\d+/);
  assert.equal(db.prepare('SELECT id FROM reports WHERE id = ?').get(id), undefined);

  const entry = auditRows().find((r) => r.action === 'report_dismissed');
  assert.ok(entry, 'dismissal audited');
  assert.equal(entry.details, null, 'no reporter text reaches the audit log');
});

test('dismissReport fails for a report that no longer exists', () => {
  assert.throws(() => ops.dismissReport(999_999), /no longer exists/);
});