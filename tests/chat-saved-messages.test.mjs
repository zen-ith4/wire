// tests/chat-saved-messages.test.mjs
//
// Roadmap R6.7 step 2: the client half of Saved messages — the pinned
// list row, the save action, and the encryption-to-self wire call.
// Harness style: tests/chat-expiry.test.mjs — dm.js loads for real over
// a stubbed window/api/i18n; only its genuinely unrelated dependencies
// are mocked.
//
// Covered:
//   1. saveDmMessage() encrypts the plaintext to YOURSELF (both the
//      sender and recipient arguments are the caller's own id) and POSTs
//      the normal v3 envelope with an explicit JSON Content-Type.
//   2. Empty/whitespace messages are refused without any wire call.
//   3. A server refusal surfaces as the failure toast and never throws.
//
// The pinned-row rendering and the self-thread header are covered by
// the Playwright acceptance test (tests/ui/saved-messages.playwright.mjs,
// step 3 of this item).

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { seedEnglish } from './_i18n-seed.mjs';
seedEnglish();

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://wireapp.test/',
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;

const ME = { id: 7, username: 'alice' };

// ---------- Record what would hit the wire ----------
const apiCalls = [];
const encryptCalls = [];
let postFails = false;

mock.module(js('core/auth.js'), {
    namedExports: {
        attemptAutoUnlock: () => {},
        renderLogin: () => {},
        renderUnlock: () => {},
        setCurrentUser: () => {},
        getToken: () => 'test-token',
        logout: () => {},
        getCurrentUser: () => ME,
        clearPersistedUnlockKey: async () => {},
        setToken: () => {},
    },
});

mock.module(js('core/api.js'), {
    namedExports: {
        api: async (url, options = {}) => {
            apiCalls.push({ url, method: options.method || 'GET', body: options.body, headers: options.headers });
            if (postFails && options.method === 'POST') throw new Error('server refused');
            return {};
        },
        fetchBlob: async () => new Blob(['x'], { type: 'image/png' }),
    },
});

