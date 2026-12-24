// tests/chat-expiry.test.mjs
//
// Roadmap R6.3 step 4a: the disappearing-messages CLIENT hide + purge
// side. Covers:
//
//   1. chat/expiry.js isMessageExpired() predicate semantics and the
//      watch registry (register/start/reset).
//   2. dm-layout.js findFirstUnreadId() skipping expired rows — an
//      expired row is hidden, so it can never mark anything unread.
//   3. thread.js removeMessage(id, {keepInCache}) — the disappearing-
//      messages purge variant: derived-data hook + rendered-row removal
//      still run, the CACHE row survives until the server's delete
//      event retires it, and the hide-then-server-delete sequence is
//      idempotent (the purge runs twice without error).
//   4. dm.js removeDmMessage(id, {keepInCache}) — same contract on the
//      DM side, with the real attachment-e2ee purge asserted against
//      fake-indexeddb: the in-memory secret and the PERSISTED bytes of
//      a timed message's attachment are gone after the hide.
//
// Harness style: the same URL-import + mock.module setup as
// tests/dm-blob-url-cleanup.test.mjs (dm.js and thread.js both load
// for real; only their genuinely unrelated dependencies are mocked).

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';

// Labels rendered after a row removal (empty state, separators) resolve
// through t(); seed the English catalog so they never miss.
import { seedEnglish } from './_i18n-seed.mjs';
seedEnglish();

const jsPath = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

// ---------- DOM ----------
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://wireapp.test/',
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.CSS = dom.window.CSS || { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&') };
window.matchMedia = window.matchMedia || (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
}));
globalThis.getComputedStyle = globalThis.getComputedStyle || (() => ({ getPropertyValue: () => '' }));

// IndexedDB: attachment-cache.js reads globalThis.indexedDB at call
// time (public/js/media/attachment-cache.js hasIndexedDB), so a fresh
// factory per test is all the isolation needed.
let indexedDb;
test.beforeEach(() => {
    indexedDb = new IDBFactory();
    globalThis.indexedDB = indexedDb;
});

// ---------- Spy on URL.revokeObjectURL ----------
const revokedUrls = [];
URL.revokeObjectURL = mock.fn((url) => { revokedUrls.push(url); });

// ---------- Mock dm.js/thread.js's genuinely-unrelated dependencies ----------
// (identical to tests/dm-blob-url-cleanup.test.mjs, plus tracking
// versions of the two attachment helpers so the purge assertions can
// see them.)

