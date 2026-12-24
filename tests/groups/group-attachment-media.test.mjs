// tests/groups/group-attachment-media.test.mjs
//
// Group audio / video attachments, rendered with the REAL DM players
// (media/audio-player.js, media/video-player.js) inside a REAL (jsdom) copy of
// a group message bubble - the same structure chat/thread.js builds. Only the
// network and the crypto are stubbed.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { seedEnglish } from '../_i18n-seed.mjs';

seedEnglish();

const dom = new JSDOM('<!doctype html><body><div id="group-messages" class="chat-messages"></div></body>', {
    url: 'http://127.0.0.1/',
    pretendToBeVisual: true,
});
for (const k of ['window', 'document', 'HTMLElement', 'Node', 'CSS', 'MutationObserver', 'Event', 'MouseEvent', 'CustomEvent', 'HTMLMediaElement', 'getComputedStyle']) {
    if (dom.window[k] !== undefined) {
        try { globalThis[k] = dom.window[k]; } catch { Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true }); }
    }
}
if (!dom.window.CSS) globalThis.CSS = {};
if (!globalThis.CSS.escape) globalThis.CSS.escape = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
dom.window.CSS = globalThis.CSS;
// jsdom has no canvas / media playback: the players only need these to exist.
dom.window.HTMLCanvasElement.prototype.getContext = () => null;
// a real browser has matchMedia; jsdom does not
dom.window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.HTMLMediaElement.prototype.load = () => {};
dom.window.HTMLMediaElement.prototype.pause = () => {};
dom.window.HTMLMediaElement.prototype.play = () => Promise.resolve();

const js = (rel) => pathToFileURL(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'js', rel)
).href;

mock.module(js('core/auth.js'), {
    namedExports: { getCurrentUser: () => null, getToken: () => 'fake-token', logout: () => {} },
});
mock.module(js('core/server.js'), {
    namedExports: {
        isNativeApp: () => false,
        normalizeServerAddress: (raw) => String(raw || ''),
        getServerEndpoint: () => 'http://127.0.0.1:1',
        setServerEndpoint: () => {},
        clearServerEndpoint: () => {},
        resolveServerUrl: (p) => `http://127.0.0.1:1${String(p).startsWith('/') ? '' : '/'}${p}`,
    },
});
mock.module(js('core/api.js'), {
    namedExports: {
        api: async () => ({ upload_max_mb: 50 }),
        // media/attachments.js (which media/video-player.js imports) needs it at link time
        fetchBlob: async () => { throw new Error('fetchBlob must not be called for a loaded group file'); },
    },
});

const BYTES = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4, 5, 6, 7, 8]);
mock.module(js('crypto/messages/attachment-crypto.js'), {
    namedExports: {
        encryptAttachmentForGroup: async () => ({ ivBase64: 'AAAAAAAAAAAAAAAA', ciphertext: new Uint8Array(16) }),
        decryptAttachmentForGroup: async () => BYTES,
        computeImageDimensions: async () => null,
    },
});

// A controllable IntersectionObserver: the module's one observer is created on
// the first row, and becomeVisible() fires it for a bubble's placeholder.
const observers = [];
globalThis.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe() {}
    unobserve() {}
    disconnect() {}
};
function becomeVisible(msg) {
    const target = msg.querySelector('[data-group-attachment-id]');
    for (const o of observers) o.cb([{ isIntersecting: true, target }]);
}

const ga = await import(js('chat/group-attachments.js'));

const GCM = 16;
function okBody(bytes) {
    let done = false;
    return {
        ok: true, status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === 'content-length' ? String(bytes.length) : null) },
        body: { getReader: () => ({ async read() { if (done) return { done: true }; done = true; return { done: false, value: bytes }; }, async cancel() {} }) },
        async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
    };
}
let fetchLen = BYTES.length + GCM;
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; return okBody(new Uint8Array(fetchLen)); };

