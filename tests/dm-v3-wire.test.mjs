// tests/dm-v3-wire.test.mjs
//
// Roadmap 12.1: the v3 RECEIVER rules (docs/DM_ENVELOPE_V3.md) exercised
// through the REAL public/js/crypto wire stack. No browser and no server:
// only the app singletons (auth, identity, api, server endpoint) are
// replaced, exactly as in tests/dm-key-gate.test.mjs, and the peer-key gate,
// peer trust, session keys, dm-v2.js, dm-v2-wire.js, message-crypto.js and
// attachment-e2ee.js are the real modules.
//
// Every refusal has a positive control beside it so it cannot pass because
// the fixture was broken.

import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

/* ---------------------------------------------------------------- IndexedDB stand-in */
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
    const fakeDb = () => ({
        objectStoreNames: { contains: (n) => n === 'peer-pins' },
        transaction(storeName, mode) {
            const data = store(storeName);
            const tx = {
                oncomplete: null,
                onerror: null,
                objectStore() {
                    return {
                        put(value, key) { if (mode === 'readwrite') data.set(key, value); return request(undefined); },
                        get(key) { return request(data.get(key)); },
                        delete(key) { if (mode === 'readwrite') data.delete(key); return request(undefined); },
                    };
                },
            };
            queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); })));
            return tx;
        },
    });
    globalThis.indexedDB = {
        open() {
            const req = { onsuccess: null, onerror: null, onupgradeneeded: null, result: null };
            queueMicrotask(() => {
                req.result = fakeDb();
                if (req.onupgradeneeded) req.onupgradeneeded({ target: req });
                if (req.onsuccess) req.onsuccess({ target: req });
            });
            return req;
        },
    };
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
globalThis.window = { location: { origin: 'https://wire.test' }, Capacitor: undefined };
globalThis.atob = (s) => Buffer.from(s, 'base64').toString('binary');
globalThis.btoa = (s) => Buffer.from(s, 'binary').toString('base64');

/* ---------------------------------------------------------------- real identities */
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

async function person() {
    const pair = await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    return { priv: pair.privateKey, pub: pair.publicKey, raw, b64: b64(raw) };
}

const ALICE = 1;
const ORIGIN = 'https://wire.test';
const CTX = { origin: ORIGIN, ownUserId: ALICE };
const REVISION_KEY = 'wire.dm.v3.revisions.v1';
const REPLAY_KEY = 'wire.dm.v2.replay.v2';

const alice = await person();
const mallory = await person(); // the server's own key

/* ---------------------------------------------------------------- the hostile server (reused from dm-key-gate) */
const server = {
    keys: new Map(),
    scripted: new Map(),
    historyCurrent: new Map(),
    retired: new Map(),
    calls: [],
};

function answerIdentityKey(id) {
    const queue = server.scripted.get(id);
    const answer = queue?.length ? queue.shift() : server.keys.get(id);
    if (!answer) throw new Error('Identity key not found');
    return { publicKey: answer };
}

let currentUser = { id: ALICE };
let currentIdentity = { privateKey: alice.priv, publicKey: alice.b64 };
let serverEndpoint = ORIGIN;

mock.module(js('core/auth.js'), {
    namedExports: {
        getCurrentUser: () => currentUser,
        getToken: () => 'test-token',
        logout: () => {},
    },
});

mock.module(js('core/server.js'), {
    namedExports: {
        getServerEndpoint: () => serverEndpoint,
        resolveServerUrl: (url) => url,
    },
});

mock.module(js('crypto/identity-service.js'), {
    namedExports: {
        getCurrentIdentity: () => currentIdentity,
    },
});

mock.module(js('core/api.js'), {
    namedExports: {
        api: async (url) => {
            const path = String(url);

            const history = path.match(/^\/api\/me\/identity-key-history\/(\d+)$/);
            if (history) {
                const id = Number(history[1]);
                server.calls.push(`history:${id}`);
                return {
                    current: { publicKey: server.historyCurrent.get(id) ?? server.keys.get(id) },
                    history: (server.retired.get(id) || []).map((publicKey) => ({ publicKey })),
                };
            }

            const key = path.match(/^\/api\/me\/identity-key\/(\d+)$/);
            if (key) {
                const id = Number(key[1]);
                server.calls.push(`key:${id}`);
                return answerIdentityKey(id);
            }

            throw new Error(`unexpected api call: ${path}`);
        },
    },
});

const trust = await import(js('crypto/keys/peer-trust.js'));
const gate = await import(js('crypto/keys/peer-key-gate.js'));
const session = await import(js('crypto/keys/session.js'));
const v2 = await import(js('crypto/messages/dm-v2.js'));
const wire = await import(js('crypto/messages/dm-v2-wire.js'));
const messageCrypto = await import(js('crypto/messages/message-crypto.js'));
const e2ee = await import(js('media/attachment-e2ee.js'));
const { STREAM_CHUNK_SIZE } = await import(js('crypto/messages/attachment-stream.js'));

const {
    DM_V3_REVISION_PER_CONV_MAX,
    DM_V3_REVISION_MAX_CONVERSATIONS,
    DM_V2_IV_NEW,
    DM_V2_IV_SAME_ROW,
    DM_V2_IV_REPLAY,
    checkDmV3Revision,
    recordDmV3Revision,
    openDmV2Envelope,
    openDmV2AttachmentEnvelope,
} = wire;

/* ---------------------------------------------------------------- helpers */
let nextPeerId = 100;
let nextRowId = 5000;
let nextMsgSeq = 1;

async function pinnedPeer() {
    const id = nextPeerId++;
    const keys = await person();
    server.keys.set(id, keys.b64);
    await gate.resolveDmPeerKey(id);
    return { id, keys };
}

const fpBytes = (keys) => v2.senderKeyFingerprint(keys.raw);
const fpB64 = async (keys) => b64(await fpBytes(keys));

function seqMsgId() {
    const b = Buffer.alloc(16, 0);
    b.writeUInt32BE(nextMsgSeq++, 12);
    return new Uint8Array(b);
}

