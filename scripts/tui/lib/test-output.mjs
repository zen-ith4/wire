// scripts/tui/lib/test-output.mjs
//
// The Tests screen runs the repository's own suites through
// scripts/run-tests.mjs (which wraps `node --test` with the exclusion list)
// or `node --test` directly for the docs checks. Both print TAP when stdout
// is a pipe:
//
//   # Subtest: formatBytes uses binary units
//   ok 1 - formatBytes uses binary units
//   not ok 2 - a failing assertion
//   # tests 89
//   # pass 89
//   # fail 0
//   # duration_ms 15115.8
//
// This module owns the profiles, the exact command lines, and the line
// parser/counters. It is deliberately free of ink and child_process so the
// parser is unit-tested without spawning anything
// (tests/tui/test-output.test.mjs).

import fs from 'node:fs';

export const TEST_PROFILES = [
  {
    key: 'a',
    id: 'all',
    label: 'all tests',
    args: [],
    chromium: true,
  },
  {
    key: 'g',
    id: 'groups',
    label: 'groups',
    args: ['tests/groups'],
    chromium: true,
  },
  {
    key: 'c',
    id: 'crypto',
    label: 'crypto',
    args: ['tests/crypto'],
    chromium: false,
  },
  {
    key: 'd',
    id: 'docs',
    label: 'docs claims/facts',
    args: ['tests/docs-claims.test.mjs', 'tests/docs-facts.test.mjs'],
    docs: true,
    chromium: false,
  },
];

export function findProfile(key) {
  return TEST_PROFILES.find((profile) => profile.key === key) ?? null;
}

// The child command for a profile, without spawning it. `npm test` stays the
// source of truth for the exclusion list, so even "all" is run through it.
export function profileCommand(profile, nodePath = process.execPath) {
  if (!profile) throw new Error('unknown test profile');
  return profile.docs
    ? { cmd: nodePath, args: ['--test', ...profile.args] }
    : { cmd: nodePath, args: ['scripts/run-tests.mjs', ...profile.args] };
}

export const DEFAULT_CHROMIUM_DIR = '/tmp/browser-check';

// The browser-test files resolve @sparticuz/chromium and puppeteer-core from
// CHROMIUM_DIR (docs/ci/RUN_ON_LINUX.md). A run without it is still allowed —
// the non-browser files pass — but the screen says why the browser files fail
// instead of presenting those failures as unexplained.
export function chromiumWarning(env = process.env, exists = (target) => fs.existsSync(target)) {
  const dir = env.CHROMIUM_DIR || DEFAULT_CHROMIUM_DIR;
  if (exists(dir)) return '';
  return `CHROMIUM_DIR is not set and ${dir} does not exist: browser test files will fail (see docs/ci/RUN_ON_LINUX.md).`;
}

export function emptyTestStats() {
  return {
    tests: null,
    pass: null,
    fail: null,
    skipped: null,
    todo: null,
    cancelled: null,
    durationMs: null,
    failures: [],
    current: '',
  };
}

const SUMMARY = /^# (tests|pass|fail|skipped|todo|cancelled|duration_ms)\s+(.+)$/;
const NOT_OK = /^not ok \d+ - (.+?)(?:\s+#\s+(SKIP|TODO).*)?$/;
const SUBTEST = /^# Subtest: (.+)$/;

// Returns one event or null. Events are:
//   { type: 'summary', key, value }
//   { type: 'failure', title }
//   { type: 'subtest', title }
//   { type: 'ok', title }
export function parseTestLine(line) {
  const text = String(line ?? '').replace(/\r$/, '');
  if (!text) return null;

  const summary = SUMMARY.exec(text);
  if (summary) {
    const numeric = summary[1] === 'duration_ms'
      ? Number.parseFloat(summary[2])
      : Number.parseInt(summary[2], 10);
    return {
      type: 'summary',
      key: summary[1] === 'duration_ms' ? 'durationMs' : summary[1],
      value: Number.isFinite(numeric) ? numeric : summary[2],
    };
  }

  const notOk = NOT_OK.exec(text);
  if (notOk) return { type: 'failure', title: notOk[1].trim() };

  const subtest = SUBTEST.exec(text);
  if (subtest) return { type: 'subtest', title: subtest[1].trim() };

  if (/^ok \d+ - /.test(text)) return { type: 'ok', title: text.replace(/^ok \d+ - /, '').trim() };

  return null;
}

// Pure state transition; returns a new stats object (the screen sets it once
// per stdout chunk, not once per line).
export function applyTestEvent(stats, event) {
  if (!event) return stats;

  if (event.type === 'summary') {
    return { ...stats, [event.key]: event.value };
  }

  if (event.type === 'subtest') {
    return { ...stats, current: event.title };
  }

  if (event.type === 'failure') {
    if (stats.failures.includes(event.title)) return stats;
    return { ...stats, failures: [...stats.failures, event.title].slice(-30) };
  }

  return stats;
}

export function applyTestLines(stats, lines) {
  let next = stats;
  for (const line of lines) next = applyTestEvent(next, parseTestLine(line));
  return next;
}

// "tests 89 · pass 89 · fail 0 · skipped 0 · 15.1s"
export function formatTestStats(stats) {
  if (!stats) return 'not started';
  const bits = [];
  if (stats.tests !== null) bits.push(`tests ${stats.tests}`);
  if (stats.pass !== null) bits.push(`pass ${stats.pass}`);
  if (stats.fail !== null) bits.push(`fail ${stats.fail}`);
  if (stats.skipped !== null) bits.push(`skipped ${stats.skipped}`);
  if (stats.durationMs !== null) bits.push(`${(stats.durationMs / 1000).toFixed(1)}s`);
  return bits.length ? bits.join(' · ') : 'running…';
}