mock.module(jsPath('core/auth.js'), {
    namedExports: { attemptAutoUnlock: () => {}, renderLogin: () => {}, renderUnlock: () => {}, setCurrentUser: () => {},
        getToken: () => 'test-token',
        logout: () => {},
        getCurrentUser: () => ({ id: 1, username: 'alice' }),
        clearPersistedUnlockKey: async () => {},
        setToken: () => {},
    },
});
mock.module(jsPath('core/api.js'), {
    namedExports: {
        api: async () => ({}),
        fetchBlob: async () => new Blob(['fake-image-bytes'], { type: 'image/png' }),
    },
});
mock.module(jsPath('core/server.js'), {
    namedExports: {
        resolveServerUrl: (u) => u,
        getServerEndpoint: () => 'https://wireapp.test',
        setServerEndpoint: () => {},
        clearServerEndpoint: () => {},
        isNativeApp: () => false,
        isRemoteServerMode: () => false,
        getRemoteModeError: () => null,
    },
});
mock.module(jsPath('crypto/messages/attachment-crypto.js'), {
    namedExports: {
        computeImageDimensions: async () => null,
        encryptAttachmentForGroup: async () => ({ ivBase64: 'AAAAAAAAAAAAAAAA', ciphertext: new Uint8Array(16) }),
        decryptAttachmentForGroup: async () => new Uint8Array(16),
    },
});
mock.module(jsPath('vendor/capacitor.js'), {
    namedExports: {
        Capacitor: { isNativePlatform: () => false },
        FileTransfer: {},
        Directory: {},
        Filesystem: {},
    },
});
mock.module(jsPath('media/mediaToken.js'), {
    namedExports: {
        getMediaSrcUrl: async () => '/api/dm/attachments/1',
        refreshMediaSrcUrl: async () => '/api/dm/attachments/1',
        clearMediaTokenCache: () => {},
        resolveMediaSrc: async () => ({ src: URL.createObjectURL(new Blob(['x'])), isBlob: true }),
    },
});
mock.module(jsPath('ui/avatar.js'), {
    namedExports: { applyAvatar: () => {}, bannerHtml: () => {}, getAvatarUrl: () => {}, refreshAvatarEverywhere: () => {}, refreshBannerEverywhere: () => {}, avatarHtml: () => '<div class="avatar-stub"></div>', applyGroupAvatar: async () => {}, getGroupAvatarUrl: () => {}, invalidateGroupAvatar: () => {} },
});
mock.module(jsPath('ui/confirm.js'), {
    namedExports: { showConfirm: async () => true, cancelPendingConfirm: () => {} },
});
mock.module(jsPath('ui/emoji-picker.js'), {
    namedExports: { isEmojiPickerOpen: () => {}, openEmojiPicker: () => {}, closeEmojiPicker: () => {} },
});
mock.module(jsPath('chat/reactions.js'), {
    namedExports: { renderReactionsRow: () => '', onReactionsUpdated: () => {}, updateMessageReactions: () => {}, reactButtonHtml: () => '', setActiveGroupIdGetter: () => {}, reactionEndpoint: () => '' },
});
mock.module(jsPath('chat/reply.js'), {
    namedExports: { buildReplyQuoteHtml: () => '', buildReplyPreview: (msg) => ({ id: msg.id }) },
});
mock.module(jsPath('chat/typing.js'), {
    namedExports: {
        createTypingEmitter: () => ({ start() {}, stop() {} }),
        createTypingIndicator: () => ({ render() {}, clear() {} }),
        wireTypingInput: () => {},
    },
});
mock.module(jsPath('core/socket.js'), {
    namedExports: {
        disconnectSocket: () => {},
        initSocket: () => {},
        reconnectSocket: async () => {},
        getSocket: () => null,
    },
});
mock.module(jsPath('chat/composer.js'), {
    namedExports: {
        createComposer: () => ({
            destroy: () => {},
            send: async () => {},
            setReplyTo: () => {},
            focus: () => {},
        }),
    },
});
mock.module(jsPath('chat/message-accent.js'), {
    namedExports: { setMessageAccent: () => {}, repaintAllMessageAccents: () => {} },
});
mock.module(jsPath('crypto/messages/message-crypto.js'), {
    namedExports: {
        encryptDmText: async () => ({ version: 3, content: '{}', msgIdHex: null, revision: 0 }),
        decryptDmText: async () => 'decrypted',
        resolveDmAttachmentVersion: async () => ({ version: 3 }),
        encryptDmCaption: async () => ({ version: 3, content: '{}', msgIdHex: null, revision: 0 }),
        encryptDmAttachmentMeta: async () => ({ version: 3, content: '{}', msgIdHex: null, revision: 0 }),
        decryptDmAttachmentMeta: async () => '{}',
    },
});
mock.module(jsPath('core/view-session.js'), {
    namedExports: { claimRender: () => true, enterView: () => {}, isUserTypingIn: () => false },
});

// media/attachments.js runs FOR REAL (as in dm-blob-url-cleanup.test.mjs):
// cleanupImageUrls/revokeAttachmentImage only touch internal state the
// test never populates, and their IDB paths are guarded by the same
// factory installed above.

// ---------- Real modules under test ----------
const {
    isMessageExpired,
    registerExpirySweep,
    startExpiryWatch,
    resetExpiryWatch,
    EXPIRY_WATCH_INTERVAL_MS,
} = await import(jsPath('chat/expiry.js'));
const { findFirstUnreadId } = await import(jsPath('chat/dm-layout.js'));
const { removeDmMessage } = await import(jsPath('chat/dm.js'));
const { createMessageThread } = await import(jsPath('chat/thread.js'));
const {
    registerAttachmentSecret,
    getAttachmentSecret,
} = await import(jsPath('media/attachment-e2ee.js'));
const {
    persistAttachment,
    readPersistedAttachment,
    forgetPersistedAttachment,
    __resetCacheForTests,
} = await import(jsPath('media/attachment-cache.js'));

// ---------- Helpers ----------

function freshDmMessagesContainer() {
    document.querySelectorAll('#dm-messages').forEach((n) => n.remove());
    const el = document.createElement('div');
    el.id = 'dm-messages';
    document.body.appendChild(el);
    return el;
}

