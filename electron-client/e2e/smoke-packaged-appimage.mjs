import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  auditAppImageListing,
  REQUIRED_APPIMAGE_ENTRIES,
} from '../../scripts/check-appimage-content.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function fail(message) {
  console.error(`AppImage smoke: FAIL — ${message}`);
  process.exitCode = 1;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function cdpTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!response.ok) throw new Error(`CDP /json/list returned ${response.status}`);
  return response.json();
}

function cdpEvaluate(wsUrl, expression, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = new WebSocket(wsUrl);
    const timer = setTimeout(() => finish(new Error(`CDP evaluation timed out after ${timeoutMs}ms`)), timeoutMs);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
      if (error) reject(error);
      else resolve(value);
    }

    socket.onopen = () => socket.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }));
    socket.onmessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id !== 1) return;
      if (message.error) return finish(new Error(`CDP error: ${JSON.stringify(message.error)}`));
      const result = message.result || {};
      if (result.exceptionDetails) {
        return finish(new Error(`Page exception: ${result.exceptionDetails.text || 'unknown'}`));
      }
      finish(null, result.result?.value);
    };
    socket.onerror = () => finish(new Error('CDP websocket error'));
  });
}

async function waitForConnectReady(port, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let lastUrl = '(no page target yet)';
  while (Date.now() < deadline) {
    try {
      const targets = await cdpTargets(port);
      const target = targets.find((item) => item.type === 'page' && item.url.includes('connect.html'));
      if (target) {
        lastUrl = target.url;
        const ready = await cdpEvaluate(
          target.webSocketDebuggerUrl,
          'document.documentElement.dataset.connectReady === "1"',
        );
        if (ready === true) return target;
      }
    } catch {
      // The remote-debugging endpoint appears before the first page is ready.
    }
    await sleep(250);
  }
  throw new Error(`connect screen did not become ready; last URL: ${lastUrl}`);
}

function readProcessFacts(pid) {
  try {
    const executable = fs.readlinkSync(`/proc/${pid}/exe`);
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    if (!args.length) return null;
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const seccomp = status.match(/^Seccomp:\s+(\d+)/m)?.[1] || 'unknown';
    const userNamespace = fs.readlinkSync(`/proc/${pid}/ns/user`);
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const statTail = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
    return {
      pid: Number(pid),
      executable,
      ppid: Number(statTail[1]),
      pgrp: Number(statTail[2]),
      args,
      seccomp,
      userNamespace,
    };
  } catch {
    return null;
  }
}

function allProcessFacts() {
  const processes = [];
  let procEntries;
  try { procEntries = fs.readdirSync('/proc'); } catch { return processes; }
  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue;
    const facts = readProcessFacts(entry);
    if (facts) processes.push(facts);
  }
  return processes;
}

function hasSwitch(facts, name) {
  const command = facts.args.join(' ');
  return new RegExp(`(?:^|\\s)${name}(?:=|\\s|$)`).test(command);
}

function stopProcessGroup(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
  return Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    sleep(1200),
  ]).then(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  });
}

