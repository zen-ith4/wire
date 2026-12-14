// Static regression guard (roadmap 10.2): no certificate-trust bypasses in the
// Electron client, and the verify proc is never installed on the default
// session.
//
// This is the tripwire for future changes: pinning must stay the ONLY
// relaxation of Chromium's certificate verification, and it must stay scoped
// to the per-server session. The scanner itself lives in cert-bypass-scan.mjs
// so the red/green proof during review uses the exact same code as this test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanText, scanRepo } from './cert-bypass-scan.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

function describeViolations(violations) {
  return violations
    .map((v) => `${v.file || '<memory>'}:${v.line} [${v.id}] ${v.message}`)
    .join('\n');
}

test('no certificate bypass: electron-client source is clean', () => {
  const violations = scanRepo({ root: CLIENT_ROOT });
  assert.equal(
    violations.length,
    0,
    'certificate-trust bypasses found:\n' + describeViolations(violations)
  );
});

test('no certificate bypass: scanner catches every forbidden mechanism (red proof)', () => {
  const fixtures = [
    {
      id: 'certificate-error-handler',
      code: "app.on('certificate-error', (event) => { event.preventDefault(); });",
    },
    {
      id: 'certificate-error-handler',
      code: 'app.on("certificate-error", handler);',
    },
    {
      id: 'ignore-certificate-errors',
      code: "app.commandLine.appendSwitch('ignore-certificate-errors');",
    },
    {
      id: 'ignore-certificate-errors',
      code: 'switch: --ignore-certificate-errors',
    },
    {
      id: 'allow-all-certs',
      code: 'const opts = { allowInsecureLocalhost: true };',
    },
    {
      id: 'allow-all-certs',
      code: 'webPreferences: { allowRunningInsecureContent: true }',
    },
    {
      id: 'node-tls-bypass',
      code: 'const agent = new https.Agent({ rejectUnauthorized: false });',
    },
    {
      id: 'node-tls-bypass',
      code: "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';",
    },
    {
      id: 'verify-proc-on-default-session',
      code: 'session.defaultSession.setCertificateVerifyProc((req, cb) => cb(0));',
    },
    {
      id: 'verify-proc-on-default-session',
      code: 'session.setCertificateVerifyProc((req, cb) => cb(0));',
    },
  ];

  for (const fixture of fixtures) {
    const found = scanText(fixture.code);
    assert.ok(
      found.some((v) => v.id === fixture.id),
      'scanner must flag ' + fixture.id + ' in: ' + fixture.code +
        '\nfound: ' + JSON.stringify(found)
    );
  }
});

test('no certificate bypass: scanner allows the per-server pinning call only', () => {
  // The one allowed shape: a per-server session variable.
  const allowed = [
    'ses.setCertificateVerifyProc((request, callback) => callback(-3));',
    'serverSession?.setCertificateVerifyProc(proc);',
  ];
  for (const code of allowed) {
    assert.deepEqual(scanText(code), [], 'must allow: ' + code);
  }
});

test('no certificate bypass: scanner is not vacuous — it scans the real pinning install', () => {
  const serverSession = fs.readFileSync(
    path.join(CLIENT_ROOT, 'server-session.js'),
    'utf8'
  );
  assert.match(
    serverSession,
    /\.setCertificateVerifyProc\(/,
    'the pinning install must exist in server-session.js (otherwise this guard is vacuous)'
  );
  // And that file must be part of the scanned tree (not skipped).
  const scanned = fs.readdirSync(CLIENT_ROOT).includes('server-session.js');
  assert.equal(scanned, true);
});