/** A group message bubble shaped like chat/thread.js builds it. */
function bubble(id, { name, mime, size = BYTES.length, voice = false } = {}) {
    const doc = globalThis.document;
    const msg = doc.createElement('div');
    msg.className = 'chat-msg';
    msg.dataset.msgId = String(id);
    msg.innerHTML = `<span class="chat-avatar"></span>
        <div class="chat-msg-content">
            <div class="chat-meta"><span class="chat-sender">bob</span><time class="chat-time">10:00</time></div>
            ${ga.groupAttachmentPlaceholderHtml({ id }, { name, size, mime })}
            <div class="chat-msg-actions"><div class="chat-msg-actions-bar"><button type="button" class="chat-msg-reply"></button></div></div>
            <div class="chat-reactions"></div>
        </div>`;
    doc.getElementById('group-messages').appendChild(msg);
    ga.stageGroupAttachment({
        id, groupId: 7, raw: { id, attachment_iv: 'AAAAAAAAAAAAAAAA' },
        binding: { iv: 'AAAAAAAAAAAAAAAA', ctHash: 'x', len: size }, senderKeyId: 'k',
        meta: { text: '', file: { name, mime, voice } }, size,
    });
    ga.registerGroupAttachmentRow({ id }, msg);
    return msg;
}

async function load(id) {
    ga.downloadGroupAttachment(id);
    const end = Date.now() + 4000;
    while (Date.now() < end) {
        const s = ga.groupAttachmentRowState(id);
        if (s && s !== 'loading' && s !== 'queued' && s !== 'idle') break;
        await new Promise((r) => setTimeout(r, 20));
    }
    // let the dynamic import + player mount finish
    await new Promise((r) => setTimeout(r, 400));
}


/* ------------------------------------------------------------------ helpers */

const doc = () => globalThis.document;
const downloadControls = (root) => [...root.querySelectorAll(
    'button[data-action*="download"], a[download], .audio-player-download, .download-btn, .chat-attachment-download'
)];
/** An element counts as visible unless it (or an ancestor) is the hidden slot. */
const visible = (el) => !el.closest('.chat-group-attachment-slot:not(.chat-group-attachment-slot--bare)');
const visibleDownloads = (root) => downloadControls(root).filter(visible);

function reset() {
    ga.revokeAllGroupAttachments();
    ga.resetGroupAttachmentAutoLoadBudget();
    doc().getElementById('group-messages').innerHTML = '';
}

/* ---------------------------------------------------------------- classifier */

test('groupMediaKind: the mime decides, the extension only when the mime says nothing', () => {
    assert.equal(ga.groupMediaKind({ mime: 'audio/mp4', name: 'a.m4a' }), 'audio');
    assert.equal(ga.groupMediaKind({ mime: 'audio/mpeg', name: 'noext' }), 'audio');
    assert.equal(ga.groupMediaKind({ mime: 'video/matroska', name: 'Replay.mkv' }), 'video');
    assert.equal(ga.groupMediaKind({ mime: 'video/mp4', name: 'x.mp4' }), 'video');
    assert.equal(ga.groupMediaKind({ mime: '', name: 'song.flac' }), 'audio');
    assert.equal(ga.groupMediaKind({ mime: 'application/octet-stream', name: 'clip.webm' }), 'video');
    // a text or binary file never becomes a player, whatever its name says
    assert.equal(ga.groupMediaKind({ mime: 'text/plain', name: 'notes.mp3' }), null);
    assert.equal(ga.groupMediaKind({ mime: 'application/pdf', name: 'a.mp4' }), null);
    assert.equal(ga.groupMediaKind({ mime: 'application/octet-stream', name: 'a.bin' }), null);
});

/* --------------------------------------------------------------------- audio */

test('audio: before the click the bubble has the lazy placeholder and no player', () => {
    reset();
    const msg = bubble(31, { name: 'Xample Chikoi.m4a', mime: 'audio/mp4' });
    assert.ok(msg.querySelector('.chat-attachment-lazy button.chat-attachment-download'));
    assert.equal(msg.querySelector('.audio-player'), null);
});

test('audio: after the click the bubble has ONE player, ONE visible download control, and no placeholder card', async () => {
    reset();
    const msg = bubble(32, { name: 'Xample Chikoi.m4a', mime: 'audio/mp4' });
    await load(32);

    assert.equal(msg.querySelectorAll('.audio-player').length, 1, 'exactly one audio player');
    assert.equal(msg.querySelectorAll('#aplayer-32').length, 1);
    // the lazy card (name + size + Download button) is gone from view
    assert.equal(msg.querySelector('.chat-attachment-lazy'), null, 'the placeholder card must not stay');
    assert.equal(msg.querySelector('.chat-attachment'), null, 'no bordered .chat-attachment box may frame the player');
    assert.equal(msg.querySelector('button.chat-attachment-download'), null, 'the placeholder Download button must be gone');
    assert.equal(msg.querySelector('a.chat-attachment-download'), null, 'the plain-download fallback must not render next to a working player');
    // the only download control the user can see is the one inside the player
    const vis = visibleDownloads(msg);
    assert.equal(vis.length, 1, `exactly one visible download control, got: ${vis.map((e) => e.className).join(', ')}`);
    assert.ok(vis[0].classList.contains('audio-player-download'));
    assert.ok(vis[0].closest('.audio-player'), 'and it lives INSIDE the player');
    // nothing sits between the sender line and the player except the hidden slot
    const content = msg.querySelector('.chat-msg-content');
    const before = [...content.children].slice(0, [...content.children].indexOf(msg.querySelector('.audio-player')));
    for (const c of before) {
        assert.ok(c.classList.contains('chat-meta') || c.classList.contains('chat-group-attachment-slot')
            || c.classList.contains('chat-msg-actions') || c.classList.contains('chat-reactions'),
        `unexpected element before the player: ${c.className}`);
    }
});

