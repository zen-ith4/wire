// tests/remote-two-origin-groups-drive.test.mjs
//
// Phase 3 gap closure, part 3: groups, drive and share links over TWO ORIGINS
// (the UI origin has no /api and no /socket.io), driven through the real UI.
//
// Group attachments: the group attachment UI is behind GROUP_ATTACHMENTS_UI_ENABLED,
// which ships FALSE, so in the shipped app group-attachments.js is not reachable
// from the UI at all. These tests turn it on through the code's own test-only
// setter (the same one tests/groups/group-attachment-browser.test.mjs uses). That
// is a flag override, not a fake of the code under test; it is stated here and in
// the report. Group TEXT needs no flag.
//
// Drive media uses short-lived token URLs (GET /api/files/stream/:id?token=...),
// i.e. the non-E2EE path of files/files.js. Download uses files/download.js
// downloadWeb(); upload uses files/upload.js xhrUpload().

import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  startWorld, defineWorldTests, sessionOf, until, clickReal, tempDir, writeFixture,
  pngBytes, wavBytes, sha256, canDecode, ROOT,
} from './_two-origin-env.mjs';

let world = null;
before(async () => { world = await startWorld(); });
after(async () => { if (world) await world.stop(); });
const e2e = defineWorldTests(() => world);

const VIDEO_FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'tiny-vp8.webm');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'latin1');

// ------------------------------------------------------------------ groups

async function enableGroupAttachmentFlag(page) {
  await page.evaluate(async () => {
    globalThis.__WIRE_TEST_HOOK_GROUP_ATTACHMENTS__ = true;
    (await import('/js/chat/group-attachments-flag.js')).setGroupAttachmentsUiEnabledForTests(true);
  });
}

/** Groups tab -> + -> New group -> name -> pick people -> Create, all real clicks. */
async function createGroupThroughUi(page, name, memberId) {
  await clickReal(page, '.nav-link[data-view="groups"]');
  await clickReal(page, '#new-chat-fab');
  await clickReal(page, '[data-fab-action="group"]');
  await page.waitForSelector('#new-group-name');
  await page.type('#new-group-name', name);
  await until(async () => (await page.$$eval('.grp-picker-row', (r) => r.map((x) => x.dataset.userId))).includes(String(memberId)), { what: 'the member in the group picker' });
  await page.$eval(`.grp-picker-row[data-user-id="${memberId}"]`, (e) => e.click());
  await clickReal(page, '#new-group-create');
  await page.waitForSelector('#group-input', { timeout: 30000 });
  return until(() => page.evaluate(() => document.querySelector('.group-row')?.dataset.groupId || null), { what: 'the new group row' });
}

async function openGroupAsMember(page, gid) {
  await clickReal(page, '.nav-link[data-view="groups"]');
  await until(() => page.$(`.group-row[data-group-id="${gid}"]`), { timeout: 30000, what: 'the group to appear for the member' });
  await page.$eval(`.group-row[data-group-id="${gid}"]`, (e) => e.click());
  await page.waitForSelector('#group-input', { timeout: 20000 });
}

const groupText = (page) => page.evaluate(() => document.getElementById('group-messages')?.innerText || '');

async function sendGroupText(page, text) {
  const before = await page.$$eval('#group-messages .chat-msg', (e) => e.length);
  await page.click('#group-input');
  await page.type('#group-input', text);
  await page.click('[data-action="group-send"]');
  await until(async () => (await page.$$eval('#group-messages .chat-msg', (e) => e.length)) > before, { timeout: 45000, what: 'the group message to appear for the sender' });
}

async function sendGroupFile(page, file) {
  const before = await page.$$eval('#group-messages .chat-msg', (e) => e.length);
  const input = await page.waitForSelector('#group-file-input');
  await input.uploadFile(file);
  await page.waitForSelector('#group-staging-area .attach-chip', { timeout: 10000 });
  await page.click('[data-action="group-send"]');
  await until(async () => (await page.$$eval('#group-messages .chat-msg', (e) => e.length)) > before, { timeout: 45000, what: 'the group attachment message to appear for the sender' });
}

