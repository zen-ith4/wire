// tests/logout-all-http.test.mjs
//
// Step 0 reproduction for multi-session management: POST /api/me/logout-all
// over a REAL server. The pre-existing tests/logout-all.test.mjs only
// exercised bumpTokenVersion() directly, never the HTTP handler, so it
// could not see that the handler then calls signToken() on a user row
// without token_version (findUserById does not select it) and throws
// "signToken: token_version must be provided" AFTER the bump committed
// — a 500 that also leaves the caller logged out with no replacement
// token. This test drives the endpoint end to end.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startRealServer, registerUser, restLogin, jsonClient } from './_acceptance-harness.mjs';

let server;

before(async () => {
  server = await startRealServer();
});

after(async () => {
  await server?.stop();
});

test('POST /api/me/logout-all returns 200 with a fresh token', async () => {
  const username = `logoutall${Math.random().toString(36).slice(2, 8)}`;
  await registerUser(server.origin, username);
  const { token, api } = await restLogin(server.origin, username);

  const res = await api('/api/me/logout-all', { method: 'POST' });
  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  assert.equal(typeof res.body.token, 'string', 'response must carry a fresh token');
  assert.ok(res.body.token.length > 20);

  // The fresh token must authenticate.
  const me = await jsonClient(server.origin, res.body.token)('/api/me/');
  assert.equal(me.status, 200, `fresh token rejected: ${JSON.stringify(me.body)}`);
  // The old token must be dead (token_version bumped).
  const old = await jsonClient(server.origin, token)('/api/me/');
  assert.equal(old.status, 401, 'pre-logout-all token should be revoked');
});
