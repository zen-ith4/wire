// scripts/tui/screens/Checks.mjs
//
// Two read-only check surfaces:
//
//   1. `smoke` (r) — runs scripts/smoke.mjs as a child and turns its
//      PASS/FAIL/SKIP/WARN lines into a live checklist. The child is given
//      WIRE_URL (an explicit env value, else the supervised server's own
//      address) and inherits SMOKE_USER/SMOKE_PASS from the TUI's
//      environment. The password is never rendered or logged: only the
//      username is shown, and output lines pass through lib/redact.mjs.
//   2. `prod` (p) — the read-only SELECTs from docs/PROD_CHECKS.md §1/§4 on
//      the database already open for the admin screens. Nothing is written;
//      lib/checks.mjs refuses anything that is not a SELECT.
//
// `s` stops a running smoke child, `c` clears the panels. Both actions are
// read-only, so neither asks for confirmation.

import { useEffect, useRef, useState } from 'react';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { Box, Text, useInput } from 'ink';
import { html } from '../lib/html.mjs';
import { palette, statusColor } from '../lib/theme.mjs';
import { redactLine } from '../lib/redact.mjs';
import {
  parseSmokeLine,
  summarizeSmoke,
  runProdChecks,
  formatRows,
  smokeTarget,
} from '../lib/checks.mjs';

const SMOKE_STATUS_KIND = {
  PASS: 'ok',
  FAIL: 'error',
  SKIP: 'warn',
  WARN: 'warn',
};

function statusWord(smoke) {
  if (smoke.status === 'running') return `running ${Math.max(0, Math.floor((Date.now() - smoke.startedAt) / 1000))}s`;
  if (smoke.status === 'stopping') return 'stopping…';
  if (smoke.status === 'stopped') return 'stopped';
  if (smoke.status === 'error') return 'could not start';
  if (smoke.exit !== null) return `finished (exit ${smoke.exit})`;
  return 'not run';
}

function SmokeRow({ result }) {
  const p = palette();
  return html`<Text wrap="truncate-end">
    <Text color=${statusColor(SMOKE_STATUS_KIND[result.status])}>${result.status.padEnd(4)}</Text>
    <Text>${` ${result.name}`}</Text>
    ${result.detail
      ? html`<Text dimColor=${Boolean(p.dim)}>${`  —  ${redactLine(result.detail)}`}</Text>`
      : null}
  </Text>`;
}

function ProdSection({ section }) {
  const p = palette();
  return html`<Box flexDirection="column">
    <Text dimColor=${Boolean(p.dim)}>${section.title}</Text>
    ${section.error
      ? html`<Text color=${p.error || undefined} wrap="truncate-end">${`  unavailable: ${section.error}`}</Text>`
      : html`<Text>${`  ${formatRows(section.rows)}`}</Text>`}
  </Box>`;
}

