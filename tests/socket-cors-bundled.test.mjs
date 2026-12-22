// Stage 2 (A): Socket.IO CORS for the bundled origin.
// Tests T1-T6 using the real setupSocketIO and a real spawned server.
// T7-T11 (roadmap R7.7, F-007): the allowRequest origin gate that
// decides whether a connection is ACCEPTED at all, beside the CORS
// headers T1-T6 assert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const { allowedSocketOrigins, BUNDLED_APP_ORIGIN } = require('../config/socket.js');
const { buildServerEnv } = require('../electron-client/e2e/server-env.js');
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');
const { io: ioClient } = require('socket.io-client');

// ---------------------------------------------------------------------------
// Helper: start a real Socket.IO server and make raw HTTP requests
// ---------------------------------------------------------------------------

function startServer(clientUrl) {
  return new Promise((resolve) => {
    const { setupSocketIO } = require('../config/socket.js');
    // Set CLIENT_URL before requiring
    if (clientUrl === undefined) {
      delete process.env.CLIENT_URL;
    } else {
      process.env.CLIENT_URL = clientUrl;
    }
    // Clear cache so setupSocketIO picks up the new env
    delete require.cache[require.resolve('../config/socket.js')];
    const { setupSocketIO: freshSetup } = require('../config/socket.js');
    const server = http.createServer();
    const io = freshSetup(server);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, io, port: server.address().port });
    });
  });
}