async function main() {
  const [appImageArgument, listingArgument] = process.argv.slice(2);
  if (!appImageArgument || !listingArgument) {
    fail('usage: node e2e/smoke-packaged-appimage.mjs <AppImage> <asar-list.txt>');
    return;
  }

  const appImage = path.resolve(appImageArgument);
  const listingPath = path.resolve(listingArgument);
  if (!fs.statSync(appImage).isFile()) throw new Error(`not a file: ${appImage}`);
  const content = auditAppImageListing(fs.readFileSync(listingPath, 'utf8'));
  console.log(`AppImage content policy: ${content.ok ? 'PASS' : 'FAIL'}`);
  console.log(`app.asar entries: ${content.entries.length}`);
  console.log(`required client entries: ${content.requiredPresent.length}/${REQUIRED_APPIMAGE_ENTRIES.length}`);
  if (!content.ok) {
    for (const violation of content.violations) {
      console.error(`- ${violation.entry}: ${violation.reason}`);
    }
    throw new Error('packaged content policy failed before launch');
  }

  const userNamespaceProbe = spawnSync('unshare', ['-Ur', 'true'], { stdio: 'ignore' });
  console.log(`AppRun user-namespace probe (unshare -Ur true): ${userNamespaceProbe.status === 0 ? 'available' : 'unavailable'}`);

  const port = await findFreePort();
  const userData = path.join(process.env.HOME || '/tmp', `wire-appimage-userdata-${process.pid}`);
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userData}`,
    '--password-store=gnome-libsecret',
  ];
  const child = spawn(appImage, args, {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' },
  });
  const output = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk) => {
      const text = chunk.toString();
      output.push(text);
      if (process.env.APPIMAGE_SMOKE_VERBOSE === '1') process.stdout.write(text);
    });
  }

  const timeout = setTimeout(() => {
    console.error('AppImage smoke: child process exceeded 100s');
    void stopProcessGroup(child);
  }, 100000);

  try {
    const target = await waitForConnectReady(port);
    console.log(`Connect screen ready: ${target.url}`);
    console.log('Connect readiness marker: document.documentElement.dataset.connectReady === "1"');
    const launcher = readProcessFacts(child.pid);
    const allProcesses = allProcessFacts();
    const processes = allProcesses.filter((item) =>
      (launcher && item.pgrp === launcher.pgrp) ||
      item.args.some((arg) => arg.includes(userData)) ||
      (launcher && item.args[0] === launcher.args[0]),
    );
    if (launcher && !processes.some((item) => item.pid === launcher.pid)) processes.unshift(launcher);
    const browser = processes.find((item) =>
      item.pid !== child.pid &&
      path.basename(item.executable) === 'wire-desktop-client' &&
      !hasSwitch(item, '--type'),
    );
    const renderers = processes.filter((item) => hasSwitch(item, '--type=renderer'));
    const noSandboxSeen = processes.some((item) => hasSwitch(item, '--no-sandbox'));
    const rendererSandboxEnabled = renderers.some((item) =>
      hasSwitch(item, '--enable-sandbox') && item.seccomp === '2',
    );
    const rendererNamespaceDiffers = browser
      ? renderers.some((item) => item.userNamespace !== browser.userNamespace)
      : null;
    console.log(`AppImage launcher PID: ${child.pid}; Chromium browser PID: ${browser?.pid ?? 'not observed'}; process records: ${processes.length}; renderer records: ${renderers.length}`);
    for (const item of processes.slice(0, 10)) {
      const command = item.args.join(' ');
      const type = command.match(/--type=([^\s]+)/)?.[1] || 'browser';
      console.log(`process PID ${item.pid} PPID ${item.ppid} PGRP ${item.pgrp}: type=${type}`);
    }
    const evidenceProcesses = [launcher, browser, ...renderers]
      .filter(Boolean)
      .filter((item, index, list) => list.findIndex((other) => other.pid === item.pid) === index)
      .slice(0, 6);
    for (const item of evidenceProcesses) {
      const type = item.pid === child.pid
        ? 'AppImage launcher'
        : hasSwitch(item, '--type=renderer')
          ? 'renderer'
          : 'Chromium browser';
      console.log(`${type} PID ${item.pid}: --no-sandbox=${hasSwitch(item, '--no-sandbox')}; --enable-sandbox=${hasSwitch(item, '--enable-sandbox')}; Seccomp=${item.seccomp}; userns=${item.userNamespace}`);
      const relevantSwitches = item.args.join(' ').match(/--(?:type=\S+|no-sandbox|enable-sandbox|user-data-dir=\S+|app-path=\S+|remote-debugging-port=\S+)/g) || [];
      console.log(`${type} evidence switches: ${relevantSwitches.join(' ')}`);
    }
    console.log(`Renderer user namespace differs from Chromium browser: ${rendererNamespaceDiffers === null ? 'NOT OBSERVED' : rendererNamespaceDiffers ? 'YES' : 'NO'}`);
    const sandboxFinding = noSandboxSeen
      ? 'DISABLED (--no-sandbox observed)'
      : rendererSandboxEnabled
        ? `ENABLED (renderer --enable-sandbox and Seccomp=2 observed; no --no-sandbox observed; renderer-userns-isolated=${rendererNamespaceDiffers === null ? 'unknown' : rendererNamespaceDiffers})`
        : 'NOT VERIFIED (renderer sandbox switch or Seccomp=2 evidence missing)';
    console.log(`Chromium sandbox finding: ${sandboxFinding}`);
    if (renderers.length === 0) {
      console.warn('Renderer process was not visible in /proc at evidence sampling time.');
    }
    console.log('AppImage smoke: PASS');
  } catch (error) {
    console.error(`AppImage smoke: FAIL — ${error.message}`);
    if (output.length) console.error(`AppImage output (last lines):\n${output.join('').split(/\r?\n/).slice(-30).join('\n')}`);
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
    await stopProcessGroup(child);
  }
}

main().catch((error) => {
  fail(error?.stack || String(error));
});
