// Roadmap R4.2: reports from users to the admin. One row means
// "reporter_id reported reported_id for reason X".
//
// Decision D4 (docs/SECURITY_CLAIMS.md, "Reports to the admin"): a
// report carries NO message content — no attachments, no quoted
// messages, no "last N messages" step, no message metadata. Only the
// reason (from the fixed list in services/report.service.js) and the
// reporter's own optional free text leave the device, and the report
// is visible to admins only, with an age-based retention limit
// (sweepExpiredReports in that service).
//
// `details` is reporter-authored text and is untrusted like any
// message body: it is escaped everywhere it is rendered and never
// reaches the admin audit log (recordAdminAction's sanitizer drops
// secret-looking keys, and report dismissal records no details).

module.exports = `
CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    reporter_id INTEGER NOT NULL,

    reported_id INTEGER NOT NULL,

    reason TEXT NOT NULL,

    details TEXT,

    -- Stamped by services/report.service.js (createReport) from the
    -- effective clock, NOT by a SQL DEFAULT: created_at is an expiry
    -- decision (the retention sweep compares against it), and this
    -- table must not read a raw wall clock. Same 'YYYY-MM-DD
    -- HH:MM:SS' shape as the other tables' created_at columns.
    created_at TEXT NOT NULL,

    FOREIGN KEY (reporter_id)
        REFERENCES users(id)
        ON DELETE CASCADE,

    FOREIGN KEY (reported_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

-- Deleting a user cascades their reports (both directions), so the
-- reported-user lookup gets its own index; the admin list orders by
-- created_at and the sweep scans the whole table.
CREATE INDEX IF NOT EXISTS idx_reports_reported_id
    ON reports(reported_id);
`;