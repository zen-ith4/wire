// scripts/tui/screens/Reports.mjs
//
// The reports queue (roadmap R4.2, decision D4): who filed it, who it is
// about, the reason from the fixed list, and the reporter's optional free
// text — that is ALL of it. Nothing here ever sees message content: the
// service never stores any (services/report.service.js), and this screen
// renders only the four columns above plus the reporter's own text, which
// is shown exactly like the admin web view and is never put in the audit
// log (the service records dismissals with details null).
//
// j/k select (the '›' marker shows the position even without colours),
// d dismisses the selected report behind a confirmation — the delete and
// its report_dismissed audit row commit or fail together — and r refreshes.
// Reports expire REPORT_RETENTION_DAYS after filing (swept by the server);
// a report that is already gone surfaces as an error instead of a crash.

import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { html } from '../lib/html.mjs';
import { palette } from '../lib/theme.mjs';
import Confirm from '../components/Confirm.mjs';
import RowMarker from '../components/RowMarker.mjs';
import { formatClockTime } from '../lib/format.mjs';

const COLUMNS = [
  { key: 'id', label: 'id', width: 5 },
  { key: 'reporter', label: 'reporter', width: 20 },
  { key: 'reported', label: 'reported', width: 20 },
  { key: 'reason', label: 'reason', width: 14 },
  { key: 'when', label: 'filed', width: 16 },
];

function ReportRow({ report, selected }) {
  const p = palette();
  return html`<Box backgroundColor=${selected ? (p.highlightBg || undefined) : undefined}>
    <${RowMarker} selected=${selected} />
    <Box width=${5}><Text dimColor=${Boolean(p.dim)}>${`#${report.id}`}</Text></Box>
    <Box width=${20}><Text wrap="truncate-end">${report.reporter_username ?? '(deleted)'}</Text></Box>
    <Box width=${20}><Text wrap="truncate-end">${report.reported_username ?? '(deleted)'}</Text></Box>
    <Box width=${14}><Text color=${p.warn || undefined}>${report.reason}</Text></Box>
    <Box width=${16}><Text dimColor=${Boolean(p.dim)}>${formatClockTime(report.created_at)}</Text></Box>
    <Box flexGrow=${1}>
      <Text dimColor=${Boolean(p.dim)} wrap="truncate-end">${report.details ?? '-'}</Text>
    </Box>
  </Box>`;
}

export default function ReportsScreen({ ops }) {
  const p = palette();
  const [rows, setRows] = useState([]);
  const [cursor, setCursor] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(null);

  function refresh() {
    try {
      setRows(ops.listReports());
      setError('');
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  }

  useEffect(refresh, [ops]);

  useEffect(() => {
    if (cursor > rows.length - 1) setCursor(Math.max(0, rows.length - 1));
  }, [rows.length, cursor]);

  const selected = rows[cursor] ?? null;

  useInput((input, key) => {
    if (confirm) {
      if (input === 'y' || input === 'Y' || key.return) {
        const action = confirm;
        setConfirm(null);
        try {
          const result = action.run();
          setNotice(result?.message ?? 'done');
          setError('');
          refresh();
        } catch (err) {
          setError(err?.message ?? String(err));
        }
      } else if (input === 'n' || input === 'N' || key.escape) {
        setConfirm(null);
      }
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
    if (input === 'r') {
      refresh();
      return;
    }
    if (!selected) return;

    if (input === 'd') {
      const who = selected.reported_username ?? `#${selected.reported_id}`;
      setConfirm({
        title: `Dismiss report #${selected.id} against "${who}"?`,
        body: 'The report is deleted and the dismissal is recorded in the admin audit log. This cannot be undone.',
        run: () => ops.dismissReport(selected.id),
      });
    }
  });

  return html`<Box flexDirection="column">
    <Box justifyContent="space-between">
      <Text dimColor=${Boolean(p.dim)}>${`${rows.length} report(s) · j/k select · d dismiss · r refresh`}</Text>
      ${notice ? html`<Text color=${p.ok || undefined} wrap="truncate-end">${notice}</Text>` : null}
    </Box>
    ${error ? html`<Text color=${p.error || undefined} wrap="truncate-end">${error}</Text>` : null}

    <Box marginTop=${1}>
      <Box width=${2}><Text> </Text></Box>
      ${COLUMNS.map((c) => html`<Box key=${c.key} width=${c.width}>
        <Text bold=${true} dimColor=${Boolean(p.dim)}>${c.label}</Text>
      </Box>`)}
      <Box flexGrow=${1}><Text bold=${true} dimColor=${Boolean(p.dim)}>reporter text</Text></Box>
    </Box>

    ${rows.length === 0
      ? html`<Text dimColor=${Boolean(p.dim)}>no reports</Text>`
      : rows.slice(Math.max(0, cursor - 8), Math.max(0, cursor - 8) + 12).map((report, index) => {
          const rowIndex = Math.max(0, cursor - 8) + index;
          return html`<${ReportRow} key=${report.id} report=${report} selected=${rowIndex === cursor} />`;
        })}

    ${confirm
      ? html`<Box marginTop=${1}>
          <${Confirm} title=${confirm.title} body=${confirm.body} />
        </Box>`
      : null}
  </Box>`;
}