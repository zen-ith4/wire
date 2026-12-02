// Unit tests for the wire-bundled:// protocol handler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createProtocolHandler } = require('../protocol-handler.js');

// Create a temp public dir with test files
function makePublicDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-test-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html>hello</html>');
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("hi")');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'file.css'), 'body{}');
  return dir;
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('protocol: serves index.html for root', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler(new Request('wire-bundled://app/'));
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes('hello'));
  cleanup(dir);
});

test('protocol: serves file with correct MIME type', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler(new Request('wire-bundled://app/app.js'));
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-type').includes('javascript'));
  cleanup(dir);
});

test('protocol: blocks path traversal with ../', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler({ url: 'wire-bundled://app/../etc/passwd' });
  assert.equal(res.status, 403);
  cleanup(dir);
});

test('protocol: blocks encoded dots', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler({ url: 'wire-bundled://app/%2e%2e/etc/passwd' });
  assert.equal(res.status, 403);
  cleanup(dir);
});

test('protocol: blocks backslashes', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler(new Request('wire-bundled://app/..\\etc\\passwd'));
  assert.equal(res.status, 403);
  cleanup(dir);
});

test('protocol: blocks absolute paths', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler(new Request('wire-bundled://app//etc/passwd'));
  assert.equal(res.status, 403);
  cleanup(dir);
});

test('protocol: returns 404 for missing file', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler(new Request('wire-bundled://app/nonexistent.js'));
  assert.equal(res.status, 404);
  cleanup(dir);
});

test('protocol: blocks directory listing', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler(new Request('wire-bundled://app/sub/'));
  // Should not list directory contents
  assert.ok(res.status === 404 || res.status === 403);
  cleanup(dir);
});

test('protocol: sets CSP header', async () => {
  const dir = makePublicDir();
  const csp = "default-src 'self'; connect-src https://example.com";
  const handler = createProtocolHandler(dir, csp);
  const res = await handler(new Request('wire-bundled://app/index.html'));
  assert.equal(res.headers.get('content-security-policy'), csp);
  cleanup(dir);
});

test('protocol: blocks wrong host', async () => {
  const dir = makePublicDir();
  const handler = createProtocolHandler(dir, '');
  const res = await handler(new Request('wire-bundled://evil/index.html'));
  assert.equal(res.status, 404);
  cleanup(dir);
});
test('protocol: every response carries the CSP header (success and error)', async () => {
  const dir = makePublicDir();
  const csp = "default-src 'self'; connect-src 'self' https://wire.example.com wss://wire.example.com";
  const handler = createProtocolHandler(dir, csp);
  const urls = [
    'wire-bundled://app/index.html',
    'wire-bundled://app/missing.js',
    'wire-bundled://app/../etc/passwd',
    'wire-bundled://evil/index.html',
  ];
  for (const url of urls) {
    const res = await handler({ url });
    assert.equal(res.headers.get('content-security-policy'), csp, 'missing CSP on ' + url);
  }
  cleanup(dir);
});
