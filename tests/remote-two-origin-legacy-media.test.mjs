// tests/remote-two-origin-legacy-media.test.mjs
//
// Phase 3 gap closure, part 4: the LEGACY (pre-encryption, non-E2EE) media paths
// over TWO ORIGINS. The UI cannot create such attachments (every new DM
// attachment is sealed), so each test seeds rows into the TEMPORARY database and
// the TEMPORARY DM upload dir (seedLegacyDmAttachment) and then drives the real
// UI as the recipient. Such rows are shown with a "Not encrypted" mark and their
// media goes through scoped token URLs:
//
//   GET /api/dm/attachments/:id/media-token  ->  GET /api/dm/attachments/:id?token=...
//
// Paths exercised: audio-player.js (resolveAudioSource, token refresh),
// video-player.js, voice-message.js, attachments.js downloadAttachmentWeb().
// NOT reachable from a remote-mode browser and therefore NOT covered:
// attachments.js downloadAttachmentNative (needs Capacitor), audio-player.js
// resolveAudioUrl (no callers anywhere in public/js).

import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  startWorld, defineWorldTests, sessionOf, until, clickReal, tempDir,
  pngBytes, wavBytes, sha256, canDecode, startDmThroughUi, seedLegacyDmAttachment, ROOT,
} from './_two-origin-env.mjs';

let world = null;
before(async () => { world = await startWorld(); });
after(async () => { if (world) await world.stop(); });
const e2e = defineWorldTests(() => world);

const VIDEO_FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'tiny-vp8.webm');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'latin1');

/** Alice and Bob exist; the legacy rows go from Alice to Bob; Bob opens the thread. */
async function withLegacyThread(twoUsers, rows) {
  const dl = tempDir('wire-ldl-');
  const { alice, bob, names } = await twoUsers({ bob: { downloadDir: dl } });
  const a = await sessionOf(alice);
  const b = await sessionOf(bob);
  const ids = rows.map((r) => seedLegacyDmAttachment(world.server, { from: a.id, to: b.id, ...r }));
  await startDmThroughUi(bob.page, names.alice);
  for (const id of ids) await until(() => bob.page.$(`#dm-messages > .chat-msg[data-msg-id="${id}"]`), { timeout: 30000, what: `legacy row ${id}` });
  return { alice, bob, ids, dl };
}

const sel = (id) => `#dm-messages > .chat-msg[data-msg-id="${id}"]`;

function assertTokenUrl(user, url, id, what) {
  assert.ok(url.startsWith(`${user.serverOrigin}/api/dm/attachments/${id}?token=`), `${what}: media URL must be the server origin plus a media token, got ${url.slice(0, 80)}`);
  assert.ok(!url.startsWith(user.uiOrigin), `${what}: media URL must not point at the UI origin`);
}

async function waitDownload(user, n) {
  return until(() => user.log.downloads.length >= n && user.log.downloads[n - 1], { timeout: 30000, what: `download #${n}` });
}

e2e('legacy DM image and PDF: shown with the "Not encrypted" mark, image decodes, downloads (downloadAttachmentWeb) are byte-equal', async ({ twoUsers }) => {
  const png = await pngBytes(64, 48);
  const { bob, ids } = await withLegacyThread(twoUsers, [
    { name: 'old.png', mime: 'image/png', bytes: png },
    { name: 'old.pdf', mime: 'application/pdf', bytes: PDF },
  ]);
  const [imgId, pdfId] = ids;
  assert.ok(await bob.page.$(`${sel(imgId)} .dm-not-encrypted`), 'a legacy row is marked as not encrypted');

  const dims = await until(() => bob.page.evaluate((s) => {
    const i = document.querySelector(`${s} img`);
    return i && i.complete && i.naturalWidth > 0 ? [i.naturalWidth, i.naturalHeight] : null;
  }, sel(imgId)), { timeout: 30000, what: 'the legacy image to decode' });
  assert.deepEqual(dims, [64, 48]);
  const imgReq = bob.requestsTo(bob.serverOrigin, `/api/dm/attachments/${imgId}`);
  assert.ok(imgReq.length >= 1, 'the legacy image is fetched from the server origin');

  await bob.page.$eval(`${sel(imgId)} .chat-msg-download`, (e) => e.click());
  const g1 = await waitDownload(bob, 1);
  assert.equal(sha256(fs.readFileSync(g1.path)), sha256(png), 'image download bytes must equal the stored bytes');

  await bob.page.$eval(`${sel(pdfId)} .chat-attachment[data-action="attachment-download"]`, (e) => e.click());
  const g2 = await waitDownload(bob, 2);
  assert.equal(g2.name, 'old.pdf');
  assert.equal(sha256(fs.readFileSync(g2.path)), sha256(PDF), 'PDF download bytes must equal the stored bytes');
  assert.equal(bob.requestsTo(bob.uiOrigin, '/api/dm/attachments/').length, 0);
});

