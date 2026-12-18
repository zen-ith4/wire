// scripts/tui/screens/Clock.mjs
//
// The clock model (docs/CLOCK_MODEL.md) and the one destructive clock
// action: resetting last_seen. The CLI requires the server to be stopped and
// --yes; here the screen refuses while the supervisor is running, asks for
// the target time, then a confirmation before calling
// clock.resetLastSeenInDb (audited with details.source = "tui").
//
// Resetting last_seen can move the effective clock backwards — the only
// operation in the codebase allowed to do so — so it is always two steps.
// lib/admin-ops.mjs re-anchors the TUI's own clock afterwards; the server
// only picks the new value up on its next start.

import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { html } from '../lib/html.mjs';
import { palette } from '../lib/theme.mjs';
import { useKeyCapture } from '../lib/keyboard.mjs';
import { formatDateTime, formatDelta } from '../lib/format.mjs';
import Confirm from '../components/Confirm.mjs';

function Field({ label, value, color }) {
  const p = palette();
  return html`<Box>
    <Box width=${22}><Text dimColor=${Boolean(p.dim)}>${label}</Text></Box>
    <Text color=${color || undefined}>${value}</Text>
  </Box>`;
}

function parseTarget(text) {
  const value = String(text ?? '').trim();
  if (!value) return null;
  if (value === 'now') return { ms: Date.now(), label: 'now' };
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return { ms, label: new Date(ms).toISOString() };
}

export default function ClockScreen({ ops, supervisor = null }) {
  const p = palette();
  const { setCapture } = useKeyCapture();

  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [input, setInput] = useState(null); // { value }
  const [confirm, setConfirm] = useState(null); // { toMs, label }

  const running = Boolean(supervisor?.running);

  useEffect(() => {
    setCapture(Boolean(input) || Boolean(confirm));
    return () => setCapture(false);
  }, [input, confirm, setCapture]);

  useEffect(() => {
    let timer = null;
    const read = () => {
      try {
        setStatus(ops.clockStatus());
        setError('');
      } catch (err) {
        setError(err?.message ?? String(err));
      }
    };
    read();
    timer = setInterval(read, 2000);
    return () => clearInterval(timer);
  }, [ops]);

  useInput((input_, key) => {
    if (confirm) {
      if (input_ === 'y' || input_ === 'Y' || key.return) {
        if (running) {
          setConfirm(null);
          setError('The server is running. Stop it first, then reset last_seen.');
          return;
        }
        try {
          const result = ops.resetLastSeen(confirm.toMs);
          setNotice(`${result.message} Start the server to apply it.`);
          setError('');
        } catch (err) {
          setError(err?.message ?? String(err));
        }
        setConfirm(null);
      } else if (input_ === 'n' || input_ === 'N' || key.escape) {
        setConfirm(null);
      }
      return;
    }

    if (input) {
      if (key.escape) {
        setInput(null);
        return;
      }
      if (key.return) {
        const parsed = parseTarget(input.value);
        if (!parsed) {
          setError('Cannot parse the target time (expected an ISO timestamp or "now").');
          return;
        }
        setError('');
        setInput(null);
        setConfirm({ toMs: parsed.ms, label: parsed.label });
        return;
      }
      if (key.backspace || key.delete) {
        setInput({ value: input.value.slice(0, -1) });
        return;
      }
      if (input_ && !key.ctrl && !key.meta) {
        setInput({ value: input.value + input_ });
      }
      return;
    }

    if (input_ === 'r') {
      if (running) {
        setError('The server is running. Stop it first (Overview → s), then reset last_seen.');
        return;
      }
      setInput({ value: '' });
      setNotice('');
      setError('');
    }
  });

  return html`<Box flexDirection="column">
    <Box justifyContent="space-between">
      <Text dimColor=${Boolean(p.dim)}>clock model · r reset last_seen (server stopped)</Text>
      ${notice ? html`<Text color=${p.ok || undefined} wrap="truncate-end">${notice}</Text>` : null}
    </Box>
    ${error ? html`<Text color=${p.error || undefined} wrap="truncate-end">${error}</Text>` : null}

    <Box flexDirection="column" marginTop=${1}>
      ${status
        ? html`<${Field} label="raw" value=${formatDateTime(new Date(status.rawMs).toISOString())} />
          <${Field} label="effective" value=${formatDateTime(new Date(status.effectiveMs).toISOString())} />
          <${Field} label="last_seen" value=${formatDateTime(new Date(status.lastSeenMs).toISOString())} />
          <${Field}
            label="behind / ahead"
            value=${`${formatDelta(status.behindMs)} / ${formatDelta(status.aheadMs)}`}
            color=${status.behindMs > 300000 ? (p.warn || undefined) : undefined}
          />`
        : html`<Text dimColor=${Boolean(p.dim)}>reading clock…</Text>`}
    </Box>

    <Box marginTop=${1}>
      <Text dimColor=${Boolean(p.dim)}>
        last_seen only moves backwards through this screen; the server resumes from it on the next start.
      </Text>
    </Box>
    ${running
      ? html`<Text color=${p.warn || undefined}>The server is running — stop it before resetting last_seen.</Text>`
      : null}

    ${input
      ? html`<Box marginTop=${1} flexDirection="column">
          <Text bold=${true} color=${p.accent || undefined}>Reset last_seen to</Text>
          <Box gap=${1}>
            <Text dimColor=${Boolean(p.dim)}>ISO or "now"›</Text>
            <Text>${input.value}</Text>
            <Text color=${p.accent || undefined}>█</Text>
          </Box>
          <Text dimColor=${Boolean(p.dim)}>Enter continue · Esc cancel</Text>
        </Box>`
      : null}

    ${confirm
      ? html`<Box marginTop=${1}>
          <${Confirm}
            title="Reset last_seen?"
            body=${`Move last_seen to ${confirm.label}. This can move the effective clock backwards.`}
          />
        </Box>`
      : null}
  </Box>`;
}