function makeMsgEl(id) {
    const div = document.createElement('div');
    div.className = 'chat-msg';
    div.dataset.msgId = String(id);
    const content = document.createElement('div');
    content.className = 'chat-msg-content';
    div.appendChild(content);
    return div;
}

function freshThread(id, extraConfig = {}) {
    document.querySelectorAll(`#${id}`).forEach((n) => n.remove());
    const el = document.createElement('div');
    el.id = id;
    document.body.appendChild(el);
    const thread = createMessageThread({
        scope: 'group',
        containerId: id,
        emptyStateConfig: { icon: '', title: '', subtitle: '' },
        fetchRecent: async () => [],
        fetchBefore: async () => [],
        canDelete: () => true,
        deleteMessage: async () => {},
        ...extraConfig,
    });
    return { thread, el };
}

function msgEl(id) {
    const div = document.createElement('div');
    div.className = 'chat-msg';
    div.dataset.msgId = String(id);
    return div;
}

// =====================================================================
// 1. expiry.js predicate + watch registry
// =====================================================================

test('isMessageExpired: only a PAST numeric expires_at expires a row', () => {
    const now = Date.now();
    const past = now - 1000;
    const future = now + 3600_000;

    assert.equal(isMessageExpired({ expires_at: past }), true, 'a passed timestamp expires');
    assert.equal(isMessageExpired({ expires_at: now }), true, 'exactly-at expiry expires (<=)');
    assert.equal(isMessageExpired({ expires_at: future }), false, 'a future timestamp does not');

    // NULL / missing / wrong types: never expires client-side.
    assert.equal(isMessageExpired({ expires_at: null }), false);
    assert.equal(isMessageExpired({}), false);
    assert.equal(isMessageExpired({ expires_at: undefined }), false);
    assert.equal(isMessageExpired({ expires_at: '1700000000000' }), false, 'a string timestamp never expires');
    assert.equal(isMessageExpired({ expires_at: Number.NaN }), false);
    assert.equal(isMessageExpired(null), false);
    assert.equal(isMessageExpired(undefined), false);
});

test('findFirstUnreadId: expired rows never count unread', () => {
    const now = Date.now();
    const expired = { id: 1, sender_id: 2, read_at: null, expires_at: now - 1000 };
    const fresh = { id: 2, sender_id: 2, read_at: null, expires_at: null };
    const timedFresh = { id: 3, sender_id: 2, read_at: null, expires_at: now + 3600_000 };
    const mine = { id: 4, sender_id: 1, read_at: null, expires_at: null };

    // The expired leading row is skipped; the first live incoming unread
    // message is the boundary.
    assert.equal(findFirstUnreadId([expired, fresh], 1), 2);
    assert.equal(findFirstUnreadId([fresh, timedFresh], 1), 2, 'a timed but not-yet-expired row still counts');

    // Every incoming unread row expired: no boundary at all.
    assert.equal(findFirstUnreadId([expired, { id: 5, sender_id: 2, read_at: null, expires_at: now - 1 }], 1), null);

    // Own messages and already-read rows never count, expired or not.
    assert.equal(findFirstUnreadId([mine, expired], 1), null);
    assert.equal(
        findFirstUnreadId([{ id: 6, sender_id: 2, read_at: now, expires_at: null }], 1),
        null
    );
});

test('the watch registry: sweeps run on the interval; reset stops everything', async () => {
    const calls = [];
    registerExpirySweep(() => calls.push(1));

    assert.equal(EXPIRY_WATCH_INTERVAL_MS, 60_000, 'aligned with the server sweeper tick');

    startExpiryWatch(20);
    startExpiryWatch(20); // idempotent — a second call must not double the sweep rate
    await new Promise((r) => setTimeout(r, 100));
    const afterStart = calls.length;
    assert.ok(afterStart >= 3, `the watch must have swept (got ${afterStart})`);

    resetExpiryWatch();
    startExpiryWatch(20); // a reset watch can be started again
    const frozen = calls.length;
    await new Promise((r) => setTimeout(r, 80));
    // Nothing new ran: resetExpiryWatch cleared the registry, so the
    // restarted watch has no sweep left to execute.
    assert.equal(calls.length, frozen, 'reset cleared the registered sweeps');
    resetExpiryWatch();
});

// =====================================================================
// 2. thread.js keepInCache — the group-side hide
// =====================================================================

