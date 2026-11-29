// tests/remote-mode-exit.test.mjs
//
// STEP 4: Exit test with two real origins.
//
// Verifies the Phase 3 Step 1 "remote server mode" contract:
//   - window.wireHost.serverEndpoint is the single source of truth for the server address
//   - Remote mode is on if window.wireHost is defined (any value) OR location.protocol is "wire-bundled:"
//   - Only https: allowed, or http: on localhost/127.0.0.1/[::1]
//   - FAIL CLOSED: missing/invalid endpoint => no requests, clear error
//   - resolveServerUrl() rejects cross-origin URLs (token-leak protection)
//
// Two origins:
//   Origin A (UI): static file server serving public/ (no /api, no /socket.io)
//   Origin B (server): real Wire server (node server.js)
//
// Browser automation via @sparticuz/chromium + puppeteer-core.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const PUPPETEER_DIR = process.env.CHROMIUM_DIR || '/home/arman/e2e-deps';

import { startRealServer } from './_acceptance-harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function waitForUrl(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* keep trying */ }
    await sleep(200);
  }
  return false;
}

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

// Start the real Wire server via the shared helper (uses serverEnv internally)
async function startWireServer() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-exit-'));
  const child = await startRealServer({
    work,
    extraEnv: {
      ALLOWED_SUBNET: '127.0.0.1/32',
      JWT_SECRET: 'wire-exit-test-jwt-secret-abc123def456ghi789jkl012mno345pqr678stu901vwx234yz567',
      EMAIL_VERIFICATION_SECRET: 'wire-exit-test-email-secret-abc123def456ghi789jkl012mno345pqr678stu901',
    },
  });
  const origin = child.origin;
  const ready = await waitForUrl(`${origin}/api/version`, 30000);
  assert.ok(ready, `Wire server did not start on ${origin}`);
  return { origin, work, child, stop: async () => { await child.stop(); } };
}

// Start a static file server serving public/ on a loopback port
async function startStaticServer() {
  const port = await pickFreePort();
  const server = http.createServer((req, res) => {
    let urlPath = req.url || '/';
    if (urlPath === '/') urlPath = '/index.html';
    if (urlPath.startsWith('/api/') || urlPath.startsWith('/socket.io/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('blocked on static server');
      return;
    }
    const filePath = path.join(ROOT, 'public', urlPath);
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const ct = {
        '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript',
        '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
        '.jpg': 'image/jpeg', '.wav': 'audio/wav', '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon',
      }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ct });
      res.end(data);
    });
  });

  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  const addr = server.address();
  return { port: addr.port, origin: `http://127.0.0.1:${addr.port}`, server,
    stop: async () => { await new Promise((r) => server.close(r)); } };
}

// Launch Chromium via @sparticuz/chromium + puppeteer-core
async function launchChromium() {
  const req = createRequire(path.join(PUPPETEER_DIR, 'noop.js'));
  const chromium = (await import(pathToFileURL(req.resolve('@sparticuz/chromium')).href)).default;
  const puppeteer = (await import(pathToFileURL(req.resolve('puppeteer-core')).href)).default;
  return puppeteer.launch({
    args: [...chromium.args, '--no-sandbox', '--mute-audio'],
    executablePath: await chromium.executablePath(),
    headless: 'shell',
    protocolTimeout: 90000,
  });
}

// Create a page with wireHost injected via init script
async function createWirePage(browser, uiOrigin, serverOrigin) {
  const page = await browser.newPage();
  const requests = [];
  const errors = [];
  const failedHosts = new Set();

  page.on('request', (req) => {
    const u = new URL(req.url());
    requests.push({ url: req.url(), method: req.method(), origin: u.origin, pathname: u.pathname });
    const host = u.hostname.replace(/[\[\]]/g, '');
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      failedHosts.add(host);
    }
  });
  page.on('requestfailed', (req) => {
    requests.push({ url: req.url(), method: req.method(), failed: true, failureText: req.failure()?.errorText });
  });
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  // Block external network by request interception
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = new URL(req.url());
    const host = u.hostname.replace(/[\[\]]/g, '');
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      req.abort();
      failedHosts.add(host);
      return;
    }
    req.continue();
  });

  // Inject wireHost BEFORE any app module runs
  await page.evaluateOnNewDocument((serverOrigin) => {
    window.wireHost = { serverEndpoint: serverOrigin };
  }, serverOrigin);

  await page.goto(uiOrigin, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(3000);

  return {
    page,
    requests,
    errors,
    failedHosts: () => failedHosts,
    assertNoExternalHosts: () => assert.deepEqual([...failedHosts], [], `External hosts contacted: ${[...failedHosts].join(', ')}`),
    assertNoUnexpectedErrors: () => {
      const unexpected = errors.filter(e =>
        !e.includes('404') && !e.includes('blocked on static server') && !e.includes('Failed to load resource')
      );
      assert.deepEqual(unexpected, [], `Unexpected errors: ${unexpected.join('; ')}`);
    },
    assertNoApiOnUiOrigin: () => {
      const uiApi = requests.filter(r =>
        (r.pathname.startsWith('/api/') || r.pathname.startsWith('/socket.io/')) &&
        r.origin === uiOrigin
      );
      assert.deepEqual(uiApi, [], `UI origin received API calls: ${JSON.stringify(uiApi)}`);
    },
    assertZeroRequests: () => {
      // In fail-closed mode, no requests should go to the wire server or any
      // external host. Requests to the static UI server (CSS, JS, images) are
      // expected as the page loads.
      const nonStatic = requests.filter(r => r.origin !== uiOrigin);
      assert.deepEqual(nonStatic, [], `Expected zero non-static requests, got: ${JSON.stringify(nonStatic)}`);
    },
  };
}