function ivBytes(seed) {
    const b = Buffer.alloc(12, 0);
    b.writeUInt32BE(seed, 8);
    return new Uint8Array(b);
}

/** A v3 envelope from `sender` to `toId` (defaults: text, revision 0, fresh iv/msgId). */
async function v3Envelope(sender, fromId, toId, plaintext, opts = {}) {
    const recipientPub = toId === ALICE ? alice.pub : opts.recipientPub;
    const key = await v2.deriveDmV2Key(fromId, toId, sender.priv, recipientPub);
    const args = {
        plaintext,
        fromUserId: fromId,
        toUserId: toId,
        senderKeyFp: await fpBytes(sender),
        key,
        replyToId: opts.replyToId ?? 0,
        revision: opts.revision ?? 0,
        msgIdBytes: opts.msgIdBytes ?? seqMsgId(),
        iv: opts.iv ?? ivBytes(nextRowId),
    };
    if (opts.attachment) return (await v2.encryptDmAttachmentV3(args)).envelope;
    return (await v2.encryptDmV3(args)).envelope;
}

/** A v3 row from `sender` (peer id `fromId`) to ALICE. */
async function v3RowFrom(sender, fromId, plaintext, opts = {}) {
    return v3Envelope(sender, fromId, ALICE, plaintext, opts);
}

async function open(payload, peerId, opts = {}) {
    const rowId = opts.rowId ?? nextRowId++;
    const out = await openDmV2Envelope({
        payload,
        peerId,
        ownUserId: ALICE,
        rowId,
        replyToId: opts.replyToId ?? 0,
    });
    return { ...out, rowId };
}

async function openMeta(payload, peerId, opts = {}) {
    return openDmV2AttachmentEnvelope({
        payload,
        peerId,
        ownUserId: ALICE,
        rowId: opts.rowId ?? nextRowId++,
        replyToId: opts.replyToId ?? 0,
        expectedMsgIdBytes: opts.expectedMsgIdBytes ?? null,
    });
}

function revStore() {
    const raw = ls.get(REVISION_KEY);
    return raw ? JSON.parse(raw) : {};
}
function scopeOf(peerId, endpoint = ORIGIN, own = ALICE) {
    return `${endpoint}|${own}|${peerId}`;
}
function entryKey(kind, fpB64Value, msgIdBytes) {
    return `${kind}|${fpB64Value}|${Buffer.from(msgIdBytes).toString('hex')}`;
}

const isStale = (e) => e?.code === 'DM_V3_STALE_REVISION';
const isReplay = (e) => e?.code === 'DM_V2_REPLAY';
const isUnsupported = (e) => e?.code === 'DM_V3_UNSUPPORTED';

beforeEach(() => {
    currentUser = { id: ALICE };
    currentIdentity = { privateKey: alice.priv, publicKey: alice.b64 };
    serverEndpoint = ORIGIN;
    server.calls.length = 0;
    session.clearSessionKeys();
    ls.clear();
});

/* ================================================================
 * 1. Revision store (pure store rules; key, bounds, tolerance)
 * ================================================================ */

test('revision store: key shape is wire.dm.v3.revisions.v1 -> endpoint|own|peer -> kind|senderFp|msgId', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const fp64 = await fpB64(peer.keys);

    recordDmV3Revision(peer.id, 'text', fp64, msgId, 0);

    const store = revStore();
    assert.deepEqual(Object.keys(store), [scopeOf(peer.id)]);
    assert.equal(store[scopeOf(peer.id)][entryKey('text', fp64, msgId)], 0);
});

test('revision store: lower revision is stale, equal revision is stale unless same-row re-open, higher is accepted', () => {
    const msgId = seqMsgId();
    const fp64 = 'FPBASE64';
    recordDmV3Revision(77, 'text', fp64, msgId, 2);

    // Positive control: same revision on the SAME row re-read is allowed
    // (a page reload / scroll back re-opens the same row).
    assert.doesNotThrow(() => checkDmV3Revision(77, 'text', fp64, msgId, 2, true));
    // Equal revision under a fresh iv/row (a fork) is stale.
    assert.throws(() => checkDmV3Revision(77, 'text', fp64, msgId, 2, false), isStale);
    // Lower revision is stale, whether or not it claims to be the same row.
    assert.throws(() => checkDmV3Revision(77, 'text', fp64, msgId, 1, true), isStale);
    assert.throws(() => checkDmV3Revision(77, 'text', fp64, msgId, 0, false), isStale);
    // Higher revision is accepted.
    assert.doesNotThrow(() => checkDmV3Revision(77, 'text', fp64, msgId, 3, false));
    // Unknown msgId has no mark.
    assert.doesNotThrow(() => checkDmV3Revision(77, 'text', fp64, seqMsgId(), 0, false));
});

test('revision store: kind and senderFp are separate marks for the same msgId', () => {
    const msgId = seqMsgId();
    const fp64 = 'FPBASE64';
    recordDmV3Revision(78, 'text', fp64, msgId, 5);

    // The caption and its metadata share one msgId but are different envelopes.
    assert.doesNotThrow(() => checkDmV3Revision(78, 'meta', fp64, msgId, 0, false));
    recordDmV3Revision(78, 'meta', fp64, msgId, 0);
    assert.throws(() => checkDmV3Revision(78, 'text', fp64, msgId, 4, false), isStale);
    // Another sender fingerprint is another message.
    assert.doesNotThrow(() => checkDmV3Revision(78, 'text', 'OTHERFP', msgId, 0, false));
});

