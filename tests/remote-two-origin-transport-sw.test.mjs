// tests/remote-two-origin-transport-sw.test.mjs
//
// Phase 3 gap closure, part 5: Socket.IO transports, the service worker and the
// Electron update event over TWO ORIGINS (the UI origin has no /api and no
// /socket.io). The transport actually used is asserted three ways: the engine's
// own transport name, the WebSocket creations seen by CDP, and the polling
// requests in the request log.

import { before, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  startWorld, defineWorldTests, registerThroughUi, unlockThroughUi, uniqueName, socketReady, newUser,
  socketTransport, until, clickReal, startDmThroughUi, sendDmText, threadText, sessionOf, sleep,
} from './_two-origin-env.mjs';

let world = null;
before(async () => { world = await startWorld(); });
after(async () => { if (world) await world.stop(); });
const e2e = defineWorldTests(() => world);

const isPolling = (r) => /[?&]transport=polling/.test(r.url);
const wsHost = (u) => new URL(u.user.serverOrigin).host;

e2e('Socket.IO WebSocket ONLY (polling blocked): transport is "websocket", no polling attempt, DM delivered live', async ({ twoUsers }) => {
  const { alice, bob, names } = await twoUsers();
  const page = alice.page;

  // Block every polling request from now on, then reload so the whole socket
  // lifecycle (connect, auth, events) runs with polling unavailable.
  await page.setRequestInterception(true);
  page.on('request', (req) => { if (isPolling({ url: req.url() })) req.abort(); else req.continue(); });
  alice.resetLog();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await unlockThroughUi(alice);
  await socketReady(page);

  assert.equal(await socketTransport(page), 'websocket', 'the engine must report the websocket transport');
  assert.ok(alice.log.websockets.some((u) => u.startsWith(`ws://${new URL(alice.serverOrigin).host}/socket.io/`) && u.includes('transport=websocket')), 'a WebSocket to the server origin must have been opened');
  assert.equal(alice.log.requests.filter(isPolling).length, 0, 'no polling request may even be attempted when WebSocket works');

  await startDmThroughUi(alice.page, names.bob);
  await startDmThroughUi(bob.page, names.alice);
  const text = `ws-only-${uniqueName('m')}`;
  await sendDmText(bob.page, text);
  await until(async () => (await threadText(alice.page)).includes(text), { timeout: 30000, what: 'alice (websocket only) to receive the DM live' });
});

// FINDING (not a test): the app's own socket (core/socket.js) is configured
// transports ['websocket','polling'] WITHOUT tryAllTransports, so in a browser that
// has no WebSocket it never connects (engine stays "opening" on the websocket
// transport); it does not fall back to polling. That is existing client behaviour,
// the same in web mode, and not specific to remote mode. Polling is therefore
// exercised below with the SAME vendored client library, the same server and the
// same session token, started from the UI origin with transports ['polling'] and no
// upgrade. It is NOT the app's own socket object; the report says so.
e2e('Socket.IO POLLING ONLY (vendored client from the UI origin, upgrade disabled): transport is "polling", never a WebSocket, a DM event arrives live', async ({ twoUsers }) => {
  const { alice, bob, names } = await twoUsers();
  await startDmThroughUi(alice.page, names.bob);
  await startDmThroughUi(bob.page, names.alice);
  alice.resetLog();

  const result = await alice.page.evaluate(async (serverOrigin) => {
    const { io } = await import('/js/vendor/socket.io-client.js');
    const { getToken } = await import('/js/core/auth.js');
    window.__pollEvents = [];
    const s = io(serverOrigin, { transports: ['polling'], upgrade: false, auth: { token: getToken() }, reconnection: false, forceNew: true });
    window.__pollSocket = s;
    s.onAny((name, ...args) => window.__pollEvents.push({ name, args: JSON.stringify(args).slice(0, 200) }));
    await new Promise((resolve, reject) => {
      s.on('connect', resolve);
      s.on('connect_error', (e) => reject(new Error(`connect_error: ${e.message}`)));
      setTimeout(() => reject(new Error('polling socket did not connect in 20s')), 20000);
    });
    return { transport: s.io.engine.transport.name };
  }, alice.serverOrigin);
  assert.equal(result.transport, 'polling');

  const text = `poll-only-${uniqueName('m')}`;
  await sendDmText(bob.page, text);
  const ev = await until(() => alice.page.evaluate(() => window.__pollEvents.find((e) => e.name.startsWith('dm')) || null), { timeout: 45000, what: 'a dm event on the polling-only socket' });
  assert.ok(ev.name.startsWith('dm'));
  assert.equal(await alice.page.evaluate(() => window.__pollSocket.io.engine.transport.name), 'polling', 'it must still be on polling after the exchange');

  const polls = alice.requestsTo(alice.serverOrigin, '/socket.io/').filter(isPolling);
  assert.ok(polls.length >= 2, 'long-polling requests to the server origin must be in the log');
  assert.equal(alice.requestsTo(alice.uiOrigin, '/socket.io/').length, 0, 'nothing may be polled on the UI origin');
  assert.equal(alice.log.websockets.length, 0, 'the polling-only socket must not open a WebSocket (alice.log was reset after her app socket connected)');
  await alice.page.evaluate(() => window.__pollSocket.disconnect());
});