function rawRequest(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// T1: CLIENT_URL unset (empty string) — bundled origin allowed
// ---------------------------------------------------------------------------

test('T1: CLIENT_URL unset — polling GET with Origin wire-bundled://app gets ACAO', async () => {
  const { server, io, port } = await startServer('');
  try {
    const res = await rawRequest(port, 'GET', '/socket.io/?EIO=4&transport=polling', {
      Origin: BUNDLED_APP_ORIGIN,
    });
    assert.equal(res.headers['access-control-allow-origin'], BUNDLED_APP_ORIGIN);
  } finally {
    io.close();
    server.close();
  }
});

test('T1b: CLIENT_URL unset — preflight OPTIONS gets 2xx and ACAO', async () => {
  const { server, io, port } = await startServer('');
  try {
    const res = await rawRequest(port, 'OPTIONS', '/socket.io/?EIO=4&transport=polling', {
      Origin: BUNDLED_APP_ORIGIN,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization',
    });
    assert.ok(res.status >= 200 && res.status < 300, 'preflight must be 2xx, got ' + res.status);
    assert.equal(res.headers['access-control-allow-origin'], BUNDLED_APP_ORIGIN);
  } finally {
    io.close();
    server.close();
  }
});

// ---------------------------------------------------------------------------
// T2: CLIENT_URL=https://chat.example.com — both origins allowed
// ---------------------------------------------------------------------------

test('T2: CLIENT_URL set — both CLIENT_URL and bundled origin allowed', async () => {
  const { server, io, port } = await startServer('https://chat.example.com');
  try {
    const res1 = await rawRequest(port, 'GET', '/socket.io/?EIO=4&transport=polling', {
      Origin: BUNDLED_APP_ORIGIN,
    });
    assert.equal(res1.headers['access-control-allow-origin'], BUNDLED_APP_ORIGIN);

    const res2 = await rawRequest(port, 'GET', '/socket.io/?EIO=4&transport=polling', {
      Origin: 'https://chat.example.com',
    });
    assert.equal(res2.headers['access-control-allow-origin'], 'https://chat.example.com');
  } finally {
    io.close();
    server.close();
  }
});

// ---------------------------------------------------------------------------
// T3: Negative — hostile origins get no ACAO
// ---------------------------------------------------------------------------

test('T3: hostile origins get no Access-Control-Allow-Origin', async () => {
  const { server, io, port } = await startServer('');
  const hostile = [
    'https://evil.example',
    'null',
    'wire-bundled://app.evil.com',
    'wire-bundled://application',
    'wire-bundled://app:8080',
    'http://app',
  ];
  try {
    for (const origin of hostile) {
      const res = await rawRequest(port, 'GET', '/socket.io/?EIO=4&transport=polling', { Origin: origin });
      assert.equal(res.headers['access-control-allow-origin'], undefined, 'ACAO must be absent for ' + origin);
    }
    // No Origin header
    const res = await rawRequest(port, 'GET', '/socket.io/?EIO=4&transport=polling', {});
    assert.equal(res.headers['access-control-allow-origin'], undefined, 'ACAO must be absent without Origin');
  } finally {
    io.close();
    server.close();
  }
});

// ---------------------------------------------------------------------------
// Unit tests for allowedSocketOrigins
// ---------------------------------------------------------------------------

test('allowedSocketOrigins: unset gives only bundled origin', () => {
  assert.deepEqual(allowedSocketOrigins(undefined), [BUNDLED_APP_ORIGIN]);
  assert.deepEqual(allowedSocketOrigins(''), [BUNDLED_APP_ORIGIN]);
  assert.deepEqual(allowedSocketOrigins('   '), [BUNDLED_APP_ORIGIN]);
});

test('allowedSocketOrigins: CLIENT_URL is added, not replacing bundled', () => {
  assert.deepEqual(
    allowedSocketOrigins('https://chat.example.com'),
    [BUNDLED_APP_ORIGIN, 'https://chat.example.com']
  );
});

test('allowedSocketOrigins: CLIENT_URL already bundled gives only one entry', () => {
  assert.deepEqual(allowedSocketOrigins(BUNDLED_APP_ORIGIN), [BUNDLED_APP_ORIGIN]);
});

// ---------------------------------------------------------------------------
// Shared: spawn a REAL wire server (same env-building code as the harness)
// ---------------------------------------------------------------------------

const SERVER_JS = path.join(ROOT, 'server.js');

function startRealtimeServer({ clientUrl, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const work = cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'wire-cors-real-'));
    const port = 0; // pick a free port below
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const freePort = probe.address().port;
      probe.close(() => {
        const { env } = buildServerEnv({ port: freePort, clientUrl, work });
        const child = spawn(process.execPath, [SERVER_JS], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let log = '';
        child.stdout.on('data', (d) => { log += d; });
        child.stderr.on('data', (d) => { log += d; });
        const origin = 'http://127.0.0.1:' + freePort;
        const deadline = Date.now() + 30000;
        const poll = async () => {
          try {
            if ((await fetch(origin + '/api/version')).ok) {
              resolve({ origin, port: freePort, env, work, child, log: () => log, stop: async () => { try { child.kill('SIGTERM'); } catch (e) { /* ignore */ } } });
              return;
            }
          } catch (e) { /* not up yet */ }
          if (Date.now() > deadline) { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } reject(new Error('real server did not start: ' + log.slice(-400))); return; }
          setTimeout(poll, 200);
        };
        poll();
      });
    });
  });
}

// ---------------------------------------------------------------------------
// T4: authenticated polling-only — a valid session token authenticates over
// the polling transport (no WebSocket), and a bad token is refused.
// ---------------------------------------------------------------------------

