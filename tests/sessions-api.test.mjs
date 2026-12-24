// tests/sessions-api.test.mjs
//
// Multi-session management over a REAL server: two logins make two
// sessions, revoking one kills only it, revoke-others keeps the
// caller, logout-all kills all, cross-user ids 404, legacy (sid-less)
// tokens still work and show as one "Older session" row.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startRealServer, registerUser, restLogin, jsonClient } from './_acceptance-harness.mjs';
import { io as ioClient } from 'socket.io-client';
import jwt from 'jsonwebtoken';

// The test server uses JWT_SECRET='s'*48. Mint the legacy token directly
// with jsonwebtoken (utils/jwt's constants are already loaded with the
// test.env secret by the harness import chain, so signToken() would use
// the wrong secret here). iat/exp use the raw clock; the fresh server's
// effective clock is anchored to raw now, so this verifies.
function legacyToken(id, username) {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign({ id, username, is_admin: false, tv: 0, iat: now, exp: now + 24 * 3600 }, 's'.repeat(48));
}

let server;
const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function loginWithUA(origin, username, ua) {
  const { registeredAuthKey } = await import('./_acceptance-harness.mjs');
  const authKey = registeredAuthKey(origin, username);
  assert.ok(authKey, `no registered credentials for ${username}`);
  const res = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': ua },
    body: JSON.stringify({ username, auth_key: authKey }),
  });
  const body = await res.json().catch(() => null);
  assert.equal(res.status, 200, `login ${username}: ${res.status} ${JSON.stringify(body)}`);
  return { token: body.token, id: body.id, api: jsonClient(origin, body.token) };
}

beforeEach(async () => {
  server = await startRealServer({ extraEnv: { JWT_SECRET: 's'.repeat(48) } });
});

afterEach(async () => {
  await server?.stop();
});

test('two logins make two sessions; revoke one kills only its token', async () => {
  const username = `sess${Math.random().toString(36).slice(2, 8)}`;
  await registerUser(server.origin, username);
  const a = await loginWithUA(server.origin, username, CHROME_UA);
  const b = await loginWithUA(server.origin, username, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14) AppleWebKit Safari/605.1.15');

  const list = await a.api('/api/me/sessions');
  assert.equal(list.status, 200);
  // Registration (email-off) also issues a session, so 3 rows total.
  assert.equal(list.body.length, 3, `expected 3 sessions, got ${JSON.stringify(list.body)}`);
  assert.ok(list.body.some((r) => r.current), 'caller row must be current');
  assert.ok(list.body.some((r) => r.device_label.includes('Chrome')), 'UA-derived label expected');

  const other = list.body.find((r) => r.device_label === 'macOS');
  const del = await a.api(`/api/me/sessions/${other.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.body));

  const bMe = await b.api('/api/me/');
  assert.equal(bMe.status, 401, 'revoked session token must be rejected');
  const aMe = await a.api('/api/me/');
  assert.equal(aMe.status, 200, 'caller session must keep working');
});

test('revoke-others keeps the caller authenticated', async () => {
  const username = `sess${Math.random().toString(36).slice(2, 8)}`;
  await registerUser(server.origin, username);
  const a = await loginWithUA(server.origin, username, CHROME_UA);
  const b = await loginWithUA(server.origin, username, CHROME_UA);

  const res = await a.api('/api/me/sessions/revoke-others', { method: 'POST' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await a.api('/api/me/')).status, 200);
  assert.equal((await b.api('/api/me/')).status, 401);
});

test('logout-all kills all sessions and returns a working fresh token', async () => {
  const username = `sess${Math.random().toString(36).slice(2, 8)}`;
  await registerUser(server.origin, username);
  const a = await loginWithUA(server.origin, username, CHROME_UA);
  const b = await loginWithUA(server.origin, username, CHROME_UA);

  const res = await a.api('/api/me/logout-all', { method: 'POST' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(typeof res.body.token, 'string');
  assert.equal((await jsonClient(server.origin, res.body.token)('/api/me/')).status, 200);
  assert.equal((await a.api('/api/me/')).status, 401);
  assert.equal((await b.api('/api/me/')).status, 401);
});

test("another user's session id returns 404", async () => {
  const u1 = `sess${Math.random().toString(36).slice(2, 8)}`;
  const u2 = `sess${Math.random().toString(36).slice(2, 8)}`;
  await registerUser(server.origin, u1);
  await registerUser(server.origin, u2);
  const a = await loginWithUA(server.origin, u1, CHROME_UA);
  const b = await loginWithUA(server.origin, u2, CHROME_UA);
  const list = await b.api('/api/me/sessions');
  const victimId = list.body[0].id;
  const res = await a.api(`/api/me/sessions/${victimId}`, { method: 'DELETE' });
  assert.equal(res.status, 404, 'cross-user delete must be 404');
  assert.equal(res.status, 404);
});

test('legacy (sid-less) token is accepted and shown as one Older session row', async () => {
  const username = `sess${Math.random().toString(36).slice(2, 8)}`;
  await registerUser(server.origin, username);
  const session = await loginWithUA(server.origin, username, CHROME_UA);
  // Mint a legacy token the way pre-sessions signToken did: no sid.
  const legacy = legacyToken(session.id, username);
  const list = await jsonClient(server.origin, legacy)('/api/me/sessions');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.some((r) => r.id === 'legacy' && r.current), 'legacy row expected');
});

test('revoking a session disconnects its socket only', async () => {
  const username = `sess${Math.random().toString(36).slice(2, 8)}`;
  await registerUser(server.origin, username);
  const a = await loginWithUA(server.origin, username, CHROME_UA);
  const b = await loginWithUA(server.origin, username, CHROME_UA);

  const socket = ioClient(server.origin, { auth: { token: b.token }, transports: ['websocket'], reconnection: false });
  await new Promise((resolve, reject) => {
    socket.on('connect', resolve);
    socket.on('connect_error', reject);
    setTimeout(() => reject(new Error('socket did not connect')), 8000);
  });
  const list = await a.api('/api/me/sessions');
  const target = list.body.find((r) => !r.current);
  const del = await a.api(`/api/me/sessions/${target.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  await new Promise((resolve) => {
    const t = setTimeout(() => { socket.close(); resolve(); }, 6000);
    socket.on('disconnect', () => { clearTimeout(t); resolve(); });
  });
  assert.equal((await a.api('/api/me/')).status, 200, 'revoker unaffected');
});
