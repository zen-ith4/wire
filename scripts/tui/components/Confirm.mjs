// scripts/tui/components/Confirm.mjs
//
// The one confirmation dialog used for destructive actions (delete-user,
// clock reset, stopping a running server, quitting with a server up). Pure
// presentation — the parent owns the key routing and decides when y/Enter and
// n/Esc fire, so dialogs can never double-handle input.

import { Box, Text } from 'ink';
import { html, React } from '../lib/html.mjs';
import { palette } from '../lib/theme.mjs';

// Opacity behind this dialog is the App's <Backdrop> (palette overlayBg):
// ink cannot fill a Box with a background, so the dialog itself only draws
// its border and text.

export default function Confirm({ title, body, onConfirm, onCancel }) {
  const p = palette();
  return html`<Box
    justifyContent="center"
    alignItems="center"
    flexDirection="column"
    width="100%"
  >
    <Box
      borderStyle="round"
      borderColor=${p.error || undefined}
      flexDirection="column"
      paddingX=${3}
      paddingY=${2}
      width=${Math.min(52, 44)}
    >
      <Text bold=${true} color=${p.error || undefined}>${title}</Text>
      <Text dimColor=${Boolean(p.dim)} wrap="wrap">${body}</Text>
      <Box marginTop=${1} gap=${1}>
        <Text color=${p.error || undefined}>[y]</Text>
        <Text dimColor=${Boolean(p.dim)}>confirm</Text>
        <Text color=${p.ok || undefined}>[n]</Text>
        <Text dimColor=${Boolean(p.dim)}>cancel</Text>
      </Box>
    </Box>
  </Box>`;
}