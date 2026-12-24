// tests/groups/group-mentions.test.mjs
//
// R6.2: @mentions in group messages. A message mentioning someone carries
// an optional, SIGNED `mentions` field in the (still v: 2) envelope; the
// signed bytes gain one conditionally-appended field. A message without
// mentions is byte-identical to every message signed before mentions
// existed, so old clients keep working on plain traffic.
//
// Real WebCrypto, real fake-indexeddb; only the pairwise-session provider
// is in-memory. No server, no browser — pure crypto layer, same harness
// shape as group-attachment-binding.test.mjs.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import './_env.mjs';

import {
    installWebLocksPolyfill,
    newDeviceStorage,
    useDeviceStorage,
    makeTestIdentity,
    makeSessionKeyProvider,
} from './helpers.mjs';

installWebLocksPolyfill();

const js = (rel) =>
    pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'js', rel)).href;

const identities = new Map();
let currentActorId = null;

mock.module(js('crypto/identity-service.js'), {
    namedExports: {
        getCurrentIdentity: () => {
            const id = identities.get(currentActorId);
            return id ? { privateKey: id.privateKey, publicKey: id.publicKey } : null;
        },
    },
});
mock.module(js('core/auth.js'), {
    namedExports: {
        getCurrentUser: () => (currentActorId ? { id: currentActorId } : null),
        getToken: () => 'fake-token',
        logout: () => {},
    },
});

const GROUP = 41;
const sessionProvider = makeSessionKeyProvider(identities);

mock.module('../../public/js/crypto/keys/session.js', {
    namedExports: {
        getOrCreateSessionKey: (id) => sessionProvider.getOrCreateSessionKey(id),
        getOrCreateGroupKdmKey: (id) => sessionProvider.getOrCreateGroupKdmKey(id),
    },
});

const mc = await import('../../public/js/crypto/groups/message-crypto.js');
const signing = await import('../../public/js/crypto/groups/signing.js');
const kdm = await import('../../public/js/crypto/groups/kdm.js');
const { rotateSenderKey } = await import('../../public/js/crypto/groups/rotation.js');

async function ensureUsers(...ids) {
    for (const id of ids) {
        if (!identities.has(id)) {
            identities.set(id, await makeTestIdentity(id));
        }
    }
}

async function user(id) {
    await ensureUsers(id);
    return identities.get(id);
}

async function makeDevice(identity) {
    const storage = newDeviceStorage();
    return {
        identity,
        async run(fn) {
            useDeviceStorage(storage);
            sessionProvider.setCurrentActor(identity.userId);
            currentActorId = identity.userId;
            return fn();
        },
    };
}

function kdmRow(from, to, epoch, wrapped, group = GROUP) {
    return { id: 1, group_id: group, from_user_id: from, to_user_id: to, epoch, wrapped_key: wrapped };
}

async function rotateAndDeliver(owner, epoch, recipients, group = GROUP) {
    const pending = await owner.run(() =>
        rotateSenderKey(owner.identity, group, epoch, recipients.map((d) => d.identity.userId), { deferPersist: true })
    );
    await owner.run(() => pending.commit());
    for (const d of recipients) {
        const row = pending.recipients.find((r) => r.user_id === d.identity.userId);
        await d.run(() => kdm.receiveKdm(d.identity, kdmRow(owner.identity.userId, d.identity.userId, epoch, row.wrapped_key, group)));
    }
    return pending;
}

/** alice (1) and bob (2); both hold Alice's Sender Key. */
async function world() {
    const [alice, bob] = await Promise.all([user(1), user(2)]);
    const A = await makeDevice(alice);
    const B = await makeDevice(bob);
    const key = await rotateAndDeliver(A, 0, [A, B]);
    return { alice, bob, A, B, aliceKeyId: key.senderKeyId };
}

const send = (dev, text, opts) => dev.run(() => mc.encryptGroupMessage(dev.identity, GROUP, text, opts));
const open = (dev, env, id, expect = {}) => dev.run(() => mc.decryptGroupMessageDetailed(dev.identity, GROUP, typeof env === 'string' ? env : JSON.stringify(env), id, expect));

/* -------------------------------------------------------------- signing level */

test('normalizeMentions canonicalises: dedupes, sorts, null for absent/empty', () => {
    assert.equal(signing.normalizeMentions(null), null);
    assert.equal(signing.normalizeMentions(undefined), null);
    assert.equal(signing.normalizeMentions([]), null);
    assert.deepEqual(signing.normalizeMentions([7, 1, 7, 3]), [1, 3, 7]);
    assert.deepEqual(signing.normalizeMentions([42]), [42]);
});

test('normalizeMentions rejects malformed input', () => {
    for (const bad of ['5', [0], [-1], [1.5], ['5'], [null], [Number.NaN], 5, {}]) {
        assert.throws(() => signing.normalizeMentions(bad), signing.SigningFormatError, JSON.stringify(bad));
    }
});

test('encodeSignedBytes: mentions field is conditional — no mentions keeps byte-identical bytes', () => {
    const base = {
        groupId: 1,
        senderKeyId: 'ab'.repeat(32),
        counter: 5,
        iv: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
        ciphertext: Uint8Array.from([200, 201, 202, 203]),
        replyToId: null,
        attachment: new Uint8Array(0),
    };
    const plain = signing.encodeSignedBytes(base);
    assert.equal(plain.length, 143, 'pre-mentions known-answer length must not move');
    assert.deepEqual(signing.encodeSignedBytes({ ...base, mentions: null }), plain);
    assert.deepEqual(signing.encodeSignedBytes({ ...base, mentions: [] }), plain);
    assert.deepEqual(signing.encodeSignedBytes({ ...base, mentions: undefined }), plain);
});