test('revision store: FIFO eviction at 2000 entries per conversation', () => {
    const peerId = 79;
    const fp64 = 'FPBASE64';
    const cap = DM_V3_REVISION_PER_CONV_MAX;
    const msgIdFor = (i) => {
        const b = Buffer.alloc(16, 0);
        b.writeUInt32BE(i, 8);
        return new Uint8Array(b);
    };
    for (let i = 0; i <= cap; i++) recordDmV3Revision(peerId, 'text', fp64, msgIdFor(i), 1);
    assert.equal(Object.keys(revStore()[scopeOf(peerId)]).length, cap);

    // The oldest (0) is evicted: no mark, so even revision 0 is accepted.
    assert.doesNotThrow(() => checkDmV3Revision(peerId, 'text', fp64, msgIdFor(0), 0, false));
    // Entry 1 is still tracked at 1; the newest is too.
    assert.throws(() => checkDmV3Revision(peerId, 'text', fp64, msgIdFor(1), 0, false), isStale);
    assert.throws(() => checkDmV3Revision(peerId, 'text', fp64, msgIdFor(cap), 0, false), isStale);
});

test('revision store: above 50 conversations the oldest scope is dropped wholesale', () => {
    const fp64 = 'FPBASE64';
    const msgId = seqMsgId();
    const cap = DM_V3_REVISION_MAX_CONVERSATIONS;
    for (let i = 0; i <= cap; i++) recordDmV3Revision(200 + i, 'text', fp64, msgId, 9);

    assert.equal(Object.keys(revStore()).length, cap);
    // First conversation evicted completely: revision 0 accepted.
    assert.doesNotThrow(() => checkDmV3Revision(200, 'text', fp64, msgId, 0, false));
    // Second conversation still tracked.
    assert.throws(() => checkDmV3Revision(201, 'text', fp64, msgId, 0, false), isStale);
    // Last conversation still tracked.
    assert.throws(() => checkDmV3Revision(200 + cap, 'text', fp64, msgId, 0, false), isStale);
});

test('revision store: corrupt or non-object storage reads as empty and never throws', () => {
    const msgId = seqMsgId();
    const fp64 = 'FPBASE64';
    for (const junk of ['{not json', '[]', '"str"', 'null', '123']) {
        ls.set(REVISION_KEY, junk);
        assert.doesNotThrow(() => checkDmV3Revision(90, 'text', fp64, msgId, 0, false), junk);
        assert.doesNotThrow(() => recordDmV3Revision(90, 'text', fp64, msgId, 1), junk);
        assert.equal(revStore()[scopeOf(90)][entryKey('text', fp64, msgId)], 1);
    }
});

test('revision store: a throwing localStorage cannot break receive (no mark, no throw)', () => {
    const real = globalThis.localStorage;
    globalThis.localStorage = {
        getItem: () => { throw new Error('no storage'); },
        setItem: () => { throw new Error('no storage'); },
        removeItem: () => {},
        clear: () => {},
    };
    try {
        assert.doesNotThrow(() => checkDmV3Revision(91, 'text', 'FP', seqMsgId(), 0, false));
        assert.doesNotThrow(() => recordDmV3Revision(91, 'text', 'FP', seqMsgId(), 3));
    } finally {
        globalThis.localStorage = real;
    }
});

test('revision store: isolation across accounts and endpoints', () => {
    const msgId = seqMsgId();
    const fp64 = 'FPBASE64';
    recordDmV3Revision(92, 'text', fp64, msgId, 4);

    // Another account on the same origin does not see Alice's mark.
    currentUser = { id: 2 };
    assert.doesNotThrow(() => checkDmV3Revision(92, 'text', fp64, msgId, 0, false));
    currentUser = { id: ALICE };

    // Another endpoint does not either.
    serverEndpoint = 'https://other.test';
    assert.doesNotThrow(() => checkDmV3Revision(92, 'text', fp64, msgId, 0, false));
    serverEndpoint = ORIGIN;

    // Positive control: back on the original scope it is still stale.
    assert.throws(() => checkDmV3Revision(92, 'text', fp64, msgId, 0, false), isStale);
});

/* ================================================================
 * 2. v3 text receive: accept, re-read, edit, rollback, fork
 * ================================================================ */

test('v3 text: a real v3 row opens and reports version, msgId bytes, revision and replay verdict', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const env = await v3RowFrom(peer.keys, peer.id, 'hello v3', { msgIdBytes: msgId });

    assert.equal(wire.envelopeVersion(env), 3);
    assert.equal(wire.isDmV3Envelope(env), true);

    const rowId = nextRowId++;
    const out = await open(env, peer.id, { rowId });
    assert.equal(out.plaintext, 'hello v3');
    assert.equal(out.version, 3);
    assert.equal(out.msgId, null, 'v3 has no header msgId; the payload one is reported as bytes');
    assert.deepEqual(out.msgIdBytes, msgId);
    assert.equal(out.revision, 0);
    assert.equal(out.replay, DM_V2_IV_NEW);
});

