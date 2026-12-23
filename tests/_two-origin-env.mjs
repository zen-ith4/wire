// tests/_two-origin-env.mjs  (helper, not a test)
//
// Shared world for the Phase 3 "two origin" end-to-end tests.
//
//   origin U (UI)     static server for public/ ONLY. It answers /api/* and
//                     /socket.io/* with 404 and records every such hit.
//   origin S (server) the real Wire server (node server.js), temp DB and temp
//                     upload dirs, fake secrets, CLIENT_URL = origin U. CLIENT_URL
//                     is set in the CHILD's environment only.
//   browser           @sparticuz/chromium + puppeteer-core from CHROMIUM_DIR
//                     (outside the repo). Every user gets a browser CONTEXT of
//                     their own; window.wireHost is injected before any page
//                     script runs.
//
// Invariants enforced for EVERY browser test through assertClean():
//   - no /api or /socket.io request (HTTP or WebSocket) ever reaches origin U
//   - no request to any origin other than U and S (data:/blob:/about: aside)
//   - no uncaught page error
// External network is blocked at the browser (a dead proxy for everything that
// is not loopback), not only observed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { startRealServer, ROOT, PASSWORD } from './_acceptance-harness.mjs';
import { blackoutChromiumArgs, attachBlackout, attachBlackoutBrowser } from './_blackout.mjs';

export { PASSWORD, ROOT };

/** The UI enforces >= 12 characters; the REST harness password is shorter. */
export const UI_PASSWORD = 'Wire-e2e-Passw0rd!';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Bounded poll on a postcondition. Never a sleep standing in for one. */
export async function until(probe, { timeout = 20000, step = 100, what = 'a condition', describe = null } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const v = await probe();
      if (v) return v;
      last = v;
      lastError = null;
    } catch (e) {
      lastError = e;
    }
    await sleep(step);
  }
  let detail = lastError ? `last probe threw: ${lastError.message}` : `last probe returned ${JSON.stringify(last)}`;
  if (describe) {
    detail = await Promise.resolve().then(() => describe(last)).catch((e) => `describe failed: ${e.message}`);
  }
  throw new Error(`timed out after ${timeout}ms waiting for ${what}; ${detail}`);
}

// ---------------------------------------------------------------- UI origin

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/**
 * Static server for public/ and nothing else. /api and /socket.io are 404 and
 * recorded in `hits` - the browser-side log is the primary check, this is the
 * independent server-side one.
 */
export async function startUiServer() {
  const publicDir = path.join(ROOT, 'public');
  const hits = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    let p = decodeURIComponent(u.pathname);
    if (p === '/api' || p.startsWith('/api/') || p === '/socket.io' || p.startsWith('/socket.io/')) {
      hits.push({ method: req.method, url: req.url, authorization: req.headers.authorization || null });
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('no API on the UI origin');
      return;
    }
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(publicDir, p));
    if (!file.startsWith(publicDir + path.sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' });
      res.end(data);
    });
  });
  const port = await listen(server);
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    hits,
    resetHits() { hits.length = 0; },
    stop: () => new Promise((r) => server.close(() => r())),
  };
}

// ---------------------------------------------------------------- browser

export async function launchBrowser() {
  // Default to the repo's own node_modules (@sparticuz/chromium and
  // puppeteer-core are devDependencies); CHROMIUM_DIR overrides it.
  const dir = process.env.CHROMIUM_DIR || path.resolve(import.meta.dirname, '..', 'node_modules');
  const req = createRequire(path.join(dir, 'noop.js'));
  const chromium = (await import(pathToFileURL(req.resolve('@sparticuz/chromium')).href)).default;
  const puppeteer = (await import(pathToFileURL(req.resolve('puppeteer-core')).href)).default;
  return puppeteer.launch({
    args: [
      ...chromium.args,
      ...blackoutChromiumArgs(),
      '--no-sandbox',
      '--mute-audio',
      // External network is blocked at the browser: everything that is not
      // loopback goes to a proxy nobody listens on. Loopback is bypassed by
      // Chromium's implicit rules.
      '--proxy-server=http://127.0.0.1:9',
      '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
    ],
    executablePath: await chromium.executablePath(),
    headless: 'shell',
    protocolTimeout: 120000,
  });
}

// ---------------------------------------------------------------- world

