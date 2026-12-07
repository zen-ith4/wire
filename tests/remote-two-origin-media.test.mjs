// tests/remote-two-origin-media.test.mjs
//
// Phase 3 gap closure, part 2: E2EE media over TWO ORIGINS (UI origin has no
// /api and no /socket.io). Alice sends through the real composer, Bob receives
// live and the test asserts decoded results and byte-equal downloads.
//
// Paths exercised here are the ENCRYPTED ones (new DM attachments are always
// E2EE): attachment-e2ee.js attachmentUrl() -> resolveServerUrl, blob URLs for
// playback, downloadEncryptedAttachment() for downloads, xhrUpload() (upload.js)
// for avatar and banner. Legacy token-URL paths live in the legacy test file.
//
// Codec policy: audio is 16-bit PCM WAV, image is PNG (decodable everywhere).
// Video is a committed 10 KB VP8 WebM; when this browser cannot decode VP8 the
// DECODE test is skipped with a reason, while the ROUTING test (fetch goes to the
// server origin, bytes round-trip) always runs.

import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  startWorld, defineWorldTests, sessionOf, until, clickReal, tempDir, writeFixture,
  pngBytes, wavBytes, sha256, canDecode, startDmThroughUi, sendDmText, ROOT,
} from './_two-origin-env.mjs';
import { sendFileViaComposer, stubMicrophone, recordVoiceViaComposer } from './_dm-ui-helpers.mjs';

let world = null;
before(async () => { world = await startWorld(); });
after(async () => { if (world) await world.stop(); });
const e2e = defineWorldTests(() => world);

const VIDEO_FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'tiny-vp8.webm');

async function pair(twoUsers) {
  const dl = tempDir('wire-dl-');
  const src = tempDir('wire-src-');
  const ctx = await twoUsers({ bob: { downloadDir: dl } });
  const { alice, bob, names } = ctx;
  const aliceSession = await sessionOf(alice);
  const bobSession = await sessionOf(bob);
  await startDmThroughUi(alice.page, names.bob);
  await startDmThroughUi(bob.page, names.alice);
  return { ...ctx, aliceSession, bobSession, dl, src };
}

const bobRow = (bob, id) => until(() => bob.page.$(`#dm-messages > .chat-msg[data-msg-id="${id}"]`), { timeout: 30000, what: `row ${id} to arrive live at bob` });

async function waitDownload(user, n) {
  return until(() => user.log.downloads.length >= n && user.log.downloads[n - 1], { timeout: 30000, what: `download #${n} to complete` });
}

function assertAttachmentFetchedFromServer(user, label) {
  const hits = user.requestsTo(user.serverOrigin, '/api/dm/attachments/');
  assert.ok(hits.length >= 1, `${label}: the attachment bytes must be requested from the server origin`);
  assert.equal(user.requestsTo(user.uiOrigin, '/api/dm/attachments/').length, 0, `${label}: nothing may be requested from the UI origin`);
  assert.ok(hits.every((r) => r.authorization && r.authorization.startsWith('Bearer ')), `${label}: E2EE attachment requests carry the session header, no token in the URL`);
  assert.ok(hits.every((r) => !/[?&]token=/.test(r.url)), `${label}: no token in the URL on the encrypted path`);
}

e2e('E2EE image: decoded in the receiver (naturalWidth > 0) and the viewer download is byte-equal', async ({ twoUsers }) => {
  const { alice, bob, aliceSession, bobSession, dl, src } = await pair(twoUsers);
  const bytes = await pngBytes(64, 48);
  const file = writeFixture(src, 'pic.png', bytes);
  const id = await sendFileViaComposer(alice.page, aliceSession.api, bobSession.id, file);
  await bobRow(bob, id);

  const dims = await until(() => bob.page.evaluate((i) => {
    const img = document.querySelector(`#dm-messages > .chat-msg[data-msg-id="${i}"] .chat-attachment-image img`);
    return img && img.complete && img.naturalWidth > 0 ? { w: img.naturalWidth, h: img.naturalHeight, src: img.src } : null;
  }, id), { timeout: 30000, what: 'the decrypted image to decode' });
  assert.deepEqual([dims.w, dims.h], [64, 48]);
  assert.ok(dims.src.startsWith('blob:'), 'the decrypted image is shown from a local blob URL');
  assertAttachmentFetchedFromServer(bob, 'image');

  await bob.page.click(`#dm-messages > .chat-msg[data-msg-id="${id}"] [data-action="open-image-viewer"]`);
  await clickReal(bob.page, '#image-viewer [data-action="image-viewer-download"]');
  const got = await waitDownload(bob, 1);
  assert.equal(got.name, 'pic.png');
  assert.equal(sha256(fs.readFileSync(got.path)), sha256(bytes), 'downloaded bytes must equal the uploaded bytes');
});