e2e('group: created through the UI, text delivered live, member sees the group without reload', async ({ twoUsers }) => {
  const { alice, bob } = await twoUsers();
  const bobId = (await sessionOf(bob)).id;
  await clickReal(bob.page, '.nav-link[data-view="groups"]');
  const gid = await createGroupThroughUi(alice.page, 'two origin group', bobId);

  await openGroupAsMember(bob.page, gid);
  const text = `group-hello-${Date.now().toString(36)}`;
  await sendGroupText(alice.page, text);
  await until(async () => (await groupText(bob.page)).includes(text), { timeout: 45000, what: 'bob to see the group message live' });

  const reply = `group-reply-${Date.now().toString(36)}`;
  await sendGroupText(bob.page, reply);
  await until(async () => (await groupText(alice.page)).includes(reply), { timeout: 45000, what: 'alice to see the reply live' });
  assert.ok(bob.requestsTo(bob.serverOrigin, '/api/groups').length >= 1);
});

e2e('group attachments (flag ON via the test-only setter): image decodes, PDF download is byte-equal, bytes come from the server origin', async ({ newUser, twoUsers }) => {
  const dl = tempDir('wire-gdl-');
  const src = tempDir('wire-gsrc-');
  const { alice, bob } = await twoUsers({ bob: { downloadDir: dl } });
  const bobId = (await sessionOf(bob)).id;
  await enableGroupAttachmentFlag(alice.page);
  await enableGroupAttachmentFlag(bob.page);
  const gid = await createGroupThroughUi(alice.page, 'attach group', bobId);
  await openGroupAsMember(bob.page, gid);
  await enableGroupAttachmentFlag(bob.page);

  const png = await pngBytes(64, 48);
  await sendGroupFile(alice.page, writeFixture(src, 'g.png', png));
  const dims = await until(() => bob.page.evaluate(() => {
    const img = document.querySelector('#group-messages .chat-attachment-image img');
    return img && img.complete && img.naturalWidth > 0 ? [img.naturalWidth, img.naturalHeight, img.src] : null;
  }), { timeout: 45000, what: 'the group image to decrypt and decode' });
  assert.deepEqual(dims.slice(0, 2), [64, 48]);
  assert.ok(dims[2].startsWith('blob:'));

  await sendGroupFile(alice.page, writeFixture(src, 'doc.pdf', PDF));
  // A non-image is two steps by design: the first click fetches and decrypts it and
  // turns the button into a blob download link; the second click saves the file.
  await until(() => bob.page.$('#group-messages button.chat-attachment-download'), { timeout: 45000, what: 'the PDF download button' });
  await bob.page.$eval('#group-messages button.chat-attachment-download', (e) => e.click());
  const link = await until(() => bob.page.$('#group-messages a.chat-attachment-download'), { timeout: 45000, what: 'the decrypted PDF to become a download link' });
  assert.ok((await link.evaluate((a) => a.href)).startsWith('blob:'), 'the group download is a local blob URL');
  await bob.page.$eval('#group-messages a.chat-attachment-download', (e) => e.click());
  const got = await until(() => bob.log.downloads[0], { timeout: 30000, what: 'the group PDF download' });
  assert.equal(sha256(fs.readFileSync(got.path)), sha256(PDF), 'downloaded bytes must equal the uploaded bytes');

  const hits = bob.requestsTo(bob.serverOrigin, `/api/groups/${gid}/attachments/`);
  assert.ok(hits.length >= 2, 'both attachments must be fetched from the server origin');
  assert.equal(bob.requestsTo(bob.uiOrigin, '/api/groups').length, 0);
});

// ------------------------------------------------------------------- drive

async function openFilesAndMakeFolder(page, name) {
  await clickReal(page, '.nav-link[data-view="files"]');
  await clickReal(page, '[data-act="new-folder"]');
  await page.type('#new-folder-name', name);
  await page.keyboard.press('Enter');
  await until(() => page.$('[data-act="folder"]'), { what: 'the new folder in the list' });
  await clickReal(page, '[data-act="folder"]');
  await page.waitForSelector('#upload-input', { timeout: 20000 });
}

const row = (name) => `.files-row[data-name="${name}"]`;

async function uploadToDrive(user, files) {
  const input = await user.page.waitForSelector('#upload-input');
  await input.uploadFile(...files.map((f) => f.path));
  await until(async () => {
    const names = await user.page.$$eval('.files-row', (r) => r.map((x) => x.dataset.name));
    return files.every((f) => names.includes(f.name));
  }, { timeout: 45000, what: 'every uploaded file to be listed' });
}