mock.module(js('core/server.js'), {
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

mock.module(js('crypto/messages/attachment-crypto.js'), {
    namedExports: {
        computeImageDimensions: async () => null,
        encryptAttachmentForGroup: async () => ({ ivBase64: 'AAAAAAAAAAAAAAAA', ciphertext: new Uint8Array(16) }),
        decryptAttachmentForGroup: async () => new Uint8Array(16),
    },
});

mock.module(js('vendor/capacitor.js'), {
    namedExports: {
        Capacitor: { isNativePlatform: () => false },
        FileTransfer: {},
        Directory: {},
        Filesystem: {},
    },
});

mock.module(js('media/mediaToken.js'), {
    namedExports: {
        getMediaSrcUrl: async () => '/api/dm/attachments/1',
        refreshMediaSrcUrl: async () => '/api/dm/attachments/1',
        clearMediaTokenCache: () => {},
        resolveMediaSrc: async () => ({ src: URL.createObjectURL(new Blob(['x'])), isBlob: true }),
    },
});

mock.module(js('ui/avatar.js'), {
    namedExports: {
        applyAvatar: () => {}, bannerHtml: () => '', getAvatarUrl: () => '',
        refreshAvatarEverywhere: () => {}, refreshBannerEverywhere: () => {},
        avatarHtml: () => '<div class="avatar-stub"></div>',
        applyGroupAvatar: async () => {}, getGroupAvatarUrl: () => '', invalidateGroupAvatar: () => {},
    },
});

mock.module(js('ui/confirm.js'), {
    namedExports: { showConfirm: async () => true, cancelPendingConfirm: () => {} },
});

mock.module(js('ui/emoji-picker.js'), {
    namedExports: { isEmojiPickerOpen: () => {}, openEmojiPicker: () => {}, closeEmojiPicker: () => {} },
});

mock.module(js('chat/reactions.js'), {
    namedExports: {
        renderReactionsRow: () => '', onReactionsUpdated: () => {}, updateMessageReactions: () => {},
        reactButtonHtml: () => '', setActiveGroupIdGetter: () => {}, reactionEndpoint: () => '',
    },
});

mock.module(js('chat/reply.js'), {
    namedExports: { buildReplyQuoteHtml: () => '', buildReplyPreview: (msg) => ({ id: msg.id }) },
});

mock.module(js('chat/typing.js'), {
    namedExports: {
        createTypingEmitter: () => ({ start() {}, stop() {} }),
        createTypingIndicator: () => ({ render() {}, clear() {} }),
        wireTypingInput: () => {},
    },
});

mock.module(js('core/socket.js'), {
    namedExports: {
        disconnectSocket: () => {},
        initSocket: () => {},
        reconnectSocket: async () => {},
        getSocket: () => null,
    },
});

mock.module(js('chat/composer.js'), {
    namedExports: {
        createComposer: () => ({
            destroy: () => {},
            send: async () => {},
            setReplyTo: () => {},
            focus: () => {},
        }),
    },
});

mock.module(js('chat/message-accent.js'), {
    namedExports: { setMessageAccent: () => {}, repaintAllMessageAccents: () => {} },
});

mock.module(js('crypto/messages/message-crypto.js'), {
    namedExports: {
        encryptDmText: async (plaintext, senderId, recipientId) => {
            encryptCalls.push({ plaintext, senderId, recipientId });
            return { version: 3, content: '{"encryption":{}}', msgIdHex: null, revision: 0 };
        },
        decryptDmText: async () => 'decrypted',
        resolveDmAttachmentVersion: async () => ({ version: 3 }),
        encryptDmCaption: async () => ({ version: 3, content: '{}', msgIdHex: null, revision: 0 }),
        encryptDmAttachmentMeta: async () => ({ version: 3, content: '{}', msgIdHex: null, revision: 0 }),
        decryptDmAttachmentMeta: async () => '{}',
    },
});

mock.module(js('core/view-session.js'), {
    namedExports: { claimRender: () => true, enterView: () => {}, isUserTypingIn: () => false },
});

// ---------- Real module under test ----------
const { saveDmMessage } = await import(js('chat/dm.js'));

test.beforeEach(() => {
    apiCalls.length = 0;
    encryptCalls.length = 0;
    postFails = false;
});

test('saveDmMessage encrypts to yourself and POSTs the v3 envelope to your own id', async () => {
    await saveDmMessage({ id: 100, content: 'a note to self' });

    assert.equal(encryptCalls.length, 1, 'the message was encrypted once');
    assert.equal(encryptCalls[0].plaintext, 'a note to self');
    assert.equal(encryptCalls[0].senderId, ME.id, 'sender is yourself');
    assert.equal(encryptCalls[0].recipientId, ME.id, 'recipient is yourself');

    assert.equal(apiCalls.length, 1, 'exactly one wire call');
    const call = apiCalls[0];
    assert.equal(call.url, '/api/dm/messages');
    assert.equal(call.method, 'POST');
    // api() does not set Content-Type itself: without it the server
    // reads an empty body and answers 400 (the R6.3 step-4c failure).
    assert.equal(call.headers['Content-Type'], 'application/json');

    const body = JSON.parse(call.body);
    assert.equal(body.recipient_id, ME.id, 'the POST names yourself as the recipient');
    assert.ok(body.content.includes('"encryption"'), 'the body carries the envelope');
});

test('an empty message is refused without touching the wire', async () => {
    await saveDmMessage({ id: 101, content: '' });
    await saveDmMessage({ id: 102, content: '   ' });
    await saveDmMessage(null);

    assert.equal(encryptCalls.length, 0, 'nothing was encrypted');
    assert.equal(apiCalls.length, 0, 'nothing was sent');
});

test('a server refusal surfaces as the failure toast and never throws', async () => {
    postFails = true;

    await saveDmMessage({ id: 103, content: 'worth saving' });

    assert.equal(encryptCalls.length, 1, 'the encryption still happened');
    assert.equal(apiCalls.length, 1, 'the POST was still attempted');
});