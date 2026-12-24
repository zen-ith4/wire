// tests/chat-mute.test.mjs
//
// Roadmap R2.2: the per-conversation mute store in chat/mute.js.
// Same harness style as tests/group-notifications.test.mjs: the real
// module over a stubbed localStorage/window.
//
// Covered: origin+user scoping, expiry on read (never a timer),
// forever, corrupt-blob degradation, unmute, toggle, key validation.

import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

// R5.3 wave 4c: mute.js labels resolve through t(); seed the English
// catalog so the label assertions see what a browser would render.
import { seedEnglish } from './_i18n-seed.mjs';
seedEnglish();

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const store = new Map();
const events = [];

globalThis.window = {
    dispatchEvent: (e) => events.push(e),
};
globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
};

const identity = { id: 7, username: 'alice' };
const platform = { origin: 'https://wire.test' };

mock.module(js('core/server.js'), {
    namedExports: { getServerEndpoint: () => platform.origin },
});

mock.module(js('core/auth.js'), {
    namedExports: { getCurrentUser: () => identity },
});

// R2.3: mute.js mirrors its store to /api/me/conversation-mutes. The
// mock stands in for the server: GET returns whatever the last PUT
// stored, so pull-then-push round-trips are observable.
const apiCalls = [];
let remoteMutes = [];
let apiFails = false;

mock.module(js('core/api.js'), {
    namedExports: {
        api: async (url, options = {}) => {
            apiCalls.push({ url, method: options.method || 'GET', body: options.body });
            if (apiFails) throw new Error('offline');
            if (options.method === 'PUT') {
                remoteMutes = JSON.parse(options.body).mutes;
                return { success: true, mutes: remoteMutes };
            }
            return { mutes: remoteMutes };
        },
    },
});

const {
    isMuted,
    muteRemaining,
    setMute,
    unmute,
    toggleMuteForever,
    MUTE_DURATIONS,
    FOREVER,
    durationLabel,
    syncMutesFromServer,
} = await import(js('chat/mute.js'));

const keyFor = (origin, userId) => `wire-mutes:${origin}:${userId}`;

// setMute() fires the mirror sync without awaiting it; poll until the
// expected PUT has landed (or give up and let the assertions fail).
async function waitForSync(predicate, timeoutMs = 1000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
}

const lastPut = () =>
    [...apiCalls].reverse().find((c) => c.method === 'PUT' && c.url.endsWith('/conversation-mutes'));

const putMutes = () => JSON.parse(lastPut().body).mutes;

beforeEach(() => {
    store.clear();
    events.length = 0;
    apiCalls.length = 0;
    remoteMutes = [];
    apiFails = false;
    identity.id = 7;
    platform.origin = 'https://wire.test';
});

test('the store is scoped to server origin AND user', () => {
    setMute('dm', 42, 60 * 60 * 1000);
    assert.ok(store.has(keyFor('https://wire.test', 7)));

    // A different origin (same user) sees nothing.
    platform.origin = 'https://other.test';
    assert.equal(isMuted('dm', 42), false);

    // A different user on the same origin sees nothing.
    platform.origin = 'https://wire.test';
    identity.id = 8;
    assert.equal(isMuted('dm', 42), false);
    identity.id = 7;
    assert.equal(isMuted('dm', 42), true);
});

test('dm and group conversations with the same numeric id are distinct', () => {
    setMute('dm', 9, FOREVER);
    assert.equal(isMuted('group', 9), false);
    setMute('group', 9, 60 * 1000);
    assert.equal(isMuted('dm', 9), true);
    assert.equal(isMuted('group', 9), true);
});

test('expiry is evaluated on read, never by a timer', () => {
    setMute('dm', 1, 10); // 10 ms
    assert.equal(isMuted('dm', 1), true);

    // After the expiry has passed, the read says unmuted -- no timer
    // had to fire.
    const end = Date.now() + 60;
    while (Date.now() < end) { /* spin to burn 60 ms */ }
    assert.equal(isMuted('dm', 1), false);
    assert.equal(muteRemaining('dm', 1), null);
});

test('a mute for 8 hours is still muted one hour later', () => {
    setMute('group', 3, 8 * 60 * 60 * 1000);
    const end = Date.now() + 200;
    while (Date.now() < end) { /* burn time */ }
    assert.equal(isMuted('group', 3), true);
    assert.ok(muteRemaining('group', 3) > 7 * 60 * 60 * 1000);
});

test('forever stays forever and reports Infinity', () => {
    setMute('dm', 5, FOREVER);
    assert.equal(muteRemaining('dm', 5), Infinity);
    const end = Date.now() + 50;
    while (Date.now() < end) { /* burn time */ }
    assert.equal(isMuted('dm', 5), true);
});

test('a later mute replaces an earlier one', () => {
    setMute('dm', 6, 60 * 1000);
    setMute('dm', 6, FOREVER);
    assert.equal(muteRemaining('dm', 6), Infinity);
});

test('unmute removes the entry and is idempotent', () => {
    setMute('dm', 7, FOREVER);
    assert.equal(unmute('dm', 7), true);
    assert.equal(isMuted('dm', 7), false);
    assert.equal(unmute('dm', 7), false);
    // The blob is cleaned, not left with a stale key.
    const after = JSON.parse(store.get(keyFor('https://wire.test', 7)) || '{}');
    assert.equal('dm:7' in after, false);
});

