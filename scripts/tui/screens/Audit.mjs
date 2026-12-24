// scripts/tui/screens/Audit.mjs
//
// The admin_audit_log, newest first: id, when, action, target and the
// originating surface (cli/tui/web) parsed from details.source. Read-only;
// j/k scroll, Enter/m toggles the details panel for the selected row, r
// refreshes.

import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { html } from '../lib/html.mjs';
import { palette, statusColor } from '../lib/theme.mjs';
import { formatClockTime } from '../lib/format.mjs';
import RowMarker from '../components/RowMarker.mjs';

const ACTION_KIND = {
  delete_user: 'error',
  transfer_admin: 'warn',
  create_user: 'ok',
  create_folder: 'ok',
  clock_reset_last_seen: 'warn',
};

export function auditSource(details) {
  const source = details?.source;
  if (source === 'tui') return 'tui';
  if (source === 'cli') return 'cli';
  if (source === 'web') return 'web';
  return details?.adminId ? 'web' : 'unknown';
}

function AuditRow({ row, selected }) {
  const p = palette();
  const color = statusColor(ACTION_KIND[row.action] ?? 'dim');
  return html`<Box backgroundColor=${selected ? (p.highlightBg || undefined) : undefined}>
    <${RowMarker} selected=${selected} />
    <Box width=${6}><Text dimColor=${Boolean(p.dim)}>${`#${row.id}`}</Text></Box>
    <Box width=${10}><Text dimColor=${Boolean(p.dim)}>${formatClockTime(row.created_at)}</Text></Box>
    <Box width=${22}><Text color=${color || undefined}>${row.action}</Text></Box>
    <Box width=${18}><Text dimColor=${Boolean(p.dim)}>${`${row.target_type ?? '-'}:${row.target_id ?? '-'}`}</Text></Box>
    <Box width=${8}><Text dimColor=${Boolean(p.dim)}>${auditSource(row.details)}</Text></Box>
    <Box flexGrow=${1}><Text dimColor=${Boolean(p.dim)} wrap="truncate-end">${row.admin_username ?? 'server'}</Text></Box>
  </Box>`;
}

export default function AuditScreen({ ops }) {
  const p = palette();
  const [rows, setRows] = useState([]);
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState('');
  const [showDetails, setShowDetails] = useState(false);

  function refresh() {
    try {
      setRows(ops.listAudit({ limit: 100 }));
      setError('');
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  }

  useEffect(refresh, [ops]);

  useEffect(() => {
    if (cursor > rows.length - 1) setCursor(Math.max(0, rows.length - 1));
  }, [rows.length, cursor]);

  useInput((input, key) => {
    if (input === 'r') {
      refresh();
      return;
    }
    if (input === 'j' || key.downArrow) {
      setCursor((c) => Math.min(c + 1, Math.max(0, rows.length - 1)));
      return;
    }
    if (input === 'k' || key.upArrow) {
      setCursor((c) => Math.max(c - 1, 0));
      return;
    }
    if (input === 'm' || key.return) {
      setShowDetails((s) => !s);
    }
  });

  const selected = rows[cursor] ?? null;

  return html`<Box flexDirection="column">
    <Text dimColor=${Boolean(p.dim)}>${`${rows.length} entries · j/k select · m details · r refresh`}</Text>
    ${error ? html`<Text color=${p.error || undefined} wrap="truncate-end">${error}</Text>` : null}

    <Box marginTop=${1}>
      <Box width=${2}><Text> </Text></Box>
      <Box width=${6}><Text bold=${true} dimColor=${Boolean(p.dim)}>id</Text></Box>
      <Box width=${10}><Text bold=${true} dimColor=${Boolean(p.dim)}>time</Text></Box>
      <Box width=${22}><Text bold=${true} dimColor=${Boolean(p.dim)}>action</Text></Box>
      <Box width=${18}><Text bold=${true} dimColor=${Boolean(p.dim)}>target</Text></Box>
      <Box width=${8}><Text bold=${true} dimColor=${Boolean(p.dim)}>source</Text></Box>
      <Box flexGrow=${1}><Text bold=${true} dimColor=${Boolean(p.dim)}>by</Text></Box>
    </Box>

    ${rows.length === 0
      ? html`<Text dimColor=${Boolean(p.dim)}>no audit entries yet</Text>`
      : rows.slice(Math.max(0, cursor - 8), Math.max(0, cursor - 8) + 12).map((row, index) => {
          const rowIndex = Math.max(0, cursor - 8) + index;
          return html`<${AuditRow} key=${row.id} row=${row} selected=${rowIndex === cursor} />`;
        })}

    ${showDetails && selected
      ? html`<Box marginTop=${1} flexDirection="column" borderStyle="round" borderColor=${p.border || undefined} paddingX=${1}>
          <Text bold=${true}>${`#${selected.id} ${selected.action}`}</Text>
          <Text dimColor=${Boolean(p.dim)} wrap="truncate-end">${selected.created_at}</Text>
          <Text wrap="truncate-end">${JSON.stringify(selected.details)}</Text>
        </Box>`
      : null}
  </Box>`;
}