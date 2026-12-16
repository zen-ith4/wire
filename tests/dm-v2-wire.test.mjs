// tests/dm-v2-wire.test.mjs
//
// STEP 1B: node-runnable units for the DM v2 wiring. No browser, no server.
// peer-trust.js uses WebCrypto + IndexedDB and core/auth.js reads localStorage at
// module load, so a tiny in-memory stand-in is installed BEFORE the imports below.
// The browser-level flow is tests/dm-v2-wire-browser.test.mjs.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

/* ---------------------------------------------------------------- IndexedDB stand-in (peer-trust) */
function installFakeIndexedDb() {
    const stores = new Map();
    const store = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    const request = (result) => {
        const req = { onsuccess: null, onerror: null, onupgradeneeded: null, result };
        queueMicrotask(() => { if (req.onsuccess) req.onsuccess({ target: req }); });
        return req;
    };
    const fakeDb = (name) => ({
        name,
        objectStoreNames: { contains: (n) => n === 'peer-pins' },
        transaction(storeName, mode) {
            const data = store(storeName);
            const tx = {
                oncomplete: null,
                onerror: null,
                objectStore() {
                    return {
                        put(value, key) { if (mode === 'readwrite') data.set(key, value); return request(undefined); },
                        get(key) { const req = request(data.get(key)); queueMicrotask(() => { if (req.onsuccess) req.onsuccess({ target: req }); }); return req; },
                        delete(key) { if (mode === 'readwrite') data.delete(key); return request(undefined); },
                    };
                },
            };
            queueMicrotask(() => queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); }));
            return tx;
        },
    });
    const open = (name) => {
        const req = { onsuccess: null, onerror: null, onupgradeneeded: null, result: null };
        queueMicrotask(() => {
            req.result = fakeDb(name);
            if (req.onupgradeneeded) req.onupgradeneeded({ target: req });
            if (req.onsuccess) req.onsuccess({ target: req });
        });
        return req;
    };
    globalThis.indexedDB = { open };
}
installFakeIndexedDb();

/* ---------------------------------------------------------------- localStorage stand-in */
const ls = new Map();
globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => { ls.set(k, String(v)); },
    removeItem: (k) => { ls.delete(k); },
    clear: () => { ls.clear(); },
};
globalThis.window = { location: { origin: 'http://127.0.0.1:5000' }, Capacitor: undefined };
globalThis.atob = (s) => Buffer.from(s, 'base64').toString('binary');
globalThis.btoa = (s) => Buffer.from(s, 'binary').toString('base64');

before(async () => {
    // Nothing else to do; modules are imported below.
});

const {
    dmScopeKey,
    DM_V2_REPLAY_PER_CONV_MAX,
    DM_V2_REPLAY_MAX_CONVERSATIONS,
    DM_V2_MAX_CONTENT_CHARS,
    assertDmV2ContentFits,
    DmV2TooLargeError,
    classifyDmV2Iv,
    DM_V2_IV_NEW,
    DM_V2_IV_SAME_ROW,
    DM_V2_IV_REPLAY,
    openDmV2Envelope,
    envelopeVersion
} = await import('../public/js/crypto/messages/dm-v2-wire.js');

const { setCurrentUser } = await import('../public/js/core/auth.js');
const { api } = await import('../public/js/core/api.js');

// dm-v2.js is pure WebCrypto; import for the envelope validation tests.
const { encryptDmV3, decryptDmV3, validateDmV3Envelope } = await import('../public/js/crypto/messages/dm-v2.js');
const { decryptDmTextV2, UnsupportedDmEnvelopeError } = await import('../public/js/crypto/messages/message-crypto.js');

// ---------------------------------------------------------------- dmScopeKey
test('dmScopeKey: format is endpoint|ownUserId|peerId', () => {
    assert.equal(dmScopeKey('http://x', 12, 34), 'http://x|12|34');
});

