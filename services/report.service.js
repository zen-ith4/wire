// services/report.service.js
//
// Roadmap R4.2 (Report user), decision D4. A report is one row:
// who filed it, who it is about, a reason from a fixed list, and the
// reporter's own optional free text. That is ALL of it —
//
//   - no message content, attachments, quoted messages or "last N
//     messages" evidence ever enters this table (D4: the admin audit
//     log promises message content is never logged, and a report is
//     no reason to break that promise);
//   - reports are visible to admins only (the list/resolve routes sit
//     behind adminOnly in routes/admin.routes.js);
//   - retention is an age-based sweep: a report disappears
//     REPORT_RETENTION_DAYS after it was filed (sweepExpiredReports,
//     started at boot by startReportSweeper, same shape as
//     groupKdm.service's startDevicePruner).
//
// The reported user never learns a report exists: nothing here is
// emitted over the socket, and the reported user has no endpoint that
// lists reports about them.

const { getDb } = require('../config/database');
const { recordAdminAction } = require('./adminAudit.service');
const { effectiveNowMs, effectiveSqlTimestampForMs } = require('../utils/clock');

// The fixed reason list. The client dialog renders the same values
// (REPORT_REASONS in public/js/chat/report-user.js); the server
// validates against THIS list, so an unknown reason is a 400 rather
// than a row with arbitrary text in a column admins read by.
const REPORT_REASONS = [
  'spam',
  'harassment',
  'impersonation',
  'illegal',
  'other',
];

// Decision D4's retention limit. The age is computed from the
// effective clock (never a raw Date.now — see utils/clock.js), so a
// machine whose RTC jumps does not sweep the table away or keep dead
// reports forever.
const REPORT_RETENTION_DAYS = 30;

const RETENTION_MS = REPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// Free-text cap — reporter-authored text, stored like any other user
// input and escaped everywhere it is rendered.
const REPORT_MAX_DETAILS = 2000;

let sweepTimer = null;

function createReport({ reporterId, reportedId, reason, details = null }) {
  // created_at is stamped here, not by a SQL DEFAULT: the retention
  // sweep compares it against an effective-clock cutoff, and an
  // expiry decision must not read a raw wall clock (utils/clock.js).
  const info = getDb()
    .prepare(
      'INSERT INTO reports (reporter_id, reported_id, reason, details, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(
      reporterId,
      reportedId,
      reason,
      details,
      effectiveSqlTimestampForMs(effectiveNowMs())
    );

  return info.lastInsertRowid;
}

// Admin list, newest first. Usernames come from LEFT JOINs, so a
// deleted reporter/reportee shows as null rather than breaking the row.
function listReports({ limit = 100 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);

  return getDb()
    .prepare(
      `
      SELECT r.id,
             r.reporter_id,
             ru.username AS reporter_username,
             r.reported_id,
             du.username AS reported_username,
             r.reason,
             r.details,
             r.created_at
      FROM reports r
      LEFT JOIN users ru ON ru.id = r.reporter_id
      LEFT JOIN users du ON du.id = r.reported_id
      ORDER BY r.id DESC
      LIMIT ?
    `
    )
    .all(safeLimit);
}

// Removes one report and records the dismissal in the admin audit
// log IN THE SAME TRANSACTION — the log row and the delete commit or
// fail together (adminAudit.service's contract). No details are
// recorded: the audit log must not gain a copy of reporter text.
function dismissReport({ reportId, adminId }) {
  return getDb().transaction(() => {
    const result = getDb()
      .prepare('DELETE FROM reports WHERE id = ?')
      .run(reportId);

    if (result.changes === 0) return false;

    recordAdminAction({
      adminId,
      action: 'report_dismissed',
      targetType: 'report',
      targetId: reportId,
      details: null,
    });

    return true;
  })();
}

// Decision D4's retention limit, enforced by age: every report older
// than REPORT_RETENTION_DAYS (from the effective clock) is deleted.
// String comparison works because created_at (stamped by createReport
// from the effective clock, see utils/clock.js) and the bound cutoff
// are both SQLite's 'YYYY-MM-DD HH:MM:SS' format.
function sweepExpiredReports() {
  const cutoff = effectiveSqlTimestampForMs(
    effectiveNowMs() - RETENTION_MS
  );

  return getDb()
    .prepare('DELETE FROM reports WHERE created_at < ?')
    .run(cutoff);
}

// Boot-time sweep + a daily repeat, same shape as
// groupKdm.service's startDevicePruner: sweep immediately (a server
// that was down for a month sweeps on the first request that matters
// — boot), then every 24h, unref'd so it never holds the process open.
function startReportSweeper(intervalMs = 24 * 60 * 60 * 1000) {
  if (sweepTimer) return;

  try {
    sweepExpiredReports();
  } catch (e) {
    console.error('[reports] sweep failed', e);
  }

  sweepTimer = setInterval(() => {
    try {
      sweepExpiredReports();
    } catch (e) {
      console.error('[reports] sweep failed', e);
    }
  }, intervalMs);

  sweepTimer.unref?.();
}

module.exports = {
  REPORT_REASONS,
  REPORT_RETENTION_DAYS,
  REPORT_MAX_DETAILS,
  createReport,
  listReports,
  dismissReport,
  sweepExpiredReports,
  startReportSweeper,
};