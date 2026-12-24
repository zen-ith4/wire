// tests/reports.test.mjs
//
// Unit tests for the R4.2 report surface: services/report.service.js
// (create/list/dismiss/sweep) and controllers/reports.controller.js
// (the validation the real POST /api/reports runs). Real
// better-sqlite3 over a temp file, real schema (the `reports` table
// is registered in database/tables/index.js), real adminAudit service
// for the dismissal's audit row.

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---- isolate every on-disk location before any app module loads ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-reports-unit-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'reports.db');
process.env.JWT_SECRET = 'e'.repeat(48);
process.env.USER_DATA_ROOT = path.join(tmp, 'user-data');
process.env.CHAT_UPLOAD_DIR = path.join(tmp, 'chat');
process.env.DM_UPLOAD_DIR = path.join(tmp, 'dm');
process.env.GROUP_UPLOAD_DIR = path.join(tmp, 'group');
process.env.AVATAR_DIR = path.join(tmp, 'avatars');
process.env.BANNER_DIR = path.join(tmp, 'banners');

const { initDatabase, getDb } = require(path.join(ROOT, 'config/database.js'));
const reports = require(path.join(ROOT, 'services/report.service.js'));
const users = require(path.join(ROOT, 'services/user.service.js'));
const {
  reportHandler,
  listAdminReportsHandler,
  dismissAdminReportHandler,
} = require(path.join(ROOT, 'controllers/reports.controller.js'));

function user(id) {
  getDb()
    .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
    .run(id, `u${id}`, 'x');
  return id;
}

before(() => {
  initDatabase();
});

// Every test starts from empty tables; deleting a user cascades the
// report rows that reference them, so no test is polluted by the
// previous one's accounts or reports.
beforeEach(() => {
  getDb().prepare('DELETE FROM reports').run();
  getDb().prepare('DELETE FROM users').run();
});

