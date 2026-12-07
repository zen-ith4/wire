// tests/remote-two-origin-scoping.test.mjs
//
// Phase 3 gap closure, Task 2: per-server scoping of client state, tested by
// BEHAVIOUR over two origins (the UI origin serves public/ only; the real server
// is elsewhere). In remote mode the UI origin says nothing about which server a
// record belongs to, so these records must be keyed by the SERVER endpoint:
//
//   identity unlock key   IndexedDB wire-e2ee-store / unlock-keys   "<server>::<userId>"
//   KDF (scheme-2) pin    localStorage wire.auth.scheme2.pins        "<server>|<username>"
//   peer key pin          IndexedDB wire-peer-trust / peer-pins      "<server>::<own>::<peer>"
//   DM version pin        localStorage wire.dm.v2.pins               "<server>|<own>|<peer>"
//   DM replay scope       localStorage wire.dm.v2.replay.v2          "<server>|<own>|<peer>"
//
// Test A inspects the REAL records after real flows. Test B keeps the same UI
// origin (same browser storage), points a second page at a SECOND real server
// where the same user id exists, and shows nothing carries over.

import { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  startWorld, startExtraServer, defineWorldTests, twoUsers, newUser, registerThroughUi, loginThroughUi,
  until, clickReal, sessionOf, startDmThroughUi, sendDmText, threadText, socketReady, idbKeys, lsJson, sleep,
} from './_two-origin-env.mjs';

let world = null;
beforeEach(async () => { world = await startWorld(); });
afterEach(async () => { if (world) await world.stop(); world = null; });
const e2e = defineWorldTests(() => world);

async function realFlows(alice, bob, names) {
  await startDmThroughUi(alice.page, names.bob);
  await startDmThroughUi(bob.page, names.alice);
  await sendDmText(alice.page, 'scope-one');
  await until(async () => (await threadText(bob.page)).includes('scope-one'), { what: 'bob to receive the first message' });
  await sendDmText(bob.page, 'scope-two');
  await until(async () => (await threadText(alice.page)).includes('scope-two'), { what: 'alice to receive the reply' });
  // Sign alice out and back in WITH "remember me", which is what persists the unlock key.
  await clickReal(alice.page, '.nav-link[data-view="settings"]');
  await clickReal(alice.page, '[data-category="account"]');
  await clickReal(alice.page, '#sign-out-button');
  await until(async () => {
    if (await alice.page.$('#auth-username')) return true;
    if (await alice.page.$('#confirm-modal.active')) await alice.page.click('#confirm-modal-ok');
    return false;
  }, { timeout: 30000, what: 'the login form after signing out' });
  await loginThroughUi(alice, names.alice, undefined, { remember: true });
  await socketReady(alice.page);
}

e2e('every scoped record written by real flows is keyed to the SERVER endpoint and never to the UI origin', async ({ twoUsers: mk }) => {
  const { alice, bob, names } = await mk();
  const a = await sessionOf(alice);
  const b = await sessionOf(bob);
  assert.deepEqual([a.id, b.id], [1, 2]);
  await realFlows(alice, bob, names);
  const S = alice.serverOrigin;
  const U = alice.uiOrigin;

  const unlock = await until(async () => { const k = await idbKeys(alice.page, 'wire-e2ee-store', 'unlock-keys'); return k && k.length ? k : null; }, { what: 'the unlock key to be persisted after a remember-me login' });
  assert.deepEqual(unlock, [`${S}::1`], 'identity unlock key is keyed to the server endpoint');

  assert.deepEqual(Object.keys(await lsJson(alice.page, 'wire.auth.scheme2.pins')), [`${S}|${names.alice.toLowerCase()}`], 'KDF pin');
  assert.deepEqual(await idbKeys(alice.page, 'wire-peer-trust', 'peer-pins'), [`${S}::1::2`], 'peer key pin');
  assert.deepEqual(Object.keys(await lsJson(alice.page, 'wire.dm.v2.pins')), [`${S}|1|2`], 'DM version pin');
  assert.deepEqual(Object.keys(await lsJson(alice.page, 'wire.dm.v2.replay.v2')), [`${S}|1|2`], 'DM replay scope');

  const everything = JSON.stringify([unlock, await lsJson(alice.page, 'wire.auth.scheme2.pins'), await idbKeys(alice.page, 'wire-peer-trust', 'peer-pins'),
    await lsJson(alice.page, 'wire.dm.v2.pins'), await lsJson(alice.page, 'wire.dm.v2.replay.v2')]);
  assert.ok(!everything.includes(U), 'no scoped record may mention the UI origin');
});

