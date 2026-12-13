// scripts/tui/screens/Overview.mjs
//
// Read-only summary of the running system: server state, uptime, address,
// mode, database (path/size/users/folders), the clock model and the last
// error lines from the captured log. Nothing here mutates state; every raw
// value comes from `collectOverview` (lib/overview.mjs).
//
// The screen is height-aware: the body area is rows-10 (header, tab bar,
// footer, borders) and the layout is compact so a 24-row terminal still
// shows every section instead of overlapping rows.

import { useEffect, useState } from 'react';
import { Box, Text, useStdout } from 'ink';
import { html } from '../lib/html.mjs';
import { palette, statusColor } from '../lib/theme.mjs';
import { formatBytes, formatUptime, formatDateTime, formatDelta } from '../lib/format.mjs';

const CHROME_ROWS = 10; // header + tab bar + footer + borders
const FIXED_ROWS = 11; // status line + four titles + seven data rows

function dot(kind) {
  const p = palette();
  return statusColor(kind) || p.dim || undefined;
}

function Line({ children }) {
  return html`<Box>${children}</Box>`;
}

function Field({ label, value, color, width = 20 }) {
  const p = palette();
  return html`<Box>
    <Box width=${width}><Text dimColor=${Boolean(p.dim)}>${label}</Text></Box>
    <Text color=${color || undefined}>${value}</Text>
  </Box>`;
}

function Title({ children }) {
  const p = palette();
  return html`<Text bold=${true} color=${p.accent || undefined}>${children}</Text>`;
}

export function OverviewView({ snapshot, height = 14 }) {
  const p = palette();
  const s = snapshot;
  const clock = s.clock;
  const exit = s.exitInfo;
  const errorBudget = Math.max(0, Math.min(5, height - FIXED_ROWS));

  return html`<Box flexDirection="column">
    <${Line}>
      <Text color=${dot(s.running ? 'ok' : (s.status === 'crashed' ? 'error' : 'dim'))}>● </Text>
      <Text bold=${true}>${s.status}</Text>
      <Text dimColor=${Boolean(p.dim)}>${` · uptime ${formatUptime(s.uptimeMs)}`}</Text>
      ${exit
        ? html`<Text color=${p.error || undefined}>${` · exit ${exit.code ?? '?'}${exit.signal ? ` (${exit.signal})` : ''}`}</Text>`
        : null}
    </${Line}>

    <${Title}>Server</${Title}>
    <${Field} label="address" value=${`${s.host ?? '?'}:${s.port ?? '?'}`} />
    <${Field} label="mode · process" value=${`${s.mode} · ${s.running ? 'supervised child, running' : 'not running'}`} />

    <${Title}>Database</${Title}>
    <${Field} label="file" value=${s.dbPath ?? '(unknown)'} />
    <${Field}
      label="size/users/folders"
      value=${`${s.dbSizeBytes == null ? '?' : formatBytes(s.dbSizeBytes)} · ${s.userCount ?? '?'} · ${s.folderCount ?? '?'}`}
    />

    <${Title}>Clock</${Title}>
    ${clock
      ? html`<${Field}
          label="raw · effective"
          value=${`${formatDateTime(new Date(clock.rawMs).toISOString())} · ${formatDateTime(new Date(clock.effectiveMs).toISOString())}`}
        />
        <${Field}
          label="last seen · drift"
          value=${`${formatDateTime(new Date(clock.lastSeenMs).toISOString())} · behind ${formatDelta(clock.behindMs)} / ahead ${formatDelta(clock.aheadMs)}`}
          color=${clock.behindMs > 300000 ? (p.warn || undefined) : undefined}
        />`
      : html`<${Field} label="status" value="unavailable" />`}

    <${Title}>Recent errors</${Title}>
    ${s.lastErrors.length === 0 || errorBudget === 0
      ? html`<Text dimColor=${Boolean(p.dim)}>${s.lastErrors.length === 0 ? 'none since the TUI started' : `${s.lastErrors.length} hidden — widen the terminal`}</Text>`
      : s.lastErrors.slice(-errorBudget).map((entry) => html`<Text key=${entry.seq} wrap="truncate-end">
          <Text dimColor=${Boolean(p.dim)}>${`#${entry.seq} `}</Text>
          <Text color=${entry.parsed ? statusColor(`${Math.floor(entry.parsed.status / 100)}xx`) : (p.error || undefined)}>
            ${entry.raw}
          </Text>
        </Text>`)}
  </Box>`;
}

export default function OverviewScreen({ provider }) {
  const dims = useStdout()?.dimensions;
  const rows = Number(dims?.rows) > 0 ? Number(dims.rows) : 24;
  const height = Math.max(8, rows - CHROME_ROWS);

  const [snapshot, setSnapshot] = useState(() => (provider ? provider() : null));

  useEffect(() => {
    if (!provider) return undefined;
    const timer = setInterval(() => setSnapshot(provider()), 1000);
    return () => clearInterval(timer);
  }, [provider]);

  if (!snapshot) return html`<Text dimColor>Overview unavailable.</Text>`;
  return html`<${OverviewView} snapshot=${snapshot} height=${height} />`;
}