e2e('legacy DM audio: token URL on the server origin, decodes, download is byte-equal', async ({ twoUsers }) => {
  const wav = wavBytes({ seconds: 1.5 });
  const { bob, ids: [id] } = await withLegacyThread(twoUsers, [{ name: 'old.wav', mime: 'audio/wav', bytes: wav }]);

  const info = await until(() => bob.page.evaluate((s) => {
    const a = document.querySelector(`${s} audio`);
    return a && a.src ? a.src : null;
  }, sel(id)), { what: 'the audio element to get its source' });
  assertTokenUrl(bob, info, id, 'legacy audio');

  await clickReal(bob.page, `${sel(id)} .audio-player-play`);
  const media = await until(() => bob.page.evaluate((s) => {
    const a = document.querySelector(`${s} audio`);
    return a && a.readyState >= 2 && Number.isFinite(a.duration) && a.duration > 0 ? [a.readyState, a.duration] : null;
  }, sel(id)), { timeout: 30000, what: 'the legacy audio to decode' });
  assert.ok(Math.abs(media[1] - 1.5) < 0.2);
  assert.ok(bob.requestsTo(bob.serverOrigin, `/api/dm/attachments/${id}/media-token`).length >= 1, 'a media token is requested from the server origin');

  await bob.page.$eval(`${sel(id)} .audio-player-download`, (e) => e.click());
  const got = await waitDownload(bob, 1);
  assert.equal(sha256(fs.readFileSync(got.path)), sha256(wav));
});

e2e('legacy DM voice message: token URL on the server origin, decodes and advances', async ({ twoUsers }) => {
  const { bob, ids: [id] } = await withLegacyThread(twoUsers, [{ name: 'voice.wav', mime: 'audio/wav', bytes: wavBytes({ seconds: 1.5 }), voice: true }]);
  assert.ok(await bob.page.$(`${sel(id)} .voice-message`), 'the row renders as a voice message');
  const src = await until(() => bob.page.$eval(`${sel(id)} audio`, (a) => a.src || null).catch(() => null), { what: 'the voice audio source' });
  assertTokenUrl(bob, src, id, 'legacy voice message');

  await clickReal(bob.page, `${sel(id)} .voice-message-play`);
  await until(() => bob.page.evaluate((s) => {
    const a = document.querySelector(`${s} audio`);
    return a && a.readyState >= 2 && a.currentTime > 0;
  }, sel(id)), { timeout: 30000, what: 'the legacy voice message to decode and advance' });
  assert.equal(bob.requestsTo(bob.uiOrigin, '/api/dm/attachments/').length, 0);
});

e2e('legacy DM video: token URL on the server origin and bytes requested from it (codec-independent)', async ({ twoUsers }) => {
  const { bob, ids: [id] } = await withLegacyThread(twoUsers, [{ name: 'old.webm', mime: 'video/webm', bytes: fs.readFileSync(VIDEO_FIXTURE) }]);
  const src = await until(() => bob.page.$eval(`${sel(id)} video`, (v) => v.src || null).catch(() => null), { what: 'the video source' });
  assertTokenUrl(bob, src, id, 'legacy video');
  await until(() => bob.requestsTo(bob.serverOrigin, `/api/dm/attachments/${id}`).some((r) => /[?&]token=/.test(r.url)), { timeout: 30000, what: 'the token-URL request for the video bytes' });
  assert.equal(bob.requestsTo(bob.uiOrigin, '/api/dm/attachments/').length, 0);
});

