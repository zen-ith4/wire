// scripts/tui/lib/checks.mjs
//
// The Checks screen's two data sources, kept testable outside ink:
//
//   1. scripts/smoke.mjs output. It prints one line per check:
//        PASS  GET /api/version  - {"ok":true}
//        FAIL  POST /api/auth/login  - status 401
//      parseSmokeLine() turns that into { status, name, detail } and
//      summarizeSmoke() counts the statuses. SKIP/WARN are NOT passes.
//
//   2. The read-only queries from docs/PROD_CHECKS.md §1 and §4. The SQL here
//      is copied from that document and only ever reads; runProdChecks()
//      executes the prepared statements and returns their rows, or the error
//      for that section when the schema predates a table.
//
// Pure functions + better-sqlite3 calls; unit-tested in tests/tui/checks.test.mjs.

export const SMOKE_STATUSES = ['PASS', 'FAIL', 'SKIP', 'WARN'];

// Where scripts/smoke.mjs points. An explicit WIRE_URL always wins (that is
// how the deployed server is named, including its https:// scheme); otherwise
// the supervised child's own address is the only sensible default.
export function smokeTarget(env = process.env) {
  const explicit = String(env.WIRE_URL ?? '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  return `http://${env.HOST || '127.0.0.1'}:${env.PORT || '3000'}`;
}

// Two or more spaces separate status/name/detail, so a name may itself
// contain a single dash.
const SMOKE_LINE = /^(PASS|FAIL|SKIP|WARN)\s{2,}(.+?)(?:\s{2,}- (.*))?$/;

export function parseSmokeLine(line) {
  const match = SMOKE_LINE.exec(String(line ?? '').trimEnd());
  if (!match) return null;
  return {
    status: match[1],
    name: match[2].trim(),
    detail: (match[3] ?? '').trim(),
  };
}

export function summarizeSmoke(results = []) {
  const counts = { PASS: 0, FAIL: 0, SKIP: 0, WARN: 0 };
  for (const result of results) {
    if (Object.hasOwn(counts, result?.status)) counts[result.status] += 1;
  }
  return counts;
}

// docs/PROD_CHECKS.md §1 — row totals, before and after a deploy.
export const PROD_TOTALS_SQL = `
SELECT 'dm_messages' AS what, COUNT(*) AS n FROM direct_messages
UNION ALL
SELECT 'group_messages', COUNT(*) FROM group_messages
UNION ALL
SELECT 'users', COUNT(*) FROM users
UNION ALL
SELECT 'groups', COUNT(*) FROM groups`;

// docs/PROD_CHECKS.md §4 — deactivated accounts and their live message rows.
export const PROD_DEACTIVATED_SQL = `
SELECT COUNT(*) AS deactivated_users FROM users WHERE is_active = 0`;

export const PROD_DEACTIVATED_DM_SQL = `
SELECT
  COUNT(*) AS dm_rows_involving_deactivated_users
FROM direct_messages dm
WHERE dm.sender_id IN (SELECT id FROM users WHERE is_active = 0)
   OR dm.recipient_id IN (SELECT id FROM users WHERE is_active = 0)`;

export const PROD_CHECKS = [
  { id: 'totals', title: 'row totals (PROD_CHECKS §1)', sql: PROD_TOTALS_SQL },
  { id: 'deactivated', title: 'deactivated accounts (PROD_CHECKS §4)', sql: PROD_DEACTIVATED_SQL },
  { id: 'deactivated-dm', title: 'deactivated users in DMs (PROD_CHECKS §4)', sql: PROD_DEACTIVATED_DM_SQL },
];

// Every statement here starts with SELECT; refuse anything else outright so a
// future edit cannot turn a read-only panel into a writer.
function assertReadOnly(sql) {
  if (!/^\s*SELECT\b/i.test(sql)) {
    throw new Error('prod checks must be read-only SELECT statements');
  }
}

export function runProdChecks(db, now = new Date()) {
  if (!db || typeof db.prepare !== 'function') {
    return {
      at: now.toISOString(),
      error: 'database is not open (start the TUI on a completed setup)',
      sections: [],
    };
  }

  const sections = PROD_CHECKS.map((check) => {
    try {
      assertReadOnly(check.sql);
      return { id: check.id, title: check.title, rows: db.prepare(check.sql).all() };
    } catch (error) {
      return { id: check.id, title: check.title, error: String(error?.message ?? error) };
    }
  });

  return { at: now.toISOString(), error: '', sections };
}

// One-line rendering of a query result for the screen.
export function formatRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '(no rows)';
  return rows.map((row) => Object.entries(row).map(([key, value]) => `${key}=${value}`).join(' ')).join(' · ');
}
