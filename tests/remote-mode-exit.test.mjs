// tests/remote-mode-exit.test.mjs
//
// STEP 4: Exit test with two real origins — rewritten (second repair).
//
// Verifies the Phase 3 Step 1 "remote server mode" contract:
//   - window.wireHost.serverEndpoint is the single source of truth for the server address
//   - Remote mode is decided by PRESENCE (any defined value of window.wireHost, or the
//     wire-bundled: protocol), not by validity
//   - In remote mode the endpoint must be https:, or http: on localhost/127.0.0.1/[::1],
//     and must be a bare origin (no userinfo, no path/query/hash)
//   - FAIL CLOSED: missing/empty/non-object/garbage/non-loopback-http endpoint =>
//     blocking error screen at startup, ZERO requests to any origin, no Authorization header
//   - resolveServerUrl() rejects cross-origin URLs (token-leak protection)
//
// Origin A (UI): static file server serving public/ (no /api, no /socket.io; every
//   /api and /socket.io request is recorded with its Authorization header)
// Origin B (server): real Wire server (node server.js)
// Origin C (third):  loopback server recording every request it receives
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

async function waitFor(condition, { timeout = 30000, interval = 150, message = 'condition not met' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await condition();
      if (result) return result;
    } catch (e) {
      lastError = e;
    }
    await sleep(interval);
  }
  throw new Error(message + (lastError ? ` (last error: ${lastError.message})` : ''));
}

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