test('dmScopeKey: collides neither across endpoints nor across accounts nor peers', () => {
    const a = dmScopeKey('http://a', 1, 2);
    const seen = new Set([
        dmScopeKey('http://b', 1, 2),
        dmScopeKey('http://a', 2, 2),
        dmScopeKey('http://a', 1, 3),
    ]);
    for (const v of seen) assert.notEqual(v, a);
    assert.equal(new Set([a, ...seen]).size, 4);
});

// ---------------------------------------------------------------- storage unavailable -> replay accounting is a no-op
test('storage unavailable: classifyDmV2Iv does not throw and cannot account a replay', () => {
    const real = globalThis.localStorage;
    globalThis.localStorage = {
        getItem: () => { throw new Error('no storage'); },
        setItem: () => { throw new Error('no storage'); },
        removeItem: () => {},
        clear: () => {}
    };
    try {
        setCurrentUser({ id: 7, groups_enabled: true });
        globalThis.window.location.origin = 'http://127.0.0.1:5000';
        const iv = Buffer.alloc(12, 9).toString('base64');
        assert.equal(classifyDmV2Iv(34, iv, 100), DM_V2_IV_NEW);
        assert.equal(classifyDmV2Iv(34, iv, 101), DM_V2_IV_NEW,
            'with no writable store the second sighting cannot be classified as a replay');
    } finally {
        globalThis.localStorage = real;
    }
});

// ---------------------------------------------------------------- v2 envelope validation (no v1 payload switch any more)
test('validateDmV3Envelope: a v3 envelope normalises (12.3: the only accepted shape)', () => {
    const env = { encryption: { version: 3, algorithm: 'AES-GCM', iv: Buffer.alloc(12).toString('base64'), ciphertext: Buffer.from('aa', 'hex').toString('base64'), senderFp: Buffer.alloc(32).toString('base64'), keyMaterial: { scheme: 'ecdh-v2' } }, senderId: 12, recipientId: 34 };
    const out = validateDmV3Envelope(env);
    assert.equal(out.version, 3);
    assert.equal(out.senderId, 12);
});

test('validateDmV3Envelope: v1, v2, header-msgId v3 and missing encryption all throw', () => {
    const iv = Buffer.alloc(12).toString('base64');
    const ct = Buffer.from('aa', 'hex').toString('base64');
    assert.throws(() => validateDmV3Envelope({ encryption: { version: 1, algorithm: 'AES-GCM', iv, ciphertext: ct }, senderId: 1, recipientId: 2 }), /Unsupported encryption version/);
    assert.throws(() => validateDmV3Envelope({ encryption: { version: 2, algorithm: 'AES-GCM', iv, ciphertext: ct, senderFp: Buffer.alloc(32).toString('base64'), msgId: '0123456789abcdef' }, senderId: 1, recipientId: 2 }), /Unsupported encryption version/);
    assert.throws(() => validateDmV3Envelope({ encryption: { version: 3, algorithm: 'AES-GCM', iv, ciphertext: ct, msgId: '0123456789abcdef' }, senderId: 1, recipientId: 2 }), /no header msgId/);
    assert.throws(() => validateDmV3Envelope({ encryption: { algorithm: 'AES-GCM', iv, ciphertext: ct }, senderId: 1, recipientId: 2 }));
    assert.throws(() => validateDmV3Envelope({ senderId: 1, recipientId: 2 }), /Missing encryption payload/);
});

// ---------------------------------------------------------------- non-v2 text envelopes are refused before any key work
test('decryptDmTextV2 on a v1 payload throws UnsupportedDmEnvelopeError', async () => {
    const iv = Buffer.alloc(12).toString('base64');
    const ct = Buffer.from('aa', 'hex').toString('base64');
    const p = { encryption: { version: 1, algorithm: 'AES-GCM', iv, ciphertext: ct }, senderId: 12, recipientId: 34 };
    await assert.rejects(
        () => decryptDmTextV2(p, 34, { rowId: 100 }),
        (e) => e instanceof UnsupportedDmEnvelopeError && e.code === 'DM_ENVELOPE_UNSUPPORTED'
    );
});

