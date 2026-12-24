// Real-Electron end-to-end tests for the Phase 2 hardening.
//
// Runs three independent Electron sessions under xvfb, each with a fresh
// userData dir and a local HTTP test server, and drives the renderer over the
// Chrome DevTools Protocol (no test hooks in preload.js/main.js).
//
//   A. connect from the connect screen, saved server, forget server
//   B. auto-connect after restart + every Phase 2 check + redirect policy
//   C. cross-origin redirect on the first-connect version check is not
//      followed by net.request (the cross-target server must stay silent)
//
// Usage:  npm run test:e2e            (Electron is ALWAYS wrapped in xvfb-run,
//                                      so no window can appear on the real display;
//                                      WIRE_E2E_USE_REAL_DISPLAY=1 is a debug-only
//                                      opt-out for a throwaway machine)
// Exit:   0 = every assertion passed, 1 = at least one failed.

'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ELECTRON = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron');
const MAIN_JS = path.join(__dirname, '..', 'main.js');
const TEST_SERVER_JS = path.join(__dirname, 'test-server.js');
const SEED_JS = path.join(__dirname, 'seed-legacy-key.js');
const PAGE_CHECKS = require('./page-checks.js');
const NO_KEYRING_CHECKS = require('./no-keyring-checks.js');
const { buildServerEnv } = require('./server-env.js');

const LEGACY_USER = 'e2e-legacy-user';
const LEGACY_KEY = 'e2e-legacy-key-123';

// Failure diagnostics: the last lines of the current session's Electron
// stdout/stderr, its main-process [e2e] log lines, and the throwaway keyring
// daemon state. No secrets are read or printed.
const DIAG_TAIL_LINES = 80;
const diag = { session: null, app: null };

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
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function makeReporter() {
  const rows = [];
  const push = (name, status, detail) => {
    rows.push({ name, status, detail: detail || '' });
    console.log('  ' + status + '  ' + name + (detail ? '  — ' + detail : ''));
    return status;
  };
  const check = (name, condition, detail) => {
    const status = push(name, condition ? 'PASS' : 'FAIL', detail);
    if (!condition) {
      try {
        dumpFailureDiagnostics(name, detail);
      } catch (err) {
        console.error('  [diag] failed to print diagnostics: ' + (err && err.message ? err.message : String(err)));
      }
    }
    return status;
  };
  const skip = (name, detail) => push(name, 'SKIP', detail);
  const section = (title) => console.log('\n=== ' + title + ' ===');
  const summary = () => {
    const failures = rows.filter((r) => r.status === 'FAIL');
    const skipped = rows.filter((r) => r.status === 'SKIP');
    const passed = rows.filter((r) => r.status === 'PASS');
    console.log('\n========================================');
    console.log(
      'E2E: ' + passed.length + ' passed / ' + rows.length + ' total, ' +
      failures.length + ' failed, ' + skipped.length + ' skipped'
    );
    for (const s of skipped) console.log('  SKIP: ' + s.name + ' — ' + s.detail);
    for (const f of failures) console.log('  FAIL: ' + f.name + ' — ' + f.detail);
    return failures.length;
  };
  return { check, skip, section, summary, rows };
}

// Ask the exported helper in e2e/run-with-keyring.sh for the throwaway keyring
// daemon state (names, PIDs, file metadata only; never keyring contents or the
// keyring password). Falls back to a minimal environment summary elsewhere.
function keyringDaemonState() {
  const cmd = process.env.E2E_KEYRING_STATE_CMD;
  if (cmd) {
    const res = spawnSync('bash', ['-c', cmd], {
      encoding: 'utf-8',
      timeout: 5000,
      env: process.env,
    });
    const out = ((res.stdout || '') + (res.stderr || '')).trim();
    if (out) return out.split('\n');
    const why = res.error ? res.error.message : 'no output (exit=' + res.status + ')';
    return ['keyring state helper unavailable: ' + why];
  }
  return [
    'E2E_KEYRING_PASSWORD set=' + (process.env.E2E_KEYRING_PASSWORD ? 'yes' : 'no') + ' (value not printed)',
    'XDG_RUNTIME_DIR=' + (process.env.XDG_RUNTIME_DIR || '(unset)'),
  ];
}

// Printed once per failing check. Never throws into the reporter.
function dumpFailureDiagnostics(name, detail) {
  const out = [];
  out.push('  --- failure diagnostics: ' + name + ' ---');
  out.push('  session=' + (diag.session || 'unknown') + ' detail=' + JSON.stringify(detail || ''));
  const app = diag.app;
  if (!app || !app.out) {
    out.push('  app stdout/stderr (last ' + DIAG_TAIL_LINES + ' lines): (no Electron app launched in this session)');
    out.push('  main-process [e2e] log (last ' + DIAG_TAIL_LINES + ' lines): (no Electron app launched in this session)');
  } else {
    try { app.out.flush(); } catch (e) { /* best effort */ }
    const lines = app.out.lines;
    const tail = lines.slice(-DIAG_TAIL_LINES);
    out.push('  app stdout/stderr (last ' + tail.length + ' of ' + lines.length + ' lines):');
    if (tail.length === 0) out.push('    | (no output captured)');
    for (const line of tail) out.push('    | ' + line);
    const e2e = lines.filter((line) => line.startsWith('[e2e] '));
    const e2eTail = e2e.slice(-DIAG_TAIL_LINES);
    out.push('  main-process [e2e] log (last ' + e2eTail.length + ' of ' + e2e.length + ' lines):');
    if (e2eTail.length === 0) out.push('    | (no [e2e] lines captured)');
    for (const line of e2eTail) out.push('    | ' + line);
  }
  let state;
  try {
    state = keyringDaemonState();
  } catch (err) {
    state = ['keyring state error: ' + (err && err.message ? err.message : String(err))];
  }
  out.push('  keyring daemon state:');
  for (const line of state) out.push('    | ' + line);
  out.push('  --- end failure diagnostics ---');
  console.log(out.join('\n'));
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
    } catch (e) {
      // keep polling
    }
    await sleep(250);
  }
  throw new Error('timed out waiting for ' + label);
}

function killTree(child) {
  if (!child || child.killed) return;
  // Spawned detached, so kill the whole process group (xvfb-run + Xvfb +
  // Electron renderer/GPU children). Fall back to the direct child.
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch (e) {
    try { child.kill('SIGTERM'); } catch (e2) { /* ignore */ }
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (e) {
      try { child.kill('SIGKILL'); } catch (e2) { /* ignore */ }
    }
  }, 1500).unref();
}

// Every spawned process gets a hard timeout. A missing keyring, a hung keyring
// prompt or a wedged Electron must never leave the suite waiting forever.
function armTimeout(child, ms, label) {
  const timer = setTimeout(() => {
    console.error('  CHILD TIMEOUT: ' + label + ' after ' + ms + 'ms');
    killTree(child);
  }, ms);
  timer.unref();
  child.on('exit', () => clearTimeout(timer));
  return timer;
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
    const match = targets.find((t) => t.type === 'page' && predicate(t));
    return match || null;
  }, timeoutMs, label);
}

function cdpEvaluate(wsUrl, expression, timeoutMs) {
  const budget = timeoutMs || 20000;
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch (e) { /* ignore */ }
      reject(new Error('CDP evaluate timed out after ' + budget + 'ms'));
    }, budget);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch (e) { /* ignore */ }
      if (err) reject(err);
      else resolve(value);
    };

    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        },
      }));
    };

    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      if (msg.id !== 1) return;
      if (msg.error) {
        finish(new Error('CDP error: ' + JSON.stringify(msg.error)));
        return;
      }
      const result = msg.result || {};
      if (result.exceptionDetails) {
        const ex = result.exceptionDetails.exception;
        finish(new Error('page exception: ' + ((ex && ex.description) || result.exceptionDetails.text)));
        return;
      }
      finish(null, result.result ? result.result.value : undefined);
    };

    ws.onerror = () => finish(new Error('CDP websocket error'));
  });
}

async function evaluateOnTarget(target, expression, timeoutMs) {
  return cdpEvaluate(target.webSocketDebuggerUrl, expression, timeoutMs);
}

// Wait until the target's document is fully loaded. Used after every
// navigation to avoid racing a page that is still loading.
async function waitForPageReady(target, cdpPort, timeoutMs) {
  return waitFor(async () => {
    try {
      const state = await cdpEvaluate(target.webSocketDebuggerUrl, 'document.readyState', 5000);
      return state === 'complete';
    } catch (e) {
      return false;
    }
  }, timeoutMs, 'page ready');
}

// Wait until a specific bridge (e.g. window.wireClient) is defined on the
// target. Polls separately from readyState so a slow bridge does not crash
// the session — subsequent checks will fail naturally if it never appears.
async function waitForBridge(target, cdpPort, bridgeExpr, timeoutMs) {
  return waitFor(async () => {
    try {
      const bridge = await cdpEvaluate(target.webSocketDebuggerUrl, bridgeExpr, 5000);
      return bridge !== undefined;
    } catch (e) {
      return false;
    }
  }, timeoutMs, 'bridge ' + bridgeExpr);
}

