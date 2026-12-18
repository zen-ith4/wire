// scripts/tui/screens/Config.mjs
//
// Read-only .env vs effective-environment view. Non-secret values are shown;
// every credential is shown only as a state (set / missing / placeholder /
// too short / example) from lib/config.mjs — the raw secret never enters the
// component, the rendered tree or any log.
//
// r re-reads .env, j/k (and g/G) scroll the key table. Nothing on this screen
// changes configuration; edits stay a deliberate, file-based operation.

import { useEffect, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import path from 'node:path';
import { html } from '../lib/html.mjs';
import { palette } from '../lib/theme.mjs';
import { loadConfig } from '../lib/config.mjs';

const KEY_WIDTH = 29;
const FILE_WIDTH = 27;

function stateColor(state) {
  const p = palette();
  if (state === 'set') return p.ok || undefined;
  if (state === 'missing') return p.error || undefined;
  return p.warn || undefined;
}

function shown(value) {
  if (value === null || value === undefined) return '(missing)';
  if (value === '') return '(empty)';
  return String(value);
}

function ConfigRow({ entry }) {
  const p = palette();

  if (entry.secret) {
    return html`<Box>
      <Box width=${KEY_WIDTH}><Text dimColor=${Boolean(p.dim)}>${entry.key}</Text></Box>
      <Box width=${FILE_WIDTH}><Text color=${stateColor(entry.fileState)}>${entry.fileState}</Text></Box>
      <Box flexGrow=${1}><Text color=${stateColor(entry.effectiveState)}>${entry.effectiveState}</Text></Box>
    </Box>`;
  }

  const fileText = entry.inFile ? shown(entry.fileValue) : '(not in file)';
  const effectiveText = entry.hasEffective ? shown(entry.effectiveValue) : '(not set)';
  const color = entry.matches ? undefined : (p.warn || undefined);

  return html`<Box>
    <Box width=${KEY_WIDTH}><Text dimColor=${Boolean(p.dim)}>${entry.key}</Text></Box>
    <Box width=${FILE_WIDTH}><Text dimColor=${Boolean(p.dim)} wrap="truncate-end">${fileText}</Text></Box>
    <Box flexGrow=${1}><Text color=${color} wrap="truncate-end">${effectiveText}</Text></Box>
  </Box>`;
}

export default function ConfigScreen({
  filePath = path.join(process.cwd(), '.env'),
  env = process.env,
  readFile = null,
}) {
  const p = palette();
  const dims = useStdout()?.dimensions;
  const rows = Number(dims?.rows) > 0 ? Number(dims.rows) : 24;
  const visible = Math.max(4, rows - 16);

  const read = () => (readFile
    ? loadConfig({ filePath, env, readFile })
    : loadConfig({ filePath, env }));

  const [config, setConfig] = useState(read);
  const [offset, setOffset] = useState(0);

  useEffect(() => {
    setConfig(read());
    // `read` closes over props; a new filePath/env is a new view.
  }, [filePath, env]); // eslint-disable-line react-hooks/exhaustive-deps

  const entries = config.entries;
  const maxOffset = Math.max(0, entries.length - visible);
  const clamped = Math.min(offset, maxOffset);
  const window = entries.slice(clamped, clamped + visible);

  const secrets = entries.filter((entry) => entry.secret);
  const deployment = [
    `NODE_ENV=${env.NODE_ENV ?? '(unset)'}`,
    `${env.HOST || '127.0.0.1'}:${env.PORT || '3000'}`,
    `HTTPS_MODE=${env.HTTPS_MODE ?? '(unset)'}`,
    `PUBLIC_HOST=${env.PUBLIC_HOST ?? '(unset)'}`,
    `EMAIL_ENABLED=${env.EMAIL_ENABLED ?? '(unset)'}`,
    `SETUP_COMPLETED=${env.SETUP_COMPLETED ?? '(unset)'}`,
  ].join(' · ');

  useInput((input, key) => {
    if (input === 'r') {
      setConfig(read());
      setOffset(0);
      return;
    }
    if (input === 'j' || key.downArrow) {
      setOffset(Math.min(clamped + 1, maxOffset));
      return;
    }
    if (input === 'k' || key.upArrow) {
      setOffset(Math.max(clamped - 1, 0));
      return;
    }
    if (input === 'g') {
      setOffset(0);
      return;
    }
    if (input === 'G') {
      setOffset(maxOffset);
    }
  });

  return html`<Box flexDirection="column">
    <Box justifyContent="space-between">
      <Text bold=${true}>Config</Text>
      <Text dimColor=${Boolean(p.dim)} wrap="truncate-end">
        ${`${config.filePath} · ${config.exists ? 'exists' : 'missing'}`}
      </Text>
    </Box>
    <Text dimColor=${Boolean(p.dim)}>r refresh · j/k scroll · g/G top/bottom · secrets are states only</Text>
    <Text wrap="truncate-end">${deployment}</Text>

    <Box marginTop=${1} gap=${2} flexWrap="wrap">
      ${secrets.map((entry) => html`<Text key=${entry.key} color=${stateColor(entry.effectiveState)}>
        ${`${entry.key}=${entry.effectiveState}`}
      </Text>`)}
    </Box>

    <Box marginTop=${1}>
      <Box width=${KEY_WIDTH}><Text bold=${true} dimColor=${Boolean(p.dim)}>key</Text></Box>
      <Box width=${FILE_WIDTH}><Text bold=${true} dimColor=${Boolean(p.dim)}>.env file</Text></Box>
      <Box flexGrow=${1}><Text bold=${true} dimColor=${Boolean(p.dim)}>effective environment</Text></Box>
    </Box>

    ${entries.length === 0
      ? html`<Text dimColor=${Boolean(p.dim)}>no keys — .env is empty or absent</Text>`
      : window.map((entry) => html`<${ConfigRow} key=${entry.key} entry=${entry} />`)}

    <Box marginTop=${1} justifyContent="space-between">
      <Text dimColor=${Boolean(p.dim)}>
        ${`${entries.length} key(s) · ${config.differs.length} differ · showing ${window.length}`}
      </Text>
      ${config.secretWarnings.length
        ? html`<Text color=${p.warn || undefined}>${`${config.secretWarnings.length} secret warning(s)`}</Text>`
        : null}
    </Box>
  </Box>`;
}
