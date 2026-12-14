// scripts/tui/screens/Tests.mjs
//
// Runs the repository's own suites from inside the TUI. Nothing here writes
// application data; it only spawns the same commands `npm test` and
// `npm run test:docs` use:
//
//   a  all       node scripts/run-tests.mjs           (= npm test)
//   g  groups    node scripts/run-tests.mjs tests/groups
//   c  crypto    node scripts/run-tests.mjs tests/crypto
//   d  docs      node --test tests/docs-claims.test.mjs tests/docs-facts.test.mjs
//   s  stop      kills the runner's whole process group
//   r  repeat    runs the last profile again
//
// One run at a time: a second start is refused while a child is alive. The
// output is TAP because stdout is a pipe (scripts/run-tests.mjs hands its
// stdio through), so lib/test-output.mjs can count tests/pass/fail live. The
// runner exits non-zero on failure; the screen reports the code instead of
// hiding it.
//
// Browser test files need @sparticuz/chromium + puppeteer-core under
// CHROMIUM_DIR (docs/ci/RUN_ON_LINUX.md). When that directory is missing the
// screen says so up front, so the eventual failures are explained rather than
// mysterious.

import { useEffect, useRef, useState } from 'react';
import { spawn } from 'node:child_process';
import { Box, Text, useInput } from 'ink';
import { html } from '../lib/html.mjs';
import { palette, statusColor } from '../lib/theme.mjs';
import { redactLine } from '../lib/redact.mjs';
import {
  TEST_PROFILES,
  findProfile,
  profileCommand,
  chromiumWarning,
  emptyTestStats,
  applyTestLines,
  formatTestStats,
} from '../lib/test-output.mjs';

const KEY_TO_PROFILE = Object.fromEntries(TEST_PROFILES.map((profile) => [profile.key, profile]));

