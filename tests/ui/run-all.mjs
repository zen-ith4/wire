// tests/ui/run-all.mjs
//
// Runs the whole Groups UI Playwright suite in order, one file per child process
// (each file owns its browser, server and temp DB), then prints a summary.
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/run-all.mjs
//
// Options (env):
//   ONLY=nav,bubbles      run only files whose name contains one of the tokens
//   STEPS=a,b             forwarded to each file (skips steps not listed)
//   TIMEOUT_MS=240000     per-file timeout (default 4 min)
//   STRICT=1              documented findings also count as failures
//
// Exit code: 0 when every file passes OR only the documented findings fail,
// 1 for any regression / crash / timeout. A documented-finding step that starts
// passing is reported (the bug may be fixed) but is not a failure.

import { spawn } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const UI = path.join(ROOT, 'tests/ui');
const ENV_FILE = path.join(ROOT, 'tests/test.env');
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 240000);
const STRICT = process.env.STRICT === '1';
const ONLY = (process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);

// The suite order from the plan. groups-ui.playwright.mjs predates this suite
// and has its own harness; it is intentionally not part of run-all.
const FILES = [
    'nav.playwright.mjs',
    'group-list.playwright.mjs',
    'create-dialog.playwright.mjs',
    'members-dialog.playwright.mjs',
    'bubbles.playwright.mjs',
    'message-actions.playwright.mjs',
    'composer-and-realtime.playwright.mjs',
    'composer-send-flow.playwright.mjs',
    'text-card-expand.playwright.mjs',
    'layout-matrix.playwright.mjs',
    'a11y-and-security.playwright.mjs',

    // Whole-app suites outside Groups (one file per area).
    'auth.playwright.mjs',
    'files-browse.playwright.mjs',
    'files-upload-download.playwright.mjs',
    'files-viewer.playwright.mjs',
    'files-sharing.playwright.mjs',
    'dm-list.playwright.mjs',
    'dm-chat.playwright.mjs',
    'image-viewer.playwright.mjs',
    'settings-profile-account.playwright.mjs',
    'settings-security.playwright.mjs',
    'settings-appearance.playwright.mjs',
    'settings-notifications-sounds.playwright.mjs',
    'rtl-direction.playwright.mjs',
    'admin.playwright.mjs',
];

// Reproduced, documented bugs kept as failing tests (tests/ui/FINDINGS.md).
// A step listed here is expected to fail; run-all treats it as "known" rather
// than a regression, and reports it as "now passing" if it ever starts passing.
// [DM-A11Y] (dm-list list-aria/list-keyboard) and [APPEARANCE-1]
// (settings-appearance ambient-default) were fixed 2026-12-07 and removed
// from this list; [AUTH-1] remains open — the fix touches server-side auth
// logic, so it is marked "needs decision" in FINDINGS.md.
const KNOWN_FINDINGS = {
    'settings-security.playwright.mjs': ['login-cooldown-500'], // [AUTH-1]
};

const selected = ONLY.length
    ? FILES.filter((f) => ONLY.some((t) => f.includes(t)))
    : FILES;

if (!selected.length) {
    console.error(`[run-all] no suite files match ONLY=${ONLY.join(',')}`);
    process.exit(1);
}