// ---------------------------------------------------------------- replay store (iv-keyed, STEP 2A.1)
const ivOf = (fill) => Buffer.alloc(12, fill).toString('base64');

test('classifyDmV2Iv: new -> same-row -> replay', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const iv = ivOf(1);
    assert.equal(classifyDmV2Iv(34, iv, 100), DM_V2_IV_NEW);
    assert.equal(classifyDmV2Iv(34, iv, 100), DM_V2_IV_SAME_ROW);
    assert.equal(classifyDmV2Iv(34, iv, 101), DM_V2_IV_REPLAY);
});

test('classifyDmV2Iv: a different iv is new', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    assert.equal(classifyDmV2Iv(34, ivOf(1), 100), DM_V2_IV_NEW);
    assert.equal(classifyDmV2Iv(34, ivOf(2), 101), DM_V2_IV_NEW);
});

test('classifyDmV2Iv: no rowId -> not accounted', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const iv = ivOf(3);
    assert.equal(classifyDmV2Iv(34, iv, null), DM_V2_IV_NEW);
    // still not accounted, so a second call with a real row is "new"
    assert.equal(classifyDmV2Iv(34, iv, 100), DM_V2_IV_NEW);
});

test('classifyDmV2Iv: a value that is not a 12-byte base64 iv is not accounted', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    // too long: 24 bytes
    assert.equal(classifyDmV2Iv(34, Buffer.alloc(24, 1).toString('base64'), 100), DM_V2_IV_NEW);
    // not base64 at all
    assert.equal(classifyDmV2Iv(34, 'not base64 !!!', 101), DM_V2_IV_NEW);
    // empty / missing
    assert.equal(classifyDmV2Iv(34, '', 102), DM_V2_IV_NEW);
    assert.equal(classifyDmV2Iv(34, undefined, 103), DM_V2_IV_NEW);
});

test('classifyDmV2Iv: FIFO eviction at the cap', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const cap = DM_V2_REPLAY_PER_CONV_MAX;
    const ivFor = (i) => {
        const b = Buffer.alloc(12, 0);
        b.writeUInt32BE(i, 8);
        return b.toString('base64');
    };
    for (let i = 0; i < cap; i++) {
        classifyDmV2Iv(34, ivFor(i), i + 1);
    }
    // one more, NEW iv, triggers eviction of the oldest
    assert.equal(classifyDmV2Iv(34, ivFor(cap + 1), cap + 2), DM_V2_IV_NEW);
    // first should now be evicted
    assert.equal(classifyDmV2Iv(34, ivFor(0), 999999), DM_V2_IV_NEW);
});

test('classifyDmV2Iv: cross-account isolation', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const iv = ivOf(4);
    classifyDmV2Iv(34, iv, 100);
    setCurrentUser({ id: 10, groups_enabled: true });
    // account 10 must not see account 9's record
    assert.equal(classifyDmV2Iv(34, iv, 200), DM_V2_IV_NEW);
});

test('classifyDmV2Iv: cross-origin isolation', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const iv = ivOf(5);
    classifyDmV2Iv(34, iv, 100);
    globalThis.window.location.origin = 'http://127.0.0.1:5001';
    assert.equal(classifyDmV2Iv(34, iv, 200), DM_V2_IV_NEW);
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
});