test('v3 text: same row re-read is accepted; an edit (higher revision, new iv) is accepted; a rollback is not', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const rowId = nextRowId++;
    const iv0 = ivBytes(1);
    const rev0 = await v3RowFrom(peer.keys, peer.id, 'original', { msgIdBytes: msgId, revision: 0, iv: iv0 });
    assert.equal((await open(rev0, peer.id, { rowId })).revision, 0);

    // Reload: same row, same envelope, same iv -> same-row, equal revision accepted.
    const reread = await open(rev0, peer.id, { rowId });
    assert.equal(reread.plaintext, 'original');
    assert.equal(reread.replay, DM_V2_IV_SAME_ROW);
    assert.equal(reread.revision, 0);

    // Edit: same row, same msgId, higher revision, fresh iv.
    const iv1 = ivBytes(2);
    const rev1 = await v3RowFrom(peer.keys, peer.id, 'edited', { msgIdBytes: msgId, revision: 1, iv: iv1 });
    const edited = await open(rev1, peer.id, { rowId });
    assert.equal(edited.plaintext, 'edited');
    assert.equal(edited.revision, 1);
    assert.equal(edited.replay, DM_V2_IV_NEW);

    // E1 rollback: the original plaintext re-encrypted at revision 0 with a
    // FRESH iv (so the replay store sees a new nonce) and served on a new row.
    const rolled = await v3RowFrom(peer.keys, peer.id, 'original', { msgIdBytes: msgId, revision: 0, iv: ivBytes(3) });
    await assert.rejects(() => open(rolled, peer.id), isStale, 'an older revision must not be accepted on this device');

    // Rollback on the SAME row with a fresh iv is stale too (the same-row
    // exemption needs the SAME iv; a new iv is not a re-read). This uses its
    // own iv because the refused attempt above already consumed rolled's iv
    // in the replay store.
    const rolledSameRow = await v3RowFrom(peer.keys, peer.id, 'original', { msgIdBytes: msgId, revision: 0, iv: ivBytes(13) });
    await assert.rejects(() => open(rolledSameRow, peer.id, { rowId }), isStale);

    // A fork at the current revision (equal rev, fresh iv, new row) is stale.
    const fork = await v3RowFrom(peer.keys, peer.id, 'forked', { msgIdBytes: msgId, revision: 1, iv: ivBytes(4) });
    await assert.rejects(() => open(fork, peer.id), isStale);

    // A newer revision still advances the mark; a rollback after that is stale.
    const rev2 = await v3RowFrom(peer.keys, peer.id, 'v2', { msgIdBytes: msgId, revision: 2, iv: ivBytes(5) });
    assert.equal((await open(rev2, peer.id)).revision, 2);
    // A re-encrypted rev1 (fresh iv, so the replay store cannot be what stops it).
    const rolled1 = await v3RowFrom(peer.keys, peer.id, 'edited', { msgIdBytes: msgId, revision: 1, iv: ivBytes(7) });
    await assert.rejects(() => open(rolled1, peer.id), isStale);

    // Independent message (new msgId) starts at 0 regardless.
    const other = await v3RowFrom(peer.keys, peer.id, 'other', { msgIdBytes: seqMsgId(), revision: 0, iv: ivBytes(6) });
    assert.equal((await open(other, peer.id)).plaintext, 'other');
});

test('v3 text: caption and meta revisions are tracked independently for one msgId', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const rowId = nextRowId++;
    const caption = await v3RowFrom(peer.keys, peer.id, 'caption', { msgIdBytes: msgId, revision: 2, iv: ivBytes(20) });
    assert.equal((await open(caption, peer.id, { rowId })).revision, 2);

    // Meta starts at 0 for the same msgId: the text mark must not block it.
    const metaPlain = JSON.stringify({ v: 1, cs: STREAM_CHUNK_SIZE, k: b64(new Uint8Array(32)), iv: b64(new Uint8Array(12)), name: 'a.bin', mime: 'application/octet-stream', size: 1 });
    const meta = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain, { msgIdBytes: msgId, revision: 0, iv: ivBytes(21), attachment: true });
    const opened = await openMeta(meta, peer.id, { rowId });
    assert.equal(opened.plaintext, metaPlain);
    assert.equal(opened.revision, 0);
    assert.equal(opened.version, 3);
    // ...and the meta mark does not lower the text mark: a freshly encrypted
    // text at revision 1 is still below the recorded text revision 2.
    const rolledText = await v3RowFrom(peer.keys, peer.id, 'caption', { msgIdBytes: msgId, revision: 1, iv: ivBytes(22) });
    await assert.rejects(() => open(rolledText, peer.id), isStale);
});

test('v3 replay store: copied row is rejected with DM_V2_REPLAY and the copy is not recorded', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const env = await v3RowFrom(peer.keys, peer.id, 'once', { msgIdBytes: msgId, revision: 1, iv: ivBytes(31) });
    const rowId = nextRowId++;
    assert.equal((await open(env, peer.id, { rowId })).plaintext, 'once');

    await assert.rejects(() => open(env, peer.id, { rowId: nextRowId++ }), isReplay);

    // A newer revision on the copied iv is still a replay: replay check runs first.
    const copyAtHigher = JSON.parse(JSON.stringify(env));
    copyAtHigher.encryption.ciphertext = env.encryption.ciphertext;
    await assert.rejects(() => open(copyAtHigher, peer.id, { rowId: nextRowId++ }), isReplay);

    // Same row re-open still works.
    assert.equal((await open(env, peer.id, { rowId })).replay, DM_V2_IV_SAME_ROW);
});

/* ================================================================
 * 3. Refusals: shape, scheme, sender key, AAD-bound fields
 * ================================================================ */

test('v3 receive: unknown scheme and header msgId are refused before any key work or pinning', async () => {
    // A peer never met: any key lookup would hit the server and pin the key.
    const peerId = nextPeerId++;
    const keys = await person();
    server.keys.set(peerId, keys.b64);

    const env = await v3Envelope(keys, peerId, ALICE, 'x', { msgIdBytes: seqMsgId(), iv: ivBytes(40) });

    const unknownScheme = JSON.parse(JSON.stringify(env));
    unknownScheme.encryption.keyMaterial = { scheme: 'fs1' };
    await assert.rejects(() => open(unknownScheme, peerId), isUnsupported);
    assert.deepEqual(server.calls, [], 'unknown scheme must be rejected before sender-key lookup');
    assert.equal(await trust.getPeerPin(peerId, CTX), null, 'and before the peer is pinned');
    assert.equal(ls.has(REPLAY_KEY), false, 'and before the iv is accounted');

    const withHeaderMsgId = JSON.parse(JSON.stringify(env));
    withHeaderMsgId.encryption.msgId = '0123456789abcdef';
    await assert.rejects(() => open(withHeaderMsgId, peerId), (e) => e instanceof Error);
    assert.deepEqual(server.calls, [], 'header msgId is a shape error, refused before key work');
    assert.equal(await trust.getPeerPin(peerId, CTX), null);
    assert.equal(ls.has(REPLAY_KEY), false);

    // Positive control: the untampered envelope goes through the gate and pins.
    const ok = await open(env, peerId);
    assert.equal(ok.plaintext, 'x');
    assert.ok(server.calls.length > 0);
});