test('invalid conversations are rejected, not stored', () => {
    assert.equal(setMute('dm', 0, 1000), false);
    assert.equal(setMute('dm', -1, 1000), false);
    assert.equal(setMute('dm', 'abc', 1000), false);
    assert.equal(setMute('team', 1, 1000), false);
    assert.equal(isMuted('dm', 'abc'), false);
    assert.equal(store.size, 0, 'nothing was written');
});

test('a corrupt blob degrades to no mutes instead of wedging the UI', () => {
    store.set(keyFor('https://wire.test', 7), 'not json');
    assert.equal(isMuted('dm', 1), false);
    // The next write repairs the blob.
    setMute('dm', 1, FOREVER);
    assert.equal(isMuted('dm', 1), true);

    store.set(keyFor('https://wire.test', 7), '[]');
    assert.equal(isMuted('dm', 1), false);
});

test('expired entries are pruned while reading', () => {
    store.set(keyFor('https://wire.test', 7), JSON.stringify({ 'dm:1': Date.now() - 1000 }));
    const parsed = JSON.parse(store.get(keyFor('https://wire.test', 7)));
    // Reading does not rewrite, but the next write drops the dead key:
    setMute('group', 2, FOREVER);
    const after = JSON.parse(store.get(keyFor('https://wire.test', 7)));
    assert.equal('dm:1' in after, false);
    assert.equal(after['group:2'], FOREVER);
    assert.ok(parsed['dm:1'], 'precondition: the stale entry existed before');
});

test('every mutation dispatches wire:mute-changed', () => {
    setMute('dm', 10, 1000);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'wire:mute-changed');
    unmute('dm', 10);
    assert.equal(events.length, 2);
    // A rejected call dispatches nothing.
    setMute('dm', 0, 1000);
    assert.equal(events.length, 2);
});

test('the menu durations are the roadmap four, longest last', () => {
    assert.equal(MUTE_DURATIONS.length, 4);
    assert.deepEqual(
        MUTE_DURATIONS.map(durationLabel),
        ['Mute for 1 hour', 'Mute for 8 hours', 'Mute for 1 week', 'Mute forever']
    );
    assert.equal(MUTE_DURATIONS[3].ms, FOREVER);
    const ms = MUTE_DURATIONS.slice(0, 3).map((d) => d.ms);
    assert.ok(ms.every((n, i) => i === 0 || n > ms[i - 1]), 'durations strictly increase');
});

// ---- R2.3: the server mirror (chat/mute.js <-> core/api.js) ----

test('every local change mirrors to the server as a full store (R2.3)', async () => {
    setMute('group', 3, FOREVER);
    assert.ok(await waitForSync(() => !!lastPut()), 'the change never produced a PUT');

    const sent = putMutes();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], {
        kind: 'group',
        conversationId: 3,
        expiresAtMs: null,
        updatedAtMs: sent[0].updatedAtMs,
    });
    assert.ok(Number.isInteger(sent[0].updatedAtMs), 'the mirror entry carries a real timestamp');
    assert.deepEqual(remoteMutes, sent, 'the mocked server did not keep what it received');

    // An invalid call mirrors nothing.
    const before = apiCalls.length;
    assert.equal(setMute('dm', 0, 1000), false);
    assert.ok(!(await waitForSync(() => apiCalls.length > before, 150)), 'a rejected call still synced');
});

test('a login pull merges the server mirror into a fresh local store (R2.3)', async () => {
    remoteMutes = [
        { kind: 'group', conversationId: 5, expiresAtMs: null, updatedAtMs: Date.now() },
        { kind: 'dm', conversationId: 99, expiresAtMs: Date.now() - 5000, updatedAtMs: Date.now() },
    ];

    assert.equal(await syncMutesFromServer(), true, 'the pull changed nothing');
    assert.equal(isMuted('group', 5), true, 'a remote forever-mute did not apply on pull');
    assert.equal(isMuted('dm', 99), false, 'an expired remote entry was applied anyway');

    // A second pull with the same state is a no-op.
    assert.equal(await syncMutesFromServer(), false, 'an unchanged pull still reported a change');
});

test('a pull never overwrites a newer local mute (R2.3)', async () => {
    setMute('dm', 7, FOREVER);
    assert.ok(await waitForSync(() => !!lastPut()));
    remoteMutes[0].updatedAtMs = 1; // an older entry from "another device"

    assert.equal(await syncMutesFromServer(), false);
    assert.equal(isMuted('dm', 7), true, 'an older remote entry overwrote the local mute');
});

test('a failed sync leaves the local store intact and retries later (R2.3)', async () => {
    apiFails = true;
    setMute('group', 8, FOREVER);

    assert.equal(isMuted('group', 8), true, 'a failed sync broke the local mute');
    const local = JSON.parse(store.get(keyFor('https://wire.test', 7)) || '{}');
    assert.equal(local['group:8'], FOREVER, 'a failed sync removed the local entry');

    apiFails = false;
    setMute('dm', 1, FOREVER);
    assert.ok(
        await waitForSync(() => !!lastPut() && putMutes().length === 2),
        'the retry never carried both entries'
    );
    assert.deepEqual(
        putMutes().map((m) => `${m.kind}:${m.conversationId}`).sort(),
        ['dm:1', 'group:8'],
        'the recovered PUT lost one of the entries'
    );
});