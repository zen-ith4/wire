// scripts/tui/components/App.mjs
//
// The shell every screen lives in: header (brand + server state pill +
// global ? help · q quit hint), tab bar, screen body, footer screen hints —
// plus the two global overlays (help and the destructive-action confirm
// dialog). One key map for everything:
//
//   1..9        jump to a tab
//   Tab / → ←   cycle tabs
//   ?           help overlay
//   q           quit (confirm when the server is running)
//   y / Enter   confirm    n / Esc   cancel
//
// Screens are injected by main.mjs so each one stays a small unit; the shell
// knows nothing about their contents.

import React, { useEffect, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import { html } from '../lib/html.mjs';
import { KeyCaptureContext } from '../lib/keyboard.mjs';
import StatusPill from './StatusPill.mjs';
import Confirm from './Confirm.mjs';
import Backdrop from './Backdrop.mjs';
import { palette } from '../lib/theme.mjs';
import {
  effectiveSize,
  tooSmall,
  minSizeMessage,
  width,
} from '../lib/measure.mjs';

export const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'logs', label: 'Logs' },
  { key: 'setup', label: 'Setup' },
  { key: 'users', label: 'Users' },
  { key: 'folders', label: 'Folders' },
  { key: 'clock', label: 'Clock' },
  { key: 'config', label: 'Config' },
  { key: 'audit', label: 'Audit' },
  { key: 'checks', label: 'Checks' },
  { key: 'tests', label: 'Tests' },
];

const STATUS_KIND = {
  running: 'ok',
  started: 'ok',
  stopped: 'dim',
  crashed: 'error',
  'setup-pending': 'warn',
  starting: 'info',
};

