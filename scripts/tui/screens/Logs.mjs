// scripts/tui/screens/Logs.mjs
//
// The captured server output: parsed request lines in columns coloured by
// status class, raw lines kept verbatim (wizard output, stack traces), a
// tail-following viewport with j/k/PgUp/PgDn/g/G, filter cycling (f), search
// (/), pause (p) and export (e).
//
// Every line shown here was redacted when it was captured (lib/logstream.mjs
// → lib/redact.mjs), so the screen cannot leak a credential even by
// accident.
//
// While the search box is open the screen captures keys (lib/keyboard.mjs)
// so digits/letters do not trigger the shell's tab shortcuts.

import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import path from 'node:path';
import { html } from '../lib/html.mjs';
import { palette, statusColor } from '../lib/theme.mjs';
import { statusClass } from '../lib/log-parse.mjs';
import { formatClockTime } from '../lib/format.mjs';
import { useKeyCapture } from '../lib/keyboard.mjs';

export const FILTERS = ['all', 'requests', 'errors'];

const ROW_OVERHEAD = 11; // header + tab bar + footer + borders + status line

const ERROR_TEXT = /\b(error|exception|unhandled|ECONNREFUSED|EADDRINUSE|EACCES|fatal)\b/i;

export function matchesFilter(entry, filter, query) {
  if (filter === 'requests' && !entry.parsed) return false;
  if (filter === 'errors') {
    const isError = entry.parsed ? entry.parsed.status >= 400 : ERROR_TEXT.test(entry.raw);
    if (!isError) return false;
  }
  if (query) {
    const needle = query.toLowerCase();
    if (!entry.raw.toLowerCase().includes(needle)) return false;
  }
  return true;
}

function exportStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function LogRow({ entry }) {
  const p = palette();
  const e = entry.parsed;
  if (!e) {
    return html`<Text dimColor=${Boolean(p.dim)} wrap="truncate-end">
      ${`${formatClockTime(entry.at)}  `}${entry.raw}
    </Text>`;
  }
  return html`<Box>
    <Text dimColor=${Boolean(p.dim)}>${`${formatClockTime(e.ts)}  `}</Text>
    <Box width=${6}><Text dimColor=${Boolean(p.dim)}>${e.method}</Text></Box>
    <Box width=${9}><Text dimColor=${Boolean(p.dim)}>${e.user}</Text></Box>
    <Box flexGrow=${1}><Text wrap="truncate-end">${e.path}</Text></Box>
    <Box width=${5} justifyContent="flex-end">
      <Text color=${statusColor(statusClass(e.status))}>${String(e.status)}</Text>
    </Box>
    <Box width=${7} justifyContent="flex-end">
      <Text dimColor=${Boolean(p.dim)}>${`${e.ms}ms`}</Text>
    </Box>
  </Box>`;
}