// ---------------------------------------------------------------- 2A.1 replay key fix
test('2A.1 (was 2A.0, flipped): a row COPIED to a new id is dropped (v3: msgId is inside the ciphertext, so there is nothing to swap)', async () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const iv = ivOf(6);
    const m1 = '0123456789abcdef';
    const m2 = 'fedcba9876543210';

    // Row R1 arrives and is accounted as new.
    assert.equal(classifyDmV2Iv(34, iv, 100), DM_V2_IV_NEW);
    // The server copies R1's ciphertext to R2 and changes the clear msgId.
    // The iv is unchanged (it cannot be changed without breaking the AEAD),
    // and the iv is what the store keys on: dropped.
    assert.equal(
        classifyDmV2Iv(34, iv, 101),
        DM_V2_IV_REPLAY,
        'the copied row must be dropped now that the replay key is the AAD-bound iv'
    );

    // At the primitive layer the copy WOULD decrypt if it ever reached the
    // crypto layer (same envelope, same key). That is exactly why the
    // store has to catch the copy first, and why keying on the iv fixes
    // the bypass. (In v3 the msgId is inside the ciphertext, so the old
    // header-msgId swap cannot even be expressed.)
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const fp = crypto.getRandomValues(new Uint8Array(32));
    const { envelope } = await encryptDmV3({
        plaintext: 'hello',
        fromUserId: 12,
        toUserId: 34,
        senderKeyFp: fp,
        key,
        iv: Buffer.alloc(12, 6),
        msgIdBytes: Buffer.alloc(16, 9),
        revision: 0
    });
    const copied = JSON.parse(JSON.stringify(envelope));
    assert.equal(
        (await decryptDmV3({ envelope: copied, senderKeyFp: fp, key, replyToId: 0 })).plaintext,
        'hello',
        'the copied envelope itself is perfectly valid - only the store drops it'
    );
});

test('2A.1: the same row opened twice is not a replay; a lazy copy (same iv, new row) is', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const iv = ivOf(7);
    assert.equal(classifyDmV2Iv(34, iv, 100), DM_V2_IV_NEW);
    assert.equal(classifyDmV2Iv(34, iv, 100), DM_V2_IV_SAME_ROW);
    assert.equal(classifyDmV2Iv(34, iv, 101), DM_V2_IV_REPLAY);
});

test('2A.1: an edit (new iv, same row) is not a replay', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    assert.equal(classifyDmV2Iv(34, ivOf(8), 100), DM_V2_IV_NEW);
    // the edited envelope carries a fresh iv; same row, new nonce -> new
    assert.equal(classifyDmV2Iv(34, ivOf(9), 100), DM_V2_IV_NEW);
});

test('2A.1: the iv IS bound - a server that swaps it fails the AEAD, so it is the right replay key', async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const fp = crypto.getRandomValues(new Uint8Array(32));
    const { envelope } = await encryptDmV3({
        plaintext: 'hello',
        fromUserId: 12,
        toUserId: 34,
        senderKeyFp: fp,
        key,
        iv: crypto.getRandomValues(new Uint8Array(12)),
        msgIdBytes: Buffer.alloc(16, 9),
        revision: 0
    });

    // Positive control: the untouched envelope opens.
    assert.equal((await decryptDmV3({ envelope, senderKeyFp: fp, key, replyToId: 0 })).plaintext, 'hello');

    // Swap the iv for another 12-byte one: the AAD and the GCM nonce change,
    // so this is an authentication failure, not a replay verdict.
    const swapped = JSON.parse(JSON.stringify(envelope));
    swapped.encryption.iv = Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('base64');
    await assert.rejects(
        () => decryptDmV3({ envelope: swapped, senderKeyFp: fp, key, replyToId: 0 }),
        (e) => !/replay/i.test(String(e && e.message)),
        'a swapped iv must fail as an AEAD error, not be excused as a replay'
    );
});

test('2A.1: the store key is versioned; the old msgId-keyed store is never read', () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const scope = 'http://127.0.0.1:5000|9|34';

    // Pre-seed the OLD key with a msgId entry pointing at row 100.
    ls.set('wire.dm.v2.replay', JSON.stringify({ [scope]: { '0123456789abcdef': 100 } }));

    // '0123456789abcdef' happens to also be valid base64 (12 bytes), so if the
    // code read the old store it would say REPLAY here.
    assert.equal(
        classifyDmV2Iv(34, '0123456789abcdef', 101),
        DM_V2_IV_NEW,
        'the old msgId-keyed store must not be consulted'
    );

    assert.equal(ls.has('wire.dm.v2.replay.v2'), true, 'the new store is written under the versioned key');
});