test('audio: the player is fed the decrypted blob (data-blob-url) and its download button targets the group scope', async () => {
    reset();
    const msg = bubble(33, { name: 'song.mp3', mime: 'audio/mpeg' });
    await load(33);
    const audio = msg.querySelector('audio');
    assert.ok(audio.getAttribute('src').startsWith('blob:'), 'the source is a blob URL of the decrypted bytes');
    assert.equal(audio.dataset.blobUrl, audio.getAttribute('src'), 'stamped so the existing cleanup revokes it');
    const dl = msg.querySelector('.audio-player-download');
    assert.equal(dl.dataset.scope, 'group');
    assert.equal(dl.dataset.msgId, '33');
    assert.equal(dl.dataset.filename, 'song.mp3');
});

test('audio: the player download button saves the DECRYPTED bytes (no server round trip)', async () => {
    reset();
    const msg = bubble(34, { name: 'song.mp3', mime: 'audio/mpeg' });
    await load(34);

    const saved = [];
    const origClick = dom.window.HTMLAnchorElement.prototype.click;
    dom.window.HTMLAnchorElement.prototype.click = function () { saved.push({ href: this.href, name: this.download }); };
    let fetches = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (...a) => { fetches++; return origFetch(...a); };
    try {
        const { downloadAttachment } = await import(js('media/attachments.js'));
        await downloadAttachment(34, 'song.mp3', 'group', 'audio/mpeg');
    } finally {
        dom.window.HTMLAnchorElement.prototype.click = origClick;
        globalThis.fetch = origFetch;
    }
    assert.equal(fetches, 0, 'a loaded group file is saved from memory, never re-fetched from /api/chat/attachments');
    assert.equal(saved.length, 1, 'one save');
    assert.equal(saved[0].name, 'song.mp3');
    assert.ok(saved[0].href.startsWith('blob:'));
});

test('audio: a thread repaint (a NEW bubble for the same message) gets one player and no placeholder', async () => {
    reset();
    const first = bubble(35, { name: 'a.m4a', mime: 'audio/mp4' });
    await load(35);
    assert.equal(first.querySelectorAll('.audio-player').length, 1);
    // the thread repaints: the old bubble goes away, a fresh one is drawn from
    // the placeholder markup and re-registered
    first.remove();
    const second = bubble(35, { name: 'a.m4a', mime: 'audio/mp4' });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(second.querySelectorAll('.audio-player').length, 1, 'one player in the repainted bubble');
    assert.equal(second.querySelector('.chat-attachment-lazy'), null);
    assert.equal(visibleDownloads(second).length, 1, 'one visible download control after a repaint');
});

test('audio: re-registering the SAME bubble does not build a second player', async () => {
    reset();
    const msg = bubble(36, { name: 'a.m4a', mime: 'audio/mp4' });
    await load(36);
    ga.registerGroupAttachmentRow({ id: 36 }, msg);
    ga.registerGroupAttachmentRow({ id: 36 }, msg);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(msg.querySelectorAll('.audio-player').length, 1);
    assert.equal(visibleDownloads(msg).length, 1);
});

/* --------------------------------------------------------------------- video */

test('video: after the click the bubble has ONE video player, ONE visible download control and no placeholder card', async () => {
    reset();
    const msg = bubble(41, { name: 'Replay.mkv', mime: 'video/matroska' });
    await load(41);
    assert.equal(msg.querySelectorAll('.video-player').length, 1, 'exactly one video player');
    assert.equal(msg.querySelector('.chat-attachment'), null, 'no bordered .chat-attachment box');
    assert.equal(msg.querySelector('button.chat-attachment-download'), null);
    assert.equal(msg.querySelector('a.chat-attachment-download'), null);
    const vis = visibleDownloads(msg);
    assert.equal(vis.length, 1, `exactly one visible download control, got: ${vis.map((e) => e.className).join(', ')}`);
    assert.ok(vis[0].closest('.video-player'), 'and it lives INSIDE the player');
    const video = msg.querySelector('video');
    assert.ok(video.getAttribute('src').startsWith('blob:'));
    assert.equal(video.dataset.blobUrl, video.getAttribute('src'));
});