e2e('E2EE audio attachment: decoded (readyState, duration) and the download is byte-equal', async ({ twoUsers }) => {
  const { alice, bob, aliceSession, bobSession, dl, src } = await pair(twoUsers);
  const bytes = wavBytes({ seconds: 1.5 });
  const id = await sendFileViaComposer(alice.page, aliceSession.api, bobSession.id, writeFixture(src, 'tone.wav', bytes));
  await bobRow(bob, id);
  const sel = `#dm-messages > .chat-msg[data-msg-id="${id}"]`;

  await clickReal(bob.page, `${sel} .audio-player-play`);
  const media = await until(() => bob.page.evaluate((s) => {
    const a = document.querySelector(`${s} audio`);
    return a && a.readyState >= 2 && Number.isFinite(a.duration) && a.duration > 0
      ? { readyState: a.readyState, duration: a.duration, src: a.currentSrc } : null;
  }, sel), { timeout: 30000, what: 'the audio element to decode' });
  assert.ok(Math.abs(media.duration - 1.5) < 0.2, `decoded duration ${media.duration} should be ~1.5s`);
  assert.ok(media.src.startsWith('blob:'), 'E2EE audio plays from a local blob URL');
  assertAttachmentFetchedFromServer(bob, 'audio');

  await bob.page.click(`${sel} .audio-player-download`);
  const got = await waitDownload(bob, 1);
  assert.equal(sha256(fs.readFileSync(got.path)), sha256(bytes), 'downloaded bytes must equal the uploaded bytes');
});

e2e('E2EE video attachment: ciphertext is fetched from the server origin and the download is byte-equal (codec-independent)', async ({ twoUsers }) => {
  const { alice, bob, aliceSession, bobSession } = await pair(twoUsers);
  const bytes = fs.readFileSync(VIDEO_FIXTURE);
  const id = await sendFileViaComposer(alice.page, aliceSession.api, bobSession.id, VIDEO_FIXTURE);
  await bobRow(bob, id);
  const sel = `#dm-messages > .chat-msg[data-msg-id="${id}"]`;

  await clickReal(bob.page, `${sel} .play-btn`);
  await until(() => bob.requestsTo(bob.serverOrigin, '/api/dm/attachments/').length >= 1, { timeout: 30000, what: 'the video ciphertext request' });
  assertAttachmentFetchedFromServer(bob, 'video');

  await bob.page.click(`${sel} .download-btn`);
  const got = await waitDownload(bob, 1);
  assert.equal(sha256(fs.readFileSync(got.path)), sha256(bytes), 'downloaded bytes must equal the uploaded bytes');
});

e2e('E2EE video attachment: decoded (readyState, videoWidth, duration)', async ({ twoUsers, t }) => {
  const { alice, bob, aliceSession, bobSession } = await pair(twoUsers);
  if (!(await canDecode(bob.page, 'video', 'video/webm; codecs="vp8"'))) {
    t.skip('this Chromium cannot decode VP8/WebM; the codec-independent routing test above still ran');
    return;
  }
  const id = await sendFileViaComposer(alice.page, aliceSession.api, bobSession.id, VIDEO_FIXTURE);
  await bobRow(bob, id);
  const sel = `#dm-messages > .chat-msg[data-msg-id="${id}"]`;
  await clickReal(bob.page, `${sel} .play-btn`);
  const media = await until(() => bob.page.evaluate((s) => {
    const v = document.querySelector(`${s} video`);
    return v && v.readyState >= 2 && v.videoWidth > 0 ? { w: v.videoWidth, h: v.videoHeight, d: v.duration, src: v.currentSrc } : null;
  }, sel), { timeout: 30000, what: 'the video to decode' });
  assert.deepEqual([media.w, media.h], [160, 120]);
  assert.ok(media.src.startsWith('blob:'), 'E2EE video plays from a local blob URL');
  // duration may be Infinity for a WebM without a duration header; force the real value.
  const duration = await bob.page.evaluate(async (s) => {
    const v = document.querySelector(`${s} video`);
    if (Number.isFinite(v.duration)) return v.duration;
    await new Promise((r) => { v.addEventListener('durationchange', r, { once: true }); v.currentTime = 1e6; });
    return v.duration;
  }, sel);
  assert.ok(Number.isFinite(duration) && duration > 0.5 && duration < 2, `decoded duration ${duration}`);
});