e2e('remote mode registers NO service worker (a web-mode control on the server origin does), media still works through blob URLs', async ({ newUser, twoUsers }) => {
  const { alice, bob, names } = await twoUsers();
  // Control: the same app in web mode on the server origin registers a worker.
  const control = await newUser('web-control', { wireHost: null, entryOrigin: world.server.origin });
  const controlName = uniqueName('wc');
  await registerThroughUi(control, controlName);
  const controlRegs = await until(() => control.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length || null), { timeout: 60000, what: 'the web-mode control to register its service worker' });
  assert.ok(controlRegs >= 1, 'control must register a worker, otherwise this test proves nothing');

  // By now the remote pages have been loaded at least as long as the control took.
  for (const u of [alice, bob]) {
    assert.deepEqual(await u.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0, `${u.label}: no service worker registration in remote mode`);
    assert.equal(await u.page.evaluate(() => navigator.serviceWorker.controller), null, `${u.label}: no controlling worker`);
    // (A worker's own script fetch is not a page request, so registrations + controller above are the proof.)
  }

  // Media without a worker: an E2EE audio attachment plays from a blob URL.
  const { sendFileViaComposer } = await import('./_dm-ui-helpers.mjs');
  const { wavBytes, writeFixture, tempDir } = await import('./_two-origin-env.mjs');
  const aSession = await sessionOf(alice); const bSession = await sessionOf(bob);
  await startDmThroughUi(alice.page, names.bob); await startDmThroughUi(bob.page, names.alice);
  const id = await sendFileViaComposer(alice.page, aSession.api, bSession.id, writeFixture(tempDir('wire-sw-'), 'tone.wav', wavBytes()));
  const sel = `#dm-messages > .chat-msg[data-msg-id="${id}"]`;
  await until(() => bob.page.$(sel), { timeout: 30000, what: 'the audio row' });
  await clickReal(bob.page, `${sel} .audio-player-play`);
  const src = await until(() => bob.page.evaluate((s) => { const a = document.querySelector(`${s} audio`); return a && a.readyState >= 2 ? a.currentSrc : null; }, sel), { timeout: 30000, what: 'the audio to decode' });
  assert.ok(src.startsWith('blob:'), 'media must use the blob fallback when no worker is available');
});

e2e('Electron update event: confirmation only, accepting it performs no service worker update and no network request', async ({ newUser }) => {
  const user = await newUser('alice', {
    onNewDocument: () => {
      window.__updateListener = null;
      window.electronAPI = { isElectron: true, onUpdateAvailable: (cb) => { window.__updateListener = cb; } };
    },
  });
  const consoleLogs = [];
  user.page.on('console', (m) => consoleLogs.push(m.text()));
  await registerThroughUi(user, uniqueName('al'));
  await socketReady(user.page);
  await until(() => user.page.evaluate(() => typeof window.__updateListener === 'function'), { what: 'the update listener to be registered' });

  await user.page.evaluate(() => window.__updateListener({ currentVersion: '1.0.0', serverVersion: '2.0.0' }));
  await until(() => user.page.$('#confirm-modal.active'), { what: 'the update confirmation' });
  assert.match(await user.page.$eval('#confirm-modal', (e) => e.innerText), /2\.0\.0/);

  const before = user.log.requests.length;
  await user.page.click('#confirm-modal-ok');
  await until(() => consoleLogs.some((l) => l.includes('Remote mode: no service worker update available')), { what: 'the remote-mode notice' });
  await sleep(0); // no sleeping assertion: the checks below are on recorded facts
  const newReqs = user.log.requests.slice(before).filter((r) => r.origin !== user.serverOrigin || !/\/api\/|\/socket\.io\//.test(r.pathname));
  assert.deepEqual(newReqs.map((r) => r.url), [], 'accepting the update must cause no static/worker request');
  assert.equal(await user.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
});


// Bug 2 reproduction: socket must fall back to polling when WebSocket is blocked.
e2e('socket falls back to polling when WebSocket is unavailable', async ({ twoUsers }) => {
  const { alice, names } = await twoUsers();
  // Create a second user whose browser has no WebSocket constructor.
  const wsBlocked = await newUser(world, 'wsblocked', { blockWebSocket: true });
  await registerThroughUi(wsBlocked, uniqueName('wb'));
  // The app socket should connect via polling (not hang on websocket).
  await until(async () => {
    try {
      return await wsBlocked.page.evaluate(async () => {
        const s = (await import('/js/core/socket.js')).getSocket();
        return s && s.connected === true;
      });
    } catch { return false; }
  }, { timeout: 30000, what: 'the socket to connect via polling' });
  const transport = await wsBlocked.page.evaluate(async () => {
    const s = (await import('/js/core/socket.js')).getSocket();
    return s?.io?.engine?.transport?.name || null;
  });
  assert.equal(transport, 'polling', 'socket must fall back to polling when WebSocket is blocked');

});
