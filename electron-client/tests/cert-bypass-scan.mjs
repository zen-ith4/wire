// Static scanner for certificate-trust bypasses in electron-client (roadmap 10.2).
//
// Shared by tests/no-certificate-bypass.test.mjs (permanent regression guard)
// and by the implementation's red/green proof during review.
//
// The client is only allowed ONE mechanism for self-signed servers:
// per-server-session SPKI pinning installed through
// server-session.js -> ses.setCertificateVerifyProc(...). Anything that
// weakens Chromium's default verification (event handlers, command-line
// switches, Node TLS bypasses, allowing all certificates) must fail the build.
//
// The scan is deliberately RAW-TEXT: comments count too, so even dead or
// explanatory code cannot mention a bypass switch. Code must simply not name
// these mechanisms anywhere in the Electron package.
//
// This file is a helper, not a test: only tests/*.test.mjs files are run by
// `npm test`.
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set([
  'node_modules',
  'spike', // earlier experiment directory; explicitly out of scope
  'tests', // contains this scanner and its deliberate-violation fixtures
  'public', // generated copy of the web client (see scripts/copy-public.js)
  'dist',
  'build',
  'coverage',
  '.git',
]);

const SCAN_EXTENSIONS = ['.js', '.cjs', '.mjs', '.html', '.htm'];

// Patterns are matched against the raw file text.
const CODE_PATTERNS = [
  {
    id: 'certificate-error-handler',
    // Electron's app 'certificate-error' event (and any spelling of it).
    re: /certificate-error/,
    message:
      'the certificate-error handler/event must never be used; trust is ' +
      'decided only by the per-session certificate verify proc',
  },
  {
    id: 'ignore-certificate-errors',
    re: /ignore-certificate-errors/i,
    message: '--ignore-certificate-errors (or the equivalent switch/flag) is forbidden',
  },
  {
    id: 'allow-all-certs',
    re: /allowInsecure\w*|insecureLocalhost|allowAllCerts|allow-all-certs|allow_any_cert|allowRunningInsecureContent|disableCertificateVerification|bypassCertificate\w*/i,
    message: 'allow-all/insecure certificate options are forbidden',
  },
  {
    id: 'node-tls-bypass',
    re: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED|checkServerIdentity\s*:\s*(?:\([^)]*\)\s*=>\s*(?:null|undefined|true)|function\s*\([^)]*\)\s*\{\s*return\s+(?:null|undefined|true))/,
    message: 'Node TLS verification bypasses are forbidden',
  },
];

const VERIFY_PROC_CALL_RE =
  /([A-Za-z_$][\w$]*(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*)*)\s*\.\s*setCertificateVerifyProc\s*\(/g;

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

/**
 * Scan one source string.
 * @returns {Array<{id: string, line: number, message: string}>}
 */
export function scanText(rawText) {
  const text = String(rawText);
  const violations = [];

  for (const pattern of CODE_PATTERNS) {
    const flags = pattern.re.flags.includes('g') ? pattern.re.flags : pattern.re.flags + 'g';
    const re = new RegExp(pattern.re.source, flags);
    let m;
    while ((m = re.exec(text)) !== null) {
      violations.push({
        id: pattern.id,
        line: lineNumberAt(text, m.index),
        message: pattern.message,
      });
    }
  }

  VERIFY_PROC_CALL_RE.lastIndex = 0;
  let m;
  while ((m = VERIFY_PROC_CALL_RE.exec(text)) !== null) {
    const receiver = m[1].replace(/\s+/g, '');
    if (/defaultSession/i.test(receiver) || receiver === 'session') {
      violations.push({
        id: 'verify-proc-on-default-session',
        line: lineNumberAt(text, m.index),
        message:
          'setCertificateVerifyProc must only be installed on a per-server ' +
          'session, never on the default session (receiver: ' + receiver + ')',
      });
    }
  }

  return violations.sort((a, b) => a.line - b.line);
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(abs, out);
    } else if (SCAN_EXTENSIONS.includes(path.extname(entry.name))) {
      out.push(abs);
    }
  }
}

/**
 * Scan every Electron source file in the repository's electron-client package.
 * @returns {Array<{file: string, id: string, line: number, message: string}>}
 */
export function scanRepo({ root }) {
  const files = [];
  walk(root, files);
  files.sort();
  const violations = [];
  for (const abs of files) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    const text = fs.readFileSync(abs, 'utf8');
    for (const v of scanText(text)) {
      violations.push({ file: rel, ...v });
    }
  }
  return violations;
}