/**
 * Starts both origins and the browser. `serverEnv` is merged into the CHILD's
 * environment (CLIENT_URL is always set to the UI origin).
 */
export async function startWorld({ serverEnv = {}, work = null } = {}) {
  const ui = await startUiServer();
  const server = await startRealServer({
    work: work ?? fs.mkdtempSync(path.join(os.tmpdir(), 'wire-two-origin-')),
    extraEnv: {
      CLIENT_URL: ui.origin,
      JWT_SECRET: 'two-origin-test-jwt-secret-' + crypto.randomBytes(24).toString('hex'),
      EMAIL_VERIFICATION_SECRET: 'two-origin-test-email-secret-' + crypto.randomBytes(24).toString('hex'),
      // The suite must not depend on the repo's .env (which may define
      // DEFAULT_ADMIN_USER/PASS and create an admin row that shifts user IDs).
      DEFAULT_ADMIN_USER: '',
      DEFAULT_ADMIN_PASS: '',
      ...serverEnv,
    },
  });
  const browser = await launchBrowser();
  attachBlackoutBrowser(browser);
  const world = {
    ui,
    server,
    browser,
    users: new Set(),
    async stop() {
      for (const u of [...world.users]) await u.close().catch(() => {});
      await browser.close().catch(() => {});
      await server.stop().catch(() => {});
      await ui.stop().catch(() => {});
      try { fs.rmSync(server.work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
    },
  };
  return world;
}

/** Another real server (own temp dirs and DB) allowed to be called from the same UI origin. */
export async function startExtraServer(world, { serverEnv = {} } = {}) {
  return startRealServer({
    work: fs.mkdtempSync(path.join(os.tmpdir(), 'wire-two-origin-b-')),
    extraEnv: {
      CLIENT_URL: world.ui.origin,
      JWT_SECRET: 'two-origin-test-jwt-secret-' + crypto.randomBytes(24).toString('hex'),
      EMAIL_VERIFICATION_SECRET: 'two-origin-test-email-secret-' + crypto.randomBytes(24).toString('hex'),
      // The suite must not depend on the repo's .env (which may define
      // DEFAULT_ADMIN_USER/PASS and create an admin row that shifts user IDs).
      DEFAULT_ADMIN_USER: '',
      DEFAULT_ADMIN_PASS: '',
      ...serverEnv,
    },
  });
}

let userCounter = 0;
export const uniqueName = (prefix = 'u') => `${prefix}${Date.now().toString(36).slice(-5)}${(userCounter++).toString(36)}${crypto.randomBytes(2).toString('hex')}`;

/**
 * One user = one browser CONTEXT = one page, with the request log, the page
 * error log and the WebSocket log attached from the first byte.
 *
 * wireHost:
 *   undefined          -> { serverEndpoint: world.server.origin }
 *   null (explicit)    -> NOT injected (web / same-origin mode)
 *   anything else      -> injected as given
 */
export async function newUser(world, label, {
  wireHost,
  entryOrigin = world.ui.origin,
  viewport = { width: 1280, height: 900 },
  onNewDocument = null,
  downloadDir = null,
  blockWebSocket = false,
  grantMedia = false,
  context = null,
  serverOrigin = world.server.origin,
} = {}) {
  // `context`: open another PAGE in an existing user's context (same cookies, localStorage and IndexedDB).
  const ctx = context || await world.browser.createBrowserContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);
  await page.setViewport(viewport);

  const allowed = new Set([world.ui.origin, serverOrigin]);
  const log = { requests: [], websockets: [], pageErrors: [], consoleErrors: [], downloads: [] };

  page.on('request', (req) => {
    let origin = null;
    let pathname = null;
    try { const u = new URL(req.url()); origin = u.origin; pathname = u.pathname; } catch { /* keep nulls */ }
    log.requests.push({
      url: req.url(), method: req.method(), origin, pathname,
      protocol: (() => { try { return new URL(req.url()).protocol; } catch { return null; } })(),
      authorization: req.headers().authorization || null,
      resourceType: req.resourceType(),
    });
  });
  page.on('pageerror', (e) => log.pageErrors.push(e && e.message ? e.message : String(e)));
  page.on('console', (m) => { if (m.type() === 'error') log.consoleErrors.push(m.text()); });

  const cdp = await page.createCDPSession();
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketCreated', (e) => log.websockets.push(e.url));
  await attachBlackout(page, { cdp });

  if (downloadDir) {
    fs.mkdirSync(downloadDir, { recursive: true });
    const browserCdp = await world.browser.target().createCDPSession();
    await browserCdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName', downloadPath: downloadDir, eventsEnabled: true, browserContextId: ctx.id,
    });
    const names = new Map();
    browserCdp.on('Browser.downloadWillBegin', (e) => names.set(e.guid, e.suggestedFilename));
    browserCdp.on('Browser.downloadProgress', (e) => {
      if (e.state === 'completed') log.downloads.push({ guid: e.guid, name: names.get(e.guid), path: path.join(downloadDir, e.guid) });
    });
  }

  if (grantMedia) {
    await ctx.overridePermissions(entryOrigin, ['microphone']).catch(() => {});
  }

  if (wireHost !== null) {
    const value = wireHost === undefined ? { serverEndpoint: serverOrigin } : wireHost;
    await page.evaluateOnNewDocument((wh) => { window.wireHost = wh; }, JSON.parse(JSON.stringify(value)));
  }
  if (blockWebSocket) {
    await page.evaluateOnNewDocument(() => {
      // Polling-only: the browser has no WebSocket, so Socket.IO must fall back.
      Object.defineProperty(window, 'WebSocket', { configurable: true, value: undefined });
    });
  }
  if (onNewDocument) await page.evaluateOnNewDocument(onNewDocument);

  const user = {
    label, ctx, page, log, cdp, world,
    uiOrigin: world.ui.origin,
    serverOrigin,
    /** Requests the page made to origin `o`, optionally filtered by path prefix. */
    requestsTo(o, prefix = '') {
      return log.requests.filter((r) => r.origin === o && (r.pathname || '').startsWith(prefix));
    },
    resetLog() {
      log.requests.length = 0; log.websockets.length = 0; log.pageErrors.length = 0; log.consoleErrors.length = 0;
    },
    /** The three always-on invariants. */
    assertClean() {
      const uiApi = log.requests.filter((r) => r.origin === world.ui.origin
        && (r.pathname === '/api' || r.pathname.startsWith('/api/') || r.pathname === '/socket.io' || r.pathname.startsWith('/socket.io/')));
      assert.deepEqual(uiApi.map((r) => `${r.method} ${r.url}`), [], `${label}: /api or /socket.io request reached the UI origin`);
      const uiWs = log.websockets.filter((u) => { try { return new URL(u).origin.replace(/^ws/, 'http') === world.ui.origin; } catch { return true; } });
      assert.deepEqual(uiWs, [], `${label}: WebSocket opened against the UI origin`);
      const stray = log.requests.filter((r) => {
        if (r.protocol === 'data:' || r.protocol === 'blob:' || r.protocol === 'about:') return false;
        return !allowed.has(r.origin);
      });
      assert.deepEqual(stray.map((r) => `${r.method} ${r.url}`), [], `${label}: request to an origin other than the UI or the server`);
      const strayWs = log.websockets.filter((u) => { try { return !allowed.has(new URL(u).origin.replace(/^ws/, 'http')); } catch { return true; } });
      assert.deepEqual(strayWs, [], `${label}: WebSocket to an unexpected origin`);
      assert.deepEqual(log.pageErrors, [], `${label}: uncaught page error`);
    },
    async close() {
      world.users.delete(user);
      if (context) await page.close().catch(() => {});
      else await ctx.close().catch(() => {});
    },
  };
  world.users.add(user);

  if (entryOrigin) await page.goto(entryOrigin, { waitUntil: 'domcontentloaded' });
  return user;
}