test('2A.1 seam (no mocks): openDmV2Envelope drops a copied v3 row before any key derivation', async () => {
    ls.clear();
    setCurrentUser({ id: 9, groups_enabled: true });
    globalThis.window.location.origin = 'http://127.0.0.1:5000';
    const iv = Buffer.alloc(12, 11).toString('base64');
    const payload = {
        encryption: {
            version: 3,
            algorithm: 'AES-GCM',
            iv,
            ciphertext: Buffer.from('aa', 'hex').toString('base64'),
            senderFp: Buffer.alloc(32).toString('base64'),
            keyMaterial: { scheme: 'ecdh-v2' }
        },
        senderId: 12,
        recipientId: 34
    };

    // Positive control: the first sighting passes the replay check and reaches
    // the key stage, which fails only because node has no unlocked identity.
    await assert.rejects(
        () => openDmV2Envelope({ payload, peerId: 34, ownUserId: 9, rowId: 100 }),
        (e) => /Identity is not unlocked/.test(String(e && e.message)),
        'a fresh iv must reach key selection'
    );

    // The server copies the row to a new id and swaps the msgId; the iv is
    // unchanged. Same iv on a different row: dropped, and dropped BEFORE the
    // key stage (the error is the replay error, not the identity error).
    await assert.rejects(
        () => openDmV2Envelope({ payload, peerId: 34, ownUserId: 9, rowId: 101 }),
        (e) => e && e.code === 'DM_V2_REPLAY',
        'the copied row must be dropped as a replay'
    );

    // The same row again is NOT a replay (a reload or a scroll back): it must
    // get past the replay check to the identity stage again.
    await assert.rejects(
        () => openDmV2Envelope({ payload, peerId: 34, ownUserId: 9, rowId: 100 }),
        (e) => /Identity is not unlocked/.test(String(e && e.message)),
        're-reading the same row must not be treated as a replay'
    );

    // The actual BYPASS (v3 vehicle): the server copies the row to a new id
    // AND tampers the ciphertext. The iv is unchanged, so the iv-keyed
    // store drops it as a replay before any decryption is attempted. (On
    // v2 the server could additionally swap the clear header msgId; a v3
    // msgId lives inside the ciphertext and cannot be swapped at all.)
    const tamperedCopy = JSON.parse(JSON.stringify(payload));
    const ct = tamperedCopy.encryption.ciphertext;
    tamperedCopy.encryption.ciphertext = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
    await assert.rejects(
        () => openDmV2Envelope({ payload: tamperedCopy, peerId: 34, ownUserId: 9, rowId: 102 }),
        (e) => e && e.code === 'DM_V2_REPLAY',
        'a copied row (even tampered) must still be dropped as a replay'
    );
});

// ---------------------------------------------------------------- 2000-char boundary
test('assertDmV2ContentFits: 2000 passes, 2001 throws', () => {
    assert.equal(assertDmV2ContentFits(2000), 2000);
    assert.throws(() => assertDmV2ContentFits(2001), (e) => e instanceof DmV2TooLargeError);
});

test('assertDmV2ContentFits: negative / non-integer throws', () => {
    assert.throws(() => assertDmV2ContentFits(-1));
    assert.throws(() => assertDmV2ContentFits(1.5));
});

test('DM_V2_MAX_CONTENT_CHARS is 2000', () => {
    assert.equal(DM_V2_MAX_CONTENT_CHARS, 2000);
});

// ---------------------------------------------------------------- misc
test('envelopeVersion', () => {
    assert.equal(envelopeVersion({ encryption: { version: 3 } }), 3);
    assert.equal(envelopeVersion({ encryption: { version: 2 } }), 2);
    assert.equal(envelopeVersion({ encryption: { version: 1 } }), 1);
    assert.equal(envelopeVersion({}), null);
});
