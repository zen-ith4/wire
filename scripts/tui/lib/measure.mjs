// scripts/tui/lib/measure.mjs
//
// Terminal measurement helpers. Plain string.length mis-measures CJK, emoji
// and RTL text; string-width gives the correct cell width. Every layout
// decision that depends on text width (column alignment, wrapping, centring)
// goes through here so Persian/RTL content cannot break the frames.

import stringWidth from 'string-width';

export function width(text) {
  return stringWidth(String(text ?? ''));
}

export const MIN_COLUMNS = 70;
export const MIN_ROWS = 20;

// Effective terminal size: the real one when ink reports it, an explicit
// override for tests, else a sane desktop default.
export const DEFAULT_TERMINAL = { columns: 80, rows: 24 };

export function effectiveSize({ columns, rows, fallback = DEFAULT_TERMINAL } = {}) {
  const fb = fallback ?? DEFAULT_TERMINAL;
  const size = {
    columns: Number(columns) > 0 ? Number(columns) : fb.columns,
    rows: Number(rows) > 0 ? Number(rows) : fb.rows,
  };
  return size;
}

export function tooSmall(size) {
  return size.columns < MIN_COLUMNS || size.rows < MIN_ROWS;
}

export function minSizeMessage(size) {
  return `Terminal too small for the TUI (${MIN_COLUMNS}x${MIN_ROWS} minimum, got ${size.columns}x${size.rows}). Widen the window or use 'q' to quit.`;
}

// Centre a line of `width` chars inside a container `width` cells wide,
// clamped so nothing overflows on tiny terminals.
export function padCenter(line, containerWidth) {
  const w = width(line);
  if (w >= containerWidth) return line.slice(0, Math.max(0, containerWidth));
  const left = Math.max(0, Math.floor((containerWidth - w) / 2));
  return ' '.repeat(left) + line + ' '.repeat(containerWidth - w - left);
}