export default function ChecksScreen({
  root = process.cwd(),
  db = null,
  env = process.env,
  spawnImpl = spawn,
}) {
  const p = palette();
  const target = smokeTarget(env);

  const [smoke, setSmoke] = useState({
    status: 'idle',
    results: [],
    tail: [],
    exit: null,
    error: '',
    startedAt: 0,
    target,
  });
  const [prod, setProd] = useState(null);
  const [notice, setNotice] = useState('');

  const childRef = useRef(null);
  const pendingRef = useRef('');
  const stoppedRef = useRef(false);

  // Render an elapsed-time counter while the child runs.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (smoke.status !== 'running') return undefined;
    const timer = setInterval(() => setTick((t) => t + 1), 500);
    return () => clearInterval(timer);
  }, [smoke.status]);

  // Never leave a check child behind when the TUI closes or the tab changes.
  useEffect(() => () => {
    const child = childRef.current;
    childRef.current = null;
    try {
      child?.kill?.('SIGTERM');
    } catch {
      /* already gone */
    }
  }, []);

  function consume(text) {
    const chunk = pendingRef.current + String(text ?? '');
    const lines = chunk.split('\n');
    pendingRef.current = lines.pop() ?? '';

    const parsed = [];
    const tail = [];
    for (const line of lines) {
      const clean = redactLine(line.replace(/\r$/, ''));
      if (!clean) continue;
      tail.push(clean);
      const result = parseSmokeLine(clean);
      if (result) parsed.push(result);
    }

    setSmoke((current) => ({
      ...current,
      results: parsed.length ? [...current.results, ...parsed] : current.results,
      tail: tail.length ? [...current.tail, ...tail].slice(-4) : current.tail,
    }));
  }

  function runSmoke() {
    if (childRef.current) {
      setNotice('a smoke run is already in progress');
      return;
    }

    stoppedRef.current = false;
    pendingRef.current = '';
    setNotice('');
    setSmoke({
      status: 'running',
      results: [],
      tail: [],
      exit: null,
      error: '',
      startedAt: Date.now(),
      target,
    });

    let child;
    try {
      child = spawnImpl(process.execPath, [path.join(root, 'scripts', 'smoke.mjs')], {
        cwd: root,
        env: { ...env, WIRE_URL: target },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      setSmoke((current) => ({ ...current, status: 'error', error: String(error?.message ?? error) }));
      return;
    }

    childRef.current = child;
    child.stdout?.on('data', (data) => consume(data));
    child.stderr?.on('data', (data) => consume(data));
    child.on?.('error', (error) => {
      childRef.current = null;
      setSmoke((current) => ({
        ...current,
        status: stoppedRef.current ? 'stopped' : 'error',
        error: String(error?.message ?? error),
      }));
    });
    child.on?.('close', (code) => {
      childRef.current = null;
      setSmoke((current) => ({
        ...current,
        status: stoppedRef.current ? 'stopped' : 'done',
        exit: Number.isInteger(code) ? code : null,
      }));
    });
  }

  function stopSmoke() {
    const child = childRef.current;
    if (!child) {
      setNotice('no smoke run is in progress');
      return;
    }
    stoppedRef.current = true;
    setSmoke((current) => ({ ...current, status: 'stopping' }));
    try {
      child.kill?.('SIGTERM');
    } catch (error) {
      setNotice(String(error?.message ?? error));
    }
  }

  function runProd() {
    setNotice('');
    setProd(runProdChecks(db));
  }

  useInput((input, key) => {
    if (input === 'r') {
      runSmoke();
      return;
    }
    if (input === 's' || (key.escape && childRef.current)) {
      stopSmoke();
      return;
    }
    if (input === 'p') {
      runProd();
      return;
    }
    if (input === 'c') {
      setNotice('');
      setProd(null);
      setSmoke({
        status: 'idle',
        results: [],
        tail: [],
        exit: null,
        error: '',
        startedAt: 0,
        target,
      });
    }
  });

  const counts = summarizeSmoke(smoke.results);
  const visible = smoke.results.slice(-8);
  const user = env.SMOKE_USER ? `smoke user ${env.SMOKE_USER}` : 'SMOKE_USER not set — login checks are SKIPped';

  return html`<Box flexDirection="column">
    <Box justifyContent="space-between">
      <Text bold=${true}>Checks</Text>
      <Text dimColor=${Boolean(p.dim)} wrap="truncate-end">${`target ${target}`}</Text>
    </Box>
    <Text dimColor=${Boolean(p.dim)}>${`r smoke · p prod queries · s stop · c clear · ${user}`}</Text>
    ${notice ? html`<Text color=${p.warn || undefined} wrap="truncate-end">${notice}</Text>` : null}
    ${smoke.error ? html`<Text color=${p.error || undefined} wrap="truncate-end">${smoke.error}</Text>` : null}

    <Box marginTop=${1} flexDirection="column">
      <Box justifyContent="space-between">
        <Text bold=${true}>Smoke checklist</Text>
        <Text color=${statusColor(smoke.status === 'done' && counts.FAIL > 0 ? 'error' : 'dim')}>
          ${statusWord(smoke)}
        </Text>
      </Box>
      <Text dimColor=${Boolean(p.dim)}>
        ${`PASS ${counts.PASS} · FAIL ${counts.FAIL} · SKIP ${counts.SKIP} · WARN ${counts.WARN}`}
      </Text>
      ${visible.length === 0
        ? html`<Text dimColor=${Boolean(p.dim)}>press r to run scripts/smoke.mjs (read-only)</Text>`
        : visible.map((result, index) => html`<${SmokeRow} key=${`${index}-${result.status}-${result.name}`} result=${result} />`)}
      ${smoke.tail.length && smoke.results.length === 0
        ? html`<Text dimColor=${Boolean(p.dim)} wrap="truncate-end">${smoke.tail.slice(-2).join(' · ')}</Text>`
        : null}
    </Box>

    <Box marginTop=${1} flexDirection="column">
      <Text bold=${true}>Production checks (read-only)</Text>
      ${prod
        ? (prod.error
            ? html`<Text color=${p.error || undefined}>${prod.error}</Text>`
            : prod.sections.map((section) => html`<${ProdSection} key=${section.id} section=${section} />`))
        : html`<Text dimColor=${Boolean(p.dim)}>press p for the PROD_CHECKS §1/§4 SELECTs</Text>`}
    </Box>
  </Box>`;
}
