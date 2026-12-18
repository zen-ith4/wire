// scripts/tui/components/Backdrop.mjs
//
// The opaque screen behind a global overlay (help panel, confirm dialog).
// ink has no Box-level background — `backgroundColor` on a <Box> is ignored
// and only <Text> glyphs can be coloured — so a panel drawn over screen
// content stays transparent and the content beneath bleeds through into it.
// This component fills the entire screen with background-coloured spaces;
// place it inside the overlay container *before* the panel so the fill is
// drawn first and the panel lands on top of a fully masked screen. Under
// NO_COLOR the colour is empty and the spaces still mask the content.
//
// Built with createElement on purpose: the shared `html` binding drops
// whitespace-only strings (htm keeps newline text nodes between tags), so
// a `${' '.repeat(columns)}` interpolation would be stripped before it ever
// reaches <Text>.

import React from 'react';
import { Box, Text } from 'ink';

export default function Backdrop({ columns, rows, color }) {
  return React.createElement(
    Box,
    { position: 'absolute', width: columns, height: rows, flexDirection: 'column' },
    Array.from({ length: rows }, (_, y) =>
      React.createElement(
        Text,
        { key: y, backgroundColor: color || undefined },
        ' '.repeat(columns)
      )
    )
  );
}