// ---------------------------------------------------------------- UI flows

export async function clickReal(page, selector, { timeout = 15000 } = {}) {
  await until(async () => {
    try {
      const h = await page.waitForSelector(selector, { timeout: 2000, visible: true });
      await h.click();
      return true;
    } catch { return false; }
  }, { timeout, step: 150, what: `a real click on ${selector}` });
}

/** Switch the auth card to register mode (no-op if it already is). */
async function switchAuthMode(page, want) {
  await page.waitForSelector('#auth-username', { timeout: 30000 });
  const isRegister = await page.evaluate(() => !!document.getElementById('auth-email'));
  if ((want === 'register') === isRegister) return;
  await clickReal(page, '#switch-auth');
  await until(async () => (await page.evaluate(() => !!document.getElementById('auth-email'))) === (want === 'register'), { what: `the auth card to be in ${want} mode` });
}

let xffCounter = 0;

/**
 * The server rate-limits registration to 5 per client IP per 15 minutes
 * (middleware/rateLimiter.js, hard-coded). A real server bound to 127.0.0.1
 * trusts X-Forwarded-For (middleware/ipRestrict.js), so each test user registers
 * from its own client address. The header is added to the register POST only, by
 * a short-lived interception that is switched off again straight away.
 */
async function withDistinctClientIp(page, fn) {
  const n = (xffCounter++) + 1;
  const ip = `10.${(n >> 8) & 255}.${n & 255}.${(process.pid % 200) + 1}`;
  const handler = (req) => {
    if (req.isInterceptResolutionHandled()) return;
    if (req.method() === 'POST' && /\/api\/auth\/register$/.test(new URL(req.url()).pathname)) {
      req.continue({ headers: { ...req.headers(), 'x-forwarded-for': ip } });
    } else {
      req.continue();
    }
  };
  await page.setRequestInterception(true);
  page.on('request', handler);
  try { return await fn(); } finally {
    page.off('request', handler);
    await page.setRequestInterception(false).catch(() => {});
  }
}