test('encodeSignedBytes: mention sets encode canonically and distinctly', () => {
    const base = {
        groupId: 1,
        senderKeyId: 'ab'.repeat(32),
        counter: 5,
        iv: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
        ciphertext: Uint8Array.from([200, 201, 202, 203]),
        replyToId: null,
        attachment: new Uint8Array(0),
    };
    const hex = (u8) => Array.from(u8).map((b) => b.toString(16).padStart(2, '0')).join('');
    assert.equal(
        hex(signing.encodeSignedBytes({ ...base, mentions: [7, 1, 7] })),
        hex(signing.encodeSignedBytes({ ...base, mentions: [1, 7] })),
        'order/duplicates canonicalise to the same bytes'
    );
    assert.notEqual(
        hex(signing.encodeSignedBytes({ ...base, mentions: [1] })),
        hex(signing.encodeSignedBytes({ ...base, mentions: [2] })),
        'different mention sets must never collide'
    );
    assert.notEqual(
        hex(signing.encodeSignedBytes({ ...base, mentions: [1] })),
        hex(signing.encodeSignedBytes(base)),
        'a mention must change the signed bytes'
    );
});

test('signMessage/verifyMessage round-trip with mentions; tampered mentions fail', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const f = {
        groupId: 1,
        senderKeyId: 'ab'.repeat(32),
        counter: 5,
        iv: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
        ciphertext: Uint8Array.from([200, 201, 202, 203]),
        replyToId: null,
        attachment: new Uint8Array(0),
        mentions: [1, 7],
    };
    const sig = await signing.signMessage(pair.privateKey, f);
    assert.equal(await signing.verifyMessage(pair.publicKey, sig, f), true);
    assert.equal(await signing.verifyMessage(pair.publicKey, sig, { ...f, mentions: [7] }), false, 'dropped mention must fail');
    assert.equal(await signing.verifyMessage(pair.publicKey, sig, { ...f, mentions: [1, 7, 9] }), false, 'added mention must fail');
    assert.equal(await signing.verifyMessage(pair.publicKey, sig, { ...f, mentions: null }), false, 'erased mention must fail');
    // A signature made WITHOUT mentions must not verify against a mentions-bearing claim.
    const sigNoMentions = await signing.signMessage(pair.privateKey, { ...f, mentions: null });
    assert.equal(await signing.verifyMessage(pair.publicKey, sigNoMentions, f), false);
});

/* -------------------------------------------------------------- encrypt/decrypt */

test('mention round-trip: envelope carries sorted mentions, decrypt returns them', async () => {
    const w = await world();
    const sent = await send(w.A, 'hey @bob', { mentions: [2, 1, 2] });
    const env = JSON.parse(sent);
    assert.equal(env.v, 2, 'envelope stays v: 2');
    assert.deepEqual(env.mentions, [1, 2], 'wire value is normalised');
    const r = await open(w.B, sent, 1);
    assert.equal(r.plaintext, 'hey @bob');
    assert.deepEqual(r.mentions, [1, 2]);
});

test('no mentions: envelope omits the key and decrypt returns null', async () => {
    const w = await world();
    const sent = await send(w.A, 'plain text');
    const env = JSON.parse(sent);
    assert.equal('mentions' in env, false);
    const r = await open(w.B, sent, 2);
    assert.equal(r.plaintext, 'plain text');
    assert.equal(r.mentions, null);
});

test('tampered mentions in the stored envelope fail verification', async () => {
    const w = await world();
    const sent = await send(w.A, 'hey @bob', { mentions: [2] });
    const env = JSON.parse(sent);
    await assert.rejects(
        () => open(w.B, { ...env, mentions: [1, 2] }, 3),
        (e) => e instanceof mc.UnverifiedMessageError && e.reason === 'bad-signature',
        'adding a mention must fail'
    );
    await assert.rejects(
        () => open(w.B, { ...env, mentions: [2, 3] }, 4),
        (e) => e instanceof mc.UnverifiedMessageError && e.reason === 'bad-signature',
        'swapping a mention must fail'
    );
});

test('malformed mentions value on an otherwise-valid envelope is treated as no mentions', async () => {
    const w = await world();
    const sent = await send(w.A, 'plain text');
    const env = JSON.parse(sent);
    const r = await open(w.B, { ...env, mentions: 'garbage' }, 5);
    assert.equal(r.plaintext, 'plain text');
    assert.equal(r.mentions, null);
});

test('encrypt rejects invalid mentions and enforces the cap', async () => {
    const w = await world();
    await assert.rejects(() => send(w.A, 'x', { mentions: [0] }), /Invalid mentions/);
    await assert.rejects(() => send(w.A, 'x', { mentions: [-1] }), /Invalid mentions/);
    await assert.rejects(() => send(w.A, 'x', { mentions: [1.5] }), /Invalid mentions/);
    await assert.rejects(() => send(w.A, 'x', { mentions: ['2'] }), /Invalid mentions/);
    await assert.rejects(() => send(w.A, 'x', { mentions: '2' }), /Invalid mentions/);
    await assert.rejects(
        () => send(w.A, 'x', { mentions: Array.from({ length: 33 }, (_, i) => i + 1) }),
        /Too many mentions/
    );
    // 33 entries with a duplicate = 32 distinct: passes.
    const ok = await send(w.A, 'x', { mentions: [...Array.from({ length: 32 }, (_, i) => i + 1), 1] });
    assert.equal(JSON.parse(ok).mentions.length, 32);
});
