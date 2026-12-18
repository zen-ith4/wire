// ============================================================
// Report endpoints (roadmap R4.2, decision D4)
// ------------------------------------------------------------
// POST /api/reports is the only user-facing surface: any signed-in
// user may file one report about another user. Everything else is
// admin-only and lives behind adminOnly in routes/admin.routes.js
// (/api/admin/reports, /api/admin/reports/:id).
//
// D4 in one sentence: a report holds the reason and the reporter's
// own optional free text — never message content, attachments or
// message metadata — is visible to admins only, and is swept away
// REPORT_RETENTION_DAYS after filing. See services/report.service.js
// and docs/SECURITY_CLAIMS.md ("Reports to the admin").
// ============================================================

const {
  findActiveUserById,
} = require('../services/user.service');

const {
  createReport,
  listReports,
  dismissReport,
  REPORT_REASONS,
  REPORT_MAX_DETAILS,
} = require('../services/report.service');

function reportHandler(req, res) {
  const { reported_id, reason } = req.body || {};
  const rawDetails = req.body?.details;

  const id = Number(reported_id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'reported_id required' });
  }

  if (id === req.user.id) {
    return res.status(400).json({ error: "You can't report yourself" });
  }

  // The reason is from the fixed list, never free-form: anything else
  // is a 400, so no report row can carry arbitrary text in `reason`.
  if (!REPORT_REASONS.includes(reason)) {
    return res.status(400).json({ error: 'reason required' });
  }

  // Free text is optional but capped, and must be a string if sent.
  let details = null;

  if (rawDetails !== undefined && rawDetails !== null) {
    if (typeof rawDetails !== 'string') {
      return res.status(400).json({ error: 'details must be text' });
    }

    details = rawDetails.trim();

    if (details.length > REPORT_MAX_DETAILS) {
      return res.status(400).json({ error: 'details is too long' });
    }

    if (details.length === 0) details = null;
  }

  const target = findActiveUserById(id);

  if (!target) {
    return res.status(404).json({ error: 'User not found' });
  }

  createReport({
    reporterId: req.user.id,
    reportedId: id,
    reason,
    details,
  });

  res.json({ ok: true });
}

// Admin list (newest first). The response carries reporter/reported
// usernames — admin-only, and usernames are not secret.
function listAdminReportsHandler(req, res) {
  res.json(listReports({ limit: req.query.limit }));
}

// Admin dismissal. A report that was already dismissed (or swept) is
// not an error worth distinguishing from "never existed" — admins see
// the same 404 either way.
function dismissAdminReportHandler(req, res) {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'report id required' });
  }

  const dismissed = dismissReport({ reportId: id, adminId: req.user.id });

  if (!dismissed) {
    return res.status(404).json({ error: 'Report not found' });
  }

  res.json({ ok: true });
}

module.exports = {
  reportHandler,
  listAdminReportsHandler,
  dismissAdminReportHandler,
};