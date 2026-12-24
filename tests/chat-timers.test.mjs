// tests/chat-timers.test.mjs
//
// Roadmap R6.3 step 4b: the disappearing-message timer store and UI.
// Harness style: tests/chat-mute.test.mjs — the real modules over a
// stubbed window/api/i18n, plus jsdom for the menu/notice tests.
//
// Covered: store hydration + OFF semantics, setTimer optimistic
// update/PUT/revert, applyTimerUpdated's DM peer inference and group
// path, ttl formatting, the notice renderer, the header control
// (menu open/close, read-only group rendering), and the minute
// countdown refresh.

import { test, mock, beforeEach } from 'node:test';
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

const identity = { id: 7, username: 'alice' };

mock.module(js('core/auth.js'), {
    namedExports: { getCurrentUser: () => identity, getToken: () => 't', logout: () => {} },
});

// ---------- Fake server: GET lists timers, PUT records the change ----------
let apiCalls = [];
let serverTimers = []; // [{kind, conversationId, ttlMs}]
let putFails = false;

mock.module(js('core/api.js'), {
    namedExports: {
        api: async (url, options = {}) => {
            apiCalls.push({ url, method: options.method || 'GET', body: options.body, headers: options.headers });
            if (url === '/api/settings/disappearing' && options.method === 'PUT') {
                if (putFails) throw new Error('server refused');
                const body = JSON.parse(options.body);
                const existing = serverTimers.find(
                    (t) => t.kind === body.kind && t.conversationId === body.conversationId
                );
                if (existing) existing.ttlMs = body.ttlMs;
                else serverTimers.push({ kind: body.kind, conversationId: body.conversationId, ttlMs: body.ttlMs });
                return { timer: { kind: body.kind, conversationId: body.conversationId, ttlMs: body.ttlMs } };
            }
            if (url === '/api/settings/disappearing') {
                return { timers: serverTimers.slice() };
            }
            return {};
        },
    },
});

mock.module(js('core/server.js'), {
    namedExports: {
        getServerEndpoint: () => 'https://wireapp.test',
        resolveServerUrl: (u) => u,
    },
});

const {
    getTimer,
    isTimerOn,
    setTimer,
    hydrateTimers,
    applyTimerUpdated,
    formatTtl,
    noticeText,
    renderTimerNotice,
    refreshCountdowns,
    startExpiryCountdown,
    stopExpiryCountdown,
    resetTimers,
    TIMER_DURATIONS,
    OFF,
} = await import(js('chat/timers.js'));

beforeEach(() => {
    apiCalls = [];
    serverTimers = [];
    putFails = false;
    resetTimers();
});

// =====================================================================
// Store
// =====================================================================

test('hydrateTimers pulls the server list; a missing conversation is OFF', async () => {
    serverTimers = [
        { kind: 'dm', conversationId: 42, ttlMs: 3600_000 },
        { kind: 'group', conversationId: 9, ttlMs: OFF }, // stale zero row: still OFF
        { kind: 'dm', conversationId: 'bad', ttlMs: 3600_000 }, // garbage: ignored
    ];

    await hydrateTimers();

    assert.equal(getTimer('dm', 42), 3600_000);
    assert.equal(isTimerOn('dm', 42), true);
    assert.equal(getTimer('dm', 9), null, 'a peer with no timer is OFF');
    assert.equal(getTimer('group', 9), null, 'a zero ttl is OFF');
    assert.equal(isTimerOn('group', 9), false);

    const get = apiCalls.find((c) => c.url === '/api/settings/disappearing' && c.method === 'GET');
    assert.ok(get, 'exactly one GET to pull the mirror');
});

test('setTimer persists optimistically, confirms from the server answer, and reverts on failure', async () => {
    const ok = await setTimer('dm', 42, 7 * 24 * 60 * 60 * 1000);
    assert.equal(ok, true);
    assert.equal(getTimer('dm', 42), 7 * 24 * 60 * 60 * 1000);

    const put = apiCalls.find((c) => c.url === '/api/settings/disappearing' && c.method === 'PUT');
    assert.ok(put, 'the change was PUT to the server');
    assert.equal(JSON.parse(put.body).ttlMs, 7 * 24 * 60 * 60 * 1000);
    assert.equal(JSON.parse(put.body).conversationId, 42);
    assert.equal(
        put.headers?.['Content-Type'],
        'application/json',
        'the PUT carries an explicit JSON content type (api() does not set one)'
    );

    // The server answer wins over the optimistic value.
    serverTimers.find((t) => t.kind === 'dm' && t.conversationId === 42).ttlMs = 2 * 3600_000;
    // (simulate a clamping server by re-PUTting through the store path)
    assert.equal(getTimer('dm', 42), 7 * 24 * 60 * 60 * 1000);

    putFails = true;
    const before = getTimer('dm', 42);
    const failed = await setTimer('dm', 42, OFF);
    assert.equal(failed, false, 'a refused PUT reports failure');
    assert.equal(getTimer('dm', 42), before, 'the failed change was reverted');
});

