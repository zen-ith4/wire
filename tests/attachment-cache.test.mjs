// tests/attachment-cache.test.mjs
//
// Unit tests for the persistent on-device attachment cache
// (public/js/media/attachment-cache.js): the round trip, the scope
// keying, the byte-cap eviction (the cap is shrunk via the test hook —
// a unit test cannot fill 256 MB), the delete-on-message-removal path,
// the logout wipe, and graceful degradation without IndexedDB.
//
//   CHROMIUM_DIR=... node --experimental-test-module-mocks \
//     --env-file=tests/test.env --test tests/attachment-cache.test.mjs
//
// Real fake-indexeddb (the same library the groups/* suites use), no
// mocks of the module under test.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';

import {
    readPersistedAttachment,
    persistAttachment,
    forgetPersistedAttachment,
    clearPersistedAttachments,
    ATTACHMENT_CACHE_MAX_BYTES,
    __setCacheMaxBytesForTests,
    __resetCacheForTests,
} from '../public/js/media/attachment-cache.js';

// Every test gets a fresh, empty "browser profile" (a new IDBFactory)
// and the module's cached connection reset, so tests never see each
// other's rows.
beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    __resetCacheForTests();
});

const blobOf = (bytes, type = 'image/png') =>
    new Blob([new Uint8Array(bytes)], { type });

const bytesOf = async (blob) =>
    Array.from(new Uint8Array(await blob.arrayBuffer()));

test('stores and reads back decrypted bytes', async () => {
    const bytes = [1, 2, 3, 4, 5, 6, 7];
    await persistAttachment('dm', 42, blobOf(bytes));

    const got = await readPersistedAttachment('dm', 42);
    assert.ok(got instanceof Blob, 'the entry reads back as a Blob');
    assert.deepEqual(await bytesOf(got), bytes, 'the bytes survive the round trip');
});

test('a miss reads as null', async () => {
    assert.equal(await readPersistedAttachment('dm', 999), null);
});

test('scopes do not collide: dm:7 and group:7 are different entries', async () => {
    await persistAttachment('dm', 7, blobOf([10]));
    await persistAttachment('group', 7, blobOf([20]));

    assert.deepEqual(await bytesOf(await readPersistedAttachment('dm', 7)), [10]);
    assert.deepEqual(await bytesOf(await readPersistedAttachment('group', 7)), [20]);

    // Deleting one scope's message leaves the other untouched.
    await forgetPersistedAttachment('dm', 7);
    assert.equal(await readPersistedAttachment('dm', 7), null);
    assert.deepEqual(await bytesOf(await readPersistedAttachment('group', 7)), [20]);
});

test('forget drops the entry (the message-deleted path)', async () => {
    await persistAttachment('dm', 5, blobOf([9]));
    await forgetPersistedAttachment('dm', 5);
    assert.equal(await readPersistedAttachment('dm', 5), null);
});

test('a second write overwrites the first (one entry per message)', async () => {
    await persistAttachment('dm', 6, blobOf([1, 1, 1]));
    await persistAttachment('dm', 6, blobOf([2, 2, 2]));

    const got = await readPersistedAttachment('dm', 6);
    assert.ok(got);
    assert.deepEqual(await bytesOf(got), [2, 2, 2]);
});

test('evicts the least recently written entries over the cap', async () => {
    // Shrink the cap to 10 bytes so eviction is observable: each entry
    // is 4 bytes, so the store can hold at most two of them.
    __setCacheMaxBytesForTests(10);

    await persistAttachment('dm', 1, blobOf([1, 1, 1, 1])); // 4
    await persistAttachment('dm', 2, blobOf([2, 2, 2, 2])); // 8
    await persistAttachment('dm', 3, blobOf([3, 3, 3, 3])); // 12 -> evicts 1
    await persistAttachment('dm', 4, blobOf([4, 4, 4, 4])); // 12 -> evicts 2

    assert.equal(await readPersistedAttachment('dm', 1), null, 'oldest written is evicted');
    assert.equal(await readPersistedAttachment('dm', 2), null, 'second-oldest is evicted');
    assert.deepEqual(await bytesOf(await readPersistedAttachment('dm', 3)), [3, 3, 3, 3]);
    assert.deepEqual(await bytesOf(await readPersistedAttachment('dm', 4)), [4, 4, 4, 4]);
});

test('an entry larger than the cap is never stored', async () => {
    __setCacheMaxBytesForTests(4);

    await persistAttachment('dm', 8, blobOf([1, 2, 3, 4, 5, 6, 7, 8])); // 8 > 4
    assert.equal(await readPersistedAttachment('dm', 8), null);

    // And the refusal did not touch anything else either.
    await persistAttachment('dm', 9, blobOf([9]));
    assert.deepEqual(await bytesOf(await readPersistedAttachment('dm', 9)), [9]);
});

test('the production cap is a real, finite bound', () => {
    assert.ok(Number.isFinite(ATTACHMENT_CACHE_MAX_BYTES));
    assert.ok(ATTACHMENT_CACHE_MAX_BYTES > 0);
});

test('clear wipes the whole store (the logout path)', async () => {
    await persistAttachment('dm', 1, blobOf([1]));
    await persistAttachment('group', 2, blobOf([2]));

    await clearPersistedAttachments();

    assert.equal(await readPersistedAttachment('dm', 1), null);
    assert.equal(await readPersistedAttachment('group', 2), null);
});

test('without IndexedDB every operation degrades to a no-op', async () => {
    // A fresh factory that stays empty, then no indexedDB at all.
    __resetCacheForTests();
    globalThis.indexedDB = undefined;

    assert.equal(await readPersistedAttachment('dm', 1), null);

    // None of these throw or reject: a cache miss just means the normal
    // network path runs.
    await persistAttachment('dm', 1, blobOf([1, 2, 3]));
    await forgetPersistedAttachment('dm', 1);
    await clearPersistedAttachments();

    assert.equal(await readPersistedAttachment('dm', 1), null);
});