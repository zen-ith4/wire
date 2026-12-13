// scripts/tui/components/StatusPill.mjs
//
// A small bordered pill showing a server/process state. Colour comes from
// statusColor() so a crashed child reads red everywhere it appears.

import { Box, Text } from 'ink';
import { html, React } from '../lib/html.mjs';
import { statusColor } from '../lib/theme.mjs';

export default function StatusPill({ label, kind = 'dim' }) {
  const color = statusColor(kind);
  return html`<Box
    borderStyle="round"
    borderColor=${color || undefined}
    paddingX=${1}
  >
    <Text color=${color || undefined} bold=${Boolean(color)}>
      ${label}
    </Text>
  </Box>`;
}