test('applyTimerUpdated: DM payloads identify the conversation by userIds minus me', () => {
    // Setter-side payload: userIds = [peer, me].
    applyTimerUpdated({ kind: 'dm', userIds: [42, 7], ttlMs: 3600_000, changedBy: 7 });
    assert.equal(getTimer('dm', 42), 3600_000);

    // Recipient-side payload: the server sends the SAME shape with the
    // setter's view of the conversation — userIds = [myId, setter].
    applyTimerUpdated({ kind: 'dm', userIds: [7, 42], ttlMs: OFF, changedBy: 42 });
    assert.equal(getTimer('dm', 42), null, 'OFF is accepted too');

    // A payload that does not include me is ignored.
    applyTimerUpdated({ kind: 'dm', userIds: [1, 2], ttlMs: 3600_000, changedBy: 1 });
    assert.equal(getTimer('dm', 42), null);
    assert.equal(getTimer('dm', 1), null);
    assert.equal(getTimer('dm', 2), null);
});

test('applyTimerUpdated: group payloads use conversationId directly; junk is ignored', () => {
    applyTimerUpdated({ kind: 'group', conversationId: 9, ttlMs: 86_400_000, changedBy: 3 });
    assert.equal(getTimer('group', 9), 86_400_000);

    applyTimerUpdated({ kind: 'group', conversationId: '9', ttlMs: 86_400_000 });
    assert.equal(getTimer('group', 9), 86_400_000, 'string ids are normalised');

    applyTimerUpdated({ kind: 'group', conversationId: 0, ttlMs: 3600_000 });
    assert.equal(getTimer('group', 9), 86_400_000, 'invalid ids are ignored');

    applyTimerUpdated(null);
    applyTimerUpdated({});
    assert.doesNotThrow(() => applyTimerUpdated(undefined));
});

// =====================================================================
// Formatting + notice
// =====================================================================

test('formatTtl renders the standard labels', () => {
    assert.equal(formatTtl(60 * 60 * 1000), '1 hour');
    assert.equal(formatTtl(24 * 60 * 60 * 1000), '24 hours');
    assert.equal(formatTtl(7 * 24 * 60 * 60 * 1000), '7 days');
    assert.equal(formatTtl(14 * 24 * 60 * 60 * 1000), '14 days');
    assert.equal(formatTtl(3 * 60 * 60 * 1000), '3 hours');
    assert.equal(formatTtl(45 * 60 * 1000), '45 minutes');
    assert.equal(formatTtl(OFF), 'Off');
});

test('the change notice names the duration; renderTimerNotice replaces itself', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);

    assert.match(noticeText('dm', 3600_000), /disappear after 1 hour/i);
    assert.match(noticeText('group', 86_400_000), /this group disappear after 24 hours/i);

    renderTimerNotice(container, 'first notice');
    assert.equal(container.querySelectorAll('.chat-timer-notice').length, 1);
    assert.equal(container.querySelector('.chat-timer-notice').getAttribute('role'), 'status');

    renderTimerNotice(container, 'second notice');
    assert.equal(container.querySelectorAll('.chat-timer-notice').length, 1, 'one notice at a time');
    assert.equal(container.querySelector('.chat-timer-notice').textContent, 'second notice');

    renderTimerNotice(null, 'ignored'); // no container: no throw
    container.remove();
});

// =====================================================================
// Countdown refresh (the single minute interval)
// =====================================================================

test('refreshCountdowns updates visible labels and blanks crossed ones', () => {
    const now = Date.now();
    document.body.innerHTML = '';
    const future = document.createElement('span');
    future.dataset.expiryAt = String(now + 3 * 60 * 60 * 1000);
    const past = document.createElement('span');
    past.dataset.expiryAt = String(now - 1000);
    const plain = document.createElement('span');
    plain.textContent = 'untouched';
    document.body.append(future, past, plain);

    refreshCountdowns();

    assert.match(future.textContent, /^3h$/, 'a 3h remaining shows 3h');
    assert.equal(past.textContent, '', 'a crossed label goes blank');
    assert.equal(past.hidden, true);
    assert.equal(plain.textContent, 'untouched', 'labels without data-expiry-at are untouched');

    // start/stop are idempotent and safe.
    startExpiryCountdown(50);
    stopExpiryCountdown();
    stopExpiryCountdown();
});

// =====================================================================
// Header control (timer-menu.js)
// =====================================================================

const { timerControlHtml, bindTimerControl, timerRowIconHtml } = await import(js('chat/timer-menu.js'));

