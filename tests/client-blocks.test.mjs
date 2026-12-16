// tests/client-blocks.test.mjs
//
// Roadmap R4.1: the client-side block surface —
//
//   - core/blocks.js: the pulled block list, its wire:blocks-changed
//     announcement and its wire:logout wipe;
//   - chat/thread.js's isHiddenMessage hook: a blocked sender's group
//     messages are cached (so unblocking restores them and pagination
//     stays intact) but never drawn, never announced to the
//     notification hook, and never indexed by search.
//
// Same harness as chat-thread.test.mjs: thread.js's rendering import
// graph and blocks.js's api call are mocked; the logic under test is
// the real module over a jsdom DOM.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { JSDOM } from 'jsdom';

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);

// ---------- core/api.js — blocks.js's only import ----------
let apiState = { fail: false, data: [] };

mock.module(js('core/api.js'), {
    namedExports: {
        api: async () => {
            if (apiState.fail) throw new Error('network down');
            return apiState.data;
        },
    },
});

// ---------- thread.js's import graph (all rendering helpers) ----------
mock.module(js('core/auth.js'), {
    namedExports: { getCurrentUser: () => ({ id: 1, username: 'me' }) },
});
mock.module(js('core/utils.js'), {
    namedExports: {
        escapeHtml: (s) => String(s),
        emptyState: (icon, title, sub) => `<div class="empty-state">${title}</div>`,
        showToast: () => {},
        animateRemoval: (el, cb) => { if (typeof cb === 'function') cb(); },
        formatDate: () => '',
    },
});
mock.module(js('chat/message-body.js'), { namedExports: { messageBodyHtml: () => '' } });
mock.module(js('icons.js'), {
    namedExports: {
        ICONS: new Proxy({}, { get: (_t, key) => `<svg data-icon="${String(key)}"></svg>` }),
    },
});
mock.module(js('ui/avatar.js'), { namedExports: { avatarHtml: () => '' } });
mock.module(js('ui/confirm.js'), { namedExports: { showConfirm: async () => true } });
mock.module(js('chat/reactions.js'), {
    namedExports: { renderReactionsRow: () => '', reactButtonHtml: () => '', updateMessageReactions: () => {} },
});
mock.module(js('chat/dm-layout.js'), {
    namedExports: {
        formatTime: () => '',
        formatFullDateTime: () => '',
        joinsPrevious: () => false,
        messageTime: () => '',
        dayKey: () => '',
        buildDateSeparatorEl: () => document.createElement('div'),
    },
});
mock.module(js('files/links.js'), { namedExports: { copyText: async () => true } });
mock.module(js('chat/reply.js'), {
    namedExports: { buildReplyQuoteHtml: () => '', buildReplyPreview: (m) => ({ id: m.id }) },
});
mock.module(js('chat/message-accent.js'), { namedExports: { setMessageAccent: () => {} } });
mock.module(js('chat/pending-send.js'), {
    namedExports: { buildPendingSendRow: () => document.createElement('div'), setPendingSendState: () => {} },
});
mock.module(js('media/attachments.js'), {
    namedExports: { cleanupImageUrls: () => {}, revokeAttachmentImage: () => {} },
});

const { createMessageThread } = await import(js('chat/thread.js'));
const { loadBlocks, isBlocked, getBlockedUsers } = await import(js('core/blocks.js'));

beforeEach(() => {
    apiState = { fail: false, data: [] };
    document.body.innerHTML = '';
});

// ---------- core/blocks.js ----------

test('loadBlocks pulls the server list and announces the change', async () => {
    apiState.data = [{ id: 7, username: 'bob' }, { id: 12, username: 'carol' }];

    let events = 0;
    window.addEventListener('wire:blocks-changed', () => { events++; });

    await loadBlocks();

    assert.equal(events, 1, 'wire:blocks-changed was not dispatched');
    assert.equal(isBlocked(7), true);
    assert.equal(isBlocked(12), true);
    assert.equal(isBlocked(8), false);

    // getBlockedUsers hands out a copy — a caller mutating it cannot
    // corrupt the module's state.
    const copy = getBlockedUsers();
    copy.pop();
    assert.equal(getBlockedUsers().length, 2);
});

test('a failed pull degrades to an empty list instead of throwing', async () => {
    apiState.fail = true;

    await loadBlocks(); // must not throw

    assert.equal(isBlocked(7), false, 'a failed fetch left stale entries');
    assert.deepEqual(getBlockedUsers(), []);
});

test('logout wipes the list — account-scoped state never survives onto the next account', async () => {
    apiState.data = [{ id: 7, username: 'bob' }];
    await loadBlocks();
    assert.equal(isBlocked(7), true);

    window.dispatchEvent(new window.Event('wire:logout'));

    assert.equal(isBlocked(7), false);
});