export default function LogsScreen({ logStream, exportDir }) {
  const p = palette();
  const dims = useStdout()?.dimensions;
  const rows = Number(dims?.rows) > 0 ? Number(dims.rows) : 24;
  const visible = Math.max(5, rows - ROW_OVERHEAD);

  const { setCapture } = useKeyCapture();

  const [tick, setTick] = useState(0);
  const [paused, setPaused] = useState(false);
  const [filterIndex, setFilterIndex] = useState(0);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [buffer, setBuffer] = useState('');
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState('');
  const [frozen, setFrozen] = useState(null);

  useEffect(() => {
    if (!logStream?.on) return undefined;
    const bump = () => setTick((t) => t + 1);
    logStream.on('line', bump);
    return () => logStream.off?.('line', bump);
  }, [logStream]);

  // Keep the capture flag in sync with the search box, and never leave the
  // shell deaf if the screen unmounts mid-search.
  useEffect(() => {
    setCapture(searching);
    return () => setCapture(false);
  }, [searching, setCapture]);

  const filter = FILTERS[filterIndex];
  const source = paused && frozen ? frozen : (logStream?.all?.() ?? []);
  const matched = useMemo(
    () => source.filter((entry) => matchesFilter(entry, filter, query)),
    // `tick` is a dependency on purpose: the ring buffer mutates in place,
    // so its array identity never changes — the tick is what says "read it
    // again".
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [source, filter, query, paused, frozen, logStream, tick],
  );

  const maxOffset = Math.max(0, matched.length - visible);
  const clamped = Math.min(offset, maxOffset);
  const end = matched.length - clamped;
  const start = Math.max(0, end - visible);
  const window = matched.slice(start, end);

  function togglePause() {
    const next = !paused;
    setPaused(next);
    // Slice: logStream.all() is the live ring, mutated in place.
    setFrozen(next ? [...(logStream?.all?.() ?? [])] : null);
    setOffset(0);
  }

  function exportView() {
    if (!logStream?.export || !exportDir) {
      setNotice('export unavailable');
      return;
    }
    try {
      const target = path.join(exportDir, `logs-${exportStamp()}.log`);
      logStream.export(matched, target);
      setNotice(`exported ${matched.length} lines → ${target}`);
    } catch (error) {
      setNotice(`export failed: ${error?.message ?? error}`);
    }
  }

  useInput((input, key) => {
    if (searching) {
      if (key.return) {
        setQuery(buffer.trim());
        setSearching(false);
        setOffset(0);
      } else if (key.escape) {
        setBuffer('');
        setQuery('');
        setSearching(false);
        setOffset(0);
      } else if (key.backspace || key.delete) {
        setBuffer((b) => b.slice(0, -1));
      } else if (input && !key.ctrl && !key.meta) {
        setBuffer((b) => b + input);
      } else if (key.upArrow) {
        setOffset((o) => Math.min(o + 1, maxOffset));
      } else if (key.downArrow) {
        setOffset((o) => Math.max(o - 1, 0));
      }
      return;
    }

    if (input === '/') {
      setBuffer(query);
      setSearching(true);
      setNotice('');
      return;
    }
    if (input === 'p') {
      togglePause();
      return;
    }
    if (input === 'f') {
      setFilterIndex((i) => (i + 1) % FILTERS.length);
      setOffset(0);
      return;
    }
    if (input === 'e') {
      exportView();
      return;
    }
    if (input === 'g') {
      setOffset(maxOffset);
      return;
    }
    if (input === 'G') {
      setOffset(0);
      return;
    }
    if (input === 'j' || key.downArrow) {
      setOffset((o) => Math.max(o - 1, 0));
      return;
    }
    if (input === 'k' || key.upArrow) {
      setOffset((o) => Math.min(o + 1, maxOffset));
      return;
    }
    if (key.pageDown) {
      setOffset((o) => Math.max(o - visible, 0));
      return;
    }
    if (key.pageUp) {
      setOffset((o) => Math.min(o + visible, maxOffset));
    }
  });

  const statusBits = [
    `filter: ${filter}`,
    `${matched.length}${paused ? ' (paused)' : ''}`,
    query ? `/${query}` : null,
    offset > 0 ? `↑${offset}` : null,
    notice || null,
  ].filter(Boolean);

  return html`<Box flexDirection="column">
    <Box justifyContent="space-between">
      <Text dimColor=${Boolean(p.dim)} wrap="truncate-end">${statusBits.join(' · ')}</Text>
      ${paused
        ? html`<Text color=${p.warn || undefined}>PAUSED — p resumes</Text>`
        : null}
    </Box>

    ${searching
      ? html`<Box gap=${1}>
          <Text color=${p.accent || undefined}>search</Text>
          <Text>${buffer}</Text>
          <Text dimColor=${Boolean(p.dim)}>Enter apply · Esc clear</Text>
        </Box>`
      : null}

    <Box flexDirection="column" marginTop=${1}>
      ${window.length === 0
        ? html`<Text dimColor=${Boolean(p.dim)}>no lines${query ? ` matching "${query}"` : ''} yet</Text>`
        : window.map((entry) => html`<${LogRow} key=${entry.seq} entry=${entry} />`)}
    </Box>
  </Box>`;
}