e2e('a second server behind the SAME UI origin does not inherit pins, replay state or unlock keys', async ({ t }) => {
  const s2 = await startExtraServer(world);
  try {
    const { alice, bob, names } = await twoUsers(world);
    assert.deepEqual([(await sessionOf(alice)).id, (await sessionOf(bob)).id], [1, 2]);
    await realFlows(alice, bob, names);
    const S1 = alice.serverOrigin;

    // Positive controls on server 1: the state really exists and the app's own readers see it.
    const replay = await lsJson(alice.page, 'wire.dm.v2.replay.v2');
    const knownIv = Object.keys(replay[`${S1}|1|2`])[0];
    const control = await alice.page.evaluate(async (iv, name) => {
      const kdf = await import('/js/crypto/account-kdf.js');
      const dm = await import('/js/crypto/messages/dm-v2-wire.js');
      const trust = await import('/js/crypto/keys/peer-trust.js');
      const gate = await import('/js/crypto/keys/peer-key-gate.js');
      const ctx = await gate.getPeerTrustContext();
      return {
        kdfPinned: kdf.isScheme2Pinned(name),
        dmPin: dm.readDmV2Pin(2),
        replayVerdict: dm.classifyDmV2Iv(2, iv, 987654),
        peerPin: Boolean(await trust.getPeerPin(2, ctx)),
        ctxOrigin: ctx && ctx.origin,
      };
    }, knownIv, names.alice);
    assert.equal(control.kdfPinned, true, 'control: KDF pin is visible on server 1');
    assert.equal(control.dmPin, 2, 'control: server 1 has the DM v2 version pinned (readDmV2Pin is 1 when nothing is recorded)');
    assert.equal(control.replayVerdict, 'replay', 'control: a seen IV is a replay on server 1');
    assert.equal(control.peerPin, true, 'control: the peer pin is visible on server 1');
    assert.equal(control.ctxOrigin, S1);
    // Token is now scoped to the server endpoint.
    const tokenOnS1 = await alice.page.evaluate(() => {
      // Find the scoped token key for server 1
      const keys = Object.keys(localStorage).filter(k => k.startsWith('token::'));
      return keys.length ? localStorage.getItem(keys[0]) : localStorage.getItem('token');
    });

    // Same browser storage (same context, same UI origin), a different server.
    const other = await newUser(world, 'alice-on-s2', { context: alice.ctx, wireHost: { serverEndpoint: s2.origin }, serverOrigin: s2.origin });
    // The token from server 1 must NOT be sent to server 2.
    // Wait a bit for any requests to be made.
    await sleep(3000);
    const leakedRequests = other.requestsTo(s2.origin, '/api').filter(r => r.authorization === `Bearer ${tokenOnS1}`);
    assert.equal(leakedRequests.length, 0, 'server 1 token must not be sent to server 2');

    // Clear any token for server 2 (shouldn't exist, but just in case).
    await other.page.evaluate(() => {
      Object.keys(localStorage).filter(k => k.startsWith('token::')).forEach(k => localStorage.removeItem(k));
      localStorage.removeItem('token');
    });
    await other.page.reload({ waitUntil: 'domcontentloaded' });
    await other.page.waitForSelector('#auth-username', { timeout: 60000 });

    // Before this page has any account on server 2, the pin must not be there.
    const beforeAccount = await other.page.evaluate(async (name) => (await import('/js/crypto/account-kdf.js')).isScheme2Pinned(name), names.alice);
    assert.equal(beforeAccount, false, 'the KDF pin made on server 1 must not apply to server 2');

    // The same user id (1) exists on server 2 and has the same peer id (2).
    await registerThroughUi(other, names.alice);
    await socketReady(other.page);
    assert.equal((await sessionOf(other)).id, 1, 'server 2 gave the user the same id as server 1');

    const onS2 = await other.page.evaluate(async (iv) => {
      const dm = await import('/js/crypto/messages/dm-v2-wire.js');
      const trust = await import('/js/crypto/keys/peer-trust.js');
      const gate = await import('/js/crypto/keys/peer-key-gate.js');
      const ctx = await gate.getPeerTrustContext();
      return {
        dmPin: dm.readDmV2Pin(2),
        replayVerdict: dm.classifyDmV2Iv(2, iv, 987654),
        peerPin: await trust.getPeerPin(2, ctx),
        ctxOrigin: ctx && ctx.origin,
      };
    }, knownIv);
    assert.equal(onS2.ctxOrigin, s2.origin, 'the pin store is addressed by the second server');
    assert.equal(onS2.dmPin, 1, 'the DM v2 pin from server 1 must not apply to server 2 (1 = nothing recorded)');
    assert.equal(onS2.replayVerdict, 'new', 'an IV seen on server 1 must not count as a replay on server 2');
    assert.equal(onS2.peerPin, null, 'the peer key pin from server 1 must not apply to server 2');
    assert.deepEqual(await idbKeys(other.page, 'wire-e2ee-store', 'unlock-keys'), [`${S1}::1`], 'server 1\'s unlock key stays under server 1');
    other.assertClean();
  } finally {
    await s2.stop().catch(() => {});
  }
});