test('T4: authenticated polling-only connects with a valid session token', async () => {
  const srv = await startRealtimeServer({ clientUrl: '' });
  try {
    // Insert a user into the spawned server's DB, then mint a session token
    // with the SAME JWT_SECRET the server uses (buildServerEnv default).
    const db = new Database(path.join(srv.work, 'db', 'wire.db'));
    let userId;
    try {
      userId = Number(
        db.prepare(
          "INSERT INTO users (username, password_hash, auth_scheme, kdf_salt, kdf_iterations, is_admin, is_active) VALUES ('t4user', 'x', 3, ?, 600000, 0, 1)"
        ).run(Buffer.alloc(16, 7).toString('base64')).lastInsertRowid
      );
    } finally { db.close(); }
    const token = jwt.sign({ id: userId, username: 't4user', is_admin: false, tv: 0 }, srv.env.JWT_SECRET, { expiresIn: '1h' });

    const sock = await new Promise((resolve, reject) => {
      const s = ioClient(srv.origin, { auth: { token }, transports: ['polling'], reconnection: false, forceNew: true });
      let done = false;
      s.on('connect', () => { if (!done) { done = true; resolve(s); } });
      s.on('connect_error', (e) => { if (!done) { done = true; reject(e); } });
      setTimeout(() => { if (!done) { done = true; reject(new Error('connect timeout')); } }, 8000);
    });
    try {
      assert.equal(sock.connected, true, 'polling socket must connect');
      assert.equal(sock.io.engine.transport.name, 'polling', 'transport must be polling, not websocket');
    } finally { sock.close(); }

    // Negative: a garbage token must be refused (never a silent connect).
    const refused = await new Promise((resolve) => {
      const s = ioClient(srv.origin, { auth: { token: 'not-a-jwt' }, transports: ['polling'], reconnection: false, forceNew: true });
      let done = false;
      s.on('connect', () => { if (!done) { done = true; s.close(); resolve(false); } });
      s.on('connect_error', () => { if (!done) { done = true; s.close(); resolve(true); } });
      setTimeout(() => { if (!done) { done = true; s.close(); resolve(true); } }, 8000);
    });
    assert.equal(refused, true, 'a bad token must be refused');
  } finally {
    await srv.stop();
    try { fs.rmSync(srv.work, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// T5: a .env holding CLIENT_URL must NOT leak through when the harness/E2E
// builds the child env with CLIENT_URL='' (unset). Uses the SAME env-building
// code as the harness (buildServerEnv) and a temp cwd holding the .env.
// ---------------------------------------------------------------------------

test('T5: .env CLIENT_URL does not override CLIENT_URL="" from the env builder', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-cors-t5-'));
  fs.writeFileSync(path.join(work, '.env'), 'CLIENT_URL=https://dotenv.example\n');
  const srv = await startRealtimeServer({ clientUrl: '', cwd: work });
  try {
    // The .env value must NOT be allowed (effective CLIENT_URL stayed '').
    const dotenvRes = await rawRequest(srv.port, 'GET', '/socket.io/?EIO=4&transport=polling', { Origin: 'https://dotenv.example' });
    assert.equal(dotenvRes.headers['access-control-allow-origin'], undefined, '.env CLIENT_URL must not leak through CLIENT_URL=""');
    // The bundled origin is still allowed.
    const bundledRes = await rawRequest(srv.port, 'GET', '/socket.io/?EIO=4&transport=polling', { Origin: BUNDLED_APP_ORIGIN });
    assert.equal(bundledRes.headers['access-control-allow-origin'], BUNDLED_APP_ORIGIN);
  } finally {
    await srv.stop();
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// T6: an explicit CLIENT_URL wins over a .env that holds a different value.
// ---------------------------------------------------------------------------

test('T6: explicit CLIENT_URL wins over .env CLIENT_URL', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-cors-t6-'));
  fs.writeFileSync(path.join(work, '.env'), 'CLIENT_URL=https://dotenv.example\n');
  const srv = await startRealtimeServer({ clientUrl: 'https://explicit.example', cwd: work });
  try {
    const explicitRes = await rawRequest(srv.port, 'GET', '/socket.io/?EIO=4&transport=polling', { Origin: 'https://explicit.example' });
    assert.equal(explicitRes.headers['access-control-allow-origin'], 'https://explicit.example', 'explicit CLIENT_URL must be allowed');
    const dotenvRes = await rawRequest(srv.port, 'GET', '/socket.io/?EIO=4&transport=polling', { Origin: 'https://dotenv.example' });
    assert.equal(dotenvRes.headers['access-control-allow-origin'], undefined, '.env CLIENT_URL must be ignored when an explicit value is set');
    // Bundled origin is always allowed too.
    const bundledRes = await rawRequest(srv.port, 'GET', '/socket.io/?EIO=4&transport=polling', { Origin: BUNDLED_APP_ORIGIN });
    assert.equal(bundledRes.headers['access-control-allow-origin'], BUNDLED_APP_ORIGIN);
  } finally {
    await srv.stop();
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// R7.7 (F-007): the allowRequest origin GATE. The `cors` option above only
// decides whether a browser MAY READ the response; allowRequest decides
// whether the handshake is accepted at all. A present-but-unlisted Origin is
// refused on both transports; a MISSING Origin stays allowed so non-browser
// clients (native socket clients, test harnesses) keep working — rejecting
// them would break legitimate use without adding protection the session
// token does not already provide.
// ---------------------------------------------------------------------------

function rawUpgrade(port, origin) {
  return new Promise((resolve, reject) => {
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': 'dG9sb25zIOWM784Uv2f0Qg==',
      'Sec-WebSocket-Version': '13',
    };
    if (origin !== undefined) headers.Origin = origin;
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/socket.io/?EIO=4&transport=websocket', headers });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.headers, upgraded: true });
    });
    req.on('response', (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('T7: polling accepted without an Origin header (non-browser clients)', async () => {
  const { server, io, port } = await startServer('');
  try {
    const res = await rawRequest(port, 'GET', '/socket.io/?EIO=4&transport=polling', {});
    assert.equal(res.status, 200, 'a missing Origin must not be rejected — native clients rely on it');
    assert.match(res.body, /^0\{/, 'the handshake payload must still be served');
    assert.equal(res.headers['access-control-allow-origin'], undefined, 'no Origin means no CORS grant');
  } finally {
    io.close();
    server.close();
  }
});

test('T8: WebSocket upgrade with the bundled origin is accepted', async () => {
  const { server, io, port } = await startServer('');
  try {
    const res = await rawUpgrade(port, BUNDLED_APP_ORIGIN);
    assert.equal(res.upgraded, true, 'the bundled origin must be able to open a WebSocket');
    assert.equal(res.status, 101);
    assert.match(res.headers['sec-websocket-accept'] || '', /^[A-Za-z0-9+/=]+$/, 'a valid accept key must be handed out');
    assert.equal(res.headers['access-control-allow-origin'], BUNDLED_APP_ORIGIN);
  } finally {
    io.close();
    server.close();
  }
});

test('T9: polling with a hostile origin is refused at the accept gate', async () => {
  const { server, io, port } = await startServer('');
  try {
    const res = await rawRequest(port, 'GET', '/socket.io/?EIO=4&transport=polling', { Origin: 'https://evil.example' });
    assert.ok(res.status >= 400, 'a present-but-unlisted Origin must be rejected, got ' + res.status);
    assert.doesNotMatch(res.body, /^0\{/, 'no handshake payload may be served to a hostile origin');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  } finally {
    io.close();
    server.close();
  }
});

test('T10: WebSocket upgrade with a hostile origin never upgrades', async () => {
  const { server, io, port } = await startServer('');
  try {
    const res = await rawUpgrade(port, 'https://evil.example');
    assert.notEqual(res.upgraded, true, 'a hostile Origin must not open a WebSocket');
    assert.notEqual(res.status, 101, 'no 101 Switching Protocols for a hostile origin');
    assert.equal(res.headers['sec-websocket-accept'], undefined, 'no accept key may be handed out');
  } finally {
    io.close();
    server.close();
  }
});

test('T11: CLIENT_URL origin accepted at the gate; Origin-less WebSocket still upgrades', async () => {
  const { server, io, port } = await startServer('https://chat.example.com');
  try {
    const allowed = await rawRequest(port, 'GET', '/socket.io/?EIO=4&transport=polling', { Origin: 'https://chat.example.com' });
    assert.equal(allowed.status, 200, 'CLIENT_URL origin must be accepted');
    assert.match(allowed.body, /^0\{/, 'the handshake payload must be served');

    const upgraded = await rawUpgrade(port, undefined);
    assert.equal(upgraded.upgraded, true, 'a WebSocket without Origin (native client) must still upgrade');
  } finally {
    io.close();
    server.close();
  }
});
