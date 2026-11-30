// tests/remote-two-origin-session-dm.test.mjs
//
// Phase 3 gap closure, part 1: session lifecycle and live DM text over TWO
// ORIGINS. The UI is served by a static server that has no /api and no
// /socket.io; the real Wire server is on another port; window.wireHost is
// injected before any page script. Everything is driven through the real UI.
//
// Every test asserts (tests/_two-origin-env.mjs, assertClean) that nothing
// reached /api or /socket.io on the UI origin, nothing reached any origin other
// than UI and server, and the page threw no uncaught error.

import { before, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  startWorld, defineWorldTests, registerThroughUi, loginThroughUi, uniqueName,
  socketReady, until, clickReal, sessionOf, UI_PASSWORD,
  startDmThroughUi, sendDmText, threadText,
} from './_two-origin-env.mjs';

let world = null;
before(async () => { world = await startWorld(); });
after(async () => { if (world) await world.stop(); });
const e2e = defineWorldTests(() => world);

e2e('register through the UI, session survives reload, logout, login again - all against the server origin', async ({ newUser }) => {
  const user = await newUser('alice');
  const name = uniqueName('al');

  await registerThroughUi(user, name);
  await socketReady(user.page);

  // The registration really went to the server origin, never the UI origin.
  const reg = user.requestsTo(user.serverOrigin, '/api/auth/register');
  assert.equal(reg.length, 1, 'exactly one register request must have been made, to the server origin');
  assert.equal(reg[0].method, 'POST');
  assert.equal(user.requestsTo(user.uiOrigin, '/api').length, 0);

  const tokenBefore = await user.page.evaluate(() => localStorage.getItem('token'));
  assert.ok(tokenBefore, 'a session token must be stored after registration');

  // Reload: the session survives (token kept), the E2EE identity is locked, so
  // the app asks for the password instead of the login form.
  user.resetLog();
  await user.page.reload({ waitUntil: 'domcontentloaded' });
  await user.page.waitForSelector('#unlock-password', { timeout: 60000 });
  assert.equal(await user.page.$('#auth-username'), null, 'a surviving session must not fall back to the login form');
  assert.equal(await user.page.evaluate(() => localStorage.getItem('token')), tokenBefore, 'the session token must survive the reload');

  await user.page.type('#unlock-password', UI_PASSWORD);
  await user.page.click('#unlock-form button[type="submit"]');
  await user.page.waitForSelector('.nav-link', { timeout: 60000 });
  await socketReady(user.page);

  // After the reload the app talks to the server origin again (profile + socket).
  const me = user.requestsTo(user.serverOrigin, '/api/me');
  assert.ok(me.length >= 1, 'after the reload the app must call /api/me on the server origin');
  assert.ok(user.log.websockets.some((u) => u.startsWith(`ws://${new URL(user.serverOrigin).host}/socket.io/`)), 'the socket must reconnect to the server origin');
  const session = await sessionOf(user);
  assert.equal(session.username, name, 'the reloaded session is the same user');

  // Logout through Settings -> Account -> Sign out.
  await clickReal(user.page, '.nav-link[data-view="settings"]');
  await clickReal(user.page, '[data-category="account"]');
  await clickReal(user.page, '#sign-out-button');
  // Either a confirmation appears first or the app signs out straight away;
  // wait for whichever it is (a navigation may race any single probe).
  await until(async () => {
    if (await user.page.$('#auth-username')) return true;
    if (await user.page.$('#confirm-modal.active')) {
      await user.page.click('#confirm-modal-ok');
    }
    return false;
  }, { timeout: 30000, what: 'the login form after signing out' });
  assert.equal(await user.page.evaluate(() => localStorage.getItem('token')), null, 'logout must remove the session token');
  assert.equal(await user.page.$('.nav-link'), null, 'the app shell must be gone after logout');

  // The old token no longer opens anything it was not meant to; log in again.
  await loginThroughUi(user, name);
  await socketReady(user.page);
  const again = await sessionOf(user);
  assert.equal(again.username, name);
});

e2e('DM text: alice sends, bob receives it live and decrypted, bob replies, alice receives it live', async ({ twoUsers }) => {
  const { alice, bob, names } = await twoUsers();

  await startDmThroughUi(alice.page, names.bob);
  await startDmThroughUi(bob.page, names.alice);

  const toBob = `hello-bob-${uniqueName('m')}`;
  await sendDmText(alice.page, toBob);
  // Bob does not navigate, reload or click: the message must arrive by the socket.
  bob.resetLog();
  await until(async () => (await threadText(bob.page)).includes(toBob), { timeout: 30000, what: 'bob to see the message live' });
  assert.equal(bob.requestsTo(bob.uiOrigin, '/api').length, 0);

  const toAlice = `hello-alice-${uniqueName('m')}`;
  await sendDmText(bob.page, toAlice);
  await until(async () => (await threadText(alice.page)).includes(toAlice), { timeout: 30000, what: 'alice to see the reply live' });

  // The text is E2EE at rest: the server's copy must not contain the plaintext.
  const aliceSession = await sessionOf(alice);
  const bobId = (await sessionOf(bob)).id;
  const rows = await aliceSession.api(`/api/dm/messages/${bobId}/recent?limit=20`);
  assert.equal(rows.status, 200);
  const raw = JSON.stringify(rows.body);
  assert.ok(!raw.includes(toBob) && !raw.includes(toAlice), 'the server must only hold ciphertext');
});
