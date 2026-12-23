// scripts/tui/lib/theme.mjs
//
// One colour palette for the whole TUI. Truecolor (24-bit) hex values are
// used when the terminal advertises COLORTERM=truecolor/24bit; otherwise the
// palette falls back to ink's bright 16-colour names so nothing renders
// uncoloured or garbled. NO_COLOR disables all colour (values become empty
// strings, which ink ignores).
//
// Persian/RTL text is handled by the measure helpers in lib/measure.mjs, not
// by the palette.

function supportsTruecolor() {
  const term = (process.env.COLORTERM || '').toLowerCase();
  return term === 'truecolor' || term === '24bit';
}

const TRUECOLOR = {
  accent: '#7C7CF0',
  accentDim: '#55558A',
  ok: '#4EC98A',
  warn: '#E0B341',
  error: '#E05C5C',
  info: '#6FA8DC',
  text: '#C9C9D4',
  dim: '#6B6B75',
  border: '#3A3A46',
  highlightBg: '#2A2A36',
  // Screen-wide backdrop drawn behind the overlays (help, confirm) by
  // components/Backdrop.mjs — without it the screen content shows through
  // the transparent overlay panels and both are unreadable.
  overlayBg: '#12121A',
};

const FALLBACK = {
  accent: 'blueBright',
  accentDim: 'blue',
  ok: 'greenBright',
  warn: 'yellowBright',
  error: 'redBright',
  info: 'cyan',
  text: 'white',
  dim: 'gray',
  border: 'white',
  // Base names only: ink derives bg* from these for backgroundColor, so
  // 'bgBlue' would double-prefix to 'bgBgBlue'.
  highlightBg: 'blue',
  overlayBg: 'black',
};

export function palette() {
  if (process.env.NO_COLOR) {
    // Empty strings: ink treats them as "no colour" and renders plain text.
    return {
      accent: '', accentDim: '', ok: '', warn: '', error: '', info: '',
      text: '', dim: '', border: '', highlightBg: '', overlayBg: '',
    };
  }
  return supportsTruecolor() ? { ...TRUECOLOR } : { ...FALLBACK };
}

// Colour for a HTTP status class (2xx/3xx/4xx/5xx) or a server state.
export function statusColor(kind) {
  const p = palette();
  switch (kind) {
    case 'ok': case '2xx': case 'running': return p.ok;
    case 'warn': case '3xx': return p.warn;
    case 'error': case '4xx': case '5xx': case 'crashed': return p.error;
    default: return p.dim;
  }
}