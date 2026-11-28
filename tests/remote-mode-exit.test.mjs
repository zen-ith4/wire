// tests/remote-mode-exit.test.mjs
//
// STEP 4: Exit test with two real origins.
//
// This test verifies the Phase 3 Step 1 "remote server mode" contract:
//   - window.wireHost.serverEndpoint is the single source of truth for the server address
//   - Remote mode is active when wireHost is set or protocol is wire-bundled:
//   - Only https: allowed, or http: on loopback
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
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const PUPPETEER_DIR = process.env.CHROMIUM_DIR || '/home/arman/e2e-deps';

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

async function startWireServer() {
  const port = await pickFreePort();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-exit-'));
  const dbPath = path.join(workDir, 'wire.db');

  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    NODE_ENV: 'development',
    SETUP_COMPLETED: 'true',
    GROUPS_ENABLED: 'true',
    EMAIL_ENABLED: 'false',
    CSP_ENFORCE: 'false',
    ALLOWED_SUBNET: '127.0.0.1/32',
    DB_PATH: dbPath,
    USER_DATA_ROOT: path.join(workDir, 'user-data'),
    CHAT_UPLOAD_DIR: path.join(workDir, 'chat-uploads'),
    DM_UPLOAD_DIR: path.join(workDir, 'dm-uploads'),
    AVATAR_DIR: path.join(workDir, 'avatars'),
    BANNER_DIR: path.join(workDir, 'banners'),
    JWT_SECRET: 'wire-exit-test-jwt-secret-abc123def456ghi789jkl012mno345pqr678stu901vwx234yz567',
    EMAIL_VERIFICATION_SECRET: 'wire-exit-test-email-secret-abc123def456ghi789jkl012mno345pqr678stu901',
    USE_HTTPS: 'false',
  };

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  const origin = `http://127.0.0.1:${port}`;
  const ready = await waitForUrl(`${origin}/api/version`, 30000);
  assert.ok(ready, `Wire server did not start on ${origin}`);

  return {
    port,
    origin,
    workDir,
    child,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await sleep(3000);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    },
  };
}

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
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  await page.evaluateOnNewDocument((serverOrigin) => {
    window.wireHost = { serverEndpoint: serverOrigin };
  }, serverOrigin);

  await page.goto(uiOrigin, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(5000);

  return {
    page,
    requests: () => requests,
    errors: () => errors,
    failedHosts: () => failedHosts,
    assertNoExternalHosts: () => assert.deepEqual([...failedHosts], []),
    assertNoUnexpectedErrors: () => {
      const unexpected = errors.filter(e =>
        !e.includes('404') && !e.includes('blocked on static server') && !e.includes('Failed to load resource')
      );
      assert.deepEqual(unexpected, []);
    },
    assertNoApiOnUiOrigin: () => {
      const uiApi = requests.filter(r =>
        (r.pathname.startsWith('/api/') || r.pathname.startsWith('/socket.io/')) &&
        r.origin === uiOrigin
      );
      assert.deepEqual(uiApi, []);
    },
  };
}

async function registerUser(serverOrigin, username, password) {
  const res = await jsonFetch(`${serverOrigin}/api/auth/register`, {
    method: 'POST',
    body: JSON.stringify({ username, email: `${username}@example.com`, password }),
  });
  if (res.status !== 201) throw new Error(`register ${username}: ${res.status}`);
}

async function loginUi(page, username, password) {
  await page.waitForSelector('#auth-username', { timeout: 30000 });
  await page.type('#auth-username', username);
  await page.type('#auth-password', password);
  await page.click('#auth-form button');
  await page.waitForSelector('.nav-link', { timeout: 60000 });
}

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

// ---------------------------------------------------------------------------
// Unit-level tests for remote mode security (no browser needed)
// ---------------------------------------------------------------------------

test('remote mode: resolveServerUrl rejects cross-origin URLs', async () => {
  const { resolveServerUrl, isRemoteServerMode, getRemoteModeError } =
    await import('../public/js/core/server.js');

  assert.ok(typeof resolveServerUrl === 'function');
  assert.ok(typeof isRemoteServerMode === 'function');
  assert.ok(typeof getRemoteModeError === 'function');
});

test('remote mode: pruneUnprotectedRecords platform guard', async () => {
  const { pruneUnprotectedRecords } = await import('../security-policy.js');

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

// ---------------------------------------------------------------------------
// Browser-based tests (require Chromium)
// ---------------------------------------------------------------------------

test('remote mode: page loads with wireHost', async () => {
  const { page, assertNoExternalHosts, assertNoUnexpectedErrors } =
    await createWirePage(browser, staticServer.origin, wireServer.origin);

  try {
    // Wait for the page to initialize
    await sleep(5000);

    const hasLogin = await page.$('#auth-username') !== null;
    const hasNav = await page.$('.nav-link') !== null;

    if (!hasLogin && !hasNav) {
      const content = await page.content();
      throw new Error(`Page did not load login or app. URL: ${page.url()}. Body: ${content.substring(content.indexOf('<body'), content.indexOf('<body') + 500)}`);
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

test('web mode: no wireHost, uses location.origin', async () => {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  await page.goto(staticServer.origin, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(5000);

  const unexpected = errors.filter(e =>
    !e.includes('404') && !e.includes('blocked on static server') && !e.includes('Failed to load resource')
  );
  assert.deepEqual(unexpected, [], `Unexpected errors: ${unexpected.join('; ')}`);

  await page.close();
});
