// Stage 2 (A): Socket.IO CORS for the bundled origin.
// Tests T1-T4 using the real setupSocketIO.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const { allowedSocketOrigins, BUNDLED_APP_ORIGIN } = require('../config/socket.js');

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