e2e('drive: upload, list, preview (image/audio), stream and download are routed to the server origin and byte-equal', async ({ newUser }) => {
  const dl = tempDir('wire-ddl-');
  const src = tempDir('wire-dsrc-');
  const alice = await newUser('alice', { downloadDir: dl });
  const { registerThroughUi, uniqueName, socketReady } = await import('./_two-origin-env.mjs');
  await registerThroughUi(alice, uniqueName('al'));
  await socketReady(alice.page);

  const files = [
    { name: 'pic.png', bytes: await pngBytes(64, 48) },
    { name: 'tone.wav', bytes: wavBytes({ seconds: 1.5 }) },
    { name: 'notes.txt', bytes: Buffer.from('drive text file\n'.repeat(50)) },
  ].map((f) => ({ ...f, path: writeFixture(src, f.name, f.bytes) }));

  await openFilesAndMakeFolder(alice.page, 'drive one');
  await uploadToDrive(alice, files);
  const uploads = alice.requestsTo(alice.serverOrigin, '/api/files/upload/');
  assert.ok(uploads.length >= files.length && uploads.every((r) => r.method === 'POST'), 'uploads go to the server origin');

  // The list shows real names and real sizes.
  const listed = await alice.page.$$eval('.files-row', (r) => r.map((x) => [x.dataset.name, Number(x.dataset.size)]));
  for (const f of files) assert.ok(listed.some(([n, s]) => n === f.name && s === f.bytes.length), `${f.name} must be listed with its size`);

  // Preview image.
  await alice.page.$eval(`${row('pic.png')} [data-act="open"]`, (e) => e.click());
  const img = await until(() => alice.page.evaluate(() => {
    const i = document.querySelector('.fv-img');
    return i && i.complete && i.naturalWidth > 0 ? [i.naturalWidth, i.naturalHeight, i.currentSrc || i.src] : null;
  }), { timeout: 30000, what: 'the previewed image to decode' });
  assert.deepEqual(img.slice(0, 2), [64, 48]);
  assert.ok(img[2].startsWith(`${alice.serverOrigin}/api/files/stream/`) && /[?&]token=/.test(img[2]), 'the preview streams from the server origin with a media token');
  await alice.page.keyboard.press('Escape');
  await until(() => alice.page.evaluate(() => !document.querySelector('.fv-img')), { what: 'the viewer to close' });

  // Preview + stream audio.
  await alice.page.$eval(`${row('tone.wav')} [data-act="open"]`, (e) => e.click());
  const audio = await until(() => alice.page.evaluate(() => {
    const a = document.querySelector('.fv-stage audio');
    return a && a.readyState >= 2 && Number.isFinite(a.duration) ? [a.readyState, a.duration, a.currentSrc] : null;
  }), { timeout: 30000, what: 'the streamed audio to decode' });
  assert.ok(Math.abs(audio[1] - 1.5) < 0.2);
  assert.ok(audio[2].startsWith(`${alice.serverOrigin}/api/files/stream/`));
  await alice.page.keyboard.press('Escape');

  assert.ok(alice.requestsTo(alice.serverOrigin, '/api/files/media-token/').length >= 2, 'a media token is requested per preview');
  assert.ok(alice.requestsTo(alice.serverOrigin, '/api/files/stream/').length >= 2, 'the bytes are streamed from the server origin');

  // Download every file through the row button: bytes must be identical.
  let n = 0;
  for (const f of files) {
    await alice.page.$eval(`${row(f.name)} [data-act="download"]`, (e) => e.click());
    n++;
    const got = await until(() => alice.log.downloads[n - 1], { timeout: 30000, what: `download of ${f.name}` });
    assert.equal(got.name, f.name);
    assert.equal(sha256(fs.readFileSync(got.path)), sha256(f.bytes), `${f.name}: downloaded bytes must equal the uploaded bytes`);
  }
  assert.ok(alice.requestsTo(alice.serverOrigin, '/api/files/download/').length >= files.length, 'downloads come from the server origin');
});