test('v3 receive: a substituted peer key does not open a forged v3 row', async () => {
    const peer = await pinnedPeer();

    // Positive control.
    const genuine = await v3RowFrom(peer.keys, peer.id, 'genuine');
    assert.equal((await open(genuine, peer.id)).plaintext, 'genuine');

    // The server forges a row under its own key and names that key as the peer's.
    const forged = await v3RowFrom(mallory, peer.id, 'wire me the money');
    server.keys.set(peer.id, mallory.b64);
    server.historyCurrent.set(peer.id, mallory.b64);
    await assert.rejects(() => open(forged, peer.id), (e) => e?.code === 'DM_V2_NO_SENDER_KEY');
});

test('v3 receive: a row forged as our OWN does not open under a key the server supplies', async () => {
    const peer = await pinnedPeer();

    // Positive control: a v3 row Alice really sent opens when read as her own row.
    const mine = await v3Envelope(alice, ALICE, peer.id, 'I really sent this', { recipientPub: peer.keys.pub });
    assert.equal((await open(mine, peer.id)).plaintext, 'I really sent this');

    // The server seals a row "from Alice" with its own key (Alice's public key,
    // Mallory's private key), then names that key as the peer's.
    const forgedKey = await v2.deriveDmV2Key(ALICE, peer.id, mallory.priv, alice.pub);
    const { envelope: forged } = await v2.encryptDmV3({
        plaintext: 'I never sent this',
        fromUserId: ALICE,
        toUserId: peer.id,
        senderKeyFp: await fpBytes(alice),
        key: forgedKey,
    });
    server.keys.set(peer.id, mallory.b64);
    server.historyCurrent.set(peer.id, mallory.b64);
    await assert.rejects(() => open(forged, peer.id));
});

test('v3 receive: the stored replyToId is AAD-bound', async () => {
    const peer = await pinnedPeer();
    const env = await v3RowFrom(peer.keys, peer.id, 'a reply', { replyToId: 7 });

    // Positive control: the right stored reply_to_id opens.
    assert.equal((await open(env, peer.id, { replyToId: 7 })).plaintext, 'a reply');
    // A server that re-points reply_to_id breaks the AAD.
    await assert.rejects(() => open(env, peer.id, { replyToId: 0 }));
    await assert.rejects(() => open(env, peer.id, { replyToId: 8 }));
});

test('v3 receive: relabelled sender/recipient ids do not open', async () => {
    const peer = await pinnedPeer();
    const peer2 = await pinnedPeer();
    const env = await v3RowFrom(peer.keys, peer.id, 'for peer');

    // Server relabels the envelope as if peer2 sent it: direction and fp differ.
    const relabelled = JSON.parse(JSON.stringify(env));
    relabelled.senderId = peer2.id;
    await assert.rejects(() => open(relabelled, peer2.id));

    // And changing only recipientId breaks the AAD.
    const wrongRecipient = JSON.parse(JSON.stringify(env));
    wrongRecipient.recipientId = peer2.id;
    await assert.rejects(() => open(wrongRecipient, peer.id));
});

test('v3 receive: altering the AAD-bound keyMaterial / senderFp / iv fails the open', async () => {
    const peer = await pinnedPeer();
    const env = await v3RowFrom(peer.keys, peer.id, 'bound');

    const clone = () => JSON.parse(JSON.stringify(env));
    const at = (mutate) => { const e = clone(); mutate(e); return e; };

    await assert.rejects(() => open(at((e) => { e.encryption.keyMaterial = { scheme: 'ecdh-v2', ephemeralPublicKey: b64(new Uint8Array(32)) }; }), peer.id));
    await assert.rejects(() => open(at((e) => { e.encryption.iv = b64(ivBytes(99)); }), peer.id));
    await assert.rejects(() => open(at((e) => { e.encryption.ciphertext = b64(new Uint8Array(40)); }), peer.id));
    // senderFp must still name a key in the pin; flipping it breaks selection.
    await assert.rejects(() => open(at((e) => { e.encryption.senderFp = b64(new Uint8Array(32).fill(7)); }), peer.id));
});

/* ================================================================
 * 4. message-crypto receive gate and onEnvelopeInfo
 * ================================================================ */

test('message-crypto: decryptDmTextV2 opens v3 and reports {version:3, msgIdHex, revision} through onEnvelopeInfo', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const env = await v3RowFrom(peer.keys, peer.id, 'via message-crypto', { msgIdBytes: msgId, revision: 1, iv: ivBytes(50) });
    const rowId = nextRowId++;
    const seen = [];

    const plaintext = await messageCrypto.decryptDmTextV2(env, peer.id, {
        rowId,
        onEnvelopeInfo: (info) => seen.push(info),
    });
    assert.equal(plaintext, 'via message-crypto');
    assert.deepEqual(seen, [{ version: 3, msgIdHex: Buffer.from(msgId).toString('hex'), revision: 1 }]);
});

test('message-crypto: decryptDmTextV2 refuses v2 before any key work (12.3)', async () => {
    const peer = await pinnedPeer();
    const key = await v2.deriveDmV2Key(peer.id, ALICE, peer.keys.priv, alice.pub);
    const { envelope } = await v2.encryptDmV2({
        plaintext: 'plain v2',
        fromUserId: peer.id,
        toUserId: ALICE,
        senderKeyFp: await fpBytes(peer.keys),
        key,
    });
    const seen = [];
    await assert.rejects(
        () => messageCrypto.decryptDmTextV2(envelope, peer.id, {
            rowId: nextRowId++,
            onEnvelopeInfo: (info) => seen.push(info),
        }),
        (e) => e instanceof messageCrypto.UnsupportedDmEnvelopeError && e.code === 'DM_ENVELOPE_UNSUPPORTED',
    );
    assert.deepEqual(seen, [], 'onEnvelopeInfo must not fire for a refused v2 row');
    // A refused v2 row never touches the v3 revision store.
    const store = revStore();
    assert.equal(store[scopeOf(peer.id)], undefined, 'refused v2 must not write the v3 revision store');
});