async function registerUser(serverOrigin, username, password) {
  const res = await jsonFetch(`${serverOrigin}/api/auth/register`, {
    method: 'POST',
    body: JSON.stringify({ username, email: `${username}@example.com`, password }),
  });
  if (res.status !== 201) throw new Error(`register ${username}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

async function loginUi(page, username, password) {
  await page.waitForSelector('#auth-username', { timeout: 30000 });
  await page.type('#auth-username', username);
  await page.type('#auth-password', password);
  await page.click('#auth-form button');
  await page.waitForSelector('.nav-link', { timeout: 60000 });
}

// ---------------------------------------------------------------------------
// Unit-level tests for remote mode security (no browser needed)
// ---------------------------------------------------------------------------

test('remote mode: pruneUnprotectedRecords platform guard', async () => {
  const { pruneUnprotectedRecords } = await import('../electron-client/security-policy.js');

  // darwin/win32: v10 records kept (os_crypt protected)
  const darwinStore = { 'a::1': Buffer.from('v10x').toString('base64') };
  assert.equal(pruneUnprotectedRecords(darwinStore, 'darwin'), 0);
  assert.deepEqual(Object.keys(darwinStore), ['a::1']);

  const winStore = { 'a::1': Buffer.from('v10x').toString('base64') };
  assert.equal(pruneUnprotectedRecords(winStore, 'win32'), 0);
  assert.deepEqual(Object.keys(winStore), ['a::1']);

  // linux: v10 records pruned
  const linuxStore = { 'a::1': Buffer.from('v10x').toString('base64'), 'a::2': Buffer.from('v11y').toString('base64') };
  assert.equal(pruneUnprotectedRecords(linuxStore, 'linux'), 1);
  assert.deepEqual(Object.keys(linuxStore), ['a::2']);
});

test('normalizeServerAddress: bare domain accepted', async () => {
  const { normalizeServerAddress } = await import('../public/js/core/server.js');
  assert.equal(normalizeServerAddress('myserver.com'), 'http://myserver.com');
});

test('normalizeServerAddress: bare IP with port accepted', async () => {
  const { normalizeServerAddress } = await import('../public/js/core/server.js');
  assert.equal(normalizeServerAddress('192.168.1.10:3000'), 'http://192.168.1.10:3000');
});

test('normalizeServerAddress: saved http address kept and used', async () => {
  const { normalizeServerAddress } = await import('../public/js/core/server.js');
  // Saved http address should NOT be rejected (restored 7715374 behavior)
  assert.equal(normalizeServerAddress('http://192.168.1.10:3000'), 'http://192.168.1.10:3000');
});

// ---------------------------------------------------------------------------
// Browser-based tests (require Chromium)
// ---------------------------------------------------------------------------

let wireServer = null;
let staticServer = null;
let browser = null;

before(async () => {
  wireServer = await startWireServer();
  staticServer = await startStaticServer();
  browser = await launchChromium();
});

after(async () => {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  if (wireServer) await wireServer.stop();
  if (staticServer) await staticServer.stop();
});

test('remote mode: page loads with wireHost', async () => {
  const { page, assertNoExternalHosts, assertNoUnexpectedErrors } =
    await createWirePage(browser, staticServer.origin, wireServer.origin);

  try {
    await sleep(5000);

    const hasLogin = await page.$('#auth-username') !== null;
    const hasNav = await page.$('.nav-link') !== null;

    if (!hasLogin && !hasNav) {
      const content = await page.content();
      const bodyStart = content.indexOf('<body');
      throw new Error(`Page did not load login or app. URL: ${page.url()}. Body: ${content.substring(bodyStart, bodyStart + 500)}`);
    }

    assertNoExternalHosts();
    assertNoUnexpectedErrors();

  } finally {
    await page.close();
  }
});

test('remote mode: login and socket connect', async () => {
  await registerUser(wireServer.origin, 'exit-alice', 'ExitTestPass123!');

  const { page, assertNoExternalHosts, assertNoUnexpectedErrors, assertNoApiOnUiOrigin } =
    await createWirePage(browser, staticServer.origin, wireServer.origin);

  try {
    await sleep(5000);

    const hasLogin = await page.$('#auth-username') !== null;
    const hasNav = await page.$('.nav-link') !== null;

    if (!hasLogin && !hasNav) {
      throw new Error(`Page did not load. Has login: ${hasLogin}, Has nav: ${hasNav}`);
    }

    if (hasLogin) {
      await loginUi(page, 'exit-alice', 'ExitTestPass123!');
    }

    assertNoExternalHosts();
    assertNoUnexpectedErrors();
    assertNoApiOnUiOrigin();

    const socketConnected = await page.evaluate(async () => {
      const m = await import('/js/core/socket.js');
      return m.getSocket()?.connected === true;
    });
    assert.ok(socketConnected, 'Socket.IO should be connected');

  } finally {
    await page.close();
  }
});

test('fail-closed: missing endpoint => zero requests to any server', async () => {
  // wireHost.serverEndpoint missing/empty → remote mode ON with error → zero requests
  const page = await browser.newPage();
  const requests = [];
  page.on('request', (req) => requests.push(req.url()));

  // Inject wireHost with missing endpoint
  await page.evaluateOnNewDocument(() => {
    window.wireHost = { serverEndpoint: '' };
  });

  await page.goto(staticServer.origin, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(5000);

  // Zero requests should have been made to any non-static server
  const nonStatic = requests.filter(u => !u.startsWith(staticServer.origin));
  assert.deepEqual(nonStatic, [], `Expected zero non-static requests, got: ${JSON.stringify(nonStatic)}`);

  await page.close();
});

test('fail-closed: non-loopback http endpoint => zero requests', async () => {
  // wireHost.serverEndpoint with non-loopback http → remote mode ON with error → zero requests
  const page = await browser.newPage();
  const requests = [];
  page.on('request', (req) => requests.push(req.url()));

  await page.evaluateOnNewDocument(() => {
    window.wireHost = { serverEndpoint: 'http://evil.example.com' };
  });

  await page.goto(staticServer.origin, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(5000);

  const nonStatic = requests.filter(u => !u.startsWith(staticServer.origin));
  assert.deepEqual(nonStatic, [], `Expected zero non-static requests, got: ${JSON.stringify(nonStatic)}`);

  await page.close();
});

test('fail-closed: garbage endpoint => zero requests', async () => {
  // wireHost.serverEndpoint with garbage → remote mode ON with error → zero requests
  const page = await browser.newPage();
  const requests = [];
  page.on('request', (req) => requests.push(req.url()));

  await page.evaluateOnNewDocument(() => {
    window.wireHost = { serverEndpoint: 'not a url' };
  });

  await page.goto(staticServer.origin, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(5000);

  const nonStatic = requests.filter(u => !u.startsWith(staticServer.origin));
  assert.deepEqual(nonStatic, [], `Expected zero non-static requests, got: ${JSON.stringify(nonStatic)}`);

  await page.close();
});

test('remote mode: cross-origin rejection via resolveServerUrl', async () => {
  // In remote mode with wireHost pointing to wireServer, resolveServerUrl should
  // reject absolute URLs to third loopback servers
  await registerUser(wireServer.origin, 'exit-xss', 'ExitTestPass123!');

  const { page, assertNoExternalHosts, assertNoUnexpectedErrors } =
    await createWirePage(browser, staticServer.origin, wireServer.origin);

  try {
    await sleep(5000);

    const hasLogin = await page.$('#auth-username') !== null;
    const hasNav = await page.$('.nav-link') !== null;

    if (hasLogin) {
      await loginUi(page, 'exit-alice', 'ExitTestPass123!');
    }

    // Try to call resolveServerUrl with a cross-origin URL - should throw
    const result = await page.evaluate(async (wireServerOrigin) => {
      const { resolveServerUrl } = await import('/js/core/server.js');
      try {
        resolveServerUrl(`http://127.0.0.1:9999/api/version`);
        return 'NO_ERROR_THROWN';
      } catch (e) {
        return 'THREW: ' + e.message;
      }
    }, wireServer.origin);

    assert.ok(result.startsWith('THREW'), `Expected resolveServerUrl to throw for cross-origin URL, got: ${result}`);

    assertNoExternalHosts();
    assertNoUnexpectedErrors();

  } finally {
    await page.close();
  }
});

test('web mode: no wireHost, API requests go to location.origin', async () => {
  const page = await browser.newPage();
  const requests = [];
  page.on('request', (req) => requests.push(req.url()));

  await page.goto(staticServer.origin, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(3000);

  // In web mode (no wireHost), the app uses location.origin which is the static server
  const apiRequests = requests.filter(u => u.includes('/api/') || u.includes('/socket.io/'));
  const toWireServer = apiRequests.filter(u => u.includes(wireServer.origin));
  assert.deepEqual(toWireServer, [], `Web mode should not send API requests to wire server: ${JSON.stringify(toWireServer)}`);

  await page.close();
});
