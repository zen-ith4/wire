// tests/tui/presentation.test.mjs
//
// The presentation rules the docs rely on: NO_COLOR disables the palette,
// truecolor terminals get hex colours while others get ink's 16-colour names,
// and widths are measured in terminal cells (string-width) so Persian/RTL and
// emoji content cannot break the frame.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { palette, statusColor } from '../../scripts/tui/lib/theme.mjs';
import {
  width,
  effectiveSize,
  tooSmall,
  minSizeMessage,
  padCenter,
  MIN_COLUMNS,
  MIN_ROWS,
  DEFAULT_TERMINAL,
} from '../../scripts/tui/lib/measure.mjs';

function withEnv(changes, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(changes)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('NO_COLOR disables every palette entry', () => {
  withEnv({ NO_COLOR: '1', COLORTERM: 'truecolor' }, () => {
    const p = palette();
    for (const value of Object.values(p)) assert.equal(value, '');
    assert.equal(statusColor('ok'), '');
    assert.equal(statusColor('error'), '');
  });
});

test('truecolor advertises hex and other terminals use bright-16 names', () => {
  withEnv({ NO_COLOR: undefined, COLORTERM: 'truecolor' }, () => {
    assert.match(palette().accent, /^#[0-9A-F]{6}$/i);
  });
  withEnv({ NO_COLOR: undefined, COLORTERM: '24bit' }, () => {
    assert.match(palette().accent, /^#[0-9A-F]{6}$/i);
  });
  withEnv({ NO_COLOR: undefined, COLORTERM: '' }, () => {
    // chalk 5 names: blueBright/greenBright, not brightBlue/brightGreen.
    assert.equal(palette().accent, 'blueBright');
    assert.equal(palette().ok, 'greenBright');
  });
});

test('width measures RTL and wide glyphs in cells, not code units', () => {
  assert.equal(width('ab'), 2);
  assert.equal(width('سلام'), 4, 'Persian letters are one cell each here');
  assert.equal(width('😀'), 2, 'emoji is two cells');
  assert.equal(width(''), 0);
});

test('effectiveSize falls back per dimension and tooSmall uses the documented minimum', () => {
  assert.deepEqual(effectiveSize({ columns: 100, rows: 40 }), { columns: 100, rows: 40 });
  assert.deepEqual(effectiveSize({ columns: 0, rows: 0 }), DEFAULT_TERMINAL);
  assert.deepEqual(effectiveSize({ columns: 50, rows: 30 }), { columns: 50, rows: 30 });
  assert.equal(tooSmall({ columns: MIN_COLUMNS - 1, rows: MIN_ROWS }), true);
  assert.equal(tooSmall({ columns: MIN_COLUMNS, rows: MIN_ROWS }), false);
  assert.match(minSizeMessage({ columns: 10, rows: 5 }), /Terminal too small/);
});

test('padCenter centres by display width and clamps to the container', () => {
  assert.equal(padCenter('ab', 6), '  ab  ');
  assert.equal(padCenter('abcdef', 4), 'abcd');
  const rtl = padCenter('سلام', 8);
  assert.equal(width(rtl), 8);
});