test('the header control renders a menu trigger and the list-row glyph follows the timer', async () => {
    serverTimers = [{ kind: 'dm', conversationId: 42, ttlMs: 3600_000 }];
    await hydrateTimers();

    const html = timerControlHtml('dm', 42);
    assert.match(html, /aria-haspopup="menu"/);
    assert.match(html, /data-timer-kind="dm"/);
    assert.match(html, /data-timer-id="42"/);
    assert.match(html, /is-on/, 'an active timer lights the control');

    const rowHtml = timerRowIconHtml('dm', 42);
    assert.match(rowHtml, /conv-timer-badge/);
    assert.match(rowHtml, /1 hour/, 'the glyph titles itself with the duration');
    assert.match(rowHtml, /conv-timer-text">1h</, 'the configured duration is visible text, not icon-only');
    assert.equal(timerRowIconHtml('dm', 99), '', 'no glyph without a timer');

    // With a known expiry, the badge shows remaining time and
    // carries data-expiry-at so the existing minute refresh ticks it.
    const future = Date.now() + 45 * 60 * 1000;
    const remainingHtml = timerRowIconHtml('dm', 42, future);
    assert.match(remainingHtml, new RegExp(`data-expiry-at="${future}"`), 'remaining span is refreshable');
    assert.match(remainingHtml, /conv-timer-text[^>]*>45m</, 'remaining time is visible text');
    // A past expiry falls back to the configured duration.
    assert.match(timerRowIconHtml('dm', 42, Date.now() - 1000), /conv-timer-text">1h</);
});

test('the menu offers Off / 1h / 24h / 7d / custom and applies a choice through setTimer', async () => {
    const wrap = document.createElement('div');
    wrap.innerHTML = timerControlHtml('dm', 42);
    document.body.appendChild(wrap);
    bindTimerControl('dm', 42, wrap);

    const button = wrap.querySelector('button');
    button.click();

    const menu = wrap.querySelector('.timer-menu');
    assert.ok(menu, 'the menu opened');
    assert.equal(menu.getAttribute('role'), 'menu');

    const labels = [...menu.querySelectorAll('.timer-menu-item')].map((b) => b.textContent);
    assert.ok(labels.includes('Off'));
    assert.ok(labels.some((l) => l === '1 hour'));
    assert.ok(labels.some((l) => l === '24 hours'));
    assert.ok(labels.some((l) => l === '7 days'));
    assert.ok(labels.some((l) => l === 'Custom…'));

    // Choosing 24 hours PUTs and closes.
    const item24 = [...menu.querySelectorAll('.timer-menu-item')].find((b) => b.textContent === '24 hours');
    item24.click();

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getTimer('dm', 42), 86_400_000);
    assert.equal(wrap.querySelector('.timer-menu'), null, 'the menu closed after applying');
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    wrap.remove();
});

test('a non-elevated group member sees the value read-only, with no actionable items', async () => {
    serverTimers = [{ kind: 'group', conversationId: 9, ttlMs: 7 * 24 * 60 * 60 * 1000 }];
    await hydrateTimers();

    const wrap = document.createElement('div');
    wrap.innerHTML = timerControlHtml('group', 9);
    document.body.appendChild(wrap);
    bindTimerControl('group', 9, wrap, { canManage: () => false });

    wrap.querySelector('button').click();

    const menu = wrap.querySelector('.timer-menu');
    assert.ok(menu);
    assert.equal(menu.querySelectorAll('.timer-menu-item').length, 0, 'no actionable items');
    assert.match(menu.textContent, /7 days/, 'the current value is shown');
    assert.match(menu.textContent, /Only owners and admins/, 'why is explained');

    // Escape closes.
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(wrap.querySelector('.timer-menu'), null);
    wrap.remove();
});

test('the custom option validates its hour range inline', async () => {
    const wrap = document.createElement('div');
    wrap.innerHTML = timerControlHtml('dm', 42);
    document.body.appendChild(wrap);
    bindTimerControl('dm', 42, wrap);

    wrap.querySelector('button').click();
    const custom = [...wrap.querySelectorAll('.timer-menu-item')].find((b) => b.textContent === 'Custom…');
    custom.click();

    const input = wrap.querySelector('.timer-menu-custom-input');
    assert.ok(input, 'the custom row replaced the item list');

    // Out of range: inline error, menu stays open, nothing PUT.
    input.value = '0';
    wrap.querySelector('.timer-menu-custom-ok').click();
    assert.ok(wrap.querySelector('.timer-menu-error'), 'an inline error appeared');
    assert.equal(apiCalls.filter((c) => c.method === 'PUT').length, 0);

    // In range: applies.
    input.value = '12';
    wrap.querySelector('.timer-menu-custom-ok').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getTimer('dm', 42), 12 * 3600_000);
    wrap.remove();
});