test('video: the player keeps its blob URL (a mounted player is never "rolled back")', async () => {
    reset();
    const created = [];
    const revoked = [];
    const oc = URL.createObjectURL;
    const orv = URL.revokeObjectURL;
    URL.createObjectURL = (b) => { const u = oc(b); created.push(u); return u; };
    URL.revokeObjectURL = (u) => { revoked.push(u); return orv(u); };
    try {
        const msg = bubble(43, { name: 'Replay.mkv', mime: 'video/matroska' });
        await load(43);
        const src = msg.querySelector('video').getAttribute('src');
        assert.ok(created.includes(src), 'the video plays the blob the row minted');
        assert.ok(!revoked.includes(src), 'the blob of a mounted video player must NOT be revoked');
        // regression: video-player.js puts CSS.escape(id) in its id attribute
        // ("vplayer-\\39 1"), so the mount check must not rely on an id selector
        assert.equal(msg.querySelectorAll('.chat-attachment').length, 0, 'no plain download card next to the video player');
    } finally {
        URL.createObjectURL = oc;
        URL.revokeObjectURL = orv;
    }
});

test('video: the blob is labelled with a playable type (matroska alias)', async () => {
    reset();
    const types = [];
    const orig = URL.createObjectURL;
    URL.createObjectURL = (b) => { types.push(b.type); return orig(b); };
    try {
        bubble(42, { name: 'Replay.mkv', mime: 'video/matroska' });
        await load(42);
    } finally {
        URL.createObjectURL = orig;
    }
    assert.ok(types.includes('video/x-matroska'), `the player blob type, got ${JSON.stringify(types)}`);
});

/* ----------------------------------------------------------------- fallbacks */

test('a player that fails to mount falls back to the plain download card (and revokes its blob URL)', async () => {
    reset();
    const created = [];
    const revoked = [];
    const oc = URL.createObjectURL;
    const orv = URL.revokeObjectURL;
    URL.createObjectURL = (b) => { const u = oc(b); created.push(u); return u; };
    URL.revokeObjectURL = (u) => { revoked.push(u); return orv(u); };
    // make the audio player bail out silently: no container match
    const proto = dom.window.Element.prototype;
    const origInsert = proto.insertAdjacentHTML;
    proto.insertAdjacentHTML = function (pos, html) {
        if (String(html).includes('audio-player')) throw new Error('boom');
        return origInsert.call(this, pos, html);
    };
    try {
        const msg = bubble(51, { name: 'a.m4a', mime: 'audio/mp4' });
        await load(51);
        assert.equal(msg.querySelector('.audio-player'), null);
        assert.ok(msg.querySelector('.chat-attachment a.chat-attachment-download'), 'the plain download card is shown instead');
        assert.ok(created.length >= 1 && revoked.includes(created[0]), 'the failed player blob URL is revoked');
        assert.ok(!msg.querySelector('.chat-group-attachment-slot'), 'the slot is a normal card again');
    } finally {
        proto.insertAdjacentHTML = origInsert;
        URL.createObjectURL = oc;
        URL.revokeObjectURL = orv;
    }
});

test('a non-media file keeps the plain download card (never a player)', async () => {
    reset();
    const msg = bubble(52, { name: 'doc.pdf', mime: 'application/pdf' });
    await load(52);
    assert.equal(msg.querySelector('.audio-player'), null);
    assert.equal(msg.querySelector('.video-player'), null);
    assert.ok(msg.querySelector('.chat-attachment a.chat-attachment-download'));
});

test('a text file named like audio still previews/downloads as text, not as a player', async () => {
    reset();
    const msg = bubble(53, { name: 'lyrics.mp3.txt', mime: 'text/plain' });
    await load(53);
    assert.equal(msg.querySelector('.audio-player'), null);
});

test('video: no exception is swallowed during mount (the player setup runs clean)', async () => {
    reset();
    const warns = [];
    const ow = console.warn;
    console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
    try {
        bubble(44, { name: 'Replay.mkv', mime: 'video/matroska' });
        await load(44);
    } finally {
        console.warn = ow;
    }
    assert.deepEqual(warns.filter((w) => w.includes('[group media]')), [], 'player setup threw after mount');
});


