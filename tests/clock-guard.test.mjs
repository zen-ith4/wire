// tests/clock-guard.test.mjs
//
// Static guard for the server clock model (roadmap 07.1,
// docs/CLOCK_MODEL.md): raw-clock reads (Date.now(), no-arg new Date(),
// SQL datetime('now'), CURRENT_TIMESTAMP) may only appear in server code
// at allowlisted file+function sites, each with a one-line reason.
// Everything expiry-related must go through utils/clock.js (effective
// clock) or a bound effective timestamp parameter. Comments are stripped
// before scanning. Scope: config, controllers, database, middleware,
// routes, services, sockets, state, utils, scripts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCAN_DIRS = ['config', 'controllers', 'database', 'middleware', 'routes', 'services', 'sockets', 'state', 'utils', 'scripts'];

const PATTERNS = [
  ['Date.now', /\bDate\.now\s*\(/g],
  ['new Date()', /\bnew Date\s*\(\s*\)/g],
  ["datetime('now')", /(?:datetime|date|time)\s*\(\s*'now'/g],
  ['CURRENT_TIMESTAMP', /\bCURRENT_TIMESTAMP\b/g],
];

const FUNC_RE = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()|^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm;
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do']);

function stripComments(source) {
    let out = '';
    let state = null;
    let escaped = false;
    for (let i = 0; i < source.length; i++) {
        const c = source[i];
        const n = source[i + 1] || '';
        if (state === 'line') {
            if (c === '\n') { state = null; out += c; } else out += ' ';
            continue;
        }
        if (state === 'block') {
            if (c === '*' && n === '/') { out += '  '; state = null; i++; } else out += c === '\n' ? '\n' : ' ';
            continue;
        }
        if (state === "'" || state === '"') {
            out += c;
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === state) state = null;
            continue;
        }
        if (state === '`') {
            out += c;
            if (escaped) { escaped = false; continue; }
            if (c === '\\') { escaped = true; continue; }
            if (c === '`') state = null;
            continue;
        }
        if (c === '/' && n === '/') { state = 'line'; out += '  '; i++; continue; }
        if (c === '/' && n === '*') { state = 'block'; out += '  '; i++; continue; }
        if (c === "'" || c === '"' || c === '`') state = c;
        out += c;
    }
    return out;
}

function enclosingFunction(source, pos) {
    let best = '(top-level)';
    FUNC_RE.lastIndex = 0;
    let m;
    const head = source.slice(0, pos);
    while ((m = FUNC_RE.exec(head)) !== null) {
        const name = m[1] || m[2] || m[3];
        if (name && !KEYWORDS.has(name)) best = name;
    }
    return best;
}

function scanFiles() {
    const out = [];
    for (const dir of SCAN_DIRS) {
        const walk = (abs) => {
            for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
                const p = path.join(abs, ent.name);
                if (ent.isDirectory()) {
                    if (ent.name === 'node_modules') continue;
                    walk(p);
                } else if (ent.name.endsWith('.js') || ent.name.endsWith('.mjs')) {
                    out.push(p);
                }
            }
        };
        walk(path.join(ROOT, dir));
    }
    return out.sort();
}

function scanClockReads() {
    const groups = new Map();
    for (const abs of scanFiles()) {
        const rel = path.relative(ROOT, abs).split(path.sep).join('/');
        const source = stripComments(fs.readFileSync(abs, 'utf8'));
        for (const [kind, re] of PATTERNS) {
            re.lastIndex = 0;
            let m;
            while ((m = re.exec(source)) !== null) {
                const key = `${rel}|${enclosingFunction(source, m.index)}|${kind}`;
                groups.set(key, (groups.get(key) || 0) + 1);
            }
        }
    }
    return groups;
}