test('message-crypto: v1 is still refused before any key work, and onEnvelopeInfo does not fire on a stale v3 row', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const rowId = nextRowId++;
    const rev1 = await v3RowFrom(peer.keys, peer.id, 'newer', { msgIdBytes: msgId, revision: 1, iv: ivBytes(60) });
    await messageCrypto.decryptDmTextV2(rev1, peer.id, { rowId });

    const seen = [];
    const rolled = await v3RowFrom(peer.keys, peer.id, 'older', { msgIdBytes: msgId, revision: 0, iv: ivBytes(61) });
    await assert.rejects(
        () => messageCrypto.decryptDmTextV2(rolled, peer.id, { rowId: nextRowId++, onEnvelopeInfo: (i) => seen.push(i) }),
        isStale,
    );
    assert.deepEqual(seen, [], 'onEnvelopeInfo must not fire when the open fails');

    const v1 = { encryption: { version: 1, algorithm: 'AES-GCM', iv: b64(ivBytes(62)), ciphertext: b64(new Uint8Array(20)) }, senderId: peer.id, recipientId: ALICE };
    await assert.rejects(
        () => messageCrypto.decryptDmTextV2(v1, peer.id, { rowId: nextRowId++ }),
        (e) => e instanceof messageCrypto.UnsupportedDmEnvelopeError && e.code === 'DM_ENVELOPE_UNSUPPORTED',
    );
});

/* ================================================================
 * 5. Attachment caption/meta binding (E2) and revisions
 * ================================================================ */

function metaPlain(name = 'photo.png', mime = 'image/png') {
    return JSON.stringify({
        v: 1,
        cs: STREAM_CHUNK_SIZE,
        k: b64(new Uint8Array(32).fill(9)),
        iv: b64(new Uint8Array(12).fill(8)),
        name,
        mime,
        size: 123,
        voice: false,
    });
}

test('v3 attachment: caption and meta with the same msgId render; a swapped meta is refused as a binding mismatch', async () => {
    const peer = await pinnedPeer();
    const msgIdA = seqMsgId();
    const msgIdB = seqMsgId();
    const rowId = nextRowId++;

    // Real production order: open the caption first, capture its v3 msgId,
    // then open the metadata expecting that msgId.
    const caption = await v3RowFrom(peer.keys, peer.id, 'caption A', { msgIdBytes: msgIdA, revision: 0, iv: ivBytes(70) });
    let info = null;
    assert.equal(await messageCrypto.decryptDmTextV2(caption, peer.id, { rowId, onEnvelopeInfo: (i) => { info = i; } }), 'caption A');
    assert.equal(info.version, 3);

    const metaA = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain('photo.png'), { msgIdBytes: msgIdA, revision: 0, iv: ivBytes(71), attachment: true });
    const row = { id: rowId, reply_to_id: 0, attachment_meta: JSON.stringify(metaA), attachment_size: 123 };
    const applied = await e2ee.applyAttachmentMeta(row, peer.id, 'dm', info.msgIdHex);
    assert.equal(applied.attachment_name, 'photo.png');
    assert.equal(applied.attachment_e2ee, true);
    assert.equal(applied.attachment_unreadable, undefined);

    // E2: server swaps in the meta of another message (same sender, same key).
    // The meta itself decrypts fine; the payload msgId does not match the
    // caption's, so the attachment must become unreadable, not silently render.
    const row2 = nextRowId++;
    const msgIdA2 = seqMsgId();
    const caption2 = await v3RowFrom(peer.keys, peer.id, 'caption A2', { msgIdBytes: msgIdA2, revision: 0, iv: ivBytes(72) });
    let info2 = null;
    assert.equal(await messageCrypto.decryptDmTextV2(caption2, peer.id, { rowId: row2, onEnvelopeInfo: (i) => { info2 = i; } }), 'caption A2');
    const metaB = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain('other.bin', 'application/octet-stream'), { msgIdBytes: msgIdB, revision: 0, iv: ivBytes(73), attachment: true });
    const swapped = await e2ee.applyAttachmentMeta(
        { id: row2, reply_to_id: 0, attachment_meta: JSON.stringify(metaB), attachment_size: 123 },
        peer.id, 'dm', info2.msgIdHex,
    );
    assert.equal(swapped.attachment_name, e2ee.UNREADABLE_ATTACHMENT_NAME);
    assert.equal(swapped.attachment_unreadable, true);
});

test('v3 attachment: a refused binding does not record the meta revision, so the honest row can still open', async () => {
    const peer = await pinnedPeer();
    const msgIdA = seqMsgId();
    const msgIdB = seqMsgId();
    const ivB = ivBytes(81);

    const rowId = nextRowId++;
    // Meta B is presented expecting caption A's msgId: refused.
    const metaB = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain('B.bin'), { msgIdBytes: msgIdB, revision: 0, iv: ivB, attachment: true });
    await assert.rejects(
        () => openMeta(metaB, peer.id, { rowId, expectedMsgIdBytes: msgIdA }),
        (e) => e?.code === 'DM_V3_BINDING_MISMATCH',
    );
    assert.deepEqual(revStore(), {}, 'a refused binding must not record a revision');

    // Positive control: the same row re-rendered now pairs the meta with its own
    // caption's msgId. The meta iv is a same-row re-read, and because the stale
    // revision/refusal never recorded a mark, it opens.
    const out = await openMeta(metaB, peer.id, { rowId, expectedMsgIdBytes: msgIdB });
    assert.equal(out.plaintext, metaPlain('B.bin'));
});

