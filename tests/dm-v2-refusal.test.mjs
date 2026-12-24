// tests/dm-v2-refusal.test.mjs
//
// Roadmap 12.3 commit 1: a received DM envelope whose version is not
// exactly 3 (v2 and v1 alike) is refused BEFORE any key derivation or
// sender-key selection. The spy wraps the real deriveDmV2Key (the single
// directional derivation both versions use) and proves it is never
// called for a v2 text or meta row; a control case proves the spy is
// wired into the module graph. Rows render the existing placeholders via
// the unchanged catch paths in dm.js / attachment-e2ee.js.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const PUBLIC = new URL('../public/', import.meta.url).href;
const DMV2_URL = new URL('./js/crypto/messages/dm-v2.js', PUBLIC).href;

/* ------------------------------------------------------------ spy on derivation */

const realDmV2 = await import(DMV2_URL);
let deriveCalls = 0;

mock.module(DMV2_URL, {
    namedExports: {
        ...realDmV2,
        deriveDmV2Key: async (...args) => {
            deriveCalls++;
            return realDmV2.deriveDmV2Key(...args);
        },
    },
});

mock.module(new URL('./js/core/auth.js', PUBLIC).href, {
    namedExports: { getCurrentUser: () => ({ id: 7 }) },
});
mock.module(new URL('./js/core/server.js', PUBLIC).href, {
    namedExports: { getServerEndpoint: () => 'http://127.0.0.1:5000', isRemoteServerMode: () => false },
});
mock.module(new URL('./js/crypto/identity-service.js', PUBLIC).href, {
    namedExports: { getCurrentIdentity: () => null },
});
mock.module(new URL('./js/crypto/keys/peer-trust.js', PUBLIC).href, {
    namedExports: {
        bytesToBase64: (b) => Buffer.from(b).toString('base64'),
        base64ToBytes: (s) => Uint8Array.from(Buffer.from(s, 'base64')),
    },
});

const messageCrypto = await import(new URL('./js/crypto/messages/message-crypto.js', PUBLIC).href);
const { UnsupportedDmEnvelopeError } = messageCrypto;

/* ------------------------------------------------------------ payloads */

const iv = Buffer.alloc(12, 3).toString('base64');
const ct = Buffer.alloc(48, 4).toString('base64');
const fp = Buffer.alloc(32, 5).toString('base64');

function v2Payload() {
    return {
        encryption: { version: 2, algorithm: 'AES-GCM', iv, ciphertext: ct, senderFp: fp, msgId: '0123456789abcdef' },
        senderId: 12,
        recipientId: 7,
    };
}
function v1Payload() {
    return {
        encryption: { version: 1, algorithm: 'AES-GCM', iv, ciphertext: ct },
        senderId: 12,
        recipientId: 7,
    };
}
function v3Payload() {
    return {
        encryption: { version: 3, algorithm: 'AES-GCM', iv, ciphertext: ct, senderFp: fp, keyMaterial: { scheme: 'ecdh-v2' } },
        senderId: 12,
        recipientId: 7,
    };
}

/* ------------------------------------------------------------ tests */

test('12.3 spy control: the deriveDmV2Key wrapper is live in the module graph', async () => {
    deriveCalls = 0;
    const mocked = await import(DMV2_URL);
    await assert.rejects(() => mocked.deriveDmV2Key(1, 2, null, null));
    assert.equal(deriveCalls, 1);
});

test('12.3 refusal: v2 text is refused with DM_ENVELOPE_UNSUPPORTED and zero derivations', async () => {
    deriveCalls = 0;
    const seen = [];
    await assert.rejects(
        () => messageCrypto.decryptDmText(v2Payload(), 12, { rowId: 100, onEnvelopeInfo: (i) => seen.push(i) }),
        (e) => e instanceof UnsupportedDmEnvelopeError && e.code === 'DM_ENVELOPE_UNSUPPORTED' && e.version === 2,
    );
    assert.deepEqual(seen, []);
    assert.equal(deriveCalls, 0, 'deriveDmV2Key must never be called for a v2 row');
});

test('12.3 refusal: v2 attachment meta is refused and zero derivations happen', async () => {
    deriveCalls = 0;
    await assert.rejects(
        () => messageCrypto.decryptDmAttachmentMeta(v2Payload(), 12, {
            rowId: 101,
            captionVersion: 3,
            expectedMsgIdHex: 'ab'.repeat(16),
        }),
        (e) => e instanceof UnsupportedDmEnvelopeError && e.code === 'DM_ENVELOPE_UNSUPPORTED' && e.version === 2,
    );
    assert.equal(deriveCalls, 0, 'deriveDmV2Key must never be called for a v2 meta');
});

test('12.3 refusal: v1 behaviour is unchanged (same refusal, zero derivations)', async () => {
    deriveCalls = 0;
    await assert.rejects(
        () => messageCrypto.decryptDmText(v1Payload(), 12, { rowId: 102 }),
        (e) => e instanceof UnsupportedDmEnvelopeError && e.code === 'DM_ENVELOPE_UNSUPPORTED' && e.version === 1,
    );
    assert.equal(deriveCalls, 0);
});

test('12.3 refusal: a v3-shaped payload is NOT refused at the version gate', async () => {
    deriveCalls = 0;
    // It gets past admission and fails later (no unlocked identity in this
    // harness) — crucially NOT with DM_ENVELOPE_UNSUPPORTED.
    await assert.rejects(
        () => messageCrypto.decryptDmText(v3Payload(), 12, { rowId: 103 }),
        (e) => !(e instanceof UnsupportedDmEnvelopeError),
    );
});