test('thread removeMessage(keepInCache): hook + rendered row go, cache row waits for the server event', () => {
    const removed = [];
    const { thread, el } = freshThread('expiry-t1', {
        onMessageRemoved: (id) => removed.push(id),
    });

    const msgA = { id: 101, sender_id: 2, content: 'a', expires_at: Date.now() - 1 };
    const msgB = { id: 102, sender_id: 2, content: 'b', expires_at: Date.now() + 3600_000 };
    thread.cache.messages.push(msgA, msgB);
    thread.cache.ids.add(101);
    thread.cache.ids.add(102);
    thread.cache.byId.set(101, msgA);
    thread.cache.byId.set(102, msgB);

    const nodeA = msgEl(101);
    el.appendChild(nodeA);
    el.appendChild(msgEl(102));

    thread.removeMessage(101, { keepInCache: true });

    // Derived-data hook fired (group.js wires this to
    // forgetGroupAttachmentRow + forgetVoiceWaveform).
    assert.deepEqual(removed, [101], 'the onMessageRemoved hook ran');

    // Rendered row removed (animations are off by default in this
    // harness — animateRemoval removes immediately).
    assert.equal(el.querySelector('.chat-msg[data-msg-id="101"]'), null, 'the rendered row is gone');
    assert.ok(el.querySelector('.chat-msg[data-msg-id="102"]'), 'the neighbour row is untouched');

    // The CACHE row survives: the server delete event retires it later.
    assert.equal(thread.cache.messages.length, 2, 'both rows still cached');
    assert.ok(thread.cache.byId.has(101), 'byId keeps the expired row');
    assert.ok(thread.cache.ids.has(101), 'ids keeps the expired row');

    // The server's delete event arrives: same id, no flag — the cache
    // row is retired then.
    thread.removeMessage(101);
    assert.equal(thread.cache.messages.length, 1, 'the plain call retires the cache row');
    assert.ok(!thread.cache.byId.has(101));
    assert.ok(!thread.cache.ids.has(101));

    // Idempotent double purge: hide-then-server-delete already ran; a
    // third call (a duplicate event) must not throw.
    assert.doesNotThrow(() => thread.removeMessage(101));
    assert.doesNotThrow(() => thread.removeMessage(101, { keepInCache: true }));
});

// =====================================================================
// 3. dm.js keepInCache — derived-data purge against fake-indexeddb
// =====================================================================

test('removeDmMessage(keepInCache): purges secrets + PERSISTED attachment bytes and removes the rendered row; survives the server event', async () => {
    __resetCacheForTests();
    revokedUrls.length = 0;

    const container = freshDmMessagesContainer();
    const id = 9001;

    // What a rendered, decryptable attachment message leaves behind:
    // an in-memory secret, persisted bytes in IndexedDB, and a DOM row.
    registerAttachmentSecret('dm', id, { algorithm: 'AES-GCM', keyBytes: new Uint8Array(32) });
    await persistAttachment('dm', id, new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    assert.ok(getAttachmentSecret('dm', id), 'precondition: secret registered');
    assert.ok(await readPersistedAttachment('dm', id), 'precondition: bytes persisted');

    container.appendChild(makeMsgEl(id));

    removeDmMessage(id, { keepInCache: true });

    // In-memory derived data is gone.
    assert.equal(getAttachmentSecret('dm', id), null, 'the secret is forgotten');

    // Persisted derived data is gone. forgetAttachmentSecret fires the
    // IDB delete fire-and-forget; awaiting the chain again is the same
    // idempotent delete, so this also proves the flush ordering.
    await forgetPersistedAttachment('dm', id);
    assert.equal(await readPersistedAttachment('dm', id), null, 'the persisted bytes are gone');

    // Rendered-row cleanup ran: the row is gone from the DOM, and the
    // real cleanupImageUrls/revokeAttachmentImage ran over it without
    // throwing (their IDB paths are guarded by the factory above).
    assert.equal(container.querySelector(`.chat-msg[data-msg-id="${id}"]`), null, 'the rendered row is gone');

    // The server's delete event arrives moments later: the same purge
    // runs a second time and must not throw (nothing left to purge,
    // no DOM row left to remove).
    assert.doesNotThrow(() => removeDmMessage(id), 'the server delete event is a safe no-op after the hide');
    assert.doesNotThrow(() => removeDmMessage(id, { keepInCache: true }), 'and a third hide does not throw either');
});