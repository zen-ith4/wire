// scripts/tui/components/RowMarker.mjs
//
// The cursor marker every j/k list row carries: the selected row shows a
// '›' glyph (accent-coloured and bold when the palette has colours), every
// other row shows a blank cell of the same width. The glyph is the position
// signal even on terminals that ignore (or have NO_COLOR set for) background
// colours — the highlight background alone is not enough to read "where am
// I" there.

import { html } from '../lib/html.mjs';
import { palette } from '../lib/theme.mjs';

export default function RowMarker({ selected }) {
  const p = palette();
  return html`<Box width=${2}>
    <Text
      bold=${Boolean(selected)}
      color=${selected ? (p.accent || undefined) : undefined}
    >
      ${selected ? '› ' : '  '}
    </Text>
  </Box>`;
}