/** Register through the real form. Resolves when the app (nav) is shown. */
export async function registerThroughUi(user, username, password = UI_PASSWORD) {
  const { page } = user;
  await switchAuthMode(page, 'register');
  await page.type('#auth-username', username);
  await page.type('#auth-email', `${username}@example.com`);
  await page.type('#auth-password', password);
  await page.type('#auth-password-confirm', password);
  let uiError = null;
  await withDistinctClientIp(page, async () => {
    await page.click('#auth-form button[type="submit"], #auth-form button');
    await until(async () => {
      if (await page.$('.nav-link')) return true;
      const err = await page.evaluate(() => {
        const e = document.getElementById('auth-error');
        return e && e.textContent.trim() ? e.textContent.trim() : null;
      });
      if (err) { uiError = err; return true; }
      return false;
    }, { timeout: 90000, what: 'registration to finish and the app to appear' });
  });
  if (uiError) throw new Error(`registration error shown by the UI: ${uiError}`);
}

export async function loginThroughUi(user, username, password = UI_PASSWORD, { remember = false } = {}) {
  const { page } = user;
  await switchAuthMode(page, 'login');
  await page.type('#auth-username', username);
  await page.type('#auth-password', password);
  if (remember) {
    await page.waitForSelector('#auth-remember-me');
    if (!(await page.$eval('#auth-remember-me', (c) => c.checked))) await page.click('#auth-remember-me');
  }
  await page.click('#auth-form button[type="submit"], #auth-form button');
  await page.waitForSelector('.nav-link', { timeout: 90000 });
}

/** Raw keys of one IndexedDB object store as the page sees them (null when the store does not exist). */
export function idbKeys(page, dbName, storeName) {
  return page.evaluate((d, st) => new Promise((resolve) => {
    const req = indexedDB.open(d);
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(st)) { db.close(); resolve(null); return; }
      const q = db.transaction(st).objectStore(st).getAllKeys();
      q.onsuccess = () => { db.close(); resolve(q.result.map(String)); };
      q.onerror = () => { db.close(); resolve(null); };
    };
  }), dbName, storeName);
}

/** A localStorage JSON object, or {} when absent. */
export const lsJson = (page, key) => page.evaluate((k) => { try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch { return {}; } }, key);

/**
 * The localStorage key the app stores the session token under: per-server
 * scoped (`token::<server endpoint>`), so a token minted for one server is
 * never sent to another (public/js/core/auth.js, tokenStorageKey).
 */
export const tokenStorageKey = (serverOrigin) => `token::${serverOrigin}`;

/** The session token this page holds in localStorage, or null. */
export const lsToken = (page, serverOrigin) =>
  page.evaluate((k) => { try { return localStorage.getItem(k); } catch { return null; } }, tokenStorageKey(serverOrigin));

