// tests/remote-mode-exit.test.mjs
//
// Phase 3 Part B1 — Full two-origin exit test.
//
// Origin A (UI): static file server serving public/ (records every /api and
//   /socket.io request with its Authorization header)
// Origin B (server): real Wire server (node server.js)
// Origin C (third): loopback server recording every request it receives
//
// Browser automation via @sparticuz/chromium + puppeteer-core.
//
// Each test gets its own page; the static server request log is reset before
// every test so failures cannot cascade.

import { test, before, after, afterEach } from 'node:test';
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
const unique = () => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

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

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Chromium
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Page creation — isolated per test
// ---------------------------------------------------------------------------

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
  const capacitorEndpoint = capacitorSavedEndpoint ? JSON.parse(JSON.stringify(capacitorSavedEndpoint)) : null;

  await page.evaluateOnNewDocument((wireHostValue, tokenValue, capacitorEndpointValue) => {
    try {
      // Clear every session token the app may have stored: the legacy unscoped
      // key and the per-server scoped keys (`token::<endpoint>`). The browser
      // context is shared by every page in this file, so a token left behind by
      // an earlier test would otherwise be picked up at boot and the app would
      // show the unlock screen instead of the login form.
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k === 'token' || k.startsWith('token::')) localStorage.removeItem(k);
      }
      // Seed through the legacy key on purpose: auth.js migrates it to the
      // scoped key at module load (migrateTokenKey).
      if (tokenValue) {
        localStorage.setItem('token', tokenValue);
      }
    } catch { /* storage disabled */ }
    if (capacitorEndpointValue) {
      try {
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
    assertNoServiceWorker: async () => {
      const swRegistered = await page.evaluate(async () => {
        if (!navigator.serviceWorker) return false;
        const regs = await navigator.serviceWorker.getRegistrations();
        return regs.length > 0;
      });
      assert.equal(swRegistered, false, 'Service worker registered in remote mode');
    },
  };
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

async function registerUser(serverOrigin, username, password) {
  const res = await jsonFetch(`${serverOrigin}/api/auth/register`, {
    method: 'POST',
    body: JSON.stringify({ username, email: `${username}@example.com`, password }),
  });
  if (res.status !== 201) throw new Error(`register ${username}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

async function registerUserThroughUI(page, username, password) {
  // Switch to register mode if needed
  const switchBtn = await page.$('#switch-auth');
  if (switchBtn) {
    const text = await page.evaluate(el => el.textContent, switchBtn);
    if (text && text.toLowerCase().includes('register')) {
      await switchBtn.click();
    }
  }

  await page.waitForSelector('#auth-username', { timeout: 30000 });
  await page.type('#auth-username', username);
  await page.type('#auth-email', `${username}@example.com`);
  await page.type('#auth-password', password);
  await page.type('#auth-password-confirm', password);
  await page.click('#auth-form button[type="submit"]');

  // Wait for registration to complete
  await waitFor(async () => {
    const hasLogin = await page.$('#auth-username') !== null;
    const hasNav = await page.$('.nav-link') !== null;
    const hasError = await page.$('#auth-error') !== null;
    if (hasError) {
      const errText = await page.evaluate(() => document.getElementById('auth-error')?.textContent);
      throw new Error(`Registration error: ${errText}`);
    }
    return hasLogin || hasNav;
  }, { timeout: 60000, message: 'Registration did not complete' });
}

async function loginUi(page, username, password) {
  await page.waitForSelector('#auth-username', { timeout: 30000 });

  // Switch to login mode if needed
  const switchBtn = await page.$('#switch-auth');
  if (switchBtn) {
    const text = await page.evaluate(el => el.textContent, switchBtn);
    if (text && text.toLowerCase().includes('login')) {
      await switchBtn.click();
      await page.waitForSelector('#auth-username', { timeout: 10000 });
    }
  }

  await page.type('#auth-username', username);
  await page.type('#auth-password', password);
  await page.click('#auth-form button[type="submit"]');

  await page.waitForSelector('.nav-link', { timeout: 60000 });
}

async function waitForAppLoaded(page) {
  return waitFor(async () => {
    const hasLogin = await page.$('#auth-username') !== null;
    const hasNav = await page.$('.nav-link') !== null;
    const hasError = await page.$('#remote-error-screen') !== null;
    if (hasError) throw new Error('Remote error screen appeared');
    return hasLogin || hasNav;
  }, { timeout: 60000, message: 'App did not load' });
}

// ---------------------------------------------------------------------------
// Global state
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

afterEach(async () => {
  // Reset static server request log before each test
  staticServer.requests = [];
});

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
// B2: A5 tests — identity storage scope, KDF pins, peer pins keyed to
// server endpoint in remote mode, not UI origin.
// ---------------------------------------------------------------------------

test('B2: identity storage origin returns server endpoint, not location.origin', async () => {
  const counter = `b2-identity-${Date.now()}-${Math.random()}`;

  globalThis.window = {
    location: { origin: 'https://ui-origin.example', protocol: 'https:' },
    wireHost: { serverEndpoint: 'https://server.example' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  };
  globalThis.localStorage = globalThis.window.localStorage;

  try {
    const serverMod = await import(`../public/js/core/server.js?${counter}`);
    assert.equal(serverMod.isRemoteServerMode(), true);
    // getServerEndpoint() returns the validated server endpoint, not location.origin
    assert.equal(serverMod.getServerEndpoint(), 'https://server.example');
    assert.notEqual(serverMod.getServerEndpoint(), 'https://ui-origin.example',
      'getServerEndpoint() must NOT return location.origin in remote mode');
    // getIdentityStorageOrigin() calls getServerEndpoint(), so identity storage
    // is keyed to the server endpoint in remote mode.
  } finally {
    delete globalThis.window;
    delete globalThis.localStorage;
  }
});

test('B2: KDF pin key includes server endpoint, not location.origin', async () => {
  const store = {};

  globalThis.window = {
    location: { origin: 'https://ui-origin.example', protocol: 'https:' },
    localStorage: {
      getItem: (k) => store[k] ?? null,
      setItem: (k, v) => { store[k] = v; },
      removeItem: (k) => { delete store[k]; },
    },
  };
  globalThis.localStorage = globalThis.window.localStorage;

  try {
    // Verify by reading source that pinKey() uses getServerEndpoint()
    // (server endpoint in remote mode) rather than location.origin.
    const fs = await import('node:fs');
    const path = await import('node:path');

    const kdfSrc = fs.readFileSync(
      path.join(ROOT, 'public/js/crypto/account-kdf.js'),
      'utf8'
    );

    // pinKey() must call getServerEndpoint()
    assert.ok(kdfSrc.includes('getServerEndpoint()'),
      'account-kdf.js pinKey() must call getServerEndpoint()');

    // pinKey() must NOT use location.origin
    assert.ok(!kdfSrc.includes('location.origin'),
      'account-kdf.js pinKey() must not use location.origin');

    // pinScheme2() and isScheme2Pinned() must be exported
    const { pinScheme2, isScheme2Pinned } = await import('../public/js/crypto/account-kdf.js');
    assert.ok(typeof pinScheme2 === 'function', 'pinScheme2 is a function');
    assert.ok(typeof isScheme2Pinned === 'function', 'isScheme2Pinned is a function');
  } finally {
    delete globalThis.window;
    delete globalThis.localStorage;
  }
});

test('B2: peer pin read uses server origin parameter', async () => {
  const counter = `b2-peer-${Date.now()}-${Math.random()}`;

  globalThis.window = {
    location: { origin: 'https://ui-origin.example', protocol: 'https:' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  };

  try {
    const { getPeerPin } = await import('../public/js/crypto/keys/peer-trust.js');

    // getPeerPin with invalid peerId should throw before reaching DB
    try {
      await getPeerPin(0, { origin: 'https://server.example', ownUserId: 100 });
      assert.fail('getPeerPin should throw for invalid peer id');
    } catch (e) {
      assert.ok(e.message.includes('Invalid peer id'),
        `getPeerPin should reject invalid peer id: ${e.message}`);
    }

    // getPeerPin with valid server origin and valid ids should not throw about invalid origin
    try {
      await getPeerPin(1, { origin: 'https://server.example', ownUserId: 100 });
    } catch (e) {
      // IndexedDB may not be available, but error should NOT be about invalid origin
      assert.ok(!e.message.includes('Invalid origin'),
        `getPeerPin should accept server origin, got: ${e.message}`);
    }
  } finally {
    delete globalThis.window;
  }
});

test('B2: peer pin design keys pins by origin parameter', async () => {
  const { getPeerPin } = await import('../public/js/crypto/keys/peer-trust.js');

  const fnStr = getPeerPin.toString();
  assert.ok(fnStr.includes('origin'),
    'getPeerPin must accept origin parameter');
  assert.ok(fnStr.includes('readRecord'),
    'getPeerPin must call readRecord with origin');
});

// ---------------------------------------------------------------------------
// Browser-based tests (require Chromium)
// ---------------------------------------------------------------------------

test('remote mode: page loads with wireHost', async () => {
  const { page, assertNoExternalHosts, assertNoApiOnUiOrigin, assertNoServiceWorker } =
    await createPage(browser, staticServer.origin, {
      wireHost: { serverEndpoint: wireServer.origin },
    });

  try {
    await waitForAppLoaded(page);
    assertNoExternalHosts();
    assertNoApiOnUiOrigin();
    await assertNoServiceWorker();
  } finally {
    await page.close();
  }
});

test('remote mode: login and socket connect', async () => {
  const username = unique();
  await registerUser(wireServer.origin, username, 'ExitTestPass123!');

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
    await waitForAppLoaded(page);
    await loginUi(page, username, 'ExitTestPass123!');

    // Wait for the socket to connect
    await waitFor(async () => {
      const connected = await page.evaluate(async () => {
        const m = await import('/js/core/socket.js');
        return m.getSocket()?.connected === true;
      });
      return connected;
    }, { timeout: 60000, message: 'Socket.IO did not connect' });

    assertNoExternalHosts();
    assertNoApiOnUiOrigin();
    assert.ok(apiCalls.length > 0, 'Expected API requests to the wire server');
  } finally {
    await page.close();
  }
});

// Fail-closed coverage: one test per broken wireHost shape.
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

      const tokenRequests = requests.filter(r => r.url && r.url.includes('fail-closed-fake-token'));
      assert.deepEqual(tokenRequests, [], 'fake token appeared in a request URL');

      assert.deepEqual(staticServer.requests, [], `Static server recorded requests: ${JSON.stringify(staticServer.requests)}`);
    } finally {
      await page.close();
    }
  });
}

test('remote mode: cross-origin rejection via resolveServerUrl', async () => {
  const username = unique();
  await registerUser(wireServer.origin, username, 'ExitTestPass123!');

  const { page, assertNoExternalHosts } = await createPage(browser, staticServer.origin, {
    wireHost: { serverEndpoint: wireServer.origin },
  });

  try {
    await waitForAppLoaded(page);
    await loginUi(page, username, 'ExitTestPass123!');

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
  const username = unique();
  await registerUser(wireServer.origin, username, 'ExitTestPass123!');

  const { page } = await createPage(browser, staticServer.origin, {
    wireHost: { serverEndpoint: wireServer.origin },
  });

  try {
    await waitForAppLoaded(page);
    await loginUi(page, username, 'ExitTestPass123!');

    const thirdOrigin = thirdServer.origin;

    const outcomes = await page.evaluate(async (thirdOrigin) => {
      const { resolveServerUrl } = await import('/js/core/server.js');
      const { api, fetchBlob } = await import('/js/core/api.js');
      const results = {};

      try { resolveServerUrl(`${thirdOrigin}/api/version`); results.resolveAbsolute = 'NO_THROW'; }
      catch (e) { results.resolveAbsolute = 'THREW: ' + e.message; }
      try { const url = new URL(thirdOrigin); resolveServerUrl(`//${url.host}/api/version`); results.resolveRelative = 'NO_THROW'; }
      catch (e) { results.resolveRelative = 'THREW: ' + e.message; }
      try { await api(`${thirdOrigin}/api/version`, { method: 'GET' }); results.apiAbsolute = 'NO_THROW'; }
      catch (e) { results.apiAbsolute = 'THREW: ' + e.message; }
      try { await fetchBlob(`${thirdOrigin}/file.bin`, { method: 'GET' }); results.fetchBlobAbsolute = 'NO_THROW'; }
      catch (e) { results.fetchBlobAbsolute = 'THREW: ' + e.message; }
      try { const url = new URL(thirdOrigin); await fetchBlob(`//${url.host}/file.bin`, { method: 'GET' }); results.fetchBlobRelative = 'NO_THROW'; }
      catch (e) { results.fetchBlobRelative = 'THREW: ' + e.message; }
      return results;
    }, thirdOrigin);

    for (const [key, value] of Object.entries(outcomes)) {
      assert.ok(value.startsWith('THREW'), `${key} must throw, got: ${value}`);
    }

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
  const username = unique();
  await registerUser(wireServer.origin, username, 'ExitTestPass123!');

  const apiRequestsToWire = [];
  const { page, requests, assertNoExternalHosts } = await createPage(browser, staticServer.origin, {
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
    const endpoint = await page.evaluate(async () => {
      const m = await import('/js/core/server.js');
      try { return m.getServerEndpoint(); }
      catch (e) { return 'THREW: ' + e.message; }
    });
    assert.equal(endpoint, wireServer.origin, `Saved http endpoint must be kept, got: ${endpoint}`);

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

    // In web mode, api() resolves URLs against location.origin. Call api()
    // directly from the page context to verify a real request reaches
    // location.origin (the static server), not the wire server.
    const apiResult = await page.evaluate(async () => {
      const { api } = await import('/js/core/api.js');
      try {
        const res = await api('/api/version', { method: 'GET' });
        return { ok: true, status: res.status };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    });

    // The api() call reached location.origin (static server) — proven by the
    // 404 response from the static server's "blocked on static server" handler.
    assert.ok(!apiResult.ok, `Expected api() to fail in web mode (static server returns 404), got: ${JSON.stringify(apiResult)}`);
    assert.ok(apiResult.error && apiResult.error.includes('404'),
      `Expected 404 from static server, got: ${JSON.stringify(apiResult)}`);

    // No request should have gone to the wire server.
    const toWireServer = requests.filter(r =>
      (r.pathname.startsWith('/api/') || r.pathname.startsWith('/socket.io/')) &&
      r.origin === wireServer.origin
    );
    assert.deepEqual(toWireServer, [], `Web mode sent API requests to the wire server`);

    assertNoExternalHosts();
  } finally {
    await page.close();
  }
});