// Static file server serving public/ on a loopback port, recording every
// /api and /socket.io request it receives (with its Authorization header).
async function startRecordingStaticServer() {
  const port = await pickFreePort();
  const requests = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    let urlPath = u.pathname;
    if (urlPath === '/') urlPath = '/index.html';
    if (urlPath.startsWith('/api/') || urlPath.startsWith('/socket.io/') || urlPath === '/api' || urlPath === '/socket.io') {
      requests.push({
        method: req.method,
        url: req.url,
        origin: `http://127.0.0.1:${port}`,
        pathname: urlPath,
        authorization: req.headers.authorization || null,
      });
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
    server.listen(port, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  return { port, origin: `http://127.0.0.1:${port}`, requests, server,
    stop: async () => { await new Promise((r) => server.close(r)); } };
}

// Third loopback server (token-leak target) recording every request it receives.
async function startThirdServer() {
  const port = await pickFreePort();
  const requests = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    requests.push({
      method: req.method,
      url: req.url,
      origin: `http://127.0.0.1:${port}`,
      pathname: u.pathname,
      authorization: req.headers.authorization || null,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });

  await new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  return { port, origin: `http://127.0.0.1:${port}`, requests, server,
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

// Create a page wired to the static UI server with wireHost injection.
// `wireHost` may be an object (e.g. { serverEndpoint }), a string, a number,
// null, or undefined (omitted entirely => web mode with no wireHost).
// `capacitorSavedEndpoint` (string) fakes a Capacitor native shell whose
// saved server endpoint (a loopback http URL) must be kept and used.
async function createPage(browser, uiOrigin, { wireHost, token, capacitorSavedEndpoint = null, onRequest } = {}) {
  const page = await browser.newPage();
  const requests = [];
  const errors = [];
  const failedHosts = new Set();

  page.on('request', (req) => {
    const u = new URL(req.url());
    requests.push({ url: req.url(), method: req.method(), origin: u.origin, pathname: u.pathname, authorization: req.headers()['authorization'] || null });
    const host = u.hostname.replace(/[\[\]]/g, '');
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      failedHosts.add(host);
    }
    if (onRequest) onRequest(req, u);
  });
  page.on('requestfailed', (req) => {
    requests.push({ url: req.url(), method: req.method(), failed: true, failureText: req.failure()?.errorText });
  });
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  // Block external network by request interception (loopback allowed)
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

  const wireHostValue = wireHost === undefined ? undefined : JSON.parse(JSON.stringify(wireHost));
  const capacitorEndpoint = capacitorSavedEndpoint
    ? JSON.parse(JSON.stringify(capacitorSavedEndpoint))
    : null;

  await page.evaluateOnNewDocument((wireHostValue, tokenValue, capacitorEndpointValue) => {
    // Every page shares the static server origin, so localStorage persists
    // across tests. Always set OR clear the token so a token seeded by an
    // earlier test can never leak into this one.
    try {
      if (tokenValue) {
        localStorage.setItem('token', tokenValue);
      } else {
        localStorage.removeItem('token');
      }
    } catch { /* storage disabled */ }
    if (capacitorEndpointValue) {
      try {
        // Fake the native Android bridge the way Capacitor detects it:
        // vendor/capacitor.js derives the platform from window.androidBridge
        // and overwrites window.Capacitor with the real implementation, so a
        // plain { isNativePlatform } stub is discarded. The bridge is what
        // makes isNativePlatform() return true.
        window.androidBridge = {};
        localStorage.setItem('wire_server_endpoint', capacitorEndpointValue);
      } catch { /* ignore */ }
    }
    if (wireHostValue !== undefined) {
      window.wireHost = wireHostValue;
    }
  }, wireHostValue, token ?? null, capacitorEndpoint);

  await page.goto(uiOrigin, { waitUntil: 'domcontentloaded', timeout: 30000 });

  return {
    page,
    requests,
    errors,
    failedHosts: () => failedHosts,
    assertNoExternalHosts: () => assert.deepEqual([...failedHosts], [], `External hosts contacted: ${[...failedHosts].join(', ')}`),
    assertNoApiOnUiOrigin: () => {
      const uiApi = requests.filter(r =>
        (r.pathname.startsWith('/api/') || r.pathname.startsWith('/socket.io/')) &&
        r.origin === uiOrigin
      );
      assert.deepEqual(uiApi, [], `UI origin received API calls: ${JSON.stringify(uiApi)}`);
    },
    assertNoApiAnywhere: () => {
      const api = requests.filter(r =>
        r.pathname.startsWith('/api/') || r.pathname.startsWith('/socket.io/')
      );
      assert.deepEqual(api, [], `Expected zero API/socket.io requests anywhere, got: ${JSON.stringify(api)}`);
    },
    assertNoAuthorization: () => {
      const withAuth = requests.filter(r => r.authorization);
      assert.deepEqual(withAuth, [], `Requests with an Authorization header: ${JSON.stringify(withAuth)}`);
    },
    assertNoPageErrors: () => {
      // A 404 on a missing file or a blocked origin is expected, but uncaught
      // page exceptions are not.
      const unexpected = errors.filter(e =>
        !e.includes('404') && !e.includes('blocked on static server') && !e.includes('Failed to load resource')
      );
      assert.deepEqual(unexpected, [], `Page errors: ${unexpected.join('; ')}`);
    },
    assertErrorScreenVisible: async () => {
      const visible = await waitFor(async () => {
        const el = await page.$('#remote-error-screen');
        if (!el) return false;
        const size = await page.evaluate(e => {
          const r = e.getBoundingClientRect();
          const style = getComputedStyle(e);
          return { height: r.height, width: r.width, display: style.display };
        }, el);
        return size.height > 0 && size.width > 0 && size.display !== 'none';
      }, { timeout: 15000, message: 'Remote-error screen never appeared' });
      assert.ok(visible, 'Remote-error screen is not visible');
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
// Unit-level tests (no browser needed)
// ---------------------------------------------------------------------------

test('remote mode: pruneUnprotectedRecords platform guard', async () => {
  const { pruneUnprotectedRecords } = await import('../electron-client/security-policy.js');

  const darwinStore = { 'a::1': Buffer.from('v10x').toString('base64') };
  assert.equal(pruneUnprotectedRecords(darwinStore, 'darwin'), 0);
  assert.deepEqual(Object.keys(darwinStore), ['a::1']);

  const winStore = { 'a::1': Buffer.from('v10x').toString('base64') };
  assert.equal(pruneUnprotectedRecords(winStore, 'win32'), 0);
  assert.deepEqual(Object.keys(winStore), ['a::1']);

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
  assert.equal(normalizeServerAddress('http://192.168.1.10:3000'), 'http://192.168.1.10:3000');
});

test('wire-bundled: protocol without wireHost => remote mode with error', async () => {
  const counter = `wirebundled-${Date.now()}-${Math.random()}`;
  globalThis.window = { location: { protocol: 'wire-bundled:' } };
  try {
    const mod = await import(`../public/js/core/server.js?${counter}`);
    assert.equal(mod.isRemoteServerMode(), true);
    assert.ok(mod.getRemoteModeError(), 'expected a remote-mode error for wire-bundled:');
    assert.throws(() => mod.getServerEndpoint(), /no server endpoint/i);
    assert.throws(() => mod.resolveServerUrl('/api/me'), /no server endpoint/i);
  } finally {
    delete globalThis.window;
  }
});

test('wireHost with a throwing getter => remote mode with error', async () => {
  const counter = `throwinggetter-${Date.now()}-${Math.random()}`;
  const descriptor = {
    get: () => { throw new Error('getter blew up'); },
    configurable: true,
  };
  Object.defineProperty(globalThis, 'window', {
    get() { throw new Error('window not accessible'); },
    configurable: true,
  });
  // a throwing window itself is the direct case, but the stronger one:
  // window present, wireHost getter throws.
  delete globalThis.window;
  const win = {};
  Object.defineProperty(win, 'wireHost', descriptor);
  Object.defineProperty(win, 'location', { value: { protocol: 'http:' }, configurable: true });
  globalThis.window = win;
  try {
    const mod = await import(`../public/js/core/server.js?${counter}`);
    assert.equal(mod.isRemoteServerMode(), true);
    assert.ok(mod.getRemoteModeError(), 'expected a remote-mode error for a throwing getter');
    assert.throws(() => mod.getServerEndpoint());
  } finally {
    delete globalThis.window;
  }
});

// ---------------------------------------------------------------------------
// Browser-based tests (require Chromium)
// ---------------------------------------------------------------------------

let wireServer = null;
let staticServer = null;
let thirdServer = null;
let browser = null;

before(async () => {
  wireServer = await startWireServer();
  staticServer = await startRecordingStaticServer();
  thirdServer = await startThirdServer();
  browser = await launchChromium();
});

after(async () => {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  if (wireServer) await wireServer.stop();
  if (staticServer) await staticServer.stop();
  if (thirdServer) await thirdServer.stop();
});

test('remote mode: page loads with wireHost', async () => {
  const { page, assertNoExternalHosts, assertNoApiOnUiOrigin } =
    await createPage(browser, staticServer.origin, {
      wireHost: { serverEndpoint: wireServer.origin },
    });

  try {
    await waitFor(async () => {
      const hasLogin = await page.$('#auth-username') !== null;
      const hasNav = await page.$('.nav-link') !== null;
      return hasLogin || hasNav;
    }, { timeout: 30000, message: 'Page never loaded login or app' });

    assertNoExternalHosts();
    assertNoApiOnUiOrigin();
  } finally {
    await page.close();
  }
});

test('remote mode: login and socket connect', async () => {
  await registerUser(wireServer.origin, 'exit-alice', 'ExitTestPass123!');
  const apiCalls = [];

  const { page, assertNoExternalHosts, assertNoApiOnUiOrigin, assertNoApiAnywhere } =
    await createPage(browser, staticServer.origin, {
      wireHost: { serverEndpoint: wireServer.origin },
      onRequest: (req) => {
        const u = new URL(req.url());
        if (u.pathname.startsWith('/api/')) apiCalls.push(u.pathname);
      },
    });

  try {
    await waitFor(async () => {
      const hasLogin = await page.$('#auth-username') !== null;
      const hasNav = await page.$('.nav-link') !== null;
      return hasLogin || hasNav;
    }, { timeout: 30000, message: 'Page never loaded' });

    const hasLogin = await page.$('#auth-username') !== null;
    if (hasLogin) {
      await loginUi(page, 'exit-alice', 'ExitTestPass123!');
    }

    // Wait for the socket to connect (no fixed sleep)
    await waitFor(async () => {
      const connected = await page.evaluate(async () => {
        const m = await import('/js/core/socket.js');
        return m.getSocket()?.connected === true;
      });
      return connected;
    }, { timeout: 60000, message: 'Socket.IO did not connect' });

    assertNoExternalHosts();
    assertNoApiOnUiOrigin();

    // A real API request must have reached the wire server
    assert.ok(apiCalls.length > 0, 'Expected API requests to the wire server');
  } finally {
    await page.close();
  }
});

// Fail-closed coverage: one test per broken wireHost shape. Each seeds a fake
// token in localStorage (so a web-mode fallback would actually leak it) and
// asserts the blocking error screen plus zero requests and zero page errors.
const FAIL_CLOSED_CASES = [
  { name: 'missing property', wireHost: {} },
  { name: 'empty endpoint', wireHost: { serverEndpoint: '' } },
  { name: 'non-string endpoint (number)', wireHost: { serverEndpoint: 12345 } },
  { name: 'garbage endpoint', wireHost: { serverEndpoint: 'not a url' } },
  { name: 'non-loopback http endpoint', wireHost: { serverEndpoint: 'http://evil.example.com' } },
  { name: 'endpoint with userinfo', wireHost: { serverEndpoint: 'https://user:pass@127.0.0.1:9999' } },
  { name: 'endpoint with path', wireHost: { serverEndpoint: 'https://127.0.0.1:9999/some/path' } },
  { name: 'endpoint with query', wireHost: { serverEndpoint: 'https://127.0.0.1:9999/?a=b' } },
  { name: 'endpoint with hash', wireHost: { serverEndpoint: 'https://127.0.0.1:9999/#frag' } },
  { name: 'wireHost = null', wireHost: null },
  { name: 'wireHost = string', wireHost: 'https://127.0.0.1:9999' },
  { name: 'wireHost = number', wireHost: 12345 },
];

for (const { name, wireHost } of FAIL_CLOSED_CASES) {
  test(`fail-closed: ${name} => error screen, zero requests, no page error`, async () => {
    const { page, requests, assertNoExternalHosts, assertNoApiOnUiOrigin, assertNoApiAnywhere, assertNoAuthorization, assertNoPageErrors, assertErrorScreenVisible } =
      await createPage(browser, staticServer.origin, {
        wireHost,
        token: 'fail-closed-fake-token-11223344',
      });

    try {
      await assertErrorScreenVisible();
      assertNoApiOnUiOrigin();
      assertNoApiAnywhere();
      assertNoAuthorization();
      assertNoPageErrors();
      assertNoExternalHosts();

      // the fake token must never reach anywhere
      const tokenRequests = requests.filter(r => r.url && r.url.includes('fail-closed-fake-token'));
      assert.deepEqual(tokenRequests, [], 'fake token appeared in a request URL');

      // The static server must have recorded zero /api or /socket.io requests
      assert.deepEqual(staticServer.requests, [], `Static server recorded requests: ${JSON.stringify(staticServer.requests)}`);
    } finally {
      await page.close();
    }
  });
}

test('remote mode: cross-origin rejection via resolveServerUrl', async () => {
  await registerUser(wireServer.origin, 'exit-xss', 'ExitTestPass123!');

  const { page, assertNoExternalHosts } = await createPage(browser, staticServer.origin, {
    wireHost: { serverEndpoint: wireServer.origin },
  });

  try {
    await waitFor(async () => {
      const hasLogin = await page.$('#auth-username') !== null;
      const hasNav = await page.$('.nav-link') !== null;
      return hasLogin || hasNav;
    }, { timeout: 30000, message: 'Page never loaded' });

    const hasLogin = await page.$('#auth-username') !== null;
    if (hasLogin) {
      await loginUi(page, 'exit-xss', 'ExitTestPass123!');
    }

    // Sneak an absolute URL to a third origin: resolveServerUrl must throw
    const result = await page.evaluate(async () => {
      const { resolveServerUrl } = await import('/js/core/server.js');
      try {
        resolveServerUrl('http://127.0.0.1:1/api/version');
        return 'NO_ERROR_THROWN';
      } catch (e) {
        return 'THREW: ' + e.message;
      }
    });

    assert.ok(result.startsWith('THREW'), `Expected resolveServerUrl to throw for cross-origin URL, got: ${result}`);

    assertNoExternalHosts();
  } finally {
    await page.close();
  }
});

test('token leak: third loopback server — absolute and protocol-relative URLs, while logged in', async () => {
  await registerUser(wireServer.origin, 'exit-leak', 'ExitTestPass123!');

  const { page } = await createPage(browser, staticServer.origin, {
    wireHost: { serverEndpoint: wireServer.origin },
  });

  try {
    await waitFor(async () => {
      const hasLogin = await page.$('#auth-username') !== null;
      const hasNav = await page.$('.nav-link') !== null;
      return hasLogin || hasNav;
    }, { timeout: 30000, message: 'Page never loaded' });

    const hasLogin = await page.$('#auth-username') !== null;
    if (hasLogin) {
      await loginUi(page, 'exit-leak', 'ExitTestPass123!');
    }

    const thirdOrigin = thirdServer.origin;

    // While logged in, call resolveServerUrl, api() and fetchBlob() with
    // absolute and protocol-relative URLs to the third server.
    const outcomes = await page.evaluate(async (thirdOrigin) => {
      const { resolveServerUrl } = await import('/js/core/server.js');
      const { api, fetchBlob } = await import('/js/core/api.js');
      const results = {};

      // resolveServerUrl — absolute
      try {
        resolveServerUrl(`${thirdOrigin}/api/version`);
        results.resolveAbsolute = 'NO_THROW';
      } catch (e) {
        results.resolveAbsolute = 'THREW: ' + e.message;
      }
      // resolveServerUrl — protocol-relative
      try {
        const url = new URL(thirdOrigin);
        resolveServerUrl(`//${url.host}/api/version`);
        results.resolveRelative = 'NO_THROW';
      } catch (e) {
        results.resolveRelative = 'THREW: ' + e.message;
      }
      // api() — absolute URL
      try {
        await api(`${thirdOrigin}/api/version`, { method: 'GET' });
        results.apiAbsolute = 'NO_THROW';
      } catch (e) {
        results.apiAbsolute = 'THREW: ' + e.message;
      }
      // fetchBlob() — absolute URL
      try {
        await fetchBlob(`${thirdOrigin}/file.bin`, { method: 'GET' });
        results.fetchBlobAbsolute = 'NO_THROW';
      } catch (e) {
        results.fetchBlobAbsolute = 'THREW: ' + e.message;
      }
      // fetchBlob() — protocol-relative URL
      try {
        const url = new URL(thirdOrigin);
        await fetchBlob(`//${url.host}/file.bin`, { method: 'GET' });
        results.fetchBlobRelative = 'NO_THROW';
      } catch (e) {
        results.fetchBlobRelative = 'THREW: ' + e.message;
      }
      return results;
    }, thirdOrigin);

    for (const [key, value] of Object.entries(outcomes)) {
      assert.ok(value.startsWith('THREW'), `${key} must throw, got: ${value}`);
    }

    // The third server must never have seen a request — not before nor after.
    await sleep(500);
    const thirdRequests = thirdServer.requests;
    assert.deepEqual(thirdRequests, [], `Third loopback server received requests: ${JSON.stringify(thirdRequests)}`);
    const withAuth = thirdRequests.filter(r => r.authorization);
    assert.deepEqual(withAuth, [], 'Third server received requests with an Authorization header');
  } finally {
    await page.close();
  }
});

test('fake-Capacitor: saved http server is kept, API goes there', async () => {
  await registerUser(wireServer.origin, 'exit-cap', 'ExitTestPass123!');

  const apiRequestsToWire = [];
  const { page, requests, assertNoExternalHosts } = await createPage(browser, staticServer.origin, {
    // no wireHost — Capacitor mode with window.Capacitor present
    capacitorSavedEndpoint: wireServer.origin,
    token: 'fake-capacitor-token-11223344',
    onRequest: (req) => {
      const u = new URL(req.url());
      if (u.origin === wireServer.origin && (u.pathname.startsWith('/api/') || u.pathname.startsWith('/socket.io/'))) {
        apiRequestsToWire.push({ pathname: u.pathname, authorization: req.headers()['authorization'] || null });
      }
    },
  });

  try {
    // The saved endpoint must be kept and used — never reset to the default.
    const endpoint = await page.evaluate(async () => {
      const m = await import('/js/core/server.js');
      try {
        return m.getServerEndpoint();
      } catch (e) {
        return 'THREW: ' + e.message;
      }
    });
    assert.equal(endpoint, wireServer.origin, `Saved http endpoint must be kept, got: ${endpoint}`);

    // The app must actually send /api requests to the saved server (not the UI origin)
    await waitFor(() => apiRequestsToWire.length > 0, {
      timeout: 30000,
      message: 'No API request reached the saved Capacitor server',
    });

    const uiApi = requests.filter(r =>
      (r.pathname.startsWith('/api/') || r.pathname.startsWith('/socket.io/')) &&
      r.origin === staticServer.origin
    );
    assert.deepEqual(uiApi, [], `API requests leaked to the UI origin: ${JSON.stringify(uiApi)}`);

    assertNoExternalHosts();
  } finally {
    await page.close();
  }
});

test('web mode: login form reaches location.origin', async () => {
  const { page, requests, assertNoExternalHosts } =
    await createPage(browser, staticServer.origin, {
      wireHost: undefined,
    });

  try {
    // Wait for the login form to render (web mode = no wireHost)
    await page.waitForSelector('#auth-username', { timeout: 30000 });

    // Submit the login form — a real API request must reach location.origin.
    // The first request of the login flow is /api/auth/kdf-params; the static
    // server answers it with 404, so the flow stops there. Assert on ANY /api
    // request reaching location.origin, not one specific endpoint.
    await page.type('#auth-username', 'not-a-user-webmode');
    await page.type('#auth-password', 'whatever-123');
    await page.click('#auth-form button');

    await waitFor(() => {
      return staticServer.requests.some(r => r.pathname.startsWith('/api/'));
    }, { timeout: 15000, message: 'No /api request reached location.origin' });

    const apiRequests = staticServer.requests.filter(r => r.pathname.startsWith('/api/'));
    assert.ok(apiRequests.length >= 1, `Expected at least one /api request at location.origin, got: ${JSON.stringify(staticServer.requests)}`);

    // Every recorded request must be to the UI origin, never to the wire server.
    for (const r of apiRequests) {
      assert.equal(r.origin, staticServer.origin, `API request went to ${r.origin}, expected ${staticServer.origin}`);
    }
    const toWireServer = requests.filter(r =>
      (r.pathname.startsWith('/api/') || r.pathname.startsWith('/socket.io/')) &&
      r.origin === wireServer.origin
    );
    assert.deepEqual(toWireServer, [], `Web mode sent API requests to the wire server: ${JSON.stringify(toWireServer)}`);

    assertNoExternalHosts();
  } finally {
    await page.close();
  }
});