/** After a reload the session survives but the E2EE identity is locked: type the password. */
export async function unlockThroughUi(user, password = UI_PASSWORD) {
  const { page } = user;
  await page.waitForSelector('#unlock-password', { timeout: 60000 });
  await page.type('#unlock-password', password);
  await page.click('#unlock-form button[type="submit"]');
  await page.waitForSelector('.nav-link', { timeout: 60000 });
}

/** The Socket.IO transport the page is really using right now. */
export const socketTransport = (page) => page.evaluate(async () => (await import('/js/core/socket.js')).getSocket()?.io?.engine?.transport?.name || null);

/** Both users registered through the UI, in separate contexts, with sockets connected. */
export async function twoUsers(world, opts = {}) {
  const alice = await newUser(world, 'alice', opts.alice || {});
  const bob = await newUser(world, 'bob', opts.bob || {});
  const names = { alice: uniqueName('al'), bob: uniqueName('bo') };
  await registerThroughUi(alice, names.alice);
  await registerThroughUi(bob, names.bob);
  await socketReady(alice.page);
  await socketReady(bob.page);
  return { alice, bob, names };
}

export async function socketReady(page, timeout = 30000) {
  return until(
    () => page.evaluate(async () => (await import('/js/core/socket.js')).getSocket()?.connected === true),
    { timeout, step: 200, what: 'the Socket.IO connection' },
  );
}

/** The REST session this page holds (token from the live module graph, not localStorage). */
export async function sessionOf(user) {
  const info = await user.page.evaluate(async () => {
    const auth = await import('/js/core/auth.js');
    return { token: auth.getToken() };
  });
  if (!info.token) throw new Error(`${user.label}: no session token in the page`);
  const call = async (p, opts = {}) => {
    const res = await fetch(`${user.serverOrigin}${p}`, {
      ...opts,
      headers: {
        ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${info.token}`,
        ...(String(p).startsWith('/api/groups') ? { 'X-Wire-Group-Proto': String(groupProtoMin()) } : {}),
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body, headers: res.headers };
  };
  const me = await call('/api/me/');
  if (me.status !== 200) throw new Error(`${user.label}: /api/me/ answered ${me.status}`);
  const u = me.body.user || me.body;
  return { token: info.token, id: u.id, username: u.username, api: call };
}

let _groupProto = null;
function groupProtoMin() {
  if (_groupProto === null) {
    const req = createRequire(import.meta.url);
    _groupProto = req(path.join(ROOT, 'middleware', 'groupProtocol.js')).GROUP_PROTOCOL_MIN;
  }
  return _groupProto;
}

// ---------------------------------------------------------------- DM / group UI flows

/** Messages tab -> + -> New message -> the person's row, all real clicks. */
export async function startDmThroughUi(page, peerUsername) {
  await clickReal(page, '.nav-link[data-view="messages"]');
  await page.waitForSelector('.dm-layout', { timeout: 20000 });
  await clickReal(page, '#new-chat-fab');
  await clickReal(page, '[data-fab-action="message"]');
  await page.waitForSelector('#dm-picker-list', { timeout: 20000 });
  await until(async () => {
    const names = await page.$$eval('.dm-picker-row', (rows) => rows.map((r) => r.dataset.username));
    return names.includes(peerUsername);
  }, { what: `${peerUsername} in the new-message picker` });
  await page.$$eval('.dm-picker-row', (rows, name) => rows.find((r) => r.dataset.username === name).click(), peerUsername);
  await page.waitForSelector('#dm-input', { timeout: 20000 });
  await until(() => page.evaluate(() => !document.querySelector('#dm-messages .loading-state')), { what: 'the thread to finish loading' });
}

export async function sendDmText(page, text) {
  await page.click('#dm-input');
  await page.type('#dm-input', text);
  await page.click('[data-action="dm-send"]');
  await until(() => page.$eval('#dm-input', (e) => e.value === ''), { what: `the composer to send ${JSON.stringify(text)}` });
}

export const threadText = (page) => page.evaluate(() => document.getElementById('dm-messages')?.innerText || '');


// ---------------------------------------------------------------- legacy seeding

/**
 * A pre-encryption ("legacy") DM attachment row: the UI cannot create one, since
 * every new attachment is sealed. The file goes into the temp DM upload dir and
 * the row into the temp DB, never anywhere else. Such a row is shown (marked
 * "Not encrypted") to a contact with no sealed history, and its media goes
 * through the scoped token URL path.
 */
export function seedLegacyDmAttachment(server, { from, to, name, mime, bytes, voice = false }) {
  const req = createRequire(import.meta.url);
  const Database = req(path.join(ROOT, 'node_modules', 'better-sqlite3'));
  const stored = `legacy-${crypto.randomBytes(8).toString('hex')}${path.extname(name)}`;
  fs.writeFileSync(path.join(server.dirs.dm, stored), bytes);
  const db = new Database(server.dbPath, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 5000');
    const info = db.prepare(
      `INSERT INTO direct_messages (sender_id, recipient_id, content, created_at, attachment_path, attachment_name, attachment_size, attachment_mime, is_voice_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(from, to, '', new Date().toISOString(), stored, name, bytes.length, mime, voice ? 1 : 0);
    return Number(info.lastInsertRowid);
  } finally { db.close(); }
}

// ---------------------------------------------------------------- test wrapper

/**
 * Registers a node:test test that gets a per-test scope: every user it creates
 * is closed afterwards, the UI server hit log is reset first, and the three
 * invariants are asserted for every user once the body finished. A failing test
 * never leaves a context open or a log behind for the next one.
 */
export function defineWorldTests(getWorld) {
  return function e2e(name, optionsOrFn, maybeFn) {
    const options = typeof optionsOrFn === 'function' ? {} : optionsOrFn;
    const fn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn;
    return test(name, { timeout: 240000, ...options }, async (t) => {
      const world = getWorld();
      world.ui.resetHits();
      const before = new Set(world.users);
      try {
        await fn({ world, t, newUser: (label, o) => newUser(world, label, o), twoUsers: (o) => twoUsers(world, o) });
        for (const u of world.users) {
          if (!before.has(u)) u.assertClean();
        }
        assert.deepEqual(world.ui.hits, [], 'the UI origin must never receive /api or /socket.io requests');
      } finally {
        for (const u of [...world.users]) if (!before.has(u)) await u.close();
      }
    });
  };
}

// ---------------------------------------------------------------- fixtures

export function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeFixture(dir, name, bytes) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, bytes);
  return p;
}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** A valid PNG of `w` x `h` with deterministic, non-trivial pixels (RGB, zlib via node). */
export async function pngBytes(w = 64, h = 48) {
  const zlib = await import('node:zlib');
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = (x * 255 / w) | 0; raw[o + 1] = (y * 255 / h) | 0; raw[o + 2] = ((x + y) * 3) & 255;
    }
  }
  const crcTable = [...Array(256)].map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 16-bit PCM mono WAV, a sine tone. Decodable by every Chromium build. */
export function wavBytes({ seconds = 1.5, rate = 8000, freq = 440 } = {}) {
  const n = Math.floor(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 12000), 44 + i * 2);
  return b;
}

/**
 * A short VP8 WebM, recorded in the browser itself from an animated canvas
 * (no ffmpeg, no binary fixture). Returns null when this browser cannot
 * record/decode VP8, so the caller can SKIP the decode test with a reason.
 */
export async function recordWebmVideo(page, ms = 1500) {
  const b64 = await page.evaluate(async (duration) => {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported('video/webm;codecs=vp8')) return null;
    const canvas = document.createElement('canvas');
    canvas.width = 160; canvas.height = 120;
    const g = canvas.getContext('2d');
    let frame = 0;
    const timer = setInterval(() => {
      g.fillStyle = `hsl(${(frame * 25) % 360} 80% 50%)`; g.fillRect(0, 0, 160, 120);
      g.fillStyle = '#fff'; g.fillRect((frame * 9) % 140, 40, 20, 40); frame++;
    }, 40);
    const rec = new MediaRecorder(canvas.captureStream(25), { mimeType: 'video/webm;codecs=vp8' });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.start(200);
    await new Promise((r) => setTimeout(r, duration));
    await new Promise((r) => { rec.onstop = r; rec.stop(); });
    clearInterval(timer);
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }, ms);
  return b64 ? Buffer.from(b64, 'base64') : null;
}

/** Whether this page's browser can decode `type` (e.g. 'video/webm; codecs="vp8"'). */
export async function canDecode(page, kind, type) {
  return page.evaluate((k, t) => !!document.createElement(k).canPlayType(t), kind, type);
}