// Approved raw-clock sites (file + enclosing function + kind + expected
// count, one-line reason each). See docs/CLOCK_MODEL.md for the model.
const ALLOWLIST = [
  {
    "file": "controllers/wireguard.controller.js",
    "fn": "getPeers",
    "kind": "Date.now",
    "count": 1,
    "reason": "kernel handshake age must compare against the raw OS clock (external/kernel time)"
  },
  {
    "file": "database/backup.js",
    "fn": "backupBeforeCredentialMigration",
    "kind": "new Date()",
    "count": 1,
    "reason": "backup filename timestamp only (not an expiry decision)"
  },
  {
    "file": "database/backup.js",
    "fn": "backupBeforeDmMinVersionDrop",
    "kind": "new Date()",
    "count": 1,
    "reason": "backup filename timestamp only (not an expiry decision)"
  },
  {
    "file": "database/backup.js",
    "fn": "timestamp",
    "kind": "new Date()",
    "count": 1,
    "reason": "backup filename timestamp only (not an expiry decision)"
  },
  {
    "file": "database/credentialSchema.js",
    "fn": "ensureCredentialSchema",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded timestamp, not an expiry decision"
  },
  {
    "file": "database/migrations.js",
    "fn": "migrateMessageReactionsToAllowGroup",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "rebuilt-table created_at DEFAULT (recorded timestamp, not expiry)"
  },
  {
    "file": "database/tables/adminAuditLog.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/directMessages.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/folders.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/groupKeyDistributions.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 2,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/groupMembers.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/groupMessages.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/groups.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/invites.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT created_at recorded/display timestamp; invite expiry compares expires_at on the effective clock, never this default"
  },
  {
    "file": "database/tables/messageReactions.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/messages.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/pushTokens.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 2,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/serverClock.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/serverSettings.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT updated_at recorded/display timestamp; setRegistrationMode binds an effective timestamp instead"
  },
  {
    "file": "database/tables/totp.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 3,
    "reason": "schema DEFAULT recorded timestamps (created_at/updated_at on totp tables), not expiry decisions - same class as other tables/*.tabels.js defaults"
  },
  {
    "file": "database/tables/userFolders.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/users.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 4,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "database/tables/wireguard.tabels.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "schema DEFAULT recorded/display timestamp, not used for expiry"
  },
  {
    "file": "middleware/logger.js",
    "fn": "logger",
    "kind": "new Date()",
    "count": 1,
    "reason": "log line timestamp display only"
  },
  {
    "file": "scripts/admin-cli.mjs",
    "fn": "cmdClockResetLastSeen",
    "kind": "Date.now",
    "count": 1,
    "reason": "operator-explicit --to now (raw clock by design; the reset command)"
  },
  {
    "file": "scripts/experiments/migration-timing.mjs",
    "fn": "poll",
    "kind": "Date.now",
    "count": 2,
    "reason": "experiment timing harness (elapsed measurement only, not server runtime)"
  },
  {
    "file": "scripts/experiments/migration-timing.mjs",
    "fn": "readScheme",
    "kind": "Date.now",
    "count": 1,
    "reason": "experiment timing harness (elapsed measurement only, not server runtime)"
  },
  {
    "file": "scripts/tui/lib/checks.mjs",
    "fn": "runProdChecks",
    "kind": "new Date()",
    "count": 1,
    "reason": "display timestamp for the read-only checks panel (not an expiry decision)"
  },
  {
    "file": "scripts/tui/lib/logstream.mjs",
    "fn": "push",
    "kind": "new Date()",
    "count": 1,
    "reason": "capture timestamp for a log row (display only, not an expiry decision)"
  },
  {
    "file": "scripts/tui/lib/overview.mjs",
    "fn": "createOverviewProvider",
    "kind": "Date.now",
    "count": 1,
    "reason": "overview cache TTL and uptime display only (not an expiry decision)"
  },
  {
    "file": "scripts/tui/lib/supervisor.mjs",
    "fn": "uptimeMs",
    "kind": "Date.now",
    "count": 1,
    "reason": "supervised child uptime display only (not an expiry decision)"
  },
  {
    "file": "scripts/tui/lib/supervisor.mjs",
    "fn": "start",
    "kind": "Date.now",
    "count": 1,
    "reason": "supervised child start timestamp for uptime display"
  },
  {
    "file": "scripts/tui/screens/Checks.mjs",
    "fn": "statusWord",
    "kind": "Date.now",
    "count": 1,
    "reason": "elapsed display for a running check child (not an expiry decision)"
  },
  {
    "file": "scripts/tui/screens/Checks.mjs",
    "fn": "runSmoke",
    "kind": "Date.now",
    "count": 1,
    "reason": "start timestamp for the check child's elapsed display"
  },
  {
    "file": "scripts/tui/screens/Clock.mjs",
    "fn": "parseTarget",
    "kind": "Date.now",
    "count": 1,
    "reason": "operator-explicit 'now' reset target (raw clock by design, like admin-cli)"
  },
  {
    "file": "scripts/tui/screens/Logs.mjs",
    "fn": "exportStamp",
    "kind": "new Date()",
    "count": 1,
    "reason": "export filename timestamp only (not an expiry decision)"
  },
  {
    "file": "scripts/tui/screens/Tests.mjs",
    "fn": "start",
    "kind": "Date.now",
    "count": 1,
    "reason": "start timestamp for the test child's elapsed display"
  },
  {
    "file": "scripts/tui/screens/Tests.mjs",
    "fn": "repeat",
    "kind": "Date.now",
    "count": 1,
    "reason": "component render elapsed calculation only (not an expiry decision)"
  },
  {
    "file": "utils/clock.js",
    "fn": "(top-level)",
    "kind": "CURRENT_TIMESTAMP",
    "count": 1,
    "reason": "server_clock DDL default (audit stamp, not an expiry decision)"
  },
  {
    "file": "utils/clock.js",
    "fn": "(top-level)",
    "kind": "Date.now",
    "count": 1,
    "reason": "clock source implementation (raw + monotonic sources; the only sanctioned raw reads)"
  },
  {
    "file": "utils/tlsSetup.js",
    "fn": "rawWallClockMs",
    "kind": "Date.now",
    "count": 1,
    "reason": "certificate notBefore/notAfter are wall-clock fields browsers verify against their own clock; also the no-RTC floor check (docs/CLOCK_MODEL.md, roadmap 10.1)"
  }
];

test('clock guard: raw-clock reads only at allowlisted sites', () => {
    const found = scanClockReads();
    const approved = new Map(ALLOWLIST.map((e) => [`${e.file}|${e.fn}|${e.kind}`, e.count]));
    const problems = [];
    for (const [key, count] of found) {
        if (!approved.has(key)) problems.push(`NEW RAW-CLOCK READ ${key} x${count}`);
        else if (approved.get(key) !== count) problems.push(`COUNT CHANGED ${key}: allowlisted ${approved.get(key)}, found ${count}`);
    }
    for (const key of approved.keys()) {
        if (!found.has(key)) problems.push(`STALE ALLOWLIST ENTRY (read gone?) ${key}`);
    }
    assert.deepEqual(problems, [], 'unapproved raw-clock reads (use utils/clock.js effective clock; see docs/CLOCK_MODEL.md)');
});