export default function TestsScreen({
  root = process.cwd(),
  env = process.env,
  spawnImpl = spawn,
  exists = null,
}) {
  const p = palette();
  const warning = exists ? chromiumWarning(env, exists) : chromiumWarning(env);

  const [run, setRun] = useState({ status: 'idle', profile: null, code: null, signal: null, error: '', startedAt: 0 });
  const [stats, setStats] = useState(() => emptyTestStats());
  const [output, setOutput] = useState([]);
  const [notice, setNotice] = useState('');

  const childRef = useRef(null);
  const pendingRef = useRef('');
  const stoppedRef = useRef(false);

  const [, setTick] = useState(0);
  useEffect(() => {
    if (run.status !== 'running') return undefined;
    const timer = setInterval(() => setTick((t) => t + 1), 500);
    return () => clearInterval(timer);
  }, [run.status]);

  useEffect(() => () => {
    const child = childRef.current;
    childRef.current = null;
    if (!child) return;
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
      else child.kill?.('SIGTERM');
    } catch {
      /* already gone */
    }
  }, []);

  function consume(text) {
    const chunk = pendingRef.current + String(text ?? '');
    const lines = chunk.split('\n');
    pendingRef.current = lines.pop() ?? '';
    const clean = lines.map((line) => redactLine(line.replace(/\r$/, ''))).filter(Boolean);
    if (clean.length === 0) return;
    setStats((current) => applyTestLines(current, clean));
    setOutput((current) => [...current, ...clean].slice(-80));
  }

  function start(profile) {
    if (!profile) return;
    if (childRef.current) {
      setNotice('a test run is already in progress — press s to stop it');
      return;
    }

    const { cmd, args } = profileCommand(profile);
    stoppedRef.current = false;
    pendingRef.current = '';
    setNotice('');
    setRun({ status: 'running', profile, code: null, signal: null, error: '', startedAt: Date.now() });
    setStats(emptyTestStats());
    setOutput([]);

    let child;
    try {
      child = spawnImpl(cmd, args, {
        cwd: root,
        env: { ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      setRun((current) => ({ ...current, status: 'error', error: String(error?.message ?? error) }));
      return;
    }

    childRef.current = child;
    child.stdout?.on('data', (data) => consume(data));
    child.stderr?.on('data', (data) => consume(data));
    child.on?.('error', (error) => {
      childRef.current = null;
      setRun((current) => ({
        ...current,
        status: stoppedRef.current ? 'stopped' : 'error',
        error: String(error?.message ?? error),
      }));
    });
    child.on?.('close', (code, signal) => {
      childRef.current = null;
      setRun((current) => ({
        ...current,
        status: stoppedRef.current ? 'stopped' : 'done',
        code: Number.isInteger(code) ? code : null,
        signal: signal ?? null,
      }));
    });
  }

  function stop() {
    const child = childRef.current;
    if (!child) {
      setNotice('no test run is in progress');
      return;
    }
    stoppedRef.current = true;
    setRun((current) => ({ ...current, status: 'stopping' }));
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
      else child.kill?.('SIGTERM');
    } catch (error) {
      try {
        child.kill?.('SIGTERM');
      } catch {
        setNotice(String(error?.message ?? error));
      }
    }
  }

  function repeat() {
    start(run.profile ?? TEST_PROFILES[0]);
  }

  useInput((input) => {
    if (input === 's') {
      stop();
      return;
    }
    if (input === 'r') {
      repeat();
      return;
    }
    const profile = KEY_TO_PROFILE[input];
    if (profile) start(profile);
  });

  const running = run.status === 'running' || run.status === 'stopping';
  const elapsed = running ? `${Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000))}s` : '';
  let stateWord = 'not started';
  if (run.status === 'running') stateWord = `running ${run.profile?.label ?? ''} ${elapsed}`.trim();
  else if (run.status === 'stopping') stateWord = 'stopping…';
  else if (run.status === 'stopped') stateWord = 'stopped';
  else if (run.status === 'error') stateWord = 'could not start';
  else if (run.status === 'done') stateWord = `finished (exit ${run.code ?? '?'}${run.signal ? `, ${run.signal}` : ''})`;

  const failures = stats.failures.slice(-4);
  const tail = output.slice(-8);
  const exitKind = run.status === 'done' && run.code !== 0 ? 'error' : 'dim';

  return html`<Box flexDirection="column">
    <Box justifyContent="space-between">
      <Text bold=${true}>Tests</Text>
      <Text color=${statusColor(exitKind)}>${stateWord}</Text>
    </Box>
    <Text dimColor=${Boolean(p.dim)}>a all · g groups · c crypto · d docs · s stop · r repeat</Text>
    <Text dimColor=${Boolean(p.dim)}>${formatTestStats(stats)}</Text>
    ${notice ? html`<Text color=${p.warn || undefined} wrap="truncate-end">${notice}</Text>` : null}
    ${run.error ? html`<Text color=${p.error || undefined} wrap="truncate-end">${run.error}</Text>` : null}
    ${warning ? html`<Text color=${p.warn || undefined} wrap="wrap">${warning}</Text>` : null}

    ${failures.length
      ? html`<Box marginTop=${1} flexDirection="column">
          <Text bold=${true} color=${p.error || undefined}>failures</Text>
          ${failures.map((title, index) => html`<Text key=${`${index}-${title}`} color=${p.error || undefined} wrap="truncate-end">${`✗ ${title}`}</Text>`)}
        </Box>`
      : null}

    <Box marginTop=${1} flexDirection="column">
      <Text bold=${true}>output</Text>
      ${tail.length === 0
        ? html`<Text dimColor=${Boolean(p.dim)}>press a/g/c/d to run a suite (nothing is written to app data)</Text>`
        : tail.map((line, index) => html`<Text key=${`${output.length - tail.length + index}`} dimColor=${Boolean(p.dim)} wrap="truncate-end">${line}</Text>`)}
    </Box>
  </Box>`;
}
