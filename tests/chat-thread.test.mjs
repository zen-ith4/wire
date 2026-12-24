// tests/chat-thread.test.mjs
//
// Roadmap R3.2: the auto-load-older IntersectionObserver moved from
// dm.js into chat/thread.js (shared with the group threads), plus the
// scroll-position tracker and away-arrival hook the group
// jump-to-latest button runs on. thread.js's own import graph is
// mocked out — the consumers only use rendering helpers, none of which
// is under test here — while the logic under test (the observer
// factory, paint/loadOlder wiring, activate() hand-off, hooks) is the
// real module over a jsdom DOM.
//
// Node has no IntersectionObserver, so "unsupported" is the DEFAULT
// state: supported tests install a recording fake first.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { JSDOM } from 'jsdom';

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;

// ---------- thread.js's import graph (all rendering helpers) ----------
mock.module(js('core/auth.js'), {
    namedExports: { getCurrentUser: () => ({ id: 1, username: 'me' }), getToken: () => 'test-token', logout: () => {} },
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
// R6.3: thread.js renders a countdown label for messages under a
// disappearing-message timer; timers.js is part of that mocked render
// graph (formatCountdown is presentation only).
mock.module(js('chat/timers.js'), {
    namedExports: { formatCountdown: () => '' },
});

const { createMessageThread, createLoadMoreAutoLoader } = await import(js('chat/thread.js'));

// ---------- Recording IntersectionObserver ----------
const created = [];
class FakeIntersectionObserver {
    constructor(cb, opts) {
        this.cb = cb;
        this.opts = opts;
        this.targets = [];
        this.connected = true;
        created.push(this);
    }
    observe(t) { this.targets.push(t); }
    unobserve(t) { this.targets = this.targets.filter((x) => x !== t); }
    disconnect() { this.connected = false; this.targets = []; }
    fire(el, isIntersecting = true) { this.cb([{ target: el, isIntersecting }], this); }
}

beforeEach(() => {
    created.length = 0;
    // Node has none by default; supported tests install it explicitly.
    delete globalThis.IntersectionObserver;
    // jsdom has no rAF unless created pretendToBeVisual; thread.js's
    // own-message pin path re-measures on the second frame.
    globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
    dom.window.document.body.innerHTML = '';
});

function freshContainer() {
    const el = document.createElement('div');
    el.id = 't-messages';
    document.body.appendChild(el);
    return el;
}

const MSG = (id, sender = 2) => ({
    id,
    sender_id: sender,
    sender_username: 'u',
    content: `msg ${id}`,
    timestamp: `2026-01-01T00:${String(id % 60).padStart(2, '0')}:00Z`,
});

function makeThread(overrides = {}) {
    const scrollCalls = [];
    const away = [];
    const config = {
        scope: 'test',
        containerId: 't-messages',
        fetchRecent: async (limit) => Array.from({ length: 2 }, (_, i) => MSG(i + 1)),
        fetchBefore: async () => [],
        fetchSince: async () => [],
        decorate: async (raw) => raw,
        canDelete: () => false,
        deleteMessage: async () => true,
        onScrollState: (atBottom, scrollTop) => scrollCalls.push([atBottom, scrollTop]),
        onAwayArrival: (m) => away.push(m),
        ...overrides,
    };
    return { thread: createMessageThread(config), scrollCalls, away };
}

// ---------- The factory itself ----------

test('without IntersectionObserver the loader is a safe no-op (manual button stays)', () => {
    const container = freshContainer();
    const loader = createLoadMoreAutoLoader(() => {});

    loader.attach(container);
    loader.observeRow(container);
    loader.disconnect();

    assert.equal(created.length, 0, 'an observer was constructed without support');
});

test('attach points a new observer at the container and disconnects the previous one', () => {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    const container = freshContainer();
    const loader = createLoadMoreAutoLoader(() => {});

    loader.attach(container);
    assert.equal(created.length, 1);
    assert.equal(created[0].opts.root, container);
    assert.equal(created[0].opts.rootMargin, '200px 0px 0px 0px');

    const first = created[0];
    loader.attach(container);
    assert.equal(first.connected, false, 're-attaching left the previous observer attached');
    assert.equal(created.length, 2);

    loader.disconnect();
    assert.equal(created[1].connected, false);
    loader.disconnect(); // idempotent
});

test('observeRow watches only the load-more row, dropping stale targets', () => {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    const container = freshContainer();
    const loader = createLoadMoreAutoLoader(() => {});
    loader.attach(container);

    // No row yet: nothing observed (paint runs before the row exists
    // on a fresh thread).
    assert.equal(created[0].targets.length, 0);

    const row1 = document.createElement('div');
    row1.id = 'chat-load-more-row';
    container.appendChild(row1);
    loader.observeRow(container);
    assert.deepEqual(created[0].targets, [row1]);

    // A repaint rebuilt the row: the stale target is dropped, the new
    // one watched.
    row1.remove();
    const row2 = document.createElement('div');
    row2.id = 'chat-load-more-row';
    container.appendChild(row2);
    loader.observeRow(container);
    assert.deepEqual(created[0].targets, [row2]);
});

test('an intersecting row fires the loader callback once per entry', () => {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    const container = freshContainer();
    let calls = 0;
    const loader = createLoadMoreAutoLoader(() => calls++);
    loader.attach(container);

    const row = document.createElement('div');
    row.id = 'chat-load-more-row';
    container.appendChild(row);
    loader.observeRow(container);

    // The loader arms on the first scroll event (the initial-paint
    // intersection is not a scroll), so scroll before firing.
    container.dispatchEvent(new dom.window.Event('scroll'));
    created[0].fire(row);
    assert.equal(calls, 1);
    created[0].fire(row, false); // not intersecting: no call
    assert.equal(calls, 1);
});

// ---------- createMessageThread wiring ----------

test('paint wires the scroll tracker and points the observer at the painted row', async () => {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    const container = freshContainer();
    const { thread, scrollCalls } = makeThread({
        fetchRecent: async () => Array.from({ length: 50 }, (_, i) => MSG(i + 1)),
    });

    await thread.loadRecent();

    assert.equal(created.length, 1);
    assert.equal(created[0].opts.root, container);
    // 50 messages => hasMore => the load-more row rendered and watched.
    assert.equal(container.querySelector('#chat-load-more-row') !== null, true);
    assert.deepEqual(created[0].targets, [container.querySelector('#chat-load-more-row')]);

    // Scroll tracking: 2000px tall, 1000px down => not at bottom.
    Object.defineProperty(container, 'scrollHeight', { value: 2000, configurable: true });
    container.scrollTop = 1000;
    container.dispatchEvent(new dom.window.Event('scroll'));

    assert.deepEqual(scrollCalls.at(-1), [false, 1000]);
    assert.equal(thread.cache.atBottom, false);
    assert.equal(thread.cache.scrollTop, 1000);
});

test('loadOlder re-points the observer at the rebuilt row', async () => {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    freshContainer();
    const { thread } = makeThread({
        fetchRecent: async () => Array.from({ length: 50 }, (_, i) => MSG(i + 1)),
        fetchBefore: async () => Array.from({ length: 50 }, (_, i) => MSG(i + 51)),
    });

    await thread.loadRecent();
    assert.equal(created[0].targets.length, 1);
    const oldRow = created[0].targets[0];

    await thread.loadOlder();

    // The old row is gone; a fresh one is in the DOM and observed.
    assert.equal(thread.cache.messages.length, 100);
    assert.equal(thread.cache.hasMore, true);
    assert.equal(created[0].targets.length, 1);
    assert.notEqual(created[0].targets[0], oldRow, 'observer still watches the removed row');
    assert.equal(created[0].targets[0].isConnected, true);
});

test('exhausting history drops the row and the observer', async () => {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    freshContainer();
    const { thread } = makeThread({
        fetchRecent: async () => Array.from({ length: 50 }, (_, i) => MSG(i + 1)),
        fetchBefore: async () => Array.from({ length: 30 }, (_, i) => MSG(i + 51)),
    });

    await thread.loadRecent();
    await thread.loadOlder();

    assert.equal(thread.cache.hasMore, false);
    assert.equal(document.getElementById('t-messages').querySelector('#chat-load-more-row'), null);
    assert.equal(created[0].connected, false, 'observer still watching a row that no longer exists');
});

test('a failed loadOlder disconnects the observer (the manual button is the fallback)', async () => {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    freshContainer();
    const { thread } = makeThread({
        fetchRecent: async () => Array.from({ length: 50 }, (_, i) => MSG(i + 1)),
        fetchBefore: async () => { throw new Error('network'); },
    });

    await thread.loadRecent();
    assert.equal(created.length, 1);

    await thread.loadOlder();

    assert.equal(thread.cache.loadingOlder, false);
    assert.equal(created[0].connected, false, 'a failed load left the observer refireable');
});

test('activate hands the mounted slot over and disconnects the previous thread', async () => {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    freshContainer();

    const a = makeThread();
    a.thread.activate();
    await a.thread.loadRecent();
    const ioA = created[0];

    freshContainer(); // the group panel rebuilds #t-messages wholesale
    const b = makeThread();
    b.thread.activate();
    await b.thread.loadRecent();

    assert.equal(
        ioA.connected,
        false,
        'the previous thread kept its observer attached to a detached container'
    );
});

test('onAwayArrival fires only for received messages while the user is away', async () => {
    freshContainer();
    const { thread, away } = makeThread();
    thread.activate();
    await thread.loadRecent();

    // User is reading scrollback; someone posts.
    thread.setScrollState(false, 0);
    await thread.addLiveMessage(MSG(101));
    assert.equal(away.length, 1);
    assert.equal(away[0].id, 101);

    // Own message while away: pinned to the bottom, no "new" flag.
    away.length = 0;
    await thread.addLiveMessage(MSG(102, 1));
    assert.equal(away.length, 0);

    // Received while at the bottom: the thread follows, no flag.
    thread.setScrollState(true, 0);
    await thread.addLiveMessage(MSG(103));
    assert.equal(away.length, 0);
});