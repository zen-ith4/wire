#!/usr/bin/env node
// Live acceptance suite for certificate pinning (SPKI) in the bundled Electron
// client — roadmap 10.2.
//
// Runs REAL Electron under xvfb (never the user's display) against local
// HTTPS + socket.io servers whose certificates are generated per run:
//
//   * correct key accepted (HTTP fetch + WSS namespace open)
//   * correct key but expired / not-yet-valid / wrong-IP certificate accepted
//   * different key rejected; connect screen shows a BLOCKING state with no
//     accept button; pasting the presented pin connects
//   * self-signed with no pin refused (no accept button, nothing saved)
//   * DEFAULT (server-loaded) mode against the same server: refused even with
//     a stored pin (CONTROL pair printed side by side)
//   * another (unpinned) origin on the pinned session's session still gets
//     normal Chromium verification
//   * pin change restarts the app once (cache flush) while the STABLE origin
//     partition keeps localStorage/IndexedDB intact: markers are proven to
//     survive a re-pin, a first pin, and "forget server"
//   * cache proof both ways: the old key is rejected after a re-pin, and a
//     previously rejected certificate is accepted after pasting its pin
//   * a wrong pasted pin never restarts the app and never touches the stored
//     pin / real session (probe isolation)
//
// This suite is NOT part of `npm test` (it needs a real Electron + xvfb plus
// openssl/certutil for the CA-trust scenario).
// The whole suite re-executes itself under `xvfb-run -a` (never the user's
// display) because app.relaunch() must keep the same throwaway X server alive.
// Run with:  cd electron-client && node e2e/run-spki-pinning-test.js
// Exit:      0 = every assertion passed, 1 = at least one failed.
//
// Last run: 2026-12-14 on Electron 45.4.1 (xvfb-run -a, Linux). See
// docs/TLS_PINNING_DESIGN.md "Acceptance tests".
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ELECTRON = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron');
const MAIN_JS = path.join(__dirname, '..', 'main.js');
const { makeCertificates, makeCaTrustedServer } = require('./spki-certs.js');
const { startPinServer } = require('./spki-server.js');

const PINS_FILE = 'pins.json';
const CONFIG_FILE = 'server-config.json';

const RUN_ID = 'spki-' + process.pid;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-spki-e2e-'));
const children = new Set();
const servers = new Set();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function makeReporter() {
  const rows = [];
  const matrix = [];
  const check = (name, condition, detail) => {
    rows.push({ name, ok: !!condition, detail: detail || '' });
    console.log('  ' + (condition ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + detail : ''));
    return !!condition;
  };
  const observe = (scenario, mode, expected, observed, ok) => {
    matrix.push({ scenario, mode, expected, observed, ok: !!ok });
  };
  const section = (title) => console.log('\n=== ' + title + ' ===');
  const summary = () => {
    const failed = rows.filter((r) => !r.ok);
    console.log('\n=== OBSERVED MATRIX ===');
    const pad = (s, n) => String(s).padEnd(n);
    console.log(pad('scenario', 30) + ' ' + pad('mode', 18) + ' ' + pad('expected', 36) + ' ' + pad('observed', 44) + ' result');
    console.log('-'.repeat(140));
    for (const m of matrix) {
      console.log(
        pad(m.scenario, 30) + ' ' + pad(m.mode, 18) + ' ' + pad(m.expected, 36) + ' ' + pad(m.observed, 44) +
          ' ' + (m.ok ? 'PASS' : 'FAIL')
      );
    }
    console.log(
      '\nE2E: ' + (rows.length - failed.length) + ' passed / ' + rows.length + ' total, ' +
        failed.length + ' failed'
    );
    return failed.length;
  };
  return { check, observe, section, summary };
}

function captureOutput(child) {
  const lines = [];
  let buffer = '';
  const onData = (chunk) => {
    buffer += chunk.toString();
    const parts = buffer.split('\n');
    buffer = parts.pop();
    for (const line of parts) {
      lines.push(line);
      if (process.env.E2E_VERBOSE === '1') console.log('    | ' + line);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  return {
    lines,
    text: () => lines.join('\n'),
    has: (needle) => lines.some((l) => l.includes(needle)),
    count: (needle) => lines.filter((l) => l.includes(needle)).length,
    flush: () => {
      if (buffer) {
        lines.push(buffer);
        buffer = '';
      }
    },
  };
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch {
      // keep polling
    }
    await sleep(250);
  }
  throw new Error('timed out waiting for ' + label);
}

function killTree(child) {
  if (!child || child.killed) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }, 1500).unref();
}

function waitForExit(child, timeoutMs) {
  return Promise.race([
    new Promise((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal, timedOut: false }));
    }),
    sleep(timeoutMs).then(() => ({ code: null, signal: null, timedOut: true })),
  ]);
}

// ---------------------------------------------------------------------------
// CDP
// ---------------------------------------------------------------------------

async function cdpTargets(port) {
  const res = await fetch('http://127.0.0.1:' + port + '/json/list');
  if (!res.ok) throw new Error('CDP /json/list returned ' + res.status);
  return res.json();
}

async function waitForTarget(cdpPort, predicate, timeoutMs, label) {
  return waitFor(async () => {
    const targets = await cdpTargets(cdpPort);
    return targets.find((t) => t.type === 'page' && predicate(t)) || null;
  }, timeoutMs, label);
}

function cdpEvaluate(wsUrl, expression, timeoutMs) {
  const budget = timeoutMs || 25000;
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('CDP evaluate timed out after ' + budget + 'ms'));
    }, budget);
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(value);
    };
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      }));
    };
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id !== 1) return;
      if (msg.error) return finish(new Error('CDP error: ' + JSON.stringify(msg.error)));
      const result = msg.result || {};
      if (result.exceptionDetails) {
        const ex = result.exceptionDetails.exception;
        return finish(new Error('page exception: ' + ((ex && ex.description) || result.exceptionDetails.text)));
      }
      finish(null, result.result ? result.result.value : undefined);
    };
    ws.onerror = () => finish(new Error('CDP websocket error'));
  });
}

function evaluateOnTarget(target, expression, timeoutMs) {
  return cdpEvaluate(target.webSocketDebuggerUrl, expression, timeoutMs);
}

async function waitForPageReady(target, timeoutMs) {
  return waitFor(async () => {
    try {
      return (await cdpEvaluate(target.webSocketDebuggerUrl, 'document.readyState', 5000)) === 'complete';
    } catch {
      return false;
    }
  }, timeoutMs, 'page ready');
}