test('v3 attachment: a stale meta revision is refused as a placeholder, not rendered', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const rowId = nextRowId++;
    const metaV1 = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain('new.png'), { msgIdBytes: msgId, revision: 1, iv: ivBytes(90), attachment: true });
    const ok = await e2ee.applyAttachmentMeta(
        { id: rowId, reply_to_id: 0, attachment_meta: JSON.stringify(metaV1), attachment_size: 123 },
        peer.id, 'dm', Buffer.from(msgId).toString('hex'),
    );
    assert.equal(ok.attachment_name, 'new.png');

    // Rolled-back meta (revision 0, fresh iv, new row).
    const metaV0 = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain('old.png'), { msgIdBytes: msgId, revision: 0, iv: ivBytes(91), attachment: true });
    const row2 = nextRowId++;
    const rolled = await e2ee.applyAttachmentMeta(
        { id: row2, reply_to_id: 0, attachment_meta: JSON.stringify(metaV0), attachment_size: 123 },
        peer.id, 'dm', Buffer.from(msgId).toString('hex'),
    );
    assert.equal(rolled.attachment_name, e2ee.UNREADABLE_ATTACHMENT_NAME);
    assert.equal(rolled.attachment_unreadable, true);
});

test('v3 attachment: reply-quote meta is bound the same way', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();
    const meta = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain('quote.png'), { msgIdBytes: msgId, revision: 0, iv: ivBytes(95), attachment: true });
    const replyTo = { id: nextRowId++, reply_to_id: 0, attachment_meta: JSON.stringify(meta), attachment_name: 'stale', attachment_mime: 'x/y' };

    // Right msgId: real name filled in.
    const good = await e2ee.applyReplyAttachmentMeta(replyTo, peer.id, Buffer.from(msgId).toString('hex'));
    assert.equal(good.attachment_name, 'quote.png');
    assert.equal('attachment_meta' in good, false);

    // Wrong msgId: safe placeholder, never the real name.
    const otherMeta = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain('wrong.png'), { msgIdBytes: seqMsgId(), revision: 0, iv: ivBytes(96), attachment: true });
    const bad = await e2ee.applyReplyAttachmentMeta(
        { ...replyTo, id: nextRowId++, attachment_meta: JSON.stringify(otherMeta) },
        peer.id,
        Buffer.from(msgId).toString('hex'),
    );
    assert.equal(bad.attachment_name, e2ee.UNREADABLE_ATTACHMENT_NAME);
});

/* ================================================================
 * 2. 12.2 SENDER unit: text/reply/edit use v3 (real identity, real gate)
 * ================================================================ */

function seqV2MsgId() {
    const b = Buffer.alloc(8, 0);
    b.writeUInt32BE(nextMsgSeq++, 4);
    return b.toString('hex');
}

async function v2AttachmentMetaEnvelope(sender, fromId, plaintext, opts = {}) {
    const key = await v2.deriveDmV2Key(fromId, ALICE, sender.priv, alice.pub);
    return (await v2.encryptDmAttachmentV2({
        plaintext,
        fromUserId: fromId,
        toUserId: ALICE,
        senderKeyFp: await fpBytes(sender),
        key,
        replyToId: opts.replyToId ?? 0,
        iv: opts.iv ?? ivBytes(nextRowId),
        msgId: opts.msgId ?? seqV2MsgId(),
    })).envelope;
}

async function v2TextEnvelope(sender, fromId, plaintext, opts = {}) {
    const key = await v2.deriveDmV2Key(fromId, ALICE, sender.priv, alice.pub);
    return (await v2.encryptDmV2({
        plaintext,
        fromUserId: fromId,
        toUserId: ALICE,
        senderKeyFp: await fpBytes(sender),
        key,
        replyToId: opts.replyToId ?? 0,
        iv: opts.iv ?? ivBytes(nextRowId),
        msgId: opts.msgId ?? seqV2MsgId(),
    })).envelope;
}

async function openAsSenderRecipient(envelope, peer, replyToId = 0) {
    const key = await v2.deriveDmV2Key(ALICE, peer.id, peer.keys.priv, alice.pub);
    return v2.decryptDmV3({ envelope, senderKeyFp: await fpBytes(alice), key, replyToId });
}

test('12.2 sender: text mints a FRESH v3 msgId at revision 0, and an edit reuses it at revision+1 with a fresh iv', async () => {
    const peer = await pinnedPeer();

    const first = await messageCrypto.encryptDmTextV3('hello peer', ALICE, peer.id);
    assert.equal(first.version, 3);
    assert.match(first.msgIdHex, /^[0-9a-f]{32}$/);
    assert.equal(first.revision, 0);
    assert.equal(wire.envelopeVersion(JSON.parse(first.content)), 3);
    const firstIv = JSON.parse(first.content).encryption.iv;
    const opened = await openAsSenderRecipient(JSON.parse(first.content), peer);
    assert.equal(opened.plaintext, 'hello peer');
    assert.equal(Buffer.from(opened.msgIdBytes).toString('hex'), first.msgIdHex);
    assert.equal(opened.revision, 0);

    const second = await messageCrypto.encryptDmTextV3('another message', ALICE, peer.id);
    assert.notEqual(second.msgIdHex, first.msgIdHex, 'every NEW message gets a fresh msgId');
    assert.equal(second.revision, 0);

    const edit = await messageCrypto.encryptDmTextV3('hello peer edited', ALICE, peer.id, 0, {
        msgIdHex: first.msgIdHex,
        revision: first.revision + 1,
    });
    assert.equal(edit.version, 3);
    assert.equal(edit.msgIdHex, first.msgIdHex, 'an edit keeps the same msgId');
    assert.equal(edit.revision, 1);
    assert.notEqual(JSON.parse(edit.content).encryption.iv, firstIv, 'an edit uses a fresh iv');
    const openedEdit = await openAsSenderRecipient(JSON.parse(edit.content), peer, 0);
    assert.equal(openedEdit.plaintext, 'hello peer edited');
    assert.equal(Buffer.from(openedEdit.msgIdBytes).toString('hex'), first.msgIdHex);
    assert.equal(openedEdit.revision, 1);
});

test('12.2 sender: a reply binds replyToId in the v3 AAD', async () => {
    const peer = await pinnedPeer();
    const reply = await messageCrypto.encryptDmTextV3('a reply', ALICE, peer.id, 4242);
    assert.equal(reply.revision, 0);
    const opened = await openAsSenderRecipient(JSON.parse(reply.content), peer, 4242);
    assert.equal(opened.plaintext, 'a reply');
    await assert.rejects(() => openAsSenderRecipient(JSON.parse(reply.content), peer, 0));
});

