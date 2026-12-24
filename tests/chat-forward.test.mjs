// tests/chat-forward.test.mjs
//
// Roadmap R3.3: the forwarding picker + sender unit tests. forward.js's
// api/crypto/auth stack is mocked out (nothing here sends over a real
// network or touches real keys); what runs is the real module: picker
// state, multi-select, search filtering, per-target send orchestration,
// the R0.2 no-key explanation and the marker re-encryption rules.
// The marker convention itself (forward-marker.js) is import-free and
// tested against the REAL implementation below.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { JSDOM } from 'jsdom';

// R5.3 wave 4c: forward.js resolves its toasts/errors through t();
// seed the English catalog so rendered-string assertions match.
import { seedEnglish } from './_i18n-seed.mjs';
seedEnglish();

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;

// ---------- forward.js's dependency graph ----------

const apiCalls = [];
let apiImpl = async (url, opts) => {
    apiCalls.push({ url, opts });
    throw new Error(`unmocked api call: ${url}`);
};

let trustImpl = async () => ({ state: 'ok' });
let senderKeyCalls = [];

mock.module(js('core/api.js'), {
    namedExports: { api: (...args) => apiImpl(...args) },
});
mock.module(js('core/auth.js'), {
    namedExports: { getCurrentUser: () => ({ id: 1, username: 'me' }), getToken: () => 'test-token', logout: () => {} },
});
const toasts = [];