// ---------------------------------------------------------------------------
// Electron process
// ---------------------------------------------------------------------------

function electronEnv(extraEnv) {
  const env = { ...process.env, WIRE_E2E: '1', ...(extraEnv || {}) };
  delete env.WAYLAND_DISPLAY;
  delete env.ELECTRON_FORCE_IS_PACKAGED;
  delete env.ELECTRON_IS_DEV;
  return env;
}

function userDataDir(name) {
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Processes belonging to this run's temp user-data dir (the original Electron
// and any process app.relaunch() started). Used for cleanup + the leftover
// check; nothing outside this run is ever touched.
function electronPidsForUserData(userData) {
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    return out.split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes('--user-data-dir=' + userData) && line.includes('electron'))
      .map((line) => Number(line.split(/\s+/)[0]))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

async function waitForNoProcessesForUserData(userData, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (electronPidsForUserData(userData).length === 0) return [];
    await sleep(200);
  }
  return electronPidsForUserData(userData);
}

async function launchApp({ userData, bundled, extraEnv }) {
  const cdpPort = await findFreePort();
  const args = [
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--disable-software-rasterizer',
    '--disable-features=VizDisplayCompositor,GpuProcess',
    '--ozone-platform=x11',
    '--no-sandbox',
    '--password-store=basic',
    '--remote-debugging-port=' + cdpPort,
    '--user-data-dir=' + userData,
  ];
  if (bundled) args.push('--wire-bundled-client');
  args.push(MAIN_JS);

  // The suite itself runs under `xvfb-run -a` (see main entry), so every
  // Electron process — including the one app.relaunch() starts — inherits the
  // throwaway X server. A stray direct run without that wrapper is refused:
  // no Electron window may ever touch the real display.
  if (process.env.WIRE_E2E_UNDER_XVFB !== '1' && process.env.WIRE_E2E_USE_REAL_DISPLAY !== '1') {
    throw new Error('run this suite via xvfb-run (the runner re-executes itself automatically)');
  }
  const child = spawn(ELECTRON, args, {
    cwd: path.join(__dirname, '..'),
    env: electronEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  children.add(child);
  const out = captureOutput(child);
  const timer = setTimeout(() => {
    console.error('  CHILD TIMEOUT: electron after 180000ms');
    killTree(child);
  }, 180000);
  timer.unref();
  child.on('exit', () => {
    clearTimeout(timer);
    children.delete(child);
  });
  await waitFor(async () => {
    try { return (await cdpTargets(cdpPort)).length > 0; } catch { return false; }
  }, 20000, 'CDP on port ' + cdpPort);
  return { child, cdpPort, out, userData };
}

// Ask Chromium to shut down through CDP (Browser.close) first: a clean exit
// flushes LevelDB (localStorage/IndexedDB) to disk, so a marker written right
// before a phase ends cannot be lost because SIGTERM killed the process before
// its storage was flushed. If CDP is gone, fall back to signals.
async function requestGracefulClose(app) {
  try {
    const targets = await cdpTargets(app.cdpPort);
    const target = targets.find((t) => t.type === 'page');
    if (!target) return false;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        resolve();
      };
      const timer = setTimeout(finish, 3000);
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      ws.onmessage = () => finish();
      ws.onerror = () => finish();
      ws.onclose = () => finish();
    });
    await waitForNoProcessesForUserData(app.userData, 10000);
    return true;
  } catch {
    return false;
  }
}

async function stopApp(app) {
  if (!app) return;
  await requestGracefulClose(app);
  if (app.child && !app.child.killed && app.child.exitCode === null && app.child.signalCode === null) {
    killTree(app.child);
    const exit = await waitForExit(app.child, 15000);
    if (exit.timedOut) {
      try { process.kill(-app.child.pid, 'SIGKILL'); } catch { /* ignore */ }
      await waitForExit(app.child, 5000);
    }
  }
  // The relaunched process (if any) is not our child; find it by its temp
  // user-data dir and stop only those PIDs.
  let pids = electronPidsForUserData(app.userData);
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
  }
  pids = await waitForNoProcessesForUserData(app.userData, 8000);
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  const leftover = await waitForNoProcessesForUserData(app.userData, 5000);
  if (leftover.length) {
    throw new Error('leftover Electron processes for ' + app.userData + ': ' + leftover.join(','));
  }
}

async function waitForConnectScreen(cdpPort, timeoutMs = 20000) {
  const target = await waitForTarget(
    cdpPort,
    (t) => t.url.includes('/renderer/connect.html'),
    timeoutMs,
    'connect screen'
  );
  await waitForPageReady(target, timeoutMs);
  return target;
}

async function waitForAppWindow(cdpPort, timeoutMs = 30000) {
  const target = await waitForTarget(
    cdpPort,
    (t) => t.url.startsWith('wire-bundled://app/'),
    timeoutMs,
    'bundled app window'
  );
  await waitForPageReady(target, timeoutMs).catch(() => {});
  return target;
}

// Fill the connect screen and submit the real form (same code path a user
// takes). Returns nothing; the caller observes the outcome.
async function submitConnect(connectTarget, address, pin) {
  const script = `(function(){
    const a = document.getElementById('address');
    const p = document.getElementById('pin');
    a.value = ${JSON.stringify(address)};
    p.value = ${JSON.stringify(pin)};
    document.getElementById('connect-form').requestSubmit();
    return { pinHidden: p.hidden };
  })()`;
  return evaluateOnTarget(connectTarget, script);
}

function readConnectStateScript() {
  return `(function(){
    const err = document.querySelector('.status-line.error');
    const info = document.querySelector('.status-line.info');
    const block = document.getElementById('pin-block');
    const pinField = document.getElementById('pin');
    return {
      error: err ? err.textContent.trim() : '',
      connecting: !!info,
      pinFieldHidden: pinField ? pinField.hidden : null,
      blockHidden: block ? block.hidden : true,
      blockTitle: block && block.querySelector('.pin-block-title') ? block.querySelector('.pin-block-title').textContent.trim() : '',
      pins: block ? Array.from(block.querySelectorAll('.pin-value')).map((e) => e.textContent.trim()) : [],
      blockButtons: block ? block.querySelectorAll('button').length : 0,
      blockLinks: block ? block.querySelectorAll('a').length : 0,
      bodyText: document.body ? document.body.innerText : '',
    };
  })()`;
}

/**
 * Wait until the connect attempt finishes: either the bundled app window
 * appears (accepted) or the connect screen shows an error (refused).
 */