test('12.2 sender: only the caption encoder allows empty plaintext; text and meta do not', async () => {
    const peer = await pinnedPeer();
    await assert.rejects(() => messageCrypto.encryptDmTextV3('', ALICE, peer.id), /empty/i);
    await assert.rejects(() => messageCrypto.encryptDmAttachmentMetaV3('', ALICE, peer.id), /empty/i);
    const emptyCaption = await messageCrypto.encryptDmCaptionV3('', ALICE, peer.id);
    assert.equal(emptyCaption.version, 3);
    assert.equal(emptyCaption.revision, 0);
    const opened = await openAsSenderRecipient(JSON.parse(emptyCaption.content), peer, 0);
    assert.equal(opened.plaintext, '');
});

/* ================================================================
 * 3. 12.2 receiver: mixed caption/meta versions refused; legacy v2 readable
 * ================================================================ */

test('12.3 receiver: v2 meta is refused with its v2 caption and caption-less ("Attachment unavailable")', async () => {
    const peer = await pinnedPeer();

    // The v2 caption itself no longer opens.
    const caption = await v2TextEnvelope(peer.keys, peer.id, 'legacy caption', { iv: ivBytes(120), msgId: seqV2MsgId() });
    await assert.rejects(
        () => messageCrypto.decryptDmTextV2(caption, peer.id, { rowId: nextRowId++ }),
        (e) => e instanceof messageCrypto.UnsupportedDmEnvelopeError && e.code === 'DM_ENVELOPE_UNSUPPORTED',
    );

    // v2 caption + v2 meta: refused (the meta version alone decides).
    const meta = await v2AttachmentMetaEnvelope(peer.keys, peer.id, metaPlain('legacy.png'), { iv: ivBytes(121), msgId: seqV2MsgId() });
    const withCaption = await e2ee.applyAttachmentMeta(
        { id: nextRowId++, reply_to_id: 0, attachment_meta: JSON.stringify(meta), attachment_size: 123 },
        peer.id, 'dm', { captionVersion: 2, expectedMsgIdHex: caption.encryption.msgId },
    );
    assert.equal(withCaption.attachment_unreadable, true);
    assert.equal(withCaption.attachment_name, e2ee.UNREADABLE_ATTACHMENT_NAME);

    // A caption-less v2 row is refused too.
    const meta2 = await v2AttachmentMetaEnvelope(peer.keys, peer.id, metaPlain('old.png'), { iv: ivBytes(122), msgId: seqV2MsgId() });
    const noCaption = await e2ee.applyAttachmentMeta(
        { id: nextRowId++, reply_to_id: 0, attachment_meta: JSON.stringify(meta2), attachment_size: 123 },
        peer.id, 'dm', null,
    );
    assert.equal(noCaption.attachment_unreadable, true);
    assert.equal(noCaption.attachment_name, e2ee.UNREADABLE_ATTACHMENT_NAME);
});

test('12.3 receiver: v3 meta + v2 caption, v2 meta + v3 caption and v3 meta with no caption are all "Attachment unavailable"', async () => {
    const peer = await pinnedPeer();
    const msgId = seqMsgId();

    const v3meta = await v3Envelope(peer.keys, peer.id, ALICE, metaPlain('v3.png'), {
        msgIdBytes: msgId, revision: 0, iv: ivBytes(130), attachment: true,
    });
    const v2caption = await v2TextEnvelope(peer.keys, peer.id, 'v2 caption', { iv: ivBytes(131), msgId: seqV2MsgId() });
    // 12.3: a v2 caption no longer opens at all, so no binding can be formed.
    await assert.rejects(
        () => messageCrypto.decryptDmTextV2(v2caption, peer.id, { rowId: nextRowId++ }),
        (e) => e instanceof messageCrypto.UnsupportedDmEnvelopeError && e.code === 'DM_ENVELOPE_UNSUPPORTED',
    );

    const mixedA = await e2ee.applyAttachmentMeta(
        { id: nextRowId++, reply_to_id: 0, attachment_meta: JSON.stringify(v3meta), attachment_size: 123 },
        peer.id, 'dm', { captionVersion: 2, expectedMsgIdHex: v2caption.encryption.msgId },
    );
    assert.equal(mixedA.attachment_unreadable, true);
    assert.equal(mixedA.attachment_name, e2ee.UNREADABLE_ATTACHMENT_NAME);

    const noCaption = await e2ee.applyAttachmentMeta(
        { id: nextRowId++, reply_to_id: 0, attachment_meta: JSON.stringify(v3meta), attachment_size: 123 },
        peer.id, 'dm', null,
    );
    assert.equal(noCaption.attachment_unreadable, true);

    // v2 meta + v3 caption: open the v3 caption first, then bind it to a v2 meta.
    const v3caption = await v3RowFrom(peer.keys, peer.id, 'v3 caption', { msgIdBytes: seqMsgId(), revision: 0, iv: ivBytes(132) });
    let v3info = null;
    assert.equal(await messageCrypto.decryptDmTextV2(v3caption, peer.id, { rowId: nextRowId++, onEnvelopeInfo: (i) => { v3info = i; } }), 'v3 caption');
    assert.equal(v3info.version, 3);
    const v2meta = await v2AttachmentMetaEnvelope(peer.keys, peer.id, metaPlain('v2.png'), { iv: ivBytes(133), msgId: seqV2MsgId() });
    const mixedB = await e2ee.applyAttachmentMeta(
        { id: nextRowId++, reply_to_id: 0, attachment_meta: JSON.stringify(v2meta), attachment_size: 123 },
        peer.id, 'dm', { captionVersion: v3info.version, expectedMsgIdHex: v3info.msgIdHex },
    );
    assert.equal(mixedB.attachment_unreadable, true);
    assert.equal(mixedB.attachment_name, e2ee.UNREADABLE_ATTACHMENT_NAME);
});