e2e('drive: video preview is streamed from the server origin and decoded', async ({ newUser, t }) => {
  const alice = await newUser('alice');
  const { registerThroughUi, uniqueName, socketReady } = await import('./_two-origin-env.mjs');
  await registerThroughUi(alice, uniqueName('al'));
  await socketReady(alice.page);
  await openFilesAndMakeFolder(alice.page, 'video drive');
  await uploadToDrive(alice, [{ name: 'tiny-vp8.webm', path: VIDEO_FIXTURE }]);
  await alice.page.$eval(`${row('tiny-vp8.webm')} [data-act="open"]`, (e) => e.click());

  // Routing is asserted whatever the codec situation is.
  await until(() => alice.requestsTo(alice.serverOrigin, '/api/files/stream/').length >= 1, { timeout: 30000, what: 'the video stream request' });
  assert.equal(alice.requestsTo(alice.uiOrigin, '/api/files/').length, 0);

  if (!(await canDecode(alice.page, 'video', 'video/webm; codecs="vp8"'))) {
    t.diagnostic('this Chromium cannot decode VP8/WebM: only the routing assertions above ran for the drive video');
    return;
  }
  const media = await until(() => alice.page.evaluate(() => {
    const v = document.querySelector('.fv-video');
    return v && v.readyState >= 2 && v.videoWidth > 0 ? [v.videoWidth, v.videoHeight, v.currentSrc] : null;
  }), { timeout: 30000, what: 'the drive video to decode' });
  assert.deepEqual(media.slice(0, 2), [160, 120]);
  assert.ok(media[2].startsWith(`${alice.serverOrigin}/api/files/stream/`));
});

// ------------------------------------------------------------- share links

e2e('share link: created in the UI, points at the SERVER origin, opens and downloads in a second user', async ({ twoUsers }) => {
  const dl = tempDir('wire-sdl-');
  const src = tempDir('wire-ssrc-');
  const { alice, bob } = await twoUsers({ bob: { downloadDir: dl } });
  const png = await pngBytes(64, 48);
  const file = { name: 'shared.png', bytes: png, path: writeFixture(src, 'shared.png', png) };

  await openFilesAndMakeFolder(alice.page, 'share me');
  await uploadToDrive(alice, [file]);
  await alice.page.$eval(`${row('shared.png')} [data-act="link"]`, (e) => e.click());
  await clickReal(alice.page, '.files-linkdlg [data-act="create"]');
  const url = await until(() => alice.page.$eval('#fl-url', (i) => i.value || null).catch(() => null), { what: 'the share URL to be produced' });

  const u = new URL(url);
  assert.equal(u.origin, alice.serverOrigin, 'the share link must point at the SERVER origin, not the UI origin');
  assert.notEqual(u.origin, alice.uiOrigin);
  assert.match(u.hash, /^#share\/[A-Za-z0-9_-]{16,}$/);
  const token = u.hash.slice('#share/'.length);

  // The link itself resolves to the app shell on the server origin.
  const shell = await fetch(`${u.origin}/`);
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), /<title>/i);

  // Bob opens it in the remote UI: the router handles #share/<token>.
  await bob.page.evaluate((t) => { location.hash = `#share/${t}`; }, token);
  await until(() => bob.page.$('.sv-card .sv-title'), { timeout: 30000, what: 'the share landing card with its title' });
  assert.match(await bob.page.$eval('.sv-title', (e) => e.textContent), /shared\.png/);
  assert.ok(bob.requestsTo(bob.serverOrigin, '/api/share/links/resolve').length >= 1, 'the link is resolved on the server origin');

  await bob.page.$eval('.sv-card [data-act="preview"]', (e) => e.click());
  const img = await until(() => bob.page.evaluate(() => {
    const i = document.querySelector('.fv-img');
    return i && i.complete && i.naturalWidth > 0 ? [i.naturalWidth, i.currentSrc || i.src] : null;
  }), { timeout: 30000, what: 'the shared image to decode' });
  assert.equal(img[0], 64);
  assert.ok(img[1].startsWith(`${bob.serverOrigin}/api/share/links/stream/`), 'the shared file streams from the server origin');
  await bob.page.keyboard.press('Escape');

  await bob.page.$eval('.sv-card [data-act="download"]', (e) => e.click());
  const got = await until(() => bob.log.downloads[0], { timeout: 30000, what: 'the shared file download' });
  assert.equal(sha256(fs.readFileSync(got.path)), sha256(png), 'downloaded bytes must equal the uploaded bytes');
});