// Evaluate on a target, tolerating "navigated or closed" errors for calls that
// trigger navigation. On such an error, re-find the matching target and retry
// once with the new target's page-ready wait applied.
// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

function startTestServer(env) {
  const child = spawn(process.execPath, [TEST_SERVER_JS], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const out = captureOutput(child);
  armTimeout(child, 300000, 'test-server');
  return { child, out };
}

async function waitForServer(serverOut, port) {
  await waitFor(() => serverOut.has('[test-server] listening on http://127.0.0.1:' + port), 8000, 'test server on ' + port);
}

function electronCommand(electronArgs) {
  // ALWAYS run Electron under a throwaway X server, even on a developer
  // desktop. An Electron window must never appear on the user's real display
  // during tests. The explicit opt-out exists for debugging on a throwaway
  // machine only; CI and normal runs must not set it.
  if (process.env.WIRE_E2E_USE_REAL_DISPLAY === '1') {
    return { cmd: ELECTRON, args: electronArgs };
  }
  return { cmd: 'xvfb-run', args: ['-a', '--', ELECTRON, ...electronArgs] };
}

function electronEnv(extraEnv) {
  const env = { ...process.env, WIRE_E2E: '1', ...(extraEnv || {}) };
  // A Wayland session leaking in makes Electron exit before it can be driven
  // over CDP. Force the X11 ozone backend under xvfb.
  delete env.WAYLAND_DISPLAY;
  // A developer shell that exports ELECTRON_FORCE_IS_PACKAGED / ELECTRON_IS_DEV
  // (used to exercise packaged builds) makes app.isPackaged true, so the app
  // rejects the http loopback test servers and every session fails to connect.
  // The E2E drives the SOURCE build, which must be unpackaged; clear these so
  // the run is deterministic regardless of the caller's environment.
  delete env.ELECTRON_FORCE_IS_PACKAGED;
  delete env.ELECTRON_IS_DEV;
  return env;
}

function launchElectron({ userData, cdpPort, extraEnv, passwordStore, extraArgs = [] }) {
  const args = [
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--disable-software-rasterizer',
    '--disable-features=VizDisplayCompositor,GpuProcess',
    '--ozone-platform=x11',
    // Deterministic microphone: Chromium's fake capture device. Permissions
    // are still decided by the app's handlers; this only supplies a device.
    '--use-fake-device-for-media-stream',
    '--no-sandbox',
    '--remote-debugging-port=' + cdpPort,
    '--user-data-dir=' + userData,
  ];
  if (passwordStore) args.push('--password-store=' + passwordStore);
  args.push(...extraArgs);
  args.push(MAIN_JS);
  const { cmd, args: fullArgs } = electronCommand(args);
  const child = spawn(cmd, fullArgs, {
    cwd: path.join(__dirname, '..'),
    env: electronEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const out = captureOutput(child);
  armTimeout(child, 180000, 'electron');
  diag.app = { child, out };
  return { child, out };
}

async function seedLegacyKey({ userData, recordId, passwordStore }) {
  const args = [
    '--no-sandbox',
    '--ozone-platform=x11',
    '--user-data-dir=' + userData,
  ];
  if (passwordStore) args.push('--password-store=' + passwordStore);
  args.push(SEED_JS);
  const { cmd, args: fullArgs } = electronCommand(args);
  const child = spawn(cmd, fullArgs, {
    cwd: path.join(__dirname, '..'),
    env: electronEnv({
      E2E_LEGACY_RECORD_ID: recordId,
      E2E_LEGACY_KEY: LEGACY_KEY,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const out = captureOutput(child);
  const exit = await waitForExit(child, 40000);
  if (exit.timedOut) {
    console.error('  CHILD TIMEOUT: legacy-key seed after 40000ms');
    killTree(child);
    await sleep(500);
  }
  out.flush();
  return { out, exit };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async function sessionA(report) {
  report.section('A. connect from the connect screen, saved server, forget server');

  const appPort = await findFreePort();
  const crossPort = await findFreePort();
  const cdpPort = await findFreePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-a-'));
  const configPath = path.join(userData, 'server-config.json');

  const cross = startTestServer({ E2E_ROLE: 'cross-target', E2E_PORT: String(crossPort), E2E_CROSS_PORT: String(crossPort) });
  const main = startTestServer({ E2E_ROLE: 'main', E2E_PORT: String(appPort), E2E_CROSS_PORT: String(crossPort), E2E_VERSION_MODE: 'same' });
  let app = null;

  try {
    await waitForServer(main.out, appPort);
    await waitForServer(cross.out, crossPort);

    app = launchElectron({ userData, cdpPort, passwordStore: process.env.E2E_PASSWORD_STORE || null });
    const connectTarget = await waitForTarget(
      cdpPort,
      (t) => t.url.startsWith('file://') && t.url.includes('connect.html'),
      20000,
      'connect screen'
    );
    await waitForPageReady(connectTarget, cdpPort, 10000);
    await waitForBridge(connectTarget, cdpPort, 'window.wireClient', 10000);
    report.check('connect-screen:shown', true, connectTarget.url.replace(/^file:\/\/.*\/renderer\//, 'renderer/'));

    const apiPresent = await evaluateOnTarget(connectTarget, 'typeof window.wireClient');
    report.check('connect-screen:wireClient-exposed', apiPresent === 'object', 'typeof window.wireClient === ' + apiPresent);

    const serverUrl = 'http://127.0.0.1:' + appPort;
    // Form submit triggers navigation; tolerate "navigated or closed" and wait
    // for the server page to be fully loaded with its bridge present.
    try {
      await evaluateOnTarget(
        connectTarget,
        '(() => {' +
          'const i = document.getElementById("address");' +
          'i.value = ' + JSON.stringify(serverUrl) + ';' +
          'const f = document.getElementById("connect-form");' +
          'f.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));' +
          'return i.value;' +
        '})()'
      );
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (!msg.includes('navigated or closed')) throw e;
    }
    const serverTarget = await waitForTarget(
      cdpPort,
      (t) => t.url === serverUrl + '/',
      25000,
      'server page after connect-screen submit'
    );
    await waitForPageReady(serverTarget, cdpPort, 10000);
    await waitForBridge(serverTarget, cdpPort, 'window.electronAPI', 10000);
    report.check('connect-screen:form-connect', true, serverTarget.url);

    await waitFor(() => fs.existsSync(configPath), 5000, 'server-config.json');
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(configPath, 'utf-8')).serverUrl; } catch (e) { /* ignore */ }
    report.check('connect-screen:config-saved', saved === serverUrl, 'serverUrl=' + saved);

    // showConnectScreen() triggers navigation back to the connect screen.
    try {
      await evaluateOnTarget(serverTarget, 'window.electronAPI.showConnectScreen()');
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (!msg.includes('navigated or closed')) throw e;
    }
    const backTarget = await waitForTarget(
      cdpPort,
      (t) => t.url.startsWith('file://') && t.url.includes('connect.html'),
      15000,
      'connect screen after showConnectScreen'
    );
    await waitForPageReady(backTarget, cdpPort, 10000);
    await waitForBridge(backTarget, cdpPort, 'window.wireClient', 10000);

    const savedServer = await evaluateOnTarget(backTarget, 'window.wireClient.getSavedServer()');
    report.check('connect-screen:get-saved', savedServer === serverUrl, 'getSavedServer()=' + savedServer);

    const forgot = await evaluateOnTarget(backTarget, 'window.wireClient.forgetServer()');
    const afterForget = await evaluateOnTarget(backTarget, 'window.wireClient.getSavedServer()');
    report.check('connect-screen:forget', afterForget === null || afterForget === undefined, 'forgetServer()=' + JSON.stringify(forgot) + ' then getSavedServer()=' + JSON.stringify(afterForget));
    report.check('connect-screen:config-removed', !fs.existsSync(configPath), 'server-config.json exists=' + fs.existsSync(configPath));
  } finally {
    killTree(app && app.child);
    killTree(main.child);
    killTree(cross.child);
    await sleep(800);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

async function sessionB(report) {
  report.section('B. auto-connect after restart + Phase 2 security checks');

  const appPort = await findFreePort();
  const crossPort = await findFreePort();
  const cdpPort = await findFreePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-b-'));
  const serverUrl = 'http://127.0.0.1:' + appPort;
  fs.writeFileSync(path.join(userData, 'server-config.json'), JSON.stringify({ serverUrl }, null, 2));

  const passwordStore = process.env.E2E_PASSWORD_STORE || null;
  const seed = await seedLegacyKey({ userData, recordId: serverUrl + '::' + LEGACY_USER, passwordStore });
  report.check(
    'seed:legacy-key',
    seed.exit.code === 0 && seed.out.has('[seed] wrote legacy key'),
    'sync-only seed exit=' + seed.exit.code + (seed.exit.timedOut ? ' (timed out)' : '') +
      '; ' + (seed.out.lines.find((l) => l.includes('[seed]')) || 'no seed output')
  );

  const cross = startTestServer({ E2E_ROLE: 'cross-target', E2E_PORT: String(crossPort), E2E_CROSS_PORT: String(crossPort) });
  const main = startTestServer({ E2E_ROLE: 'main', E2E_PORT: String(appPort), E2E_CROSS_PORT: String(crossPort), E2E_VERSION_MODE: 'same' });
  let app = null;

  try {
    await waitForServer(main.out, appPort);
    await waitForServer(cross.out, crossPort);

    app = launchElectron({ userData, cdpPort, passwordStore });
    const pageTarget = await waitForTarget(cdpPort, (t) => t.url === serverUrl + '/', 25000, 'server page (auto-connect)');
    await waitForPageReady(pageTarget, cdpPort, 10000);
    await waitForBridge(pageTarget, cdpPort, 'window.electronAPI', 10000);
    report.check('auto-connect:after-restart', true, pageTarget.url);

    // Set the config and run PAGE_CHECKS in one evaluate: a document change
    // between two evaluates would otherwise leave window.__E2E__ unset.
    const checks = await evaluateOnTarget(
      pageTarget,
      'window.__E2E__ = ' + JSON.stringify({ legacyUser: LEGACY_USER, legacyKey: LEGACY_KEY }) + ';\n' + PAGE_CHECKS,
      150000
    );

    for (const r of checks.results) {
      if (r.status === 'SKIP') report.skip(r.name, r.detail);
      else report.check(r.name, r.status !== 'FAIL', r.detail);
    }

    // The legacy seed must use the same Electron app name as the app under
    // test: Linux keyring entries are scoped per application name.
    await waitFor(() => app.out.has('[e2e] app-name='), 10000, 'app-name log');
    const seedName = (seed.out.lines.find((l) => l.startsWith('[seed] app-name=')) || '').replace('[seed] app-name=', '');
    const appName = (app.out.lines.find((l) => l.startsWith('[e2e] app-name=')) || '').replace('[e2e] app-name=', '');
    report.check(
      'storage:app-name-matches-seed',
      Boolean(seedName) && seedName === appName,
      'seed="' + seedName + '" app="' + appName + '"'
    );

    // The detected backend must match the requested password store.
    const backend = (app.out.lines.find((l) => l.startsWith('[e2e] safe-storage-backend=')) || '').replace('[e2e] safe-storage-backend=', '');
    const expectedBackend = passwordStore === 'gnome-libsecret' ? 'gnome_libsecret' : null;
    if (expectedBackend) {
      report.check('storage:backend', backend === expectedBackend, 'detected backend=' + backend);
    } else {
      report.skip('storage:backend', 'no E2E_PASSWORD_STORE requested; detected=' + (backend || 'n/a'));
    }

    // The claimed origin must be ignored: the record is keyed by the real
    // origin the main process connected to.
    const storePath = path.join(userData, 'identity-unlock-keys.json');
    let store = {};
    try { store = JSON.parse(fs.readFileSync(storePath, 'utf-8')); } catch (e) { /* ignore */ }
    report.check(
      'identity:stored-under-real-origin',
      Object.prototype.hasOwnProperty.call(store, serverUrl + '::spoof-user'),
      'record keys: ' + Object.keys(store).join(', ')
    );
    report.check(
      'identity:no-evil-origin-record',
      !Object.prototype.hasOwnProperty.call(store, 'https://evil.example::spoof-user'),
      'no https://evil.example::spoof-user record'
    );
    report.check(
      'identity:legacy-record-kept',
      Object.prototype.hasOwnProperty.call(store, serverUrl + '::' + LEGACY_USER),
      'legacy record still present'
    );

    // Nothing we wrote may use the unprotected Linux v10 format.
    const v10Records = Object.entries(store).filter(([, value]) => {
      try { return Buffer.from(String(value), 'base64').subarray(0, 3).toString('latin1') === 'v10'; }
      catch (e) { return false; }
    });
    report.check(
      'storage:no-v10-records',
      v10Records.length === 0,
      'v10 records: ' + v10Records.length
    );

    // Same-origin redirect in the window must be followed.
    await evaluateOnTarget(pageTarget, 'location.href = "/redirect-same"; "ok"');
    const redirected = await waitForTarget(cdpPort, (t) => t.url === serverUrl + '/?afterRedirect=1', 15000, 'same-origin redirect');
    report.check('navigation:same-origin-redirect-followed', true, redirected.url);

    // Cross-origin redirect in the window must be blocked (page stays put).
    await evaluateOnTarget(redirected, 'location.href = "/redirect-cross"; "ok"');
    await sleep(3000);
    const targetsAfter = await cdpTargets(cdpPort);
    const pageAfter = targetsAfter.find((t) => t.type === 'page');
    report.check(
      'navigation:cross-origin-redirect-blocked',
      pageAfter && pageAfter.url === serverUrl + '/?afterRedirect=1',
      'url after attempt: ' + (pageAfter && pageAfter.url)
    );
    report.check(
      'navigation:cross-origin-target-never-hit',
      cross.out.count('[cross-target] HIT') === 0,
      'cross-target hits: ' + cross.out.count('[cross-target] HIT')
    );

    // net.request followed the same-origin /api/version redirect on first connect.
    report.check(
      'net-request:same-origin-version-redirect-followed',
      main.out.has('GET /api/version-ok'),
      'test server saw GET /api/version-ok'
    );

    // Main-process evidence for permission decisions and notification creation.
    // Depending on ordering, Chromium may satisfy getUserMedia from the check
    // handler without invoking the request handler, so accept either grant.
    const audioGranted =
      /permission-request media allowed=true[^\n]*"audio"/.test(app.out.text()) ||
      /permission-check media allowed=true[^\n]*mediaType=audio/.test(app.out.text());
    report.check(
      'permission:audio-granted-in-main',
      audioGranted,
      'main log shows a granted audio request or check'
    );
    report.check(
      'permission:no-video-grant-in-main',
      !/permission-request media allowed=true[^\n]*"video"/.test(app.out.text()) &&
        !/permission-check media allowed=true[^\n]*mediaType=video/.test(app.out.text()),
      'no video request was granted in the main process'
    );

    // The trusted-sender decision is independent of whether this machine can
    // display notifications. If Electron cannot create one, report SKIP with
    // the reason; never turn that into PASS.
    const notificationAccepted = app.out.has('[e2e] dm-notification-accepted');
    report.check('notification:ipc-accepted', notificationAccepted, 'main log: dm-notification-accepted');
    if (!notificationAccepted) {
      report.check('notification:created-in-main', false, 'IPC handler did not accept the trusted sender');
    } else if (app.out.has('[e2e] dm-notification-created')) {
      report.check('notification:created-in-main', true, 'main log: dm-notification-created');
      // Creation is not delivery: without a notification daemon the OS call
      // fails. Report that honestly as SKIP, never as PASS.
      const failure = app.out.lines.find((l) => l.includes('dm-notification-failed'));
      if (failure) {
        report.skip('notification:shown', failure.replace('[e2e] ', ''));
      } else {
        report.check('notification:shown', true, 'main log: no dm-notification-failed');
      }
    } else {
      const reason = (app.out.lines.find((l) => l.includes('dm-notification-unsupported') || l.includes('dm-notification-failed')) || 'no notification support in this environment');
      report.skip('notification:created-in-main', reason.replace('[e2e] ', ''));
    }

    // window.open must reach the deny handler where Chromium allows the
    // scheme through (smb:), and no scheme may be handed to the OS browser.
    // Chromium itself blocks file: popups from an http page before
    // setWindowOpenHandler, so file: is covered by the page-level null
    // result plus the no-open-external assertion below.
    report.check('window-open:handler-saw-smb', app.out.has('[e2e] window-open scheme=smb origin=smb://server'), 'main log: window-open scheme=smb');
    report.check('window-open:no-external-call', !app.out.has('[e2e] open-external '), 'main log: no open-external line');
  } finally {
    killTree(app && app.child);
    killTree(main.child);
    killTree(cross.child);
    await sleep(800);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

async function sessionC(report) {
  report.section('C. cross-origin redirect on the first-connect version check (net.request)');

  const appPort = await findFreePort();
  const crossPort = await findFreePort();
  const cdpPort = await findFreePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-c-'));
  const serverUrl = 'http://127.0.0.1:' + appPort;
  fs.writeFileSync(path.join(userData, 'server-config.json'), JSON.stringify({ serverUrl }, null, 2));

  const cross = startTestServer({ E2E_ROLE: 'cross-target', E2E_PORT: String(crossPort), E2E_CROSS_PORT: String(crossPort) });
  const main = startTestServer({ E2E_ROLE: 'main', E2E_PORT: String(appPort), E2E_CROSS_PORT: String(crossPort), E2E_VERSION_MODE: 'cross' });
  let app = null;

  try {
    await waitForServer(main.out, appPort);
    await waitForServer(cross.out, crossPort);

    app = launchElectron({ userData, cdpPort, passwordStore: process.env.E2E_PASSWORD_STORE || null });
    const pageTarget = await waitForTarget(cdpPort, (t) => t.url === serverUrl + '/', 25000, 'server page');
    report.check('cross-version:app-still-connects', true, pageTarget.url);

    await sleep(3000);
    report.check('net-request:cross-origin-redirect-not-followed', cross.out.count('[cross-target] HIT') === 0, 'cross-target hits: ' + cross.out.count('[cross-target] HIT'));
    report.check('net-request:version-check-attempted', main.out.has('GET /api/version'), 'test server saw GET /api/version');
  } finally {
    killTree(app && app.child);
    killTree(main.child);
    killTree(cross.child);
    await sleep(800);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// D. no keyring
// ---------------------------------------------------------------------------

async function sessionD(report) {
  report.section('D. no keyring (--password-store=basic): remember-me refuses to store or return');

  const appPort = await findFreePort();
  const cdpPort = await findFreePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-d-'));
  const serverUrl = 'http://127.0.0.1:' + appPort;
  fs.writeFileSync(path.join(userData, 'server-config.json'), JSON.stringify({ serverUrl }, null, 2));

  // Pretend a previous build already wrote an unprotected v10 record. The app
  // must not serve it and must delete it.
  const storePath = path.join(userData, 'identity-unlock-keys.json');
  const v10Record = Buffer.from('v10' + 'unprotected-ciphertext-for-e2e').toString('base64');
  fs.writeFileSync(
    storePath,
    JSON.stringify({ [serverUrl + '::v10-user']: v10Record }, null, 2)
  );

  const main = startTestServer({
    E2E_ROLE: 'main',
    E2E_PORT: String(appPort),
    E2E_CROSS_PORT: String(appPort),
    E2E_VERSION_MODE: 'same',
  });
  let app = null;

  try {
    await waitForServer(main.out, appPort);

    app = launchElectron({ userData, cdpPort, passwordStore: 'basic' });
    const pageTarget = await waitForTarget(cdpPort, (t) => t.url === serverUrl + '/', 25000, 'server page (no keyring)');
    await waitForPageReady(pageTarget, cdpPort, 10000);
    await waitForBridge(pageTarget, cdpPort, 'window.electronAPI', 10000);
    report.check('nokeyring:auto-connect', true, pageTarget.url);

    await waitFor(() => app.out.has('[e2e] safe-storage-backend='), 10000, 'backend log');
    const backend = (app.out.lines.find((l) => l.startsWith('[e2e] safe-storage-backend=')) || '').replace('[e2e] safe-storage-backend=', '');
    report.check('nokeyring:backend', backend === 'basic_text', 'detected backend=' + backend);

    const checks = await evaluateOnTarget(pageTarget, NO_KEYRING_CHECKS, 30000);
    for (const r of checks.results) {
      report.check(r.name, r.status !== 'FAIL', r.detail);
    }

    let store = {};
    try { store = JSON.parse(fs.readFileSync(storePath, 'utf-8')); } catch (e) { /* ignore */ }
    report.check(
      'nokeyring:nothing-written',
      !Object.prototype.hasOwnProperty.call(store, serverUrl + '::nokeyring-user'),
      'record keys: ' + Object.keys(store).join(', ')
    );
    report.check(
      'nokeyring:v10-record-deleted',
      !Object.prototype.hasOwnProperty.call(store, serverUrl + '::v10-user'),
      'record keys: ' + Object.keys(store).join(', ')
    );
  } finally {
    killTree(app && app.child);
    killTree(main.child);
    await sleep(800);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// E. bundled mode (--wire-bundled-client)
// ---------------------------------------------------------------------------

async function sessionE(report) {
  report.section('E. bundled mode (--wire-bundled-client)');

  const ROOT = path.resolve(__dirname, '..', '..');
  const startReal = async (clientUrl) => {
    const port = await findFreePort();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-real-'));
    const { env } = buildServerEnv({ port, clientUrl, work });
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    const origin = 'http://127.0.0.1:' + port;
    const up = await waitFor(async () => {
      try { return (await fetch(origin + '/api/version')).ok; } catch (e) { return false; }
    }, 30000, 'real wire server on ' + origin).then(() => true).catch(() => false);
    if (!up) { child.kill('SIGKILL'); throw new Error('real wire server did not start: ' + log.slice(-400)); }
    return { origin, child, log: () => log, stop: async () => { try { child.kill('SIGTERM'); } catch (e) { /* ignore */ } } };
  };

  const capture = (wsUrl, ms) => new Promise((resolve) => {
    const reqs = [];
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { resolve(reqs); return; }
    ws.onopen = () => { try { ws.send(JSON.stringify({ id: 1, method: 'Network.enable' })); } catch (e) { /* ignore */ } };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.method === 'Network.requestWillBeSent') {
        const r = m.params.request || {};
        const h = r.headers || {};
        reqs.push({ url: r.url, origin: h.Origin || h.origin || null, type: m.params.type || null });
      } else if (m.method === 'Network.webSocketCreated') {
        const r = m.params.request || {};
        const h = r.headers || {};
        reqs.push({ url: r.url, origin: h.Origin || h.origin || null, type: 'WebSocket' });
      } else if (m.method === 'Network.webSocketWillSendHandshakeRequest') {
        const r = m.params.request || {};
        const h = r.headers || {};
        reqs.push({ url: r.url, origin: h.Origin || h.origin || null, type: 'WebSocket' });
      }
    };
    setTimeout(() => { try { ws.close(); } catch (e) { /* ignore */ } resolve(reqs); }, ms);
  });

  // Capture /socket.io HTTP requests AND responses (Origin request header +
  // Access-Control-Allow-Origin response header) for the polling-only check.
  // The Origin header is not surfaced by requestWillBeSent for XHR/fetch; it
  // arrives in requestWillBeSentExtraInfo, correlated by requestId.
  const captureHttp = (wsUrl, ms) => new Promise((resolve) => {
    const reqs = [];
    const originByReqId = new Map();
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { resolve(reqs); return; }
    ws.onopen = () => { try { ws.send(JSON.stringify({ id: 1, method: 'Network.enable' })); } catch (e) { /* ignore */ } };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.method === 'Network.requestWillBeSent') {
        const r = m.params.request || {};
        if (r.url && r.url.includes('/socket.io/')) reqs.push({ kind: 'request', requestId: m.params.requestId, url: r.url, type: m.params.type || null });
      } else if (m.method === 'Network.requestWillBeSentExtraInfo') {
        const h = m.params.headers || {};
        const origin = h.Origin || h.origin || null;
        if (origin) originByReqId.set(m.params.requestId, origin);
      } else if (m.method === 'Network.responseReceived') {
        const r = m.params.response || {};
        const h = r.headers || {};
        if (r.url && r.url.includes('/socket.io/')) reqs.push({ kind: 'response', requestId: m.params.requestId, url: r.url, acao: h['Access-Control-Allow-Origin'] || h['access-control-allow-origin'] || null, status: r.status });
      }
    };
    setTimeout(() => {
      try { ws.close(); } catch (e) { /* ignore */ }
      for (const r of reqs) { if (r.kind === 'request') r.origin = originByReqId.get(r.requestId) || null; }
      resolve(reqs);
    }, ms);
  });

  const waitConnectReady = async (target, cdp) => {
    await waitForPageReady(target, cdp, 10000);
    await waitForBridge(target, cdp, 'window.wireClient', 10000);
    await waitFor(() => evaluateOnTarget(target, "!!document.getElementById('connect-form')").then((v) => v === true), 5000, 'connect form').catch(() => {});
    await waitFor(() => evaluateOnTarget(target, "document.readyState === 'complete'").then((v) => v === true), 5000, 'connect readyState').catch(() => {});
  };

  const installMonitors = (target) => evaluateOnTarget(target, `(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations.push({ directive: e.effectiveDirective, blocked: e.blockedURI, source: e.sourceFile || '' });
    });
    window.__consoleErrors = [];
    const orig = console.error;
    console.error = function (...a) { window.__consoleErrors.push(a.map(String).join(' ')); return orig.apply(console, a); };
    window.addEventListener('error', (e) => window.__consoleErrors.push('error: ' + e.message));
    window.addEventListener('unhandledrejection', (e) => window.__consoleErrors.push('rejection: ' + e.reason));
    return 1;
  })()`);

  // ---- main bundled session against a real loopback server ----
  const serverA = await startReal('wire-bundled://app');
  const appPort = new URL(serverA.origin).port;
  const cdpPort = await findFreePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-e-'));
  const serverUrl = serverA.origin;
  fs.writeFileSync(path.join(userData, 'server-config.json'), JSON.stringify({ serverUrl }, null, 2));
  let app = null;
  let pageTarget = null;
  let reqs = [];

  try {
    app = launchElectron({
      userData, cdpPort,
      passwordStore: process.env.E2E_PASSWORD_STORE || null,
      extraArgs: ['--wire-bundled-client'],
    });
    pageTarget = await waitForTarget(cdpPort, (t) => t.url === 'wire-bundled://app/index.html', 25000, 'bundled app page');
    report.check('bundled:loads-bundled-origin', true, pageTarget.url);
    await waitForPageReady(pageTarget, cdpPort, 10000);
    await installMonitors(pageTarget);

    const wireHost = await evaluateOnTarget(pageTarget, '(() => { const w = window.wireHost; return w ? { endpoint: w.serverEndpoint, frozen: Object.isFrozen(w) } : null; })()');
    report.check('bundled:wireHost-endpoint', !!wireHost && wireHost.endpoint === serverUrl, JSON.stringify(wireHost));
    report.check('bundled:wireHost-frozen', !!wireHost && wireHost.frozen === true, 'frozen=' + (wireHost && wireHost.frozen));

    const tamper = await evaluateOnTarget(pageTarget, '(() => { try { window.wireHost = { serverEndpoint: "https://evil.example" }; } catch (e) {} try { Object.defineProperty(window.wireHost, "serverEndpoint", { value: "https://evil.example" }); } catch (e) {} return window.wireHost.serverEndpoint; })()');
    report.check('bundled:wireHost-immutable', tamper === serverUrl, 'endpoint after tamper=' + tamper);

    const traversal = await evaluateOnTarget(pageTarget, 'fetch("wire-bundled://app/%2e%2e/etc/passwd").then((r) => r.status).catch((e) => "ERR:" + e)');
    report.check('bundled:traversal-blocked', traversal === 403 || traversal === 404, 'status=' + traversal);

    for (const [name, url] of [['file', 'file:///etc/passwd'], ['other-bundled-host', 'wire-bundled://evil/index.html'], ['external', 'https://evil.example/']]) {
      try { await evaluateOnTarget(pageTarget, '(() => { location.href = ' + JSON.stringify(url) + '; return 1; })()'); } catch (e) { /* navigation */ }
      let still = true;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && still) {
        const t = await waitForTarget(cdpPort, (x) => x.url === 'wire-bundled://app/index.html', 400, 'bundled page after ' + name).catch(() => null);
        if (!t) still = false;
      }
      report.check('bundled:nav-blocked-' + name, still, 'url=' + url);
    }

    // start network capture, then register + login through the real UI
    const captureP = capture(pageTarget.webSocketDebuggerUrl, 90000);
    const uname = 'e2e' + Date.now().toString(36);
    const pw = 'E2ePass1234!';
    const setV = (sel, val) => evaluateOnTarget(pageTarget, '(() => { const e=document.querySelector(' + JSON.stringify(sel) + '); if(!e) return false; e.value=' + JSON.stringify(val) + '; e.dispatchEvent(new Event("input",{bubbles:true})); return true; })()');
    await evaluateOnTarget(pageTarget, '(() => { document.getElementById("switch-auth")?.click(); return 1; })()').catch(() => {});
    await waitFor(() => evaluateOnTarget(pageTarget, "!!document.getElementById('auth-email')").then((v) => v === true), 10000, 'register form').catch(() => {});
    await setV('#auth-username', uname);
    await setV('#auth-email', uname + '@example.com');
    await setV('#auth-password', pw);
    await setV('#auth-password-confirm', pw);
    await evaluateOnTarget(pageTarget, '(() => { const f=document.getElementById("auth-form"); if(f) f.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})); return 1; })()').catch(() => {});
    const registered = await waitFor(() => evaluateOnTarget(pageTarget, "!!document.querySelector('.nav-link')").then((v) => v === true), 40000, 'main UI after register').then(() => true).catch(() => false);
    report.check('bundled:register-through-ui', registered, 'user=' + uname);

    // socket must be connected from the bundled origin
    const sock = await waitFor(async () => {
      const v = await evaluateOnTarget(pageTarget, `(async () => {
        try { const m = await import('/js/core/socket.js'); const s = m.getSocket();
          return { connected: !!(s && s.connected), transport: s && s.io && s.io.engine ? s.io.engine.transport.name : null };
        } catch (e) { return { error: String(e) }; }
      })()`).catch((e) => ({ error: String(e) }));
      return v && v.connected ? v : null;
    }, 30000, 'socket connect').then((v) => v).catch(() => ({ connected: false }));
    report.check('bundled:socketio-connected', !!(sock && sock.connected), JSON.stringify(sock));

    // direct image load from the server (proves img-src)
    const img = await evaluateOnTarget(pageTarget, `(async () => new Promise((res) => {
      const i = new Image();
      i.onload = () => res('load');
      i.onerror = () => res('error');
      i.src = ${JSON.stringify(serverUrl + '/img/logo.jpg')};
      setTimeout(() => { i.remove(); res('timeout'); }, 8000);
    }))()`).catch((e) => 'ERR:' + e);
    report.check('bundled:img-from-server', img === 'load', 'result=' + img);

    // logout through the UI
    await evaluateOnTarget(pageTarget, `[...document.querySelectorAll('.nav-link')].find((e) => e.dataset.view === 'settings')?.click()`).catch(() => {});
    await waitFor(() => evaluateOnTarget(pageTarget, `!!document.querySelector('[data-category="account"]')`).then((v) => v === true), 10000, 'account category').catch(() => {});
    await evaluateOnTarget(pageTarget, `document.querySelector('[data-category="account"]')?.click()`).catch(() => {});
    await waitFor(() => evaluateOnTarget(pageTarget, `!!document.getElementById('sign-out-button')`).then((v) => v === true), 10000, 'sign-out button').catch(() => {});
    await evaluateOnTarget(pageTarget, `document.getElementById('sign-out-button')?.click()`).catch(() => {});
    await waitFor(() => evaluateOnTarget(pageTarget, `(() => { if (document.getElementById('auth-username')) return true; if (document.getElementById('confirm-modal')?.classList.contains('active')) { document.getElementById('confirm-modal-ok')?.click(); } return false; })()`).then((v) => v === true), 30000, 'login form after logout').catch(() => {});
    const loggedOut = await evaluateOnTarget(pageTarget, `!!document.getElementById('auth-username')`).catch(() => false);
    report.check('bundled:logout', loggedOut, 'login form=' + loggedOut);

    reqs = await captureP;
    const socketReq = reqs.find((r) => r.url && r.url.includes('/socket.io/'));
    let socketLogLine = null;
    for (let i = 0; i < 20 && !socketLogLine; i++) {
      socketLogLine = serverA.log().split('\n').find((l) => l.includes('/socket.io/')) || null;
      if (!socketLogLine) await sleep(250);
    }
    if (socketReq) {
      report.check('bundled:socketio-origin-header', socketReq.origin === 'wire-bundled://app', 'origin=' + socketReq.origin + ' url=' + socketReq.url);
    } else {
      // The Origin header was not observed (Chromium does not surface the
      // WebSocket handshake through the page-target Network domain and the
      // server does not log /socket.io). Report a SKIP with the reason; the
      // connection itself is covered by 'bundled:socketio-connected'.
      report.skip('bundled:socketio-origin-header', 'Origin header not observed: client-capture=no /socket.io handshake; server-log=' + (socketLogLine || 'none (server does not log /socket.io)') + '; connected=' + (sock && sock.connected) + ' transport=' + (sock && sock.transport));
    }

    const apiReqs = reqs.filter((r) => r.url && (r.url.includes('/api/') || r.url.includes('/socket.io/')));
    const apiToServer = apiReqs.filter((r) => r.url.startsWith(serverUrl));
    const apiToApp = apiReqs.filter((r) => r.url.startsWith('wire-bundled://app'));
    report.check('bundled:api-to-server', apiReqs.length > 0 && apiToServer.length === apiReqs.length && apiToApp.length === 0, 'api=' + apiReqs.length + ' toServer=' + apiToServer.length + ' toApp=' + apiToApp.length);

    const domAssets = await evaluateOnTarget(pageTarget, "[...document.querySelectorAll('script[src],link[href]')].map((e) => e.src || e.href)").catch(() => []);
    const bundledDom = (domAssets || []).filter((u) => u.startsWith('wire-bundled://app'));
    const serverAssets = reqs.filter((r) => r.url && r.url.startsWith(serverUrl) && /\.(js|mjs|css)(\?|$)/.test(r.url));
    report.check('bundled:assets-from-app', domAssets.length > 0 && bundledDom.length === domAssets.length && serverAssets.length === 0, 'dom=' + domAssets.length + ' bundled=' + bundledDom.length + ' serverJsCss=' + serverAssets.length + ' sample=' + (domAssets || []).slice(0, 3).join(','));

    const violations = await evaluateOnTarget(pageTarget, 'window.__cspViolations || []').catch(() => []);
    const consoleErrors = await evaluateOnTarget(pageTarget, 'window.__consoleErrors || []').catch(() => []);
    report.check('bundled:zero-csp-violations', Array.isArray(violations) && violations.length === 0, JSON.stringify(violations).slice(0, 200));
    report.check('bundled:zero-console-errors', Array.isArray(consoleErrors) && consoleErrors.length === 0, JSON.stringify(consoleErrors).slice(0, 200));
  } finally {
    try { await app && app.child && app.child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    await serverA.stop();
    await sleep(500);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  // ---- server switch to a second real server ----
  {
    const serverB = await startReal('wire-bundled://app');
    const serverUrl2 = serverB.origin;
    const swPort = new URL(serverUrl2).port;
    const swCdp = await findFreePort();
    const swUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-e-sw-'));
    fs.writeFileSync(path.join(swUserData, 'server-config.json'), JSON.stringify({ serverUrl: serverA.origin }, null, 2));
    let swApp = null;
    try {
      swApp = launchElectron({ userData: swUserData, cdpPort: swCdp, extraArgs: ['--wire-bundled-client'] });
      let swTarget = await waitForTarget(swCdp, (t) => t.url === 'wire-bundled://app/index.html', 25000, 'bundled page before switch');
      await waitForPageReady(swTarget, swCdp, 10000);
      const before = serverA.log().length;
      await evaluateOnTarget(swTarget, 'window.electronAPI.showConnectScreen()').catch(() => {});
      const connectTarget = await waitForTarget(swCdp, (t) => t.url.startsWith('file://') && t.url.includes('connect.html'), 15000, 'connect screen').catch(() => null);
      if (connectTarget) {
        await waitConnectReady(connectTarget, swCdp);
        await evaluateOnTarget(connectTarget, '(() => { const i=document.getElementById("address"); i.value=' + JSON.stringify(serverUrl2) + '; document.getElementById("connect-form").dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})); return 1; })()').catch(() => {});
        swTarget = await waitForTarget(swCdp, (t) => t.url === 'wire-bundled://app/index.html', 25000, 'bundled page after switch').catch(() => null);
        report.check('bundled:switch-loads-bundled', !!swTarget, 'url=' + (swTarget && swTarget.url));
        if (swTarget) {
          await waitForPageReady(swTarget, swCdp, 10000);
          const wh2 = await evaluateOnTarget(swTarget, 'window.wireHost ? window.wireHost.serverEndpoint : null');
          report.check('bundled:switch-wireHost', wh2 === serverUrl2, 'endpoint=' + wh2);
          const csp2 = await evaluateOnTarget(swTarget, 'fetch("wire-bundled://app/index.html").then((r) => r.headers.get("content-security-policy"))');
          report.check('bundled:switch-csp', !!csp2 && csp2.includes(serverUrl2) && !csp2.includes(serverA.origin), 'csp=' + String(csp2).slice(0, 140));
          await waitFor(() => serverB.log().length > 0, 10000, 'new server request').catch(() => {});
          const oldLog = serverA.log().slice(before);
          const oldHit = oldLog.includes('/api/') || oldLog.includes('/socket.io/');
          report.check('bundled:switch-old-server-silent', !oldHit, 'old server log tail: ' + oldLog.slice(-160));
        }
      } else {
        report.check('bundled:switch-loads-bundled', false, 'connect screen not shown');
      }
    } finally {
      try { await swApp && swApp.child && swApp.child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      await serverB.stop();
      await sleep(400);
      try { fs.rmSync(swUserData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  }

  // ---- invalid endpoint is refused before anything loads ----
  {
    const badCdp = await findFreePort();
    const badUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-e-bad-'));
    fs.writeFileSync(path.join(badUserData, 'server-config.json'), JSON.stringify({ serverUrl: 'http://example.com' }, null, 2));
    let badApp = null;
    try {
      badApp = launchElectron({ userData: badUserData, cdpPort: badCdp, extraArgs: ['--wire-bundled-client'] });
      const connectTarget = await waitForTarget(badCdp, (t) => t.url.startsWith('file://') && t.url.includes('connect.html'), 20000, 'connect screen with error');
      await waitConnectReady(connectTarget, badCdp);
      let errText = '';
      const gotErr = await waitFor(async () => {
        errText = await evaluateOnTarget(connectTarget, 'document.getElementById("status-area")?.innerText || ""').catch(() => '');
        return /http only allowed|https/i.test(errText || '');
      }, 15000, 'connect error text').then(() => true).catch(() => false);
      report.check('bundled:invalid-endpoint-error', gotErr, 'last status-area=' + JSON.stringify(errText || '').slice(0, 160));
      const loadedBundled = await waitForTarget(badCdp, (t) => t.url === 'wire-bundled://app/index.html', 2000, 'bundled app').then(() => true).catch(() => false);
      report.check('bundled:invalid-endpoint-no-app', !loadedBundled, 'bundled app must not load');
    } finally {
      try { await badApp && badApp.child && badApp.child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      await sleep(400);
      try { fs.rmSync(badUserData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  }

  // ---- first connection from the connect screen loads the bundled app ----
  {
    const serverC = await startReal('wire-bundled://app');
    const cCdp = await findFreePort();
    const cUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-e-c-'));
    let cApp = null;
    try {
      cApp = launchElectron({ userData: cUserData, cdpPort: cCdp, extraArgs: ['--wire-bundled-client'] });
      const connect = await waitForTarget(cCdp, (t) => t.url.startsWith('file://') && t.url.includes('connect.html'), 20000, 'connect screen (first run)').catch(() => null);
      report.check('bundled:first-connect-screen', !!connect, 'url=' + (connect && connect.url));
      if (connect) {
        await waitConnectReady(connect, cCdp);
        await evaluateOnTarget(connect, '(() => { const i=document.getElementById("address"); i.value=' + JSON.stringify(serverC.origin) + '; document.getElementById("connect-form").dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})); return 1; })()').catch(() => {});
        const bundled = await waitForTarget(cCdp, (t) => t.url === 'wire-bundled://app/index.html', 25000, 'bundled page on first connect').catch(() => null);
        report.check('bundled:first-connect-bundled', !!bundled, 'url=' + (bundled && bundled.url));
        if (bundled) {
          await waitForPageReady(bundled, cCdp, 10000);
          const wh = await evaluateOnTarget(bundled, 'window.wireHost ? window.wireHost.serverEndpoint : null');
          report.check('bundled:first-connect-wireHost', wh === serverC.origin, 'endpoint=' + wh);
        }
      }
    } finally {
      try { await cApp && cApp.child && cApp.child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      await serverC.stop();
      await sleep(400);
      try { fs.rmSync(cUserData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  }

  // ---- CLIENT_URL unset (''): bundled socket uses websocket; polling-only is
  // observed with Origin + ACAO (a missing observation is a FAIL, never a SKIP) ----
  {
    const serverU = await startReal(''); // CLIENT_URL unset, represented as ''
    const uCdp = await findFreePort();
    const uUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-e-u-'));
    fs.writeFileSync(path.join(uUserData, 'server-config.json'), JSON.stringify({ serverUrl: serverU.origin }, null, 2));
    let uApp = null;
    try {
      uApp = launchElectron({ userData: uUserData, cdpPort: uCdp, extraArgs: ['--wire-bundled-client'] });
      const uTarget = await waitForTarget(uCdp, (t) => t.url === 'wire-bundled://app/index.html', 25000, 'bundled page (CLIENT_URL unset)').catch(() => null);
      report.check('bundled-unset:loads', !!uTarget, 'url=' + (uTarget && uTarget.url));
      if (uTarget) {
        await waitForPageReady(uTarget, uCdp, 10000);
        const uUname = 'eu' + Date.now().toString(36);
        const setVu = (sel, val) => evaluateOnTarget(uTarget, '(() => { const e=document.querySelector(' + JSON.stringify(sel) + '); if(!e) return false; e.value=' + JSON.stringify(val) + '; e.dispatchEvent(new Event("input",{bubbles:true})); return true; })()');
        await evaluateOnTarget(uTarget, 'document.getElementById("switch-auth")?.click()').catch(() => {});
        await waitFor(() => evaluateOnTarget(uTarget, "!!document.getElementById('auth-email')").then((v) => v === true), 10000, 'register form').catch(() => {});
        await setVu('#auth-username', uUname);
        await setVu('#auth-email', uUname + '@example.com');
        await setVu('#auth-password', 'E2ePass1234!');
        await setVu('#auth-password-confirm', 'E2ePass1234!');
        await evaluateOnTarget(uTarget, 'document.getElementById("auth-form")?.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}))').catch(() => {});
        const regU = await waitFor(() => evaluateOnTarget(uTarget, "!!document.querySelector('.nav-link')").then((v) => v === true), 40000, 'main UI after register (unset)').then(() => true).catch(() => false);
        report.check('bundled-unset:register', regU, 'user=' + uUname);

        // Default socket (the app's own) must use the websocket transport.
        const sockU = await waitFor(async () => {
          const v = await evaluateOnTarget(uTarget, `(async () => { try { const m = await import('/js/core/socket.js'); const s = m.getSocket(); return { connected: !!(s && s.connected), transport: s && s.io && s.io.engine ? s.io.engine.transport.name : null }; } catch (e) { return { error: String(e) }; } })()`).catch((e) => ({ error: String(e) }));
          return v && v.connected ? v : null;
        }, 30000, 'socket connect (unset)').then((v) => v).catch(() => ({ connected: false }));
        report.check('bundled-unset:socketio-connected', !!(sockU && sockU.connected), JSON.stringify(sockU));
        report.check('bundled-unset:transport-websocket', !!(sockU && sockU.transport === 'websocket'), 'transport=' + (sockU && sockU.transport));

        // Polling-only: a fresh socket.io connection forced onto polling. Capture
        // the /socket.io request Origin and response ACAO over CDP.
        const httpCapP = captureHttp(uTarget.webSocketDebuggerUrl, 15000);
        const pollRes = await evaluateOnTarget(uTarget, `(async () => {
          try {
            const { io } = await import('/js/vendor/socket.io-client.js');
            const token = Object.keys(localStorage).filter(k => k.startsWith('token::')).map(k => localStorage.getItem(k))[0];
            const s = io(${JSON.stringify(serverU.origin)}, { transports: ['polling'], reconnection: false, forceNew: true, auth: { token } });
            const ok = await new Promise((res) => { s.on('connect', () => res(true)); s.on('connect_error', () => res(false)); setTimeout(() => res(false), 8000); });
            s.close();
            return ok;
          } catch (e) { return 'err:' + e; }
        })()`).catch((e) => 'probe-error:' + e);
        const httpReqs = await httpCapP;
        const pollReq = httpReqs.find((r) => r.kind === 'request' && r.url && r.url.includes('/socket.io/'));
        const pollResp = httpReqs.find((r) => r.kind === 'response' && r.url && r.url.includes('/socket.io/'));
        report.check('bundled-unset:polling-connected', pollRes === true, 'polling connect=' + pollRes);
        if (pollReq && pollResp) {
          report.check('bundled-unset:polling-origin-observed', pollReq.origin === 'wire-bundled://app', 'origin=' + pollReq.origin + ' url=' + pollReq.url);
          report.check('bundled-unset:polling-acao-observed', pollResp.acao === 'wire-bundled://app', 'acao=' + pollResp.acao + ' status=' + pollResp.status);
        } else {
          // The request/response was NOT observed: this is a FAIL, never a SKIP.
          report.check('bundled-unset:polling-origin-observed', false, 'request not observed: req=' + JSON.stringify(pollReq) + ' resp=' + JSON.stringify(pollResp));
          report.check('bundled-unset:polling-acao-observed', false, 'response not observed: resp=' + JSON.stringify(pollResp));
        }
      }
    } finally {
      try { await uApp && uApp.child && uApp.child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      await serverU.stop();
      await sleep(400);
      try { fs.rmSync(uUserData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const report = makeReporter();
  const all = { A: sessionA, B: sessionB, C: sessionC, D: sessionD, E: sessionE, F: sessionF };
  const wanted = (process.env.E2E_SESSIONS || 'A,B,C,D,E,F').split(',').map((s) => s.trim().toUpperCase());
  const sessions = wanted.map((k) => all[k]).filter(Boolean);
  let crashed = 0;

  // Hard ceiling for the whole run. A wedged child must not hang CI forever.
  const watchdog = setTimeout(() => {
    console.error('[harness] global timeout after 20 minutes');
    process.exit(1);
  }, 20 * 60 * 1000);
  watchdog.unref();

  for (const session of sessions) {
    diag.session = session.name;
    diag.app = null;
    try {
      await session(report);
    } catch (err) {
      crashed++;
      console.error('  SESSION ERROR: ' + (err && err.message ? err.message : err));
      report.check(session.name + ':completed', false, err && err.message ? err.message : String(err));
    }
  }

  clearTimeout(watchdog);
  const failures = report.summary();
  process.exit(failures === 0 && crashed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('[harness] fatal:', err);
  process.exit(1);
});

// ---------------------------------------------------------------------------
// F. two servers, one window at a time, per-server partitions (Stage 1, D3)
// ---------------------------------------------------------------------------

async function sessionF(report) {
  report.section('F. per-server session partitions (bundled mode, D3)');

  const ROOT = path.resolve(__dirname, '..', '..');
  const startReal = async (clientUrl) => {
    const port = await findFreePort();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-f-'));
    const { env } = buildServerEnv({
      port, clientUrl, work,
      extraEnv: {
        JWT_SECRET: 'e2e-f-jwt-secret-0123456789abcdef0123456789abcdef',
        EMAIL_VERIFICATION_SECRET: 'e2e-f-email-secret-0123456789abcdef0123456789abcdef',
      },
    });
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    const origin = 'http://127.0.0.1:' + port;
    const up = await waitFor(async () => {
      try { return (await fetch(origin + '/api/version')).ok; } catch (e) { return false; }
    }, 30000, 'real wire server on ' + origin).then(() => true).catch(() => false);
    if (!up) { child.kill('SIGKILL'); throw new Error('real wire server did not start: ' + log.slice(-400)); }
    return { origin, child, log: () => log, stop: async () => { try { child.kill('SIGTERM'); } catch (e) {} } };
  };

  const serverA = await startReal('wire-bundled://app');
  const serverB = await startReal('wire-bundled://app');
  const cdpPort = await findFreePort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-e2e-f-ud-'));
  fs.writeFileSync(path.join(userData, 'server-config.json'), JSON.stringify({ serverUrl: serverA.origin }, null, 2));
  let app = null;
  let target = null;

  // ---- page helpers (close over the current `target` binding) ----
  const tokens = (t) => evaluateOnTarget(t, 'Object.keys(localStorage).filter(k => k.startsWith("token::")).map(k => localStorage.getItem(k))').catch(() => []);
  const dbNames = (t) => evaluateOnTarget(t, `(async () => { const dbs = await indexedDB.databases(); return dbs.map(d => d.name); })()`).catch(() => []);
  const setV = (t, sel, val) => evaluateOnTarget(t, '(() => { const e=document.querySelector(' + JSON.stringify(sel) + '); if(!e) return false; e.value=' + JSON.stringify(val) + '; e.dispatchEvent(new Event("input",{bubbles:true})); return true; })()');
  const registerOn = async (t, uname) => {
    const pw = 'E2ePass1234!';
    await evaluateOnTarget(t, 'document.getElementById("switch-auth")?.click()').catch(() => {});
    await waitFor(() => evaluateOnTarget(t, "!!document.getElementById('auth-email')").then((v) => v === true), 10000, 'register form').catch(() => {});
    await setV(t, '#auth-username', uname);
    await setV(t, '#auth-email', uname + '@example.com');
    await setV(t, '#auth-password', pw);
    await setV(t, '#auth-password-confirm', pw);
    await evaluateOnTarget(t, 'document.getElementById("auth-form")?.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}))').catch(() => {});
    return waitFor(() => evaluateOnTarget(t, "!!document.querySelector('.nav-link')").then((v) => v === true), 40000, 'main UI after register').then(() => true).catch(() => false);
  };
  const mkMarker = (t, value) => evaluateOnTarget(t, `(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('partition-test', 1); r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('store')) r.result.createObjectStore('store'); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const tx = db.transaction('store', 'readwrite');
    tx.objectStore('store').put(${JSON.stringify(value)}, 'key');
    await new Promise((res) => { tx.oncomplete = res; });
    return true;
  })()`).catch(() => false);
  const readMarker = (t) => evaluateOnTarget(t, `(async () => {
    const dbs = await indexedDB.databases();
    if (!dbs.some(d => d.name === 'partition-test')) return null;
    const db = await new Promise((res, rej) => { const r = indexedDB.open('partition-test', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const val = await new Promise((res) => { const tx = db.transaction('store', 'readonly'); const g = tx.objectStore('store').get('key'); g.onsuccess = () => res(g.result); g.onerror = () => res(null); });
    return val;
  })()`).catch(() => null);
  const switchTo = async (newOrigin, label) => {
    try { await evaluateOnTarget(target, 'window.electronAPI.showConnectScreen()'); } catch (e) { /* navigation */ }
    const connect = await waitForTarget(cdpPort, (t) => t.url.startsWith('file://') && t.url.includes('connect.html'), 15000, 'connect screen ' + label).catch(() => null);
    if (!connect) return null;
    await waitForPageReady(connect, cdpPort, 10000);
    await evaluateOnTarget(connect, '(() => { const i=document.getElementById("address"); i.value=' + JSON.stringify(newOrigin) + '; document.getElementById("connect-form").dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})); return 1; })()').catch(() => {});
    const t2 = await waitForTarget(cdpPort, (x) => x.url === 'wire-bundled://app/index.html', 25000, 'bundled page ' + label).catch(() => null);
    if (t2) await waitForPageReady(t2, cdpPort, 10000);
    return t2;
  };
  // CSP fetch probe: the page's own origin must load; the other server's origin
  // must be blocked by the per-partition CSP (connect-src). A blocked fetch
  // rejects with a TypeError AND fires a securitypolicyviolation event.
  const cspFetch = (t, ownOrigin, otherOrigin) => evaluateOnTarget(t, `(async () => {
    window.__cspViol = [];
    const h = (e) => window.__cspViol.push({ d: e.effectiveDirective, b: e.blockedURI });
    document.addEventListener('securitypolicyviolation', h);
    window.addEventListener('securitypolicyviolation', h);
    const tryFetch = (u) => fetch(u + '/api/version', { cache: 'no-store' }).then(r => 'ok:' + r.status).catch(e => 'err:' + (e && e.name));
    const own = await tryFetch(${JSON.stringify(ownOrigin)});
    const other = await tryFetch(${JSON.stringify(otherOrigin)});
    // The securitypolicyviolation event is dispatched asynchronously after the
    // fetch rejects; give it a tick before snapshotting.
    await new Promise((r) => setTimeout(r, 250));
    document.removeEventListener('securitypolicyviolation', h);
    window.removeEventListener('securitypolicyviolation', h);
    return { own, other, violations: window.__cspViol };
  })()`).catch((e) => ({ own: 'probe-error', other: 'probe-error', violations: [], error: String(e) }));
  // Microphone must be granted (fake capture device), camera must be denied by
  // the per-partition permission handlers.
  const micCam = (t) => evaluateOnTarget(t, `(async () => {
    const md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) return { audio: 'no-media-devices', video: 'no-media-devices' };
    const stop = (s) => { try { s.getTracks().forEach(tr => tr.stop()); } catch (e) {} };
    const audio = await md.getUserMedia({ audio: true }).then(s => { stop(s); return 'ok'; }).catch(e => 'err:' + (e && e.name));
    const video = await md.getUserMedia({ video: true }).then(s => { stop(s); return 'ok'; }).catch(e => 'err:' + (e && e.name));
    return { audio, video };
  })()`).catch((e) => ({ audio: 'probe-error', video: 'probe-error', error: String(e) }));

  try {
    app = launchElectron({ userData, cdpPort, extraArgs: ['--wire-bundled-client'] });
    target = await waitForTarget(cdpPort, (t) => t.url === 'wire-bundled://app/index.html', 25000, 'bundled page A');
    await waitForPageReady(target, cdpPort, 10000);

    // ---- A: register, token, marker ----
    const unameA = 'fa' + Date.now().toString(36);
    const regA = await registerOn(target, unameA);
    report.check('partitionF:register-on-A', regA, 'user=' + unameA);

    const tokenA = await tokens(target);
    report.check('partitionF:A-token-exists', Array.isArray(tokenA) && tokenA.length > 0, JSON.stringify(tokenA));

    await mkMarker(target, 'marker-A');
    const idbA = await dbNames(target);
    report.check('partitionF:A-indexedDB-exists', Array.isArray(idbA) && idbA.includes('partition-test'), JSON.stringify(idbA));
    const markerAVal = await readMarker(target);
    report.check('partitionF:A-marker-value', markerAVal === 'marker-A', 'marker=' + JSON.stringify(markerAVal));

    // ---- A: per-partition CSP (fetch) + mic/camera ----
    const cspA = await cspFetch(target, serverA.origin, serverB.origin);
    const aViol = JSON.stringify(cspA.violations || []);
    report.check('partitionF:A-csp-own-origin-loads', typeof cspA.own === 'string' && cspA.own.startsWith('ok'), 'own=' + cspA.own + ' violations=' + aViol.slice(0, 200));
    report.check('partitionF:A-csp-fetch-B-blocked', typeof cspA.other === 'string' && cspA.other.startsWith('err') && aViol.includes(serverB.origin), 'other=' + cspA.other + ' violations=' + aViol.slice(0, 200));
    const mcA = await micCam(target);
    report.check('partitionF:A-mic-allowed', mcA.audio === 'ok', 'audio=' + mcA.audio);
    report.check('partitionF:A-camera-denied', typeof mcA.video === 'string' && mcA.video.startsWith('err'), 'video=' + mcA.video);

    // ---- switch to B ----
    target = await switchTo(serverB.origin, 'B');
    report.check('partitionF:switch-to-B', !!target, 'url=' + (target && target.url));
    if (target) {
      const tokenB = await tokens(target);
      report.check('partitionF:B-no-A-token', Array.isArray(tokenB) && tokenB.length === 0, JSON.stringify(tokenB));
      const idbB = await dbNames(target);
      report.check('partitionF:B-no-A-indexedDB', Array.isArray(idbB) && !idbB.includes('partition-test'), JSON.stringify(idbB));

      // B-csp-is-B: HEADER COMPARE ONLY (this check does not observe a blocked
      // fetch; the observed-fetch assertions are partitionF:*-csp-fetch-*-blocked).
      const cspB = await evaluateOnTarget(target, 'fetch("wire-bundled://app/index.html").then((r) => r.headers.get("content-security-policy"))');
      report.check('partitionF:B-csp-is-B', !!cspB && cspB.includes(serverB.origin) && !cspB.includes(serverA.origin), 'csp=' + String(cspB).slice(0, 140));

      // ---- B's own data present on B ----
      const unameB = 'fb' + Date.now().toString(36);
      const regB = await registerOn(target, unameB);
      report.check('partitionF:B-register-on-B', regB, 'user=' + unameB);
      const tokenB2 = await tokens(target);
      report.check('partitionF:B-own-token-present', Array.isArray(tokenB2) && tokenB2.length > 0 && JSON.stringify(tokenB2) !== JSON.stringify(tokenA), 'B tokens=' + JSON.stringify(tokenB2));
      await mkMarker(target, 'marker-B');
      const markerBVal = await readMarker(target);
      report.check('partitionF:B-own-marker-present', markerBVal === 'marker-B', 'marker=' + JSON.stringify(markerBVal));

      // ---- B: per-partition CSP (fetch) + mic/camera ----
      const cspB2 = await cspFetch(target, serverB.origin, serverA.origin);
      const bViol = JSON.stringify(cspB2.violations || []);
      report.check('partitionF:B-csp-own-origin-loads', typeof cspB2.own === 'string' && cspB2.own.startsWith('ok'), 'own=' + cspB2.own + ' violations=' + bViol.slice(0, 200));
      report.check('partitionF:B-csp-fetch-A-blocked', typeof cspB2.other === 'string' && cspB2.other.startsWith('err') && bViol.includes(serverA.origin), 'other=' + cspB2.other + ' violations=' + bViol.slice(0, 200));
      const mcB = await micCam(target);
      report.check('partitionF:B-mic-allowed', mcB.audio === 'ok', 'audio=' + mcB.audio);
      report.check('partitionF:B-camera-denied', typeof mcB.video === 'string' && mcB.video.startsWith('err'), 'video=' + mcB.video);

      // ---- positive control: return to A; A's data survives, B's does not leak ----
      target = await switchTo(serverA.origin, 'A-return');
      report.check('partitionF:return-to-A', !!target, 'url=' + (target && target.url));
      if (target) {
        const tokenA2 = await tokens(target);
        report.check('partitionF:A-token-still-there', Array.isArray(tokenA2) && tokenA2.length > 0 && JSON.stringify(tokenA2) === JSON.stringify(tokenA), 'A tokens=' + JSON.stringify(tokenA2));
        const markerA2 = await readMarker(target);
        report.check('partitionF:A-marker-still-there', markerA2 === 'marker-A', 'marker=' + JSON.stringify(markerA2));
        const idbA2 = await dbNames(target);
        report.check('partitionF:A-indexedDB-still-there', Array.isArray(idbA2) && idbA2.includes('partition-test'), JSON.stringify(idbA2));
        const bTokenOnA = Array.isArray(tokenA2) && (tokenB2 || []).some((v) => tokenA2.includes(v));
        report.check('partitionF:A-no-B-token', !bTokenOnA, 'B token visible on A=' + bTokenOnA);
        const markerBOnA = markerA2 === 'marker-B';
        report.check('partitionF:A-no-B-marker', !markerBOnA, 'B marker visible on A=' + markerBOnA);
      }
    }
  } finally {
    try { await app && app.child && app.child.kill('SIGKILL'); } catch (e) {}
    await serverA.stop();
    await serverB.stop();
    await sleep(500);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) {}
  }
}
