// tests/tui/supervisor.test.mjs
//
// The supervisor is tested against tiny fake child scripts (not against the
// real server): a clean exit, a nonzero exit, an uncaught throw, a long-lived
// child that must be killed, and a child that ignores SIGTERM.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ServerSupervisor } from '../../scripts/tui/lib/supervisor.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-tui-super-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeScript(name, body) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, body);
  return file;
}

const GOOD = writeScript('good.mjs', "console.log('hello');\n");
const FAIL = writeScript('fail.mjs', "console.error('boom');\nprocess.exit(7);\n");
const CRASH = writeScript('crash.mjs', "throw new Error('uncaught');\n");
const TALK = writeScript(
  'talk.mjs',
  "const t = setInterval(() => console.log('tick'), 100);\nprocess.on('SIGTERM', () => { clearInterval(t); process.exit(0); });\n"
);
const STUBBORN = writeScript(
  'stubborn.mjs',
  "console.log('stubborn up');\nconst t = setInterval(() => {}, 100);\nprocess.on('SIGTERM', () => {});\n"
);

function waitFor(predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

test('a clean child exits as stopped with code 0', async () => {
  const sup = new ServerSupervisor({ cwd: tmp, serverScript: GOOD });
  const exited = new Promise((resolve) => sup.once('exit', resolve));
  assert.equal(sup.start(), true);
  await exited;
  assert.equal(sup.status, 'stopped');
  assert.deepEqual(sup.exitInfo, { code: 0, signal: null });
  sup.destroy();
});

test('a nonzero exit is reported as crashed', async () => {
  const sup = new ServerSupervisor({ cwd: tmp, serverScript: FAIL });
  const exited = new Promise((resolve) => sup.once('exit', resolve));
  sup.start();
  await exited;
  assert.equal(sup.status, 'crashed');
  assert.equal(sup.exitInfo.code, 7);
  sup.destroy();
});

test('an uncaught exception is reported as crashed', async () => {
  const sup = new ServerSupervisor({ cwd: tmp, serverScript: CRASH });
  const exited = new Promise((resolve) => sup.once('exit', resolve));
  sup.start();
  await exited;
  assert.equal(sup.status, 'crashed');
  assert.notEqual(sup.exitInfo.code, 0);
  sup.destroy();
});

test('child output is handed out as data events', async () => {
  const sup = new ServerSupervisor({ cwd: tmp, serverScript: GOOD });
  const chunks = [];
  sup.on('data', ({ stream, text }) => chunks.push({ stream, text }));
  const exited = new Promise((resolve) => sup.once('exit', resolve));
  sup.start();
  await exited;
  assert.ok(chunks.some((c) => c.stream === 'stdout' && c.text.includes('hello')));
  sup.destroy();
});

test('stop() terminates a long-running child cleanly', async () => {
  const sup = new ServerSupervisor({ cwd: tmp, serverScript: TALK });
  sup.start();
  // status flips to 'running' synchronously in start(), so wait for actual
  // child output before killing — otherwise SIGTERM lands before the child
  // has installed its handler and the default action kills it.
  await waitFor(() => sup.lastLines.length > 0);
  assert.ok(sup.uptimeMs() >= 0);
  await sup.stop();
  assert.equal(sup.status, 'stopped');
  assert.equal(sup.running, false);
  sup.destroy();
});

test('stop() escalates to SIGKILL when the child ignores SIGTERM', async () => {
  const sup = new ServerSupervisor({ cwd: tmp, serverScript: STUBBORN, killGraceMs: 300 });
  sup.start();
  await waitFor(() => sup.lastLines.length > 0);
  await sup.stop();
  assert.equal(sup.status, 'crashed');
  assert.equal(sup.exitInfo.signal, 'SIGKILL');
  sup.destroy();
});

test('restart() stops and starts again', async () => {
  const sup = new ServerSupervisor({ cwd: tmp, serverScript: GOOD });
  const firstExit = new Promise((resolve) => sup.once('exit', resolve));
  sup.start();
  await firstExit;
  await sup.restart();
  await waitFor(() => sup.status === 'stopped');
  sup.destroy();
});

test('a spawn failure surfaces as crashed, not as an unhandled error', async () => {
  const sup = new ServerSupervisor({ cwd: tmp, serverScript: 'definitely-not-here.mjs' });
  const exited = new Promise((resolve) => sup.once('exit', resolve));
  sup.start();
  await exited;
  assert.equal(sup.status, 'crashed');
  sup.destroy();
});