// ---------- chat/thread.js's isHiddenMessage ----------

function freshContainer() {
    const el = document.createElement('div');
    el.id = 't-messages';
    document.body.appendChild(el);
    return el;
}

const MSG = (id, sender) => ({
    id,
    sender_id: sender,
    sender_username: `u${sender}`,
    content: `msg ${id}`,
    timestamp: `2026-01-01T00:${String(id % 60).padStart(2, '0')}:00Z`,
});

// A mutable "block list" the predicate reads — exactly how group.js
// feeds isBlocked() from core/blocks.js, but swap-able inside a test.
let blocked;

function makeThread(overrides = {}, initialBlocked = new Set()) {
    blocked = initialBlocked;
    const decrypted = [];
    const away = [];

    const thread = createMessageThread({
        scope: 'test',
        containerId: 't-messages',
        fetchRecent: async () => [MSG(1, 2), MSG(2, 9)],
        fetchBefore: async () => [],
        fetchSince: async () => [],
        decorate: async (raw) => raw,
        canDelete: () => false,
        deleteMessage: async () => true,
        isHiddenMessage: (m) => blocked.has(Number(m.sender_id)),
        onDecrypted: (m) => decrypted.push(m),
        onAwayArrival: (m) => away.push(m),
        ...overrides,
    });

    return { thread, decrypted, away };
}

function rowCount(container) {
    return container.querySelectorAll('.chat-msg[data-msg-id]').length;
}

test('loadRecent draws only the visible rows — a blocked sender’s message is never rendered', async () => {
    const container = freshContainer();

    const { thread } = makeThread({}, new Set([9]));
    await thread.loadRecent();

    assert.equal(rowCount(container), 1, 'a blocked sender’s message was rendered');
    assert.equal(
        container.querySelector('.chat-msg[data-msg-id]').dataset.msgId,
        '1',
        'the rendered row is the visible one'
    );
});

test('unblocking repaints the hidden rows back — the cache kept them', async () => {
    const container = freshContainer();
    blocked = new Set();

    const { thread } = makeThread();
    await thread.loadRecent();

    assert.equal(rowCount(container), 2);

    blocked.add(9);
    thread.repaint();
    assert.equal(rowCount(container), 1, 'the block did not hide the message');

    blocked.delete(9);
    thread.repaint();
    assert.equal(rowCount(container), 2, 'unblocking did not restore the message');
});

test('a live message from a blocked sender is cached but never drawn and never announced', async () => {
    const container = freshContainer();

    const { thread, decrypted, away } = makeThread({}, new Set([9]));
    await thread.loadRecent();
    assert.equal(rowCount(container), 1, 'only the visible row should have been drawn');

    await thread.addLiveMessage(MSG(3, 9));

    assert.equal(rowCount(container), 1, 'a blocked sender’s live message was rendered');
    assert.deepEqual(decrypted, [], 'onDecrypted fired for a blocked sender — the device would ring');
    assert.deepEqual(away, []);

    // The cache still holds it: unblocking and repainting brings back
    // the live message AND the initial-page message that was hidden
    // all along (cache is the source of truth, DOM was just skipping).
    blocked.delete(9);
    thread.repaint();
    assert.equal(rowCount(container), 3);
});

test('loadOlder keeps blocked rows out of the DOM but the cache — and the cursor still advances', async () => {
    const container = freshContainer();
    blocked = new Set();

    // 50 visible messages from sender 2 so hasMore stays true, then one
    // blocked row from sender 9 on the older page.
    const { thread } = makeThread({
        fetchRecent: async () => Array.from({ length: 50 }, (_, i) => MSG(i + 1, 2)),
        fetchBefore: async () => [MSG(51, 9)],
    });

    await thread.loadRecent();
    assert.equal(rowCount(container), 50);

    blocked.add(9);
    await thread.loadOlder();
    assert.equal(rowCount(container), 50, 'the blocked older message was rendered');

    blocked.delete(9);
    thread.repaint();
    assert.equal(rowCount(container), 51, 'unblocking did not restore the older-page message');
});

test('when every cached row is hidden, the empty state shows and older history is still offered', async () => {
    const container = freshContainer();

    const { thread } = makeThread(
        {
            // A full page keeps hasMore true even though every row is hidden.
            fetchRecent: async () => Array.from({ length: 50 }, (_, i) => MSG(i + 1, i % 2 ? 2 : 9)),
        },
        new Set([2, 9])
    );

    await thread.loadRecent();

    assert.ok(container.querySelector('.empty-state'), 'no empty state when everything is hidden');
    assert.ok(
        container.querySelector('#chat-load-more-row'),
        '“load older” disappeared although there is older history'
    );
});