const colors = process.stdout.isTTY
    ? { red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', dim: '\x1b[2m', off: '\x1b[0m' }
    : { red: '', green: '', yellow: '', dim: '', off: '' };
const paint = (c, s) => `${colors[c]}${s}${colors.off}`;

/** Run one file, stream its output, parse its step results. */
function runFile(file) {
    return new Promise((resolve) => {
        const started = Date.now();
        const failed = new Set();
        const passed = new Set();
        const skipped = new Set();
        let output = '';
        let timedOut = false;

        const child = spawn(
            process.execPath,
            [`--env-file=${ENV_FILE}`, path.join(UI, file)],
            { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
        );

        const onData = (chunk) => {
            const text = chunk.toString();
            output += text;
            process.stdout.write(text);
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, TIMEOUT_MS);

        child.on('error', (e) => {
            clearTimeout(timer);
            output += `\n[run-all] could not start ${file}: ${e.message}\n`;
            resolve({ file, code: -1, failed, passed, skipped, output, timedOut, ms: Date.now() - started, error: e.message });
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            for (const line of output.split('\n')) {
                const m = /^\[pw\] (PASS|FAIL|skip) (\S+)/.exec(line);
                if (!m) continue;
                if (m[1] === 'PASS') passed.add(m[2]);
                else if (m[1] === 'FAIL') failed.add(m[2]);
                else skipped.add(m[2]);
            }
            resolve({ file, code, failed, passed, skipped, output, timedOut, ms: Date.now() - started });
        });
    });
}

const results = [];

for (const file of selected) {
    console.log(`\n${paint('dim', '='.repeat(72))}\n[run-all] ${file}\n${paint('dim', '='.repeat(72))}`);
    const r = await runFile(file);
    const known = KNOWN_FINDINGS[file] || [];
    const unexpected = [...r.failed].filter((s) => !known.includes(s));
    // A skipped step says nothing about whether the bug was fixed.
    const fixed = known.filter((s) => !r.failed.has(s) && !r.skipped.has(s));

    let status;
    if (r.timedOut) status = 'timeout';
    else if (r.code === 0) status = 'pass';
    else if (unexpected.length === 0 && r.failed.size > 0) status = 'known';
    else status = 'fail';

    if (r.code === 0 && fixed.length) status = 'pass-fixed';

    results.push({ ...r, status, known, unexpected, fixed });

    const counts = `${r.passed.size} pass${r.failed.size ? `, ${r.failed.size} fail` : ''}${r.skipped.size ? `, ${r.skipped.size} skip` : ''}`;
    const tag = status === 'pass' || status === 'known' || status === 'pass-fixed'
        ? paint('green', status.toUpperCase())
        : paint('red', status.toUpperCase());
    console.log(`[run-all] -> ${tag} ${counts} in ${Math.round(r.ms / 1000)}s`);
}

// ------------------------------------------------------------------ summary
const bad = results.filter((r) => r.status === 'fail' || r.status === 'timeout');
const known = results.filter((r) => r.status === 'known');
const fixed = results.filter((r) => r.status === 'pass-fixed');
const passes = results.filter((r) => r.status === 'pass');
const totalPassed = results.reduce((n, r) => n + r.passed.size, 0);
const totalFailed = results.reduce((n, r) => n + r.failed.size, 0);

console.log(`\n${paint('dim', '='.repeat(72))}\n[run-all] SUMMARY\n${paint('dim', '='.repeat(72))}`);
for (const r of results) {
    const steps = [
        `${r.passed.size} pass`,
        r.failed.size ? `${r.failed.size} fail` : '',
        r.skipped.size ? `${r.skipped.size} skip` : '',
    ].filter(Boolean).join(', ');
    const suffix = r.status === 'known'
        ? `  (documented: ${[...r.failed].join(', ')})`
        : r.status === 'pass-fixed'
            ? `  (documented finding now PASSES: ${r.known.join(', ')} — update FINDINGS.md)`
            : '';
    console.log(`  ${r.file.padEnd(36)} ${String(Math.round(r.ms / 1000)).padStart(3)}s  ${steps}${suffix}`);
}
console.log(`\n  files: ${passes.length} pass, ${known.length} known-finding, ${bad.length} fail`
    + (fixed.length ? `, ${fixed.length} fixed` : ''));
console.log(`  steps: ${totalPassed} pass, ${totalFailed} fail`);

if (bad.length) {
    console.log(paint('red', '\n[run-all] REGRESSIONS:'));
    for (const r of bad) {
        const why = r.timedOut ? `timed out after ${TIMEOUT_MS}ms` : `exit ${r.code}`;
        console.log(paint('red', `  - ${r.file} (${why}): ${r.unexpected.join(', ') || 'unknown failure'}`));
    }
}
if (known.length && STRICT) {
    console.log(paint('red', '\n[run-all] STRICT: documented findings still fail.'));
}

const failedOverall = bad.length > 0 || (STRICT && known.length > 0);
console.log(failedOverall
    ? paint('red', `\n[run-all] FAILED${bad.length ? ` (${bad.length} file(s))` : ' (strict)'}\n`)
    : paint('green', '\n[run-all] OK: no regressions'
        + (known.length ? ` (${known.length} documented finding file(s))` : '') + '\n'));

process.exit(failedOverall ? 1 : 0);