/* ---------------------------------------------------------------- auto-load */

async function settle(id) {
    const end = Date.now() + 4000;
    while (Date.now() < end) {
        const st = ga.groupAttachmentRowState(id);
        if (st && st !== 'loading' && st !== 'queued' && st !== 'idle') break;
        await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 400));
}

const MB = 1024 * 1024;

test('auto-load predicate: audio and video within the cap, nothing else new', () => {
    const f = ga.isAutoLoadableGroupAttachment;
    assert.equal(f({ mime: 'audio/mp4', size: 2.9 * MB, name: 'Xample Chikoi.m4a' }), true);
    assert.equal(f({ mime: 'video/matroska', size: 4.6 * MB, name: 'Replay.mkv' }), true);
    assert.equal(f({ mime: 'video/mp4', size: 1.8 * MB, name: '2026-09-25.mp4' }), true);
    assert.equal(f({ mime: 'audio/mpeg', size: 5 * MB, name: 'a.mp3' }), true, 'exactly at the limit');
    assert.equal(f({ mime: 'video/mp4', size: 5 * MB + 1, name: 'a.mp4' }), false, 'one byte over the limit waits for a click');
    assert.equal(f({ mime: 'video/mp4', size: 'NaN', name: 'a.mp4' }), false);
    assert.equal(f({ mime: 'application/pdf', size: 10, name: 'a.pdf' }), false);
    assert.equal(f({ mime: 'application/octet-stream', size: 10, name: 'a.bin' }), false);
});

test('auto-load: a visible audio row loads and shows its player WITHOUT any click', async () => {
    reset();
    fetchLen = BYTES.length + GCM;
    const msg = bubble(60, { name: 'Xample Chikoi.m4a', mime: 'audio/mp4', size: BYTES.length });
    assert.ok(msg.querySelector('button.chat-attachment-download'), 'starts as the lazy card');
    becomeVisible(msg);
    await settle(60);
    assert.equal(msg.querySelectorAll('.audio-player').length, 1, 'the player appears by itself');
    assert.equal(msg.querySelector('.chat-attachment'), null, 'and the Download card is gone');
    assert.equal(visibleDownloads(msg).length, 1);
});

test('auto-load: a visible video row loads and shows its player WITHOUT any click', async () => {
    reset();
    fetchLen = BYTES.length + GCM;
    const msg = bubble(61, { name: 'Replay.mkv', mime: 'video/matroska', size: BYTES.length });
    becomeVisible(msg);
    await settle(61);
    assert.equal(msg.querySelectorAll('.video-player').length, 1);
    assert.equal(msg.querySelector('.chat-attachment'), null);
    assert.equal(visibleDownloads(msg).length, 1);
});

test('auto-load: a video over the cap keeps its Download button and is NOT fetched', async () => {
    reset();
    fetchCalls = 0;
    const msg = bubble(62, { name: 'big.mp4', mime: 'video/mp4', size: 6 * MB });
    becomeVisible(msg);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fetchCalls, 0, 'nothing is fetched until the user asks');
    assert.equal(ga.groupAttachmentRowState(62), 'idle');
    assert.ok(msg.querySelector('button.chat-attachment-download'), 'the explicit Download (X MB) button stays');
    assert.equal(msg.querySelector('.video-player'), null);
});

test('auto-load: the per-thread budget still stops a flood of media', async () => {
    reset();
    const size = 5_000_000; // under the 5 MiB cap; 4 of them fill the 20 MiB budget
    fetchLen = size + GCM;
    const ids = [70, 71, 72, 73, 74];
    const msgs = ids.map((id) => bubble(id, { name: `v${id}.mp4`, mime: 'video/mp4', size }));
    for (const m of msgs) becomeVisible(m);
    for (const id of ids.slice(0, 4)) await settle(id);
    await new Promise((r) => setTimeout(r, 300));
    const players = msgs.map((m) => m.querySelectorAll('.video-player').length);
    assert.deepEqual(players.slice(0, 4), [1, 1, 1, 1], 'the first four fit the budget and auto-load');
    assert.equal(players[4], 0, 'the fifth would exceed the budget: it keeps its Download button');
    assert.equal(ga.groupAttachmentRowState(74), 'idle');
    assert.ok(msgs[4].querySelector('button.chat-attachment-download'));
    fetchLen = BYTES.length + GCM;
});