mock.module(js('core/utils.js'), {
    namedExports: {
        showToast: (msg, type) => { toasts.push({ msg, type }); },
        linkifyHtml: (s) => String(s),
        formatBytes: (n) => String(n),
        escapeHtml: (s) => String(s).replace(/[&<>"']/g, (c) =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    },
});
mock.module(js('core/navigation.js'), {
    namedExports: { pushOverlay: () => {}, closeOverlay: () => {} },
});
mock.module(js('icons.js'), {
    namedExports: {
        ICONS: new Proxy({}, { get: (_t, key) => `<svg data-icon="${String(key)}"></svg>` }),
    },
});
mock.module(js('ui/avatar.js'), { namedExports: { avatarHtml: () => '<div class="chat-avatar"></div>' } });
mock.module(js('chat/dm-key-trust.js'), {
    namedExports: { assertCanSendTo: (...args) => trustImpl(...args) },
});
mock.module(js('crypto/messages/message-crypto.js'), {
    namedExports: {
        encryptDmText: async (plain) => ({ version: 3, content: `ENC:${plain}`, msgId: 1 }),
        encryptDmAttachmentMeta: async () => ({}),
        decryptDmAttachmentMeta: async () => ({}),
        encryptDmCaption: async () => ({}),
        resolveDmAttachmentVersion: async () => 3,
    },
});
mock.module(js('crypto/messages/group-message-crypto.js'), {
    namedExports: {
        encryptOutgoingGroupMessage: async (groupId, plain) => `ENV:${groupId}:${plain}`,
        ensureSenderKeyForGroup: async (...args) => { senderKeyCalls.push(args); },
        getGroupIdentity: () => ({}),
        UnverifiedMessageError: class UnverifiedMessageError extends Error {},
        decryptIncomingGroupMessageDetailed: async () => ({}),
    },
});

const { openForwardPicker } = await import(js('chat/forward.js'));
const { FORWARD_MARKER, splitForwardedText } = await import(js('chat/forward-marker.js'));

// ---------- helpers ----------

const BOB = { id: 2, username: 'bob' };
const CAROL = { id: 3, username: 'carol' };
const TEAM = { id: 7, name: 'team' };

beforeEach(() => {
    apiCalls.length = 0;
    senderKeyCalls.length = 0;
    toasts.length = 0;
    apiImpl = async (url, opts) => {
        apiCalls.push({ url, opts });
        if (url === '/api/share/users') return [BOB, CAROL];
        if (url === '/api/groups') return [TEAM];
        if (url === '/api/dm/messages') return { id: 1 };
        throw new Error(`unmocked api call: ${url}`);
    };
    trustImpl = async () => ({ state: 'ok' });
    // openForwardPicker() closes any previous modal itself; anything a
    // failing test left behind still gets swept here.
    document.body.querySelectorAll('#forward-picker-modal').forEach((el) => el.remove());
});

const settle = () => new Promise((r) => setTimeout(r, 15));

function modal() {
    return document.getElementById('forward-picker-modal');
}

function rows() {
    return [...(modal()?.querySelectorAll('.forward-picker-row') ?? [])];
}

function clickRow(kind, id) {
    const row = rows().find((r) => r.dataset.kind === kind && r.dataset.id === String(id));
    assert.ok(row, `no ${kind} row with id ${id}`);
    row.click();
}

async function openPicker(content = 'hello') {
    await openForwardPicker({ id: 999, content }, 'group');
    await settle();
}

// ---------- the marker convention (real module) ----------

test('splitForwardedText: only a LEADING marker counts', () => {
    assert.deepEqual(splitForwardedText('plain text'), { forwarded: false, text: 'plain text' });

    const withMarker = FORWARD_MARKER + 'hello';
    assert.deepEqual(splitForwardedText(withMarker), { forwarded: true, text: 'hello' });

    // Marker alone is still "forwarded" (empty body).
    assert.deepEqual(splitForwardedText(FORWARD_MARKER), { forwarded: true, text: '' });

    // Mid-message marker is just text.
    assert.equal(splitForwardedText(`say ${FORWARD_MARKER} now`).forwarded, false);

    // Double marker: the outer one is stripped, the inner one stays text
    // (a forward-of-a-forward; rendering shows one label).
    const nested = FORWARD_MARKER + FORWARD_MARKER + 'hello';
    const split = splitForwardedText(nested);
    assert.equal(split.forwarded, true);
    assert.equal(split.text, FORWARD_MARKER + 'hello');

    assert.deepEqual(splitForwardedText(null), { forwarded: false, text: '' });
    assert.deepEqual(splitForwardedText(undefined), { forwarded: false, text: '' });
});

// ---------- picker rendering ----------

test('the picker lists people and groups, minus the current user', async () => {
    await openPicker();

    assert.ok(modal(), 'no picker modal in the DOM');
    // Saved messages (the self-conversation) is a forward target too, so
    // the current user IS listed once — as the pinned Saved entry.
    assert.equal(rows().length, 4, 'expected Saved messages, bob, carol and team');

    const kinds = rows().map((r) => `${r.dataset.kind}:${r.dataset.id}`).sort();
    assert.deepEqual(kinds, ['dm:1', 'dm:2', 'dm:3', 'group:7']);

    const savedRow = rows().find((r) => r.dataset.id === '1');
    assert.ok(savedRow, 'Saved messages entry present');
    assert.match(savedRow.textContent, /Saved messages/);
    assert.ok(savedRow.querySelector('.conv-avatar--saved'), 'Saved entry uses the bookmark avatar');

    // The search input and the send button exist with the right labels.
    const search = modal().querySelector('#forward-picker-search');
    assert.ok(search, 'no search input');
    assert.equal(search.getAttribute('aria-label'), 'Search people and groups');

    const sendBtn = modal().querySelector('#forward-send-btn');
    assert.ok(sendBtn, 'no send button');
    assert.equal(sendBtn.disabled, true, 'send starts disabled with nothing selected');
});

test('search filters rows by name', async () => {
    await openPicker();

    const search = modal().querySelector('#forward-picker-search');
    search.value = 'car';
    search.dispatchEvent(new dom.window.Event('input'));

    assert.deepEqual(rows().map((r) => r.dataset.id), ['3'], 'search should leave only carol');

    search.value = 'zzz';
    search.dispatchEvent(new dom.window.Event('input'));
    assert.equal(rows().length, 0, 'a no-match search empties the list');
});

test('clicking a row toggles selection and the send button reflects it', async () => {
    await openPicker();

    clickRow('dm', 2);
    let row = rows().find((r) => r.dataset.id === '2');
    assert.equal(row.classList.contains('selected'), true);
    assert.equal(row.getAttribute('aria-selected'), 'true');
    assert.equal(modal().querySelector('#forward-send-btn').disabled, false);
    assert.equal(modal().querySelector('#forward-send-btn').textContent, 'Forward');

    clickRow('dm', 3);
    assert.equal(modal().querySelector('#forward-send-btn').textContent, 'Forward to 2');

    // Clicking again deselects.
    clickRow('dm', 3);
    assert.equal(rows().find((r) => r.dataset.id === '3').getAttribute('aria-selected'), 'false');
    assert.equal(modal().querySelector('#forward-send-btn').textContent, 'Forward');
});

test('Escape closes the picker', async () => {
    await openPicker();

    modal().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();

    assert.equal(modal(), null, 'the modal is still in the DOM after Escape');
});

// ---------- send orchestration ----------

test('a DM target is re-encrypted through the v2 path with the marker prefix', async () => {
    await openPicker('hello');
    clickRow('dm', 2);
    modal().querySelector('#forward-send-btn').click();
    await settle();

    const post = apiCalls.find((c) => c.url === '/api/dm/messages');
    assert.ok(post, 'no POST /api/dm/messages was made');

    const body = JSON.parse(post.opts.body);
    assert.equal(body.recipient_id, 2);
    // The label is part of the encrypted plaintext, prefixed once.
    assert.equal(body.content, `ENC:${FORWARD_MARKER}hello`);

    // No group path was touched, and no key wrapping happened.
    assert.equal(apiCalls.some((c) => c.url.includes('/members')), false);
    assert.equal(senderKeyCalls.length, 0);

    assert.equal(modal(), null, 'the picker closes after a completed forward');
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].msg, /Forwarded/);
    assert.equal(toasts[0].type, 'success');
});

test('a group target fetches the roster, wraps the sender key and POSTs the envelope', async () => {
    await openPicker('hello');
    apiImpl = async (url, opts) => {
        apiCalls.push({ url, opts });
        if (url === '/api/share/users') return [BOB, CAROL];
        if (url === '/api/groups') return [TEAM];
        if (url === '/api/groups/7/members') {
            return [
                { user_id: 1, key_epoch: 2 },
                { user_id: 2, key_epoch: 1 },
            ];
        }
        if (url === '/api/groups/7/messages') return { id: 1 };
        throw new Error(`unmocked api call: ${url}`);
    };

    clickRow('group', 7);
    modal().querySelector('#forward-send-btn').click();
    await settle();

    // The roster IS the fan-out list: everyone in the group, my epoch.
    assert.equal(senderKeyCalls.length, 1);
    assert.deepEqual(senderKeyCalls[0], [7, [1, 2], 2, {}]);

    const post = apiCalls.find((c) => c.url === '/api/groups/7/messages');
    assert.ok(post, 'no POST to the group messages endpoint');
    const body = JSON.parse(post.opts.body);
    assert.equal(body.content, `ENV:7:${FORWARD_MARKER}hello`);
});

test('a recipient without a key gets the R0.2 explanation, not a generic failure', async () => {
    await openPicker('hello');
    trustImpl = async () => ({ state: 'no-key' });

    clickRow('dm', 2);
    modal().querySelector('#forward-send-btn').click();
    await settle();

    // No network write happened for the no-key peer.
    assert.equal(apiCalls.some((c) => c.url === '/api/dm/messages'), false);

    // The R0.2 wording names the peer and explains, rather than
    // "Send failed" or a raw error.
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].msg, /bob hasn't signed in on any device yet/);
    assert.equal(toasts[0].type, 'error');
});

test('re-forwarding a forwarded copy keeps exactly one marker', async () => {
    await openPicker(`${FORWARD_MARKER}hello`);
    clickRow('dm', 2);
    modal().querySelector('#forward-send-btn').click();
    await settle();

    const post = apiCalls.find((c) => c.url === '/api/dm/messages');
    assert.ok(post);
    const body = JSON.parse(post.opts.body);
    assert.equal(body.content, `ENC:${FORWARD_MARKER}hello`, 'the marker was duplicated');
});