e2e('E2EE voice message: recorded by the real recorder, received live, decoded and playing', async ({ twoUsers }) => {
  const { alice, bob, aliceSession, bobSession } = await pair(twoUsers);
  await stubMicrophone(alice.page, [[0, 0.5], [9, 0.5]]);
  const id = await recordVoiceViaComposer(alice.page, aliceSession.api, bobSession.id, 1600);
  await bobRow(bob, id);
  const sel = `#dm-messages > .chat-msg[data-msg-id="${id}"]`;
  await until(() => bob.page.$(`${sel} .voice-message`), { what: 'the voice message bubble' });

  await clickReal(bob.page, `${sel} .voice-message-play`);
  const media = await until(() => bob.page.evaluate((s) => {
    const a = document.querySelector(`${s} audio`);
    return a && a.readyState >= 2 && a.currentTime > 0 ? { readyState: a.readyState, t: a.currentTime, src: a.currentSrc } : null;
  }, sel), { timeout: 30000, what: 'the voice message to decode and advance' });
  assert.ok(media.src.startsWith('blob:'), 'E2EE voice plays from a local blob URL');
  assertAttachmentFetchedFromServer(bob, 'voice');
  // NOT byte-compared: the bytes come from the in-browser recorder, so there is no source file.
});

e2e('avatar and banner: uploaded through Settings, served by the server origin, decoded in the OTHER user', async ({ twoUsers }) => {
  const { alice, bob, names } = await twoUsers();
  const aliceSession = await sessionOf(alice);
  const dir = tempDir('wire-av-');
  const avatar = writeFixture(dir, 'av.png', await pngBytes(80, 80));
  const banner = writeFixture(dir, 'bn.png', await pngBytes(200, 60));

  await clickReal(alice.page, '.nav-link[data-view="settings"]');
  await clickReal(alice.page, '[data-category="profile"]');
  await (await alice.page.waitForSelector('#avatar-input')).uploadFile(avatar);
  await until(() => alice.requestsTo(alice.serverOrigin, '/api/me/avatar').some((r) => r.method === 'POST'), { what: 'the avatar upload request' });
  // The settings view re-renders once the avatar upload settles (the app re-fetches
  // the avatar after the POST), so wait for that and take a fresh input handle.
  await until(() => {
    const reqs = alice.requestsTo(alice.serverOrigin, '/api/me/avatar');
    const post = reqs.findIndex((r) => r.method === 'POST');
    return post >= 0 && reqs.slice(post + 1).some((r) => r.method === 'GET');
  }, { what: 'the avatar upload to settle' });
  await (await alice.page.waitForSelector('#banner-input')).uploadFile(banner);
  await until(() => alice.requestsTo(alice.serverOrigin, '/api/me/banner').some((r) => r.method === 'POST'), { what: 'the banner upload request' });

  // The server really stored both (independent of any UI state).
  await until(async () => {
    const a = await aliceSession.api(`/api/me/avatar/${aliceSession.id}`);
    const b = await aliceSession.api(`/api/me/banner/${aliceSession.id}`);
    return a.status === 200 && b.status === 200;
  }, { what: 'the server to serve both images' });

  // Bob opens a thread with Alice: her avatar is fetched from the server origin and decodes.
  await startDmThroughUi(bob.page, names.alice);
  await startDmThroughUi(alice.page, names.bob);
  await until(async () => {
    const bobSession = await sessionOf(bob);
    return (await bobSession.api(`/api/me/avatar/${aliceSession.id}`)).status === 200;
  }, { what: 'bob to be allowed to fetch the avatar' });
  await sendDmText(alice.page, 'look at my avatar');
  const avatarEl = `#dm-messages .chat-avatar[data-avatar-user="${aliceSession.id}"]`;
  const bg = await until(() => bob.page.$eval(avatarEl, (e) => /url\("(blob:[^"]+)"\)/.exec(e.style.backgroundImage)?.[1] || null).catch(() => null),
    { timeout: 30000, what: "alice's avatar to load in bob's thread" });
  const decoded = await bob.page.evaluate(async (u) => { const bmp = await createImageBitmap(await (await fetch(u)).blob()); return [bmp.width, bmp.height]; }, bg);
  assert.deepEqual(decoded, [80, 80], 'the avatar bob sees is the uploaded image');
  assert.ok(bob.requestsTo(bob.serverOrigin, `/api/me/avatar/${aliceSession.id}`).length >= 1, 'the avatar was fetched from the server origin');
  assert.equal(bob.requestsTo(bob.uiOrigin, '/api/me/avatar').length, 0);

  // Banner: Bob opens Alice's profile card.
  await bob.page.click(`${avatarEl}`);
  const bn = await until(() => bob.page.evaluate(() => {
    const b = document.querySelector('.profile-banner.has-banner');
    return b ? /url\("(blob:[^"]+)"\)/.exec(b.style.backgroundImage)?.[1] || null : null;
  }), { timeout: 30000, what: "alice's banner in her profile card" });
  const bannerDims = await bob.page.evaluate(async (u) => { const bmp = await createImageBitmap(await (await fetch(u)).blob()); return [bmp.width, bmp.height]; }, bn);
  assert.deepEqual(bannerDims, [200, 60], 'the banner bob sees is the uploaded image');
  assert.ok(bob.requestsTo(bob.serverOrigin, `/api/me/banner/${aliceSession.id}`).length >= 1, 'the banner was fetched from the server origin');
});