after(() => {
  getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Minimal Express-shaped req/res so the controller runs for real.
function call(handler, { body = {}, user: u = { id: 1 }, params = {}, query = {} } = {}) {
  let status = 200;
  let bodyOut = null;
  const res = {
    status(code) { status = code; return this; },
    json(payload) { bodyOut = payload; return this; },
  };
  handler({ body, user: u, params, query }, res);
  return { status, body: bodyOut };
}

test('a report is stored with the reason and the reporter’s own text — nothing else', () => {
  user(1);
  user(2);

  const id = reports.createReport({
    reporterId: 1,
    reportedId: 2,
    reason: 'spam',
    details: 'sells me things',
  });

  const row = getDb().prepare('SELECT * FROM reports WHERE id = ?').get(id);

  assert.equal(row.reporter_id, 1);
  assert.equal(row.reported_id, 2);
  assert.equal(row.reason, 'spam');
  assert.equal(row.details, 'sells me things');

  // D4: no message content exists anywhere to leak — the columns are
  // reason + details, both reporter-authored, and that is the whole
  // table. Assert the column set so a future "evidence" column has to
  // come back to this test first.
  const columns = getDb().prepare('PRAGMA table_info(reports)').all().map((c) => c.name);
  assert.deepEqual(
    columns,
    ['id', 'reporter_id', 'reported_id', 'reason', 'details', 'created_at']
  );
});

test('the admin list carries both usernames, newest first', () => {
  user(1);
  user(2);
  user(3);

  const first = reports.createReport({ reporterId: 1, reportedId: 2, reason: 'spam' });
  const second = reports.createReport({ reporterId: 3, reportedId: 2, reason: 'harassment' });

  const list = reports.listReports();

  assert.deepEqual(
    list.map((r) => r.id),
    [second, first],
    'the list is newest first'
  );
  assert.equal(list[0].reporter_username, 'u3');
  assert.equal(list[0].reported_username, 'u2');
  assert.equal(list[1].reporter_username, 'u1');
});

test('deleting a user takes every report referencing them — filed or about them', () => {
  user(1);
  user(2);
  user(3);
  user(4);

  reports.createReport({ reporterId: 1, reportedId: 2, reason: 'spam' });
  reports.createReport({ reporterId: 3, reportedId: 2, reason: 'spam' });
  reports.createReport({ reporterId: 2, reportedId: 3, reason: 'spam' }); // filed BY user 2
  reports.createReport({ reporterId: 1, reportedId: 4, reason: 'spam' }); // touches no user 2 row

  users.deleteUser(2);

  assert.equal(
    getDb().prepare('SELECT COUNT(*) AS c FROM reports').get().c,
    1,
    'only the report that references no deleted user survives — the FK cascade takes the rest, both directions'
  );
});

test('dismissal deletes the report and records it in the audit log in one transaction', () => {
  user(1);
  user(2);

  const id = reports.createReport({ reporterId: 1, reportedId: 2, reason: 'spam', details: 'x' });

  assert.equal(reports.dismissReport({ reportId: id, adminId: 1 }), true);

  assert.equal(getDb().prepare('SELECT COUNT(*) AS c FROM reports').get().c, 0);

  const audit = getDb()
    .prepare('SELECT admin_id, action, target_type, target_id, details_json FROM admin_audit_log')
    .all();

  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'report_dismissed');
  assert.equal(audit[0].target_type, 'report');
  assert.equal(audit[0].target_id, id);
  // D4: the audit log never gains a copy of the reporter’s text.
  assert.equal(audit[0].details_json, null);

  assert.equal(
    reports.dismissReport({ reportId: id, adminId: 1 }),
    false,
    'dismissing twice is not an error, just no-op false'
  );
});

test('the sweep deletes reports older than the retention window and keeps fresh ones', () => {
  user(1);
  user(2);

  const fresh = reports.createReport({ reporterId: 1, reportedId: 2, reason: 'spam' });

  // A report filed RETENTION_DAYS + a day ago, written in SQLite’s
  // CURRENT_TIMESTAMP format directly (the real insert stamps "now").
  const oldSql = getDb()
    .prepare(
      "SELECT strftime('%Y-%m-%d %H:%M:%S', 'now', ?) AS t"
    )
    .get(`-${reports.REPORT_RETENTION_DAYS + 1} days`);
  getDb()
    .prepare(
      'INSERT INTO reports (id, reporter_id, reported_id, reason, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(9001, 1, 2, 'spam', oldSql.t);

  const result = reports.sweepExpiredReports();

  assert.equal(result.changes, 1, 'the old report was not swept');
  assert.equal(
    getDb().prepare('SELECT COUNT(*) AS c FROM reports WHERE id = ?').get(fresh).c,
    1,
    'the fresh report was swept too'
  );
});

// ---------------------------------------------------------------------
// The controller: validation the real POST /api/reports runs
// ---------------------------------------------------------------------

test('the controller accepts a well-formed report and rejects everything D4 and the schema forbid', () => {
  user(1);
  user(2);

  // Valid.
  const ok = call(reportHandler, {
    body: { reported_id: 2, reason: 'spam', details: '  hello  ' },
    user: { id: 1 },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true });

  const stored = getDb().prepare('SELECT details FROM reports ORDER BY id DESC LIMIT 1').get();
  assert.equal(stored.details, 'hello', 'the stored text is trimmed, not the raw body');

  // Empty details normalize to null (no empty-string rows).
  const noDetails = call(reportHandler, {
    body: { reported_id: 2, reason: 'other', details: '   ' },
    user: { id: 1 },
  });
  assert.equal(noDetails.status, 200);
  const second = getDb().prepare('SELECT details FROM reports ORDER BY id DESC LIMIT 1').get();
  assert.equal(second.details, null);

  // Self-report.
  const self = call(reportHandler, {
    body: { reported_id: 1, reason: 'spam' },
    user: { id: 1 },
  });
  assert.equal(self.status, 400);

  // Reason outside the fixed list — no arbitrary text reaches `reason`.
  const badReason = call(reportHandler, {
    body: { reported_id: 2, reason: 'my-own-reason' },
    user: { id: 1 },
  });
  assert.equal(badReason.status, 400);

  // Unknown recipient — the same 404 the rest of the API gives.
  const missing = call(reportHandler, {
    body: { reported_id: 987654, reason: 'spam' },
    user: { id: 1 },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'User not found');

  // Oversized details.
  const long = call(reportHandler, {
    body: { reported_id: 2, reason: 'spam', details: 'x'.repeat(reports.REPORT_MAX_DETAILS + 1) },
    user: { id: 1 },
  });
  assert.equal(long.status, 400);

  // Non-string details.
  const wrongType = call(reportHandler, {
    body: { reported_id: 2, reason: 'spam', details: { nested: true } },
    user: { id: 1 },
  });
  assert.equal(wrongType.status, 400);

  // Missing reported_id.
  const missingId = call(reportHandler, {
    body: { reason: 'spam' },
    user: { id: 1 },
  });
  assert.equal(missingId.status, 400);

  assert.equal(
    getDb().prepare('SELECT COUNT(*) AS c FROM reports').get().c,
    2,
    'exactly the two valid reports were stored'
  );
});

test('the admin handlers list and dismiss; dismissing a gone report is a 404', () => {
  user(1);
  user(2);

  const id = reports.createReport({ reporterId: 1, reportedId: 2, reason: 'spam' });

  const listed = call(listAdminReportsHandler, { query: {} });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.length, 1);

  const dismissed = call(dismissAdminReportHandler, { params: { id: String(id) } });
  assert.equal(dismissed.status, 200);

  const again = call(dismissAdminReportHandler, { params: { id: String(id) } });
  assert.equal(again.status, 404);

  const badId = call(dismissAdminReportHandler, { params: { id: '0' } });
  assert.equal(badId.status, 400);
});