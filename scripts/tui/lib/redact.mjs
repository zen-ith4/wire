// scripts/tui/lib/redact.mjs
//
// The server child prints whatever it prints: request logs, stack traces,
// occasional operator-visible debug. Anything that could carry a credential
// (Bearer tokens, JWTs, password/secret assignments, SMTP passwords) is
// masked HERE, at capture time — before it enters the in-memory ring buffer
// and before it reaches the rotating log file — so nothing sensitive is ever
// stored or rendered, not merely hidden on display.
//
// Pure function over a single line; unit-tested in tests/tui/redact.test.mjs.

const REDACTIONS = [
  // "Bearer eyJ..." and any other literal Bearer token
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/g, 'Bearer ***'],
  // A raw JWT (header.payload.signature) even without the Bearer prefix
  [/\b[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/g, '***JWT***'],
  // Assignment/list forms: password=..., PASSWORD: ..., "password": "..."
  [/((?:password|passwd|pass)["']?\s*(?:=|:)\s*)(("[^"]*"|'[^']*'|[^\s"',&]+))/gi,
    (match, prefix, value) => {
      const quote = value[0];
      return quote === '"' || quote === "'" ? `${prefix}${quote}***${quote}` : `${prefix}***`;
    }],
  [/((?:smtp[_ ]?password|jwt[_ ]?secret|kdf[_ ]?fake[_ ]?salt[_ ]?secret|email[_ ]?verification[_ ]?secret)[\s"']*[:=][\s"']*)[^\s"']+/gi, '$1***'],
  [/(authorization[\s"']*[:=][\s"']*)[^\s"']+/gi, '$1***'],
  // Derived-key material that must never appear in logs or audit details
  [/((?:auth[_ ]?key|kdf[_ ]?salt)[\s"']*[:=][\s"']*)[^\s"']+/gi, '$1***'],
];

export function redactLine(line) {
  if (line === null || line === undefined) return '';
  if (typeof line !== 'string') line = String(line);
  let out = line;
  for (const [pattern, replacement] of REDACTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export const REDACTED = '***';