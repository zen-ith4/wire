// tests/dm-v2-seam.test.mjs
//
// STEP 1E regression tests for the two real bugs the protocol/browser tests
// found, retargeted to the v3 seam in roadmap 12.3 (the v2 seam died with
// the v2 receive path). NO mocks, NO identity, NO server - these are pure
// shape contracts between dm-v2.js and dm-v2-wire.js.
//
// BUG 1 (found in 1D): buildDmV3Content() must return `content`, because
// encryptDmTextV3() destructures it. Every real v3 send would otherwise
// post an empty body.
//
// BUG 2 (found in 1E): openDmV3Payload() must pass the ORIGINAL payload to
// decryptDmV3(), which validates again. The normalised shape is FLAT and
// carries no `encryption` key, so re-validating it throws "Missing
// encryption payload" and every real decrypt fails.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
    encryptDmV3,
    decryptDmV3,
    validateDmV3Envelope,
    deriveDmV2Key,
    senderKeyFingerprint,
    buildDmV3Envelope,
} from '../public/js/crypto/messages/dm-v2.js';

const ALICE = 12;
const BOB = 34;

const FIXED = {
    ALICE: {
        pkcs8: '302e020100300506032b656e042204202096a2102d26e03e7d30af61f63afef9ac5911e480462340306b3e9019870165',
        spki: '302a300506032b656e0321008e8362dacb4b24be5d3c28e24fbece609ce12eb0c15e38a40524f8193ce0df1d'
    },
    BOB: {
        pkcs8: '302e020100300506032b656e0422042038ae07cbee9435860f9d893643f0474c381bb1e72cf8925589ff3ef63346e861',
        spki: '302a300506032b656e03210040ef23c0b0d8ca365bba1e3ec67487a155fcd050a7a594c13b8f26afe599452d'
    }
};

function wc(k) {
    const priv = crypto.createPrivateKey({ key: Buffer.from(k.pkcs8, 'hex'), format: 'der', type: 'pkcs8' });
    return {
        privateKey: crypto.webcrypto.subtle.importKey('pkcs8', priv.export({ format: 'der', type: 'pkcs8' }), { name: 'X25519' }, false, ['deriveBits']),
        publicKey: crypto.webcrypto.subtle.importKey('spki', crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }), { name: 'X25519' }, false, [])
    };
}

const A = wc(FIXED.ALICE);
const B = wc(FIXED.BOB);
const Akeys = { privateKey: await A.privateKey, publicKey: await A.publicKey };
const Bkeys = { privateKey: await B.privateKey, publicKey: await B.publicKey };

async function makeEnvelope() {
    const fp = await senderKeyFingerprint(new Uint8Array(
        crypto.createPublicKey({ key: Buffer.from(FIXED.ALICE.spki, 'hex'), format: 'der', type: 'spki' }).export({ format: 'der', type: 'spki' }).subarray(-32)
    ));
    const key = await deriveDmV2Key(ALICE, BOB, Akeys.privateKey, Bkeys.publicKey);
    const { envelope } = await encryptDmV3({ plaintext: 'seam', fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, key, msgIdBytes: new Uint8Array(16).fill(7), revision: 0 });
    return { envelope, fp, key };
}

test('BUG 2 seam: decryptDmV3 ACCEPTS the wire envelope', async () => {
    const { envelope, fp, key } = await makeEnvelope();
    const out = await decryptDmV3({ envelope, senderKeyFp: fp, key, replyToId: 0 });
    assert.equal(out.plaintext, 'seam');
});

test('BUG 2 seam: decryptDmV3 REJECTS the normalised (flat) shape - this is why openDmV3Payload must pass the original', async () => {
    const { envelope, fp, key } = await makeEnvelope();
    const normalised = validateDmV3Envelope(envelope);
    // The normalised shape is FLAT: it has no `encryption` key.
    assert.equal(normalised.encryption, undefined, 'normalised shape is flat by design');
    assert.equal(normalised.version, 3);
    // Re-validating it is exactly the bug: it throws "Missing encryption payload".
    await assert.rejects(
        () => decryptDmV3({ envelope: normalised, senderKeyFp: fp, key, replyToId: 0 }),
        /Missing encryption payload/
    );
});

test('BUG 2 seam: dm-v2-wire.js passes the ORIGINAL envelope to decryptDmV3 (regression guard)', () => {
    const src = fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/js/crypto/messages/dm-v2-wire.js'),
        'utf8'
    );
    // The decryptDmV3 call must use `envelope: payload`, never `envelope: validated`.
    const call = src.slice(src.indexOf('await decryptDmV3({'));
    assert.match(call, /envelope: payload\b/, 'must pass the original envelope');
    assert.doesNotMatch(call, /envelope: validated\b/, 'must NOT pass the flat normalised shape');
});

test('BUG 1 seam: buildDmV3Content returns a non-empty content string (regression guard, static)', () => {
    const src = fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/js/crypto/messages/dm-v2-wire.js'),
        'utf8'
    );
    // The return must include `content`, because encryptDmTextV3 destructures it.
    assert.match(src, /return \{ envelope, msgIdBytes: mintedMsgId, revision: usedRevision, content, contentChars: content\.length \};/);
    // buildDmV3Envelope must still produce a wire envelope the server accepts.
    const env = buildDmV3Envelope({ ciphertext: Buffer.from('aabb', 'hex').toString('base64'), iv: Buffer.alloc(12), senderFp: Buffer.alloc(32), senderId: ALICE, recipientId: BOB });
    assert.equal(env.encryption.version, 3);
    assert.equal(typeof env.encryption.ciphertext, 'string');
    assert.ok(env.encryption.ciphertext.length > 0);
});