export default function App({
  supervisor = null,
  setupPending = false,
  screens = [],
  terminal = null,
  onQuit = null,
}) {
  const p = palette();
  const dims = useStdout()?.dimensions;
  const size = effectiveSize({
    columns: dims?.columns,
    rows: dims?.rows,
    fallback: terminal,
  });

  const [tab, setTab] = useState(0);
  const [help, setHelp] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [version, setVersion] = useState(0);
  const [capture, setCapture] = useState(false);
  const [captureTabs, setCaptureTabs] = useState(false);

  useEffect(() => {
    if (typeof supervisor?.on !== 'function') return;
    const bump = () => setVersion((v) => v + 1);
    supervisor.on('state', bump);
    supervisor.on('exit', bump);
    return () => {
      supervisor.off?.('state', bump);
      supervisor.off?.('exit', bump);
    };
  }, [supervisor]);

  void version; // re-render on supervisor state changes

  const status = setupPending ? 'setup-pending' : (supervisor?.status ?? 'stopped');
  const statusKind = STATUS_KIND[status] ?? 'dim';

  useInput((input, key) => {
    if (confirm) {
      if (input === 'y' || input === 'Y' || key.return) {
        const pending = confirm;
        setConfirm(null);
        pending.onConfirm?.();
      } else if (input === 'n' || input === 'N' || key.escape) {
        setConfirm(null);
      }
      return;
    }

    if (help) {
      setHelp(false);
      return;
    }

    // A screen owns the keyboard (search box, wizard field): do not let
    // digits or Tab change tabs underneath it.
    if (capture) return;

    if (input === 'q') {
      if (supervisor?.running) {
        setConfirm({
          title: 'Stop server and quit?',
          body: 'The Wire server is running. Quitting stops the child process.',
          onConfirm: () => onQuit?.(),
        });
      } else {
        onQuit?.();
      }
      return;
    }

    if (input === '?') {
      setHelp((h) => !h);
      return;
    }

    // A choice screen (Setup's reach mode) owns digits and Tab/arrows, but
    // q and ? above must still work so the operator is never trapped.
    if (captureTabs) return;

    // 1..9 are the first nine tabs; 0 is the tenth (Tests), so ten screens
    // stay reachable by number as well as Tab/arrows.
    if (input === '0' && screens.length >= 10) {
      setTab(9);
      return;
    }

    const digit = Number(input);
    if (Number.isInteger(digit) && digit >= 1 && digit <= screens.length) {
      setTab(digit - 1);
      return;
    }

    if (key.tab || key.rightArrow) setTab((t) => (t + 1) % screens.length);
    if (key.leftArrow) setTab((t) => (t - 1 + screens.length) % screens.length);
  });

  if (tooSmall(size)) {
    return html`<Box padding=${1}>
      <Text color=${p.warn || undefined}>${minSizeMessage(size)}</Text>
    </Box>`;
  }

  const active = screens[tab] ?? screens[0] ?? { label: '—', render: () => null };
  const hints = typeof active.hints === 'function' ? active.hints() : (active.hints ?? '');
  const captureValue = { capture, setCapture, captureTabs, setCaptureTabs };

  // Tab bar sizing. Digits 1-9 label the first nine tabs and 0 the tenth;
  // beyond ten tabs (Reports is eleventh) the prefix is dropped — those tabs
  // are reached with Tab/arrows, never by a number key. A wrapped bar is
  // unreadable (the labels stack into fragments), so when the full labels do
  // not fit, every tab gets an equal share of the bar and its label is
  // truncated with an ellipsis instead.
  const tabPrefix = (index) => (index < 9 ? String(index + 1) : index === 9 ? '0' : '');
  const barGap = Math.max(0, screens.length - 1);
  const barInner = Math.max(0, size.columns - 2); // paddingX 1 per side
  const fullBarWidth = screens.reduce(
    (sum, screen, index) => sum + width(tabPrefix(index) + screen.label),
    barGap
  );
  const truncateTabs = fullBarWidth > barInner;
  const tabWidth = Math.max(5, Math.floor((barInner - barGap) / Math.max(1, screens.length)));

  // The body Box carries flexShrink 0: the root column is a fixed height and
  // ink's Box shrinks every child by default when the content exceeds it —
  // which garbles the screen (rows overlap) instead of clipping. The body may
  // grow, never shrink.

  return html`<${KeyCaptureContext.Provider} value=${captureValue}><Box flexDirection="column" height=${size.rows} width=${size.columns}>
    <Box justifyContent="space-between" paddingX=${1}>
      <Box gap=${1}>
        <Text bold=${true} color=${p.accent || undefined}>Wire</Text>
        <Text dimColor=${Boolean(p.dim)}>/ TUI</Text>
      </Box>
      <Box gap=${1} alignItems="center">
        ${setupPending
          ? html`<${StatusPill} label="setup required" kind="warn" />`
          : html`<${StatusPill} label=${status} kind=${statusKind} />`}
        ${!setupPending
          ? html`<Text dimColor=${Boolean(p.dim)}>${supervisor?.host ?? ''}:${supervisor?.port ?? ''}</Text>`
          : null}
        <Text dimColor=${Boolean(p.dim)}>? help · q quit</Text>
      </Box>
    </Box>

    <Box borderStyle="single" borderBottom=${true} borderBottomColor=${p.border || undefined} paddingX=${1} gap=${1}>
      ${screens.map((screen, index) => {
        const prefix = tabPrefix(index);
        return html`<Box key=${screen.label} width=${truncateTabs ? tabWidth : undefined}>
          <Text
            wrap=${truncateTabs ? 'truncate' : undefined}
            bold=${index === tab}
            color=${index === tab ? (p.accent || undefined) : undefined}
            dimColor=${index !== tab && Boolean(p.dim)}
          >
            ${prefix}${screen.label}
          </Text>
        </Box>`;
      })}
    </Box>

    <Box flexGrow=${1} flexShrink=${0} flexDirection="column" padding=${1}>
      ${active.render?.() ?? html`<Text dimColor=${Boolean(p.dim)}>[${active.label}]</Text>`}
    </Box>

    <Box borderStyle="single" borderTop=${true} borderTopColor=${p.border || undefined} paddingX=${1}>
      <Text dimColor=${Boolean(p.dim)}>${hints}</Text>
    </Box>

    ${help
      ? html`<Box position="absolute" width=${size.columns} height=${size.rows} justifyContent="center" alignItems="center">
          <${Backdrop} columns=${size.columns} rows=${size.rows} color=${p.overlayBg} />
          <Box borderStyle="round" borderColor=${p.accent || undefined} flexDirection="column" paddingX=${2} paddingY=${1}>
            <Text bold=${true} color=${p.accent || undefined}>Help</Text>
            <Text dimColor=${Boolean(p.dim)}>1-9 + 0 tabs · Tab/arrows cycle · ? this panel · q quit</Text>
            <Text dimColor=${Boolean(p.dim)}>Overview: s start/stop · R restart</Text>
            <Text dimColor=${Boolean(p.dim)}>Logs: / search · f filter · p pause · j k PgUp PgDn g G · e export</Text>
            <Text dimColor=${Boolean(p.dim)}>Users: j k · c create · a set-admin · d delete · r refresh</Text>
            <Text dimColor=${Boolean(p.dim)}>Folders: a add · Clock: r reset (server stopped) · Audit: m details</Text>
            <Text dimColor=${Boolean(p.dim)}>Setup: 1/2 choose · Enter next field · y apply · Esc restart</Text>
            <Text dimColor=${Boolean(p.dim)}>Checks: r smoke · p prod SELECTs · s stop · c clear</Text>
            <Text dimColor=${Boolean(p.dim)}>Tests: a all · g groups · c crypto · d docs · s stop · r repeat</Text>
            <Text dimColor=${Boolean(p.dim)}>Config: r refresh · j/k scroll (secrets are states only)</Text>
            <Text dimColor=${Boolean(p.dim)}>Reports: j k select · d dismiss · r refresh (no digit key)</Text>
          </Box>
        </Box>`
      : null}

    ${confirm
      ? html`<Box position="absolute" width=${size.columns} height=${size.rows} justifyContent="center" alignItems="center">
          <${Backdrop} columns=${size.columns} rows=${size.rows} color=${p.overlayBg} />
          <${Confirm}
            title=${confirm.title}
            body=${confirm.body}
            onConfirm=${confirm.onConfirm}
          />
        </Box>`
      : null}
  </Box></${KeyCaptureContext.Provider}>`;
}