async function waitConnectOutcome({ cdpPort, connectTarget, timeoutMs = 25000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await cdpTargets(cdpPort);
      const app = targets.find((t) => t.type === 'page' && t.url.startsWith('wire-bundled://app/'));
      if (app) {
        await waitForPageReady(app, 10000).catch(() => {});
        return { kind: 'app', target: app };
      }
    } catch {
      // CDP may be briefly unavailable while the window is recreated
    }
    try {
      const state = await evaluateOnTarget(connectTarget, readConnectStateScript(), 5000);
      if (state && state.error && !state.connecting) {
        return { kind: 'refused', state };
      }
    } catch {
      // target may be navigating
    }
    await sleep(250);
  }
  throw new Error('connect attempt did not finish (no app window, no error state)');
}

async function readConnectState(connectTarget) {
  return evaluateOnTarget(connectTarget, readConnectStateScript(), 8000);
}

async function fetchApiStatus(appTarget, origin) {
  return evaluateOnTarget(
    appTarget,
    `fetch(${JSON.stringify(origin + '/api/version')}).then((r) => r.status).catch((e) => 'fetch-error:' + e.message)`,
    15000
  );
}

// Wait for the one-time restart that applies a saved/removed fingerprint, then
// for the relaunched connect screen (no server configured / forgotten).
async function waitForRestartAndConnect(app, { timeoutMs = 60000 } = {}) {
  if (app.child.exitCode === null && app.child.signalCode === null) {
    const exit = await waitForExit(app.child, 30000);
    if (exit.timedOut) throw new Error('app did not exit for the pin-change restart');
  }
  return waitForConnectScreen(app.cdpPort, timeoutMs);
}

// Wait for the one-time restart that applies a saved/removed fingerprint, then
// for the relaunched Electron app window. The relaunched process inherits the
// throwaway X server from the outer xvfb-run wrapper and reuses the same CDP
// port and user-data dir.
async function waitForRestartAndApp(app, { timeoutMs = 60000 } = {}) {
  if (app.child.exitCode === null && app.child.signalCode === null) {
    const exit = await waitForExit(app.child, 30000);
    if (exit.timedOut) throw new Error('app did not exit for the pin-change restart');
  }
  const target = await waitForTarget(
    app.cdpPort,
    (t) => t.url.startsWith('wire-bundled://app/'),
    timeoutMs,
    'relaunched app window'
  );
  await waitForPageReady(target, 20000).catch(() => {});
  return target;
}

// ---------------------------------------------------------------------------
// Origin storage markers: prove a pin change / restart never moves or wipes
// the stable partition's localStorage or IndexedDB.
// ---------------------------------------------------------------------------

const MARKER_VALUES = {
  local: 'marker-local-A',
  idb: 'marker-idb-A',
  peerTrust: 'peer-trust-A',
};

function markerWriteScript() {
  return `(async () => {
    const openDb = (dbName, storeName) => new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(storeName)) {
          req.result.createObjectStore(storeName);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const put = async (dbName, storeName, key, value) => {
      const db = await openDb(dbName, storeName);
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    };
    localStorage.setItem('wire-e2e-marker', ${JSON.stringify(MARKER_VALUES.local)});
    await put('wire-e2e-marker-db', 'markers', 'k', ${JSON.stringify(MARKER_VALUES.idb)});
    // Same DB/store name as the real peer-trust store, plain marker value:
    // demonstrates that a trust-event database in this partition survives.
    await put('wire-peer-trust', 'peer-pins', 'e2e-marker', ${JSON.stringify(MARKER_VALUES.peerTrust)});
    return { local: localStorage.getItem('wire-e2e-marker') };
  })()`;
}

function markerReadScript() {
  return `(async () => {
    const get = (dbName, storeName, key) => new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(storeName)) {
          req.result.createObjectStore(storeName);
        }
      };
      req.onsuccess = () => {
        try {
          const tx = req.result.transaction(storeName, 'readonly');
          const r = tx.objectStore(storeName).get(key);
          r.onsuccess = () => resolve(r.result === undefined ? null : r.result);
          r.onerror = () => reject(r.error);
        } catch (e) { reject(e); }
      };
      req.onerror = () => reject(req.error);
    });
    return {
      local: localStorage.getItem('wire-e2e-marker'),
      idb: await get('wire-e2e-marker-db', 'markers', 'k'),
      peerTrust: await get('wire-peer-trust', 'peer-pins', 'e2e-marker'),
    };
  })()`;
}

async function writeStorageMarkers(appTarget) {
  const result = await evaluateOnTarget(appTarget, markerWriteScript(), 20000);
  const readBack = await readStorageMarkers(appTarget);
  if (!markersSurvived(readBack)) {
    throw new Error('storage markers are not readable in the page right after writing: ' +
      markerDetail(readBack));
  }
  return result;
}

async function readStorageMarkers(appTarget) {
  return evaluateOnTarget(appTarget, markerReadScript(), 20000);
}

function markersSurvived(markers) {
  return !!markers &&
    markers.local === MARKER_VALUES.local &&
    markers.idb === MARKER_VALUES.idb &&
    markers.peerTrust === MARKER_VALUES.peerTrust;
}

function markerDetail(markers) {
  return JSON.stringify(markers);
}

// Chromium stores persistent partitions under <userData>/Partitions. The
// server's partition directory name must be identical before and after a pin
// change (storage never moves).
function partitionDirs(userData) {
  try {
    return fs.readdirSync(path.join(userData, 'Partitions'))
      .filter((name) => name.includes('wire-server'))
      .sort();
  } catch {
    return [];
  }
}

// Full Engine.IO + socket.io namespace open over wss. Proves the TLS handshake
// on the pinned session actually carried application WebSocket traffic.
async function openSocketIo(appTarget, origin) {
  const script = `new Promise((resolve, reject) => {
    try {
      const u = new URL(${JSON.stringify(origin)});
      const url = 'wss://' + u.host + '/socket.io/?EIO=4&transport=websocket';
      const ws = new WebSocket(url);
      const seen = [];
      const timer = setTimeout(() => {
        try { ws.close(); } catch (e) {}
        reject(new Error('socket.io timeout; seen=' + seen.join(',')));
      }, 10000);
      ws.onmessage = (event) => {
        const data = String(event.data);
        seen.push(data.slice(0, 2));
        if (data.startsWith('0')) ws.send('40');
        else if (data.startsWith('40')) {
          clearTimeout(timer);
          ws.close();
          resolve('namespace-open');
        }
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('socket.io websocket error')); };
    } catch (e) { reject(e); }
  })`;
  return evaluateOnTarget(appTarget, script, 20000);
}

// ---------------------------------------------------------------------------
// User-data inspection
// ---------------------------------------------------------------------------

function readJsonFile(userData, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(userData, name), 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Scenario helpers
// ---------------------------------------------------------------------------

async function startServer(variant, { host = '127.0.0.1', port = 0 } = {}) {
  const server = await startPinServer({
    cert: variant.cert,
    key: variant.key,
    host,
    port,
  });
  servers.add(server);
  return server;
}

async function stopServer(server) {
  if (!server) return;
  servers.delete(server);
  await server.close().catch(() => {});
}

const reporter = makeReporter();
const { check, observe, section } = reporter;

async function bundledAcceptCase({ name, scenario, variant, pin, port, host = '127.0.0.1', extraAssert }) {
  const server = await startServer(variant, { host, port });
  let app = null;
  try {
    const userData = userDataDir(RUN_ID + '-' + name);
    app = await launchApp({ userData, bundled: true });
    const connect = await waitForConnectScreen(app.cdpPort);
    await submitConnect(connect, server.origin, pin);
    const outcome = await waitConnectOutcome({ cdpPort: app.cdpPort, connectTarget: connect });
    if (outcome.kind !== 'app') {
      observe(scenario, 'bundled', 'pinned key accepted', 'refused: ' + outcome.state.error, false);
      check(scenario + ': pinned key accepted', false, 'refused: ' + outcome.state.error);
      return;
    }
    const httpStatus = await fetchApiStatus(outcome.target, server.origin);
    const socket = await openSocketIo(outcome.target, server.origin);
    await sleep(300);
    const socketSeen = server.socketConnections >= 1;
    const ok = httpStatus === 200 && socket === 'namespace-open' && socketSeen;
    observe(
      scenario, 'bundled', 'pin accepted + HTTP 200 + WSS open',
      'http=' + httpStatus + ' wss=' + socket + ' serverSockets=' + server.socketConnections, ok
    );
    check(scenario + ': HTTP /api/version reachable', httpStatus === 200, 'status=' + httpStatus);
    check(scenario + ': socket.io namespace opens over WSS', socket === 'namespace-open', 'result=' + socket);
    check(scenario + ': server saw the socket connection', socketSeen, 'connections=' + server.socketConnections);
    if (extraAssert) await extraAssert({ app, userData, server });
  } finally {
    await stopApp(app);
    await stopServer(server);
  }
}

async function main() {
  console.log('SPKI pinning acceptance suite');
  console.log('electron: ' + ELECTRON);
  console.log('temp dir: ' + tempRoot);
  console.log('display: using xvfb-run -a (real DISPLAY is never used)');

  const { variants, pins } = await makeCertificates();
  console.log('certificates generated: valid/expired/not-yet-valid/wrong-IP share one key; differentKey has its own key');
  check('fixtures: all same-key variants have the same SPKI pin',
    pins.valid === pins.expired && pins.valid === pins.notYetValid && pins.valid === pins.wrongHost,
    pins.valid);
  check('fixtures: differentKey pin differs', pins.valid !== pins.differentKey, pins.differentKey);

  // -----------------------------------------------------------------------
  section('BUNDLED: correct key accepted (HTTP + WSS)');
  // -----------------------------------------------------------------------
  await bundledAcceptCase({
    name: 'valid',
    scenario: 'bundled valid cert',
    variant: variants.valid,
    pin: pins.valid,
  });

  // -----------------------------------------------------------------------
  section('BUNDLED: pin overrides certificate validity/name failures');
  // -----------------------------------------------------------------------
  await bundledAcceptCase({
    name: 'expired',
    scenario: 'bundled expired cert',
    variant: variants.expired,
    pin: pins.expired,
  });
  await bundledAcceptCase({
    name: 'notyet',
    scenario: 'bundled not-yet-valid cert',
    variant: variants.notYetValid,
    pin: pins.notYetValid,
  });
  await bundledAcceptCase({
    name: 'wrongip',
    scenario: 'bundled cert for wrong IP',
    variant: variants.wrongHost,
    pin: pins.wrongHost,
  });

  // -----------------------------------------------------------------------
  section('BUNDLED: different key rejected, blocking state, paste re-pins');
  // -----------------------------------------------------------------------
  {
    const server = await startServer(variants.differentKey);
    let app = null;
    try {
      const userData = userDataDir(RUN_ID + '-different-key');
      app = await launchApp({ userData, bundled: true });
      const connect = await waitForConnectScreen(app.cdpPort);
      await submitConnect(connect, server.origin, pins.valid); // old/wrong pin
      const outcome = await waitConnectOutcome({ cdpPort: app.cdpPort, connectTarget: connect });
      const refused = outcome.kind === 'refused';
      const state = refused ? outcome.state : null;
      const titleOk = refused && /Server identity changed/i.test(state.blockTitle);
      const presentedOk = refused && state.pins.includes(pins.differentKey);
      const noButtons = refused && state.blockButtons === 0 && state.blockLinks === 0;
      observe(
        'bundled different key', 'bundled', 'blocking state, no accept button',
        refused ? 'title="' + state.blockTitle + '" buttons=' + state.blockButtons : 'accepted (WRONG)', 
        refused && titleOk && noButtons
      );
      check('different key: connect is refused', refused, refused ? '' : 'app window appeared');
      check('different key: blocking title warns about identity change', titleOk, 'title=' + (state && state.blockTitle));
      check('different key: presented pin is shown', presentedOk, 'pins=' + JSON.stringify(state && state.pins));
      check('different key: no accept button/link anywhere in the block', noButtons,
        state ? 'buttons=' + state.blockButtons + ' links=' + state.blockLinks : '');
      check('different key: nothing is saved', readJsonFile(userData, PINS_FILE) === null, 'pins.json=' + JSON.stringify(readJsonFile(userData, PINS_FILE)));

      // Paste the pin the server actually presents; only that connects, and
      // the saved pin is applied by one restart (cache flush).
      await submitConnect(connect, server.origin, pins.differentKey);
      const relaunchedTarget = await waitForRestartAndApp(app);
      const httpStatus = await fetchApiStatus(relaunchedTarget, server.origin);
      check('different key: pasting the presented fingerprint connects after the pin-change restart',
        httpStatus === 200, 'http=' + httpStatus);
      check('different key: a previously rejected certificate is accepted once its pin is pasted',
        refused && httpStatus === 200, 'refused-before=' + refused + ' http=' + httpStatus);
      const saved = readJsonFile(userData, PINS_FILE);
      check('different key: new pin replaces the old one',
        saved && saved[server.origin] && saved[server.origin].spki === pins.differentKey,
        JSON.stringify(saved));
      observe('bundled different key', 'bundled', 'paste presented pin -> restart -> app + HTTP 200',
        'http=' + httpStatus, httpStatus === 200);
      observe('bundled different key', 'bundled', 'rejected cert accepted after pasting its pin',
        'refused-before=true http=' + httpStatus, refused && httpStatus === 200);
    } finally {
      await stopApp(app);
      await stopServer(server);
    }
  }

  // -----------------------------------------------------------------------
  section('BUNDLED: self-signed server, no pin -> refused, nothing saved');
  // -----------------------------------------------------------------------
  {
    const server = await startServer(variants.valid);
    let app = null;
    try {
      const userData = userDataDir(RUN_ID + '-no-pin');
      app = await launchApp({ userData, bundled: true });
      const connect = await waitForConnectScreen(app.cdpPort);
      await submitConnect(connect, server.origin, '');
      const outcome = await waitConnectOutcome({ cdpPort: app.cdpPort, connectTarget: connect });
      const refused = outcome.kind === 'refused';
      const state = refused ? outcome.state : null;
      const messageOk = refused && /administrator/i.test(state.error) && /fingerprint/i.test(state.error);
      const noButtons = refused && state.blockButtons === 0 && state.blockLinks === 0;
      observe('bundled no pin', 'bundled', 'refused, no accept button',
        refused ? 'error="' + state.error.slice(0, 60) + '…" buttons=' + state.blockButtons : 'accepted (WRONG)',
        refused && messageOk && noButtons);
      check('no pin: self-signed server is refused', refused, refused ? '' : 'app window appeared');
      check('no pin: error tells the user to ask the administrator for the fingerprint', messageOk,
        'error=' + (state && state.error));
      check('no pin: no accept button/link anywhere in the block', noButtons,
        state ? 'buttons=' + state.blockButtons + ' links=' + state.blockLinks : '');
      check('no pin: no pin and no saved server were written',
        readJsonFile(userData, PINS_FILE) === null && readJsonFile(userData, CONFIG_FILE) === null,
        'pins=' + JSON.stringify(readJsonFile(userData, PINS_FILE)) +
          ' config=' + JSON.stringify(readJsonFile(userData, CONFIG_FILE)));
    } finally {
      await stopApp(app);
      await stopServer(server);
    }
  }

  // -----------------------------------------------------------------------
  section('CONTROL PAIR: same server + stored pin, bundled vs default mode');
  // -----------------------------------------------------------------------
  let controlBundled = 'not-run';
  {
    const server = await startServer(variants.valid);
    let bundledApp = null;
    let defaultApp = null;
    try {
      // Bundled: correct pasted pin -> app + HTTP 200.
      const bundledUserData = userDataDir(RUN_ID + '-control-bundled');
      bundledApp = await launchApp({ userData: bundledUserData, bundled: true });
      const bundledConnect = await waitForConnectScreen(bundledApp.cdpPort);
      await submitConnect(bundledConnect, server.origin, pins.valid);
      const bundledOutcome = await waitConnectOutcome({
        cdpPort: bundledApp.cdpPort,
        connectTarget: bundledConnect,
      });
      const bundledHttp = bundledOutcome.kind === 'app'
        ? await fetchApiStatus(bundledOutcome.target, server.origin)
        : null;
      controlBundled = 'kind=' + bundledOutcome.kind + ' http=' + bundledHttp;
      observe('control pair', 'bundled', 'same cert + pin connects',
        controlBundled, bundledOutcome.kind === 'app' && bundledHttp === 200);
      check('control: bundled mode accepts the same server with the correct pin',
        bundledOutcome.kind === 'app' && bundledHttp === 200, controlBundled);

      // Default mode: same origin, same stored pin (seeded) -> strict CA
      // validation fails with a certificate-class error.
      const defaultUserData = userDataDir(RUN_ID + '-control-default');
      fs.writeFileSync(
        path.join(defaultUserData, PINS_FILE),
        JSON.stringify({ [server.origin]: { spki: pins.valid, pinnedAt: '2026-01-01T00:00:00.000Z', source: 'manual' } }, null, 2)
      );
      defaultApp = await launchApp({ userData: defaultUserData, bundled: false });
      const defaultConnect = await waitForConnectScreen(defaultApp.cdpPort);
      const pinHidden = await evaluateOnTarget(defaultConnect, 'document.getElementById("pin").hidden', 8000);
      const result = await evaluateOnTarget(
        defaultConnect,
        `window.wireClient.connect(${JSON.stringify(server.origin)}, '')`,
        15000
      );
      const certClass =
        result &&
        result.success === false &&
        result.code === 'CERT_UNTRUSTED' &&
        (String(result.netError || '').includes('ERR_CERT') || /certificate/i.test(String(result.error || '')));
      observe(
        'control pair', 'default (server-loaded)', 'same cert + stored pin refused',
        'success=' + (result && result.success) + ' code=' + (result && result.code) +
          ' netError=' + (result && result.netError),
        certClass
      );
      check('control: default mode refuses the same server (certificate-class error)', certClass,
        JSON.stringify(result));
      check('control: default mode never shows a fingerprint field', pinHidden === true, 'hidden=' + pinHidden);
      check('control: default mode does not save the server', readJsonFile(defaultUserData, CONFIG_FILE) === null,
        'config=' + JSON.stringify(readJsonFile(defaultUserData, CONFIG_FILE)));
      console.log('\n  CONTROL PAIR (side by side):');
      console.log('    bundled  with pin ' + pins.valid + ' -> ' + controlBundled);
      console.log('    default  same server, stored pin ignored -> success=' + (result && result.success) +
        ' code=' + (result && result.code) + ' netError=' + (result && result.netError));
    } finally {
      await stopApp(bundledApp);
      await stopApp(defaultApp);
      await stopServer(server);
    }
  }

  // -----------------------------------------------------------------------
  section('BUNDLED: unpinned other origin on the pinned session is still verified by Chromium');
  // -----------------------------------------------------------------------
  {
    const server = await startServer(variants.valid);
    const other = await startServer(variants.otherIp, { host: '127.0.0.2' });
    let app = null;
    try {
      const userData = userDataDir(RUN_ID + '-other-origin');
      app = await launchApp({ userData, bundled: true });
      const connect = await waitForConnectScreen(app.cdpPort);
      await submitConnect(connect, server.origin, pins.valid);
      const outcome = await waitConnectOutcome({ cdpPort: app.cdpPort, connectTarget: connect });
      if (outcome.kind !== 'app') {
        check('other origin: pinned origin connects first', false, JSON.stringify(outcome));
      } else {
        const pinnedProbe = await evaluateOnTarget(
          outcome.target,
          `window.wireHost.e2eProbeUrl(${JSON.stringify(server.origin + '/api/version')}, ${JSON.stringify(server.origin)})`,
          15000
        );
        const otherProbe = await evaluateOnTarget(
          outcome.target,
          `window.wireHost.e2eProbeUrl(${JSON.stringify(other.origin + '/api/version')}, ${JSON.stringify(server.origin)})`,
          15000
        );
        const otherCertError =
          otherProbe && otherProbe.ok === false && /CERT|SSL|certificate/i.test(String(otherProbe.errorCode || ''));
        observe('other origin unpinned', 'bundled', 'pinned origin ok; other origin default-verified',
          'pinned=' + (pinnedProbe && pinnedProbe.ok) + ' other=' + (otherProbe && otherProbe.errorCode),
          pinnedProbe && pinnedProbe.ok === true && otherCertError);
        check('other origin: the pinned origin itself probes successfully', pinnedProbe && pinnedProbe.ok === true,
          JSON.stringify(pinnedProbe));
        check('other origin: an unpinned host on the same session gets normal verification (cert error)',
          otherCertError, JSON.stringify(otherProbe));
      }
    } finally {
      await stopApp(app);
      await stopServer(server);
      await stopServer(other);
    }
  }

  // -----------------------------------------------------------------------
  section('BUNDLED: probe isolation — a wrong pasted pin changes nothing');
  // -----------------------------------------------------------------------
  {
    const first = await startServer(variants.valid);
    const port = first.port;
    const origin = first.origin;
    const userData = userDataDir(RUN_ID + '-probe-isolation');
    let app = null;
    let second = null;
    try {
      // Connect with the correct pin once and leave storage in the partition.
      app = await launchApp({ userData, bundled: true });
      let connect = await waitForConnectScreen(app.cdpPort);
      await submitConnect(connect, origin, pins.valid);
      let target = await waitForRestartAndApp(app);
      await writeStorageMarkers(target);
      check('probe isolation: setup connect succeeded', (await fetchApiStatus(target, origin)) === 200);
      await stopApp(app);
      app = null;

      // Server changes key; the app shows the blocking screen.
      await stopServer(first);
      second = await startServer(variants.differentKey, { port, host: '127.0.0.1' });
      app = await launchApp({ userData, bundled: true });
      connect = await waitForConnectScreen(app.cdpPort, 30000);
      const pinsBefore = JSON.stringify(readJsonFile(userData, PINS_FILE));
      const configBefore = JSON.stringify(readJsonFile(userData, CONFIG_FILE));
      const pidsBefore = electronPidsForUserData(userData);

      // Paste a syntactically valid pin that is NOT the presented key.
      const wrongPin = 'sha256/' + Buffer.alloc(32, 0x7a).toString('base64');
      await submitConnect(connect, origin, wrongPin);
      await sleep(2500); // longer than the restart delay: a restart would have happened
      const state = await readConnectState(connect);
      const refused = /does not match the key/i.test(state.error);
      check('probe isolation: wrong pasted pin is refused', refused, 'error=' + state.error);
      check('probe isolation: wrong pin is not saved',
        JSON.stringify(readJsonFile(userData, PINS_FILE)) === pinsBefore,
        'before=' + pinsBefore + ' after=' + JSON.stringify(readJsonFile(userData, PINS_FILE)));
      check('probe isolation: saved server config is untouched',
        JSON.stringify(readJsonFile(userData, CONFIG_FILE)) === configBefore);
      check('probe isolation: no restart was requested',
        app.child.exitCode === null && app.child.signalCode === null,
        'exitCode=' + app.child.exitCode + ' signal=' + app.child.signalCode);
      check('probe isolation: no new Electron process appeared',
        JSON.stringify(electronPidsForUserData(userData)) === JSON.stringify(pidsBefore),
        'before=' + JSON.stringify(pidsBefore) + ' after=' + JSON.stringify(electronPidsForUserData(userData)));

      // The real partition data is still readable after pasting the CORRECT pin.
      await submitConnect(connect, origin, pins.differentKey);
      target = await waitForRestartAndApp(app);
      const markers = await readStorageMarkers(target);
      check('probe isolation: a wrong probe leaves origin storage intact', markersSurvived(markers), markerDetail(markers));
      observe('probe isolation', 'bundled', 'wrong pin: refused, no restart, no data change',
        'refused=' + refused + ' restart=false data=' + (markersSurvived(markers) ? 'intact' : 'changed'),
        refused && markersSurvived(markers));
    } finally {
      await stopApp(app);
      await stopServer(first);
      await stopServer(second);
    }
  }

  // -----------------------------------------------------------------------
  section('BUNDLED: FIRST pin of a previously unpinned (CA-trusted) origin keeps data');
  // -----------------------------------------------------------------------
  let caFixture = null;
  {
    const userData = userDataDir(RUN_ID + '-first-pin');
    let server = null;
    let app = null;
    try {
      caFixture = await makeCaTrustedServer({ baseDir: tempRoot });
      server = await startServer({ cert: caFixture.cert, key: caFixture.key });
      app = await launchApp({ userData, bundled: true, extraEnv: { HOME: caFixture.home } });
      let connect = await waitForConnectScreen(app.cdpPort);

      // No pin, CA-trusted certificate: normal Chromium validation accepts it.
      await submitConnect(connect, server.origin, '');
      const target = await waitForAppWindow(app.cdpPort, 30000).catch(() => null);
      const httpStatus = target ? await fetchApiStatus(target, server.origin) : null;
      check('first pin: CA-trusted origin connects with NO pin stored', !!target && httpStatus === 200,
        'app=' + !!target + ' http=' + httpStatus);
      check('first pin: nothing is pinned yet', readJsonFile(userData, PINS_FILE) === null,
        JSON.stringify(readJsonFile(userData, PINS_FILE)));
      await writeStorageMarkers(target);
      const dirsBefore = partitionDirs(userData);
      check('first pin: partition directory exists while unpinned', dirsBefore.length === 1,
        JSON.stringify(dirsBefore));
      await stopApp(app);
      app = null;

      // Simulate the user opening "Change server" (connect screen) and, for the
      // first time, pinning the CA-trusted origin they already used.
      fs.rmSync(path.join(userData, CONFIG_FILE), { force: true });
      app = await launchApp({ userData, bundled: true, extraEnv: { HOME: caFixture.home } });
      connect = await waitForConnectScreen(app.cdpPort);
      await submitConnect(connect, server.origin, caFixture.pin);
      const relaunched = await waitForRestartAndApp(app);
      const markers = await readStorageMarkers(relaunched);
      const dirsAfter = partitionDirs(userData);
      const saved = readJsonFile(userData, PINS_FILE);
      check('first pin: pasting the first fingerprint connects after one restart',
        (await fetchApiStatus(relaunched, server.origin)) === 200);
      check('first pin: pin is saved', saved && saved[server.origin] && saved[server.origin].spki === caFixture.pin,
        JSON.stringify(saved));
      check('first pin: localStorage + IndexedDB markers survive the first pin',
        markersSurvived(markers), markerDetail(markers));
      check('first pin: the partition directory is unchanged (storage never moved)',
        JSON.stringify(dirsBefore) === JSON.stringify(dirsAfter),
        'before=' + JSON.stringify(dirsBefore) + ' after=' + JSON.stringify(dirsAfter));
      observe('first pin (CA-trusted)', 'bundled', 'unpinned connect -> first pin -> restart -> data survives',
        'http=200 markers=' + (markersSurvived(markers) ? 'intact' : 'lost') +
          ' partitions=' + (JSON.stringify(dirsBefore) === JSON.stringify(dirsAfter) ? 'same' : 'CHANGED'),
        markersSurvived(markers) && JSON.stringify(dirsBefore) === JSON.stringify(dirsAfter));
    } finally {
      await stopApp(app);
      await stopServer(server);
      if (caFixture) caFixture.cleanup();
    }
  }

  // -----------------------------------------------------------------------
  section('BUNDLED: re-pin keeps storage; old key rejected; forget keeps (not orphans) data');
  // -----------------------------------------------------------------------
  {
    const first = await startServer(variants.valid);
    const port = first.port;
    const origin = first.origin;
    const userData = userDataDir(RUN_ID + '-cache');
    let app = null;
    let second = null;
    try {
      // 1) First pin + storage markers.
      app = await launchApp({ userData, bundled: true });
      let connect = await waitForConnectScreen(app.cdpPort);
      await submitConnect(connect, origin, pins.valid);
      let target = await waitForRestartAndApp(app);
      check('cache: first pin connects after its restart', (await fetchApiStatus(target, origin)) === 200);
      check('cache: pin persisted', !!readJsonFile(userData, PINS_FILE)[origin],
        JSON.stringify(readJsonFile(userData, PINS_FILE)));
      await writeStorageMarkers(target);
      const dirsBefore = partitionDirs(userData);
      check('cache: partition directory exists', dirsBefore.length === 1, JSON.stringify(dirsBefore));
      await stopApp(app);
      app = null;

      // 2) A plain restart keeps the data too (no pin change involved).
      app = await launchApp({ userData, bundled: true });
      target = await waitForAppWindow(app.cdpPort, 30000).catch(() => null);
      let markers = target ? await readStorageMarkers(target) : null;
      check('cache: data survives a normal restart', markersSurvived(markers), markerDetail(markers));
      await stopApp(app);
      app = null;

      // 3) Server restarts on the same port/origin with a NEW key: the old key
      //    must be rejected despite any cached acceptance in the old process.
      await stopServer(first);
      second = await startServer(variants.differentKey, { port, host: '127.0.0.1' });
      app = await launchApp({ userData, bundled: true });
      connect = await waitForConnectScreen(app.cdpPort, 30000);
      const state = await readConnectState(connect);
      const titleOk = /Server identity changed/i.test(state.blockTitle);
      const storedShown = state.pins.includes(pins.valid);
      const presentedShown = state.pins.includes(pins.differentKey);
      const noButtons = state.blockButtons === 0 && state.blockLinks === 0;
      observe('cache: old key after re-key', 'bundled', 'old key rejected, stored vs presented',
        'title="' + state.blockTitle + '" pins=' + state.pins.length, titleOk && storedShown && presentedShown);
      check('cache: startup after key change shows the blocking connect screen', titleOk,
        'title=' + state.blockTitle + ' body=' + state.bodyText.slice(0, 80));
      check('cache: blocking state shows the stored pin', storedShown, JSON.stringify(state.pins));
      check('cache: blocking state shows the presented pin', presentedShown, JSON.stringify(state.pins));
      check('cache: no accept button/link in the blocking state', noButtons,
        'buttons=' + state.blockButtons + ' links=' + state.blockLinks);
      check('cache: storage still in place while blocked',
        JSON.stringify(partitionDirs(userData)) === JSON.stringify(dirsBefore),
        JSON.stringify(partitionDirs(userData)));

      // 4) Paste the new pin: restart, connect, markers must survive.
      await submitConnect(connect, origin, pins.differentKey);
      target = await waitForRestartAndApp(app);
      markers = await readStorageMarkers(target);
      const dirsAfterRepin = partitionDirs(userData);
      const savedAfterRepin = readJsonFile(userData, PINS_FILE);
      observe('cache: re-pin new key', 'bundled', 'paste new pin -> restart -> app + HTTP 200, data intact',
        'http=' + (await fetchApiStatus(target, origin)) + ' markers=' + (markersSurvived(markers) ? 'intact' : 'lost'),
        markersSurvived(markers) && (await fetchApiStatus(target, origin)) === 200);
      check('cache: pasting the new pin connects under the new key',
        (await fetchApiStatus(target, origin)) === 200);
      check('cache: saved pin is now the new key',
        savedAfterRepin && savedAfterRepin[origin] && savedAfterRepin[origin].spki === pins.differentKey,
        JSON.stringify(savedAfterRepin));
      check('cache: localStorage + IndexedDB markers survive the re-pin',
        markersSurvived(markers), markerDetail(markers));
      check('cache: the partition directory is unchanged after the re-pin (storage never moved)',
        JSON.stringify(dirsAfterRepin) === JSON.stringify(dirsBefore),
        'before=' + JSON.stringify(dirsBefore) + ' after=' + JSON.stringify(dirsAfterRepin));
      await stopApp(app);
      app = null;

      // 5) Re-key the server back to the OLD key: with the new pin saved, the
      //    old key must be rejected. This proves the restart flushed Chromium's
      //    cached acceptance of key A.
      await stopServer(second);
      second = null;
      second = await startServer(variants.valid, { port, host: '127.0.0.1' });
      app = await launchApp({ userData, bundled: true });
      connect = await waitForConnectScreen(app.cdpPort, 30000);
      const oldKeyState = await readConnectState(connect);
      const oldKeyRejected = /Server identity changed/i.test(oldKeyState.blockTitle) &&
        oldKeyState.pins.includes(pins.valid) && oldKeyState.pins.includes(pins.differentKey);
      check('cache: the OLD key is rejected after re-pinning to the new key (cache flush proven)',
        oldKeyRejected, 'title=' + oldKeyState.blockTitle + ' pins=' + JSON.stringify(oldKeyState.pins));
      observe('cache: old key after re-pin', 'bundled', 'old key A rejected while B is saved',
        'rejected=' + oldKeyRejected, oldKeyRejected);

      // 6) Forget on the blocking screen: pin+config removed, restart, but the
      //    origin's stored data is KEPT (stable partition; re-adding reuses it).
      const dirsBeforeForget = partitionDirs(userData);
      await evaluateOnTarget(connect, 'document.getElementById("forget-btn").click(); true', 8000);
      const connectAfterForget = await waitForRestartAndConnect(app);
      await waitFor(() => !readJsonFile(userData, PINS_FILE)[origin], 10000, 'pin removal after forget');
      check('forget: pin removed and config removed',
        !readJsonFile(userData, PINS_FILE)[origin] && readJsonFile(userData, CONFIG_FILE) === null,
        'pins=' + JSON.stringify(readJsonFile(userData, PINS_FILE)) +
          ' config=' + JSON.stringify(readJsonFile(userData, CONFIG_FILE)));
      check('forget: restart shows the connect screen, not the app', !!connectAfterForget);
      check('forget: stored data is kept in its stable partition (not orphaned)',
        JSON.stringify(partitionDirs(userData)) === JSON.stringify(dirsBeforeForget),
        'before=' + JSON.stringify(dirsBeforeForget) + ' after=' + JSON.stringify(partitionDirs(userData)));

      // 7) Re-add the same origin with the (old key) fingerprint: data survives.
      await submitConnect(connectAfterForget, origin, pins.valid);
      const targetAfterForget = await waitForRestartAndApp(app);
      markers = await readStorageMarkers(targetAfterForget);
      check('forget: re-adding the same origin reuses the kept data',
        markersSurvived(markers), markerDetail(markers));
      observe('forget keeps data', 'bundled', 'forget -> restart -> re-add same origin -> markers intact',
        'markers=' + (markersSurvived(markers) ? 'intact' : 'lost'), markersSurvived(markers));
    } finally {
      await stopApp(app);
      await stopServer(first);
      await stopServer(second);
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function shouldReexecUnderXvfb() {
  return process.env.WIRE_E2E_UNDER_XVFB !== '1' &&
    process.env.WIRE_E2E_USE_REAL_DISPLAY !== '1';
}

// app.relaunch() starts a new Electron process outside our wrapper, so the
// throwaway Xvfb server must outlive the Electron process: run the whole suite
// under ONE `xvfb-run -a`. Every Electron child (including the relaunched one)
// then inherits that display; the real DISPLAY is never used.
async function reexecUnderXvfb() {
  console.log('display: re-executing under xvfb-run -a (real DISPLAY is never used)');
  const child = spawn(
    'xvfb-run',
    ['-a', '--', process.execPath, __filename, ...process.argv.slice(2)],
    {
      stdio: 'inherit',
      env: { ...process.env, WIRE_E2E_UNDER_XVFB: '1' },
    }
  );
  const code = await new Promise((resolve) => {
    child.on('exit', (c, signal) => resolve(c === null ? 1 : c));
    child.on('error', () => resolve(1));
  });
  process.exit(code);
}

async function runSuite() {
  let exitCode = 1;
  if (process.env.WIRE_E2E_USE_REAL_DISPLAY !== '1') {
    if (!process.env.DISPLAY || process.env.DISPLAY === ':0') {
      console.error('refusing to run: not under a throwaway X server (DISPLAY=' +
        (process.env.DISPLAY || '<unset>') + ')');
      process.exit(1);
    }
    console.log('display: using DISPLAY=' + process.env.DISPLAY +
      ' from xvfb-run (real display is never used)');
  }
  try {
    await main();
    const failures = reporter.summary();
    exitCode = failures === 0 ? 0 : 1;
  } catch (err) {
    console.error('\nSUITE ERROR: ' + (err && err.stack ? err.stack : err));
    try { reporter.summary(); } catch { /* ignore */ }
    exitCode = 1;
  } finally {
    for (const server of [...servers]) {
      await server.close().catch(() => {});
    }
    for (const child of [...children]) {
      killTree(child);
    }
    await sleep(1000);
    // Leftover check: only processes started with this run's temp dirs count.
    for (const dir of fs.readdirSync(tempRoot)) {
      const userData = path.join(tempRoot, dir);
      const pids = electronPidsForUserData(userData);
      if (pids.length) {
        console.log('  LEFTOVER electron pids for ' + dir + ': ' + pids.join(','));
        for (const pid of pids) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
    }
    const remaining = electronPidsForUserData(tempRoot);
    console.log('\nprocess check: electron pids for this run = ' + remaining.length +
      ' (expected 0)');
    // Literal pgrep check over this run's throwaway user-data dirs.
    let pgrepLines = [];
    try {
      pgrepLines = execFileSync('pgrep', ['-af', 'electron'], { encoding: 'utf8' })
        .split('\n')
        .filter((line) => line.includes('--user-data-dir=' + tempRoot));
    } catch { /* pgrep exits 1 when nothing matches */ }
    console.log('pgrep check: ' + pgrepLines.length + ' electron process(es) for this run' +
      ' (expected 0)');
    for (const line of pgrepLines) console.log('  ' + line);
    console.log('process check: real display never used; Xvfb is this run\'s throwaway server');
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch { /* ignore */ }
    process.exit(exitCode);
  }
}

if (shouldReexecUnderXvfb()) {
  reexecUnderXvfb().catch((err) => {
    console.error('xvfb re-exec failed: ' + (err && err.stack ? err.stack : err));
    process.exit(1);
  });
} else {
  runSuite();
}