e2e('legacy DM video: decoded (readyState, videoWidth)', async ({ twoUsers, t }) => {
  const { bob, ids: [id] } = await withLegacyThread(twoUsers, [{ name: 'old.webm', mime: 'video/webm', bytes: fs.readFileSync(VIDEO_FIXTURE) }]);
  if (!(await canDecode(bob.page, 'video', 'video/webm; codecs="vp8"'))) {
    t.skip('this Chromium cannot decode VP8/WebM; the routing test above still ran');
    return;
  }
  const media = await until(() => bob.page.evaluate((s) => {
    const v = document.querySelector(`${s} video`);
    return v && v.readyState >= 2 && v.videoWidth > 0 ? [v.videoWidth, v.videoHeight] : null;
  }, sel(id)), { timeout: 30000, what: 'the legacy video to decode' });
  assert.deepEqual(media, [160, 120]);
});

// A real expiry, no forged token: the DM media token lives 90 s (utils/jwt.js).
// The audio is ~60 s of PCM so the browser has NOT buffered it all; after the
// token is rejected, seeking forces a new ranged request, which fails with 401,
// and audio-player.js attemptTokenRefreshAndRetry() must recover with a new token.
e2e('legacy DM audio: media token refresh after REAL expiry (about 95 s), recovery uses the server origin', { timeout: 420000 }, async ({ twoUsers }) => {
  const wav = wavBytes({ seconds: 60, rate: 8000 });
  const { bob, ids: [id] } = await withLegacyThread(twoUsers, [{ name: 'long.wav', mime: 'audio/wav', bytes: wav }]);

  const firstUrl = await until(() => bob.page.$eval(`${sel(id)} audio`, (a) => a.src || null).catch(() => null), { what: 'the audio source' });
  assertTokenUrl(bob, firstUrl, id, 'before expiry');
  const tokenCallsBefore = bob.requestsTo(bob.serverOrigin, `/api/dm/attachments/${id}/media-token`).length;

  // Wait until the server really rejects that token. The probe is also a
  // cross-origin ranged fetch from the UI origin, so CORS for Range is exercised.
  const status = await until(async () => {
    const s = await bob.page.evaluate(async (u) => {
      try { return (await fetch(u, { headers: { Range: 'bytes=0-1' } })).status; } catch (e) { return `fetch failed: ${e.message}`; }
    }, firstUrl);
    if (typeof s === 'string') throw new Error(s);
    return s === 401 || s === 403 ? s : null;
  }, { timeout: 150000, step: 5000, what: 'the first media token to be rejected by the server' });
  assert.ok(status === 401 || status === 403);

  await clickReal(bob.page, `${sel(id)} .audio-player-play`);
  await bob.page.$eval(`${sel(id)} audio`, (a) => { a.currentTime = 50; });

  await until(() => bob.page.evaluate((s) => {
    const a = document.querySelector(`${s} audio`);
    return a && a.readyState >= 2 && a.currentTime >= 49 ? true : null;
  }, sel(id)), { timeout: 60000, what: 'playback to resume after the token refresh' });

  const tokenCallsAfter = bob.requestsTo(bob.serverOrigin, `/api/dm/attachments/${id}/media-token`).length;
  assert.ok(tokenCallsAfter > tokenCallsBefore, 'a NEW media token must have been requested from the server origin');
  const secondUrl = await bob.page.$eval(`${sel(id)} audio`, (a) => a.src);
  assert.notEqual(secondUrl, firstUrl, 'the element must now use the refreshed URL');
  assertTokenUrl(bob, secondUrl, id, 'after refresh');
});
