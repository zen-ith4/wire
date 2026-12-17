// scripts/tui/components/StatusPill.mjs
//
// The server/process state indicator in the header: a coloured dot plus the
// state word, on ONE line. It used to be a bordered box, which cost three
// rows of the body's height budget — on a 24-row terminal that pushed the
// screen content into the shell's fixed-height column and the shrink cascade
// garbled it. Colour comes from statusColor() so a crashed child reads red
// everywhere it appears.

import { html } from '../lib/html.mjs';
import { statusColor } from '../lib/theme.mjs';

export default function StatusPill({ label, kind = 'dim' }) {
  const color = statusColor(kind);
  return html`<Text color=${color || undefined} bold=${Boolean(color)}>
    ${`● ${label}`}
  </Text>`;
}