// Roadmap 12.1: DM envelope v3 format (dm-v2.js crypto level).
//
// Same rule as tests/dm-v2.test.mjs: no expected value comes from calling
// the module under test. KAT literals below were computed by an
// independent node:crypto oracle from docs/DM_ENVELOPE_V3.md (fixed keys
// as DER, hkdfSync, hand-built AAD/payload framings, createCipheriv), and
// an oracle re-implementation in this file re-derives them again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    DM_V3_VERSION,
    DM_V3_KEY_SCHEME,
    DM_V3_AAD_LABEL_TEXT,
    DM_V3_AAD_LABEL_META,
    directionLabel,
    senderKeyFingerprint,
    deriveDmV2Key,
    dmV3MessageAad,
    dmV3AttachmentAad,
    dmV3KeyMaterialBytes,
    buildDmV3Envelope,
    buildDmV3Payload,
    parseDmV3Payload,
    validateDmV3Envelope,
    encryptDmV3,
    encryptDmAttachmentV3,
    decryptDmV3,
    decryptDmAttachmentV3,
    newDmV3MsgId,
    DmV3Error
} from '../public/js/crypto/messages/dm-v2.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALICE = 12;
const BOB = 34;
const PLAINTEXT = 'the quick brown fox';
const META_PLAINTEXT = '{"v":1,"k":"AA=="}';
const IV = Uint8Array.from({ length: 12 }, () => 0xa5);
const MSG_ID_BYTES = Uint8Array.from({ length: 16 }, (_, i) => i); // 00..0f

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

/* Fixed keys (same embedded DER as tests/dm-v2.test.mjs). */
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
function keysFromDer(entry) {
    const privateKey = crypto.createPrivateKey({ key: Buffer.from(entry.pkcs8, 'hex'), format: 'der', type: 'pkcs8' });
    const publicKey = crypto.createPublicKey(privateKey);
    assert.equal(publicKey.export({ format: 'der', type: 'spki' }).toString('hex'), entry.spki);
    return { privateKey, publicKey };
}
const A = keysFromDer(FIXED.ALICE);
const B = keysFromDer(FIXED.BOB);
async function wcKeys(k) {
    const privateKey = await crypto.webcrypto.subtle.importKey('pkcs8', k.privateKey.export({ format: 'der', type: 'pkcs8' }), { name: 'X25519' }, false, ['deriveBits']);
    const publicKey = await crypto.webcrypto.subtle.importKey('spki', k.publicKey.export({ format: 'der', type: 'spki' }), { name: 'X25519' }, false, []);
    return { privateKey, publicKey };
}
const rawPublic = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);

/* Independent oracle, from the spec only. */
function oracleField(type, data) {
    const head = Buffer.alloc(5);
    head.writeUInt8(type, 0);
    head.writeUInt32BE(data.length, 1);
    return Buffer.concat([head, data]);
}
function oracleKeyMaterialBytes(scheme = 'ecdh-v2', ephemeral = Buffer.alloc(0)) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(Buffer.byteLength(scheme), 0);
    const elen = Buffer.alloc(2);
    elen.writeUInt16BE(ephemeral.length, 0);
    return Buffer.concat([Buffer.from([1]), len, Buffer.from(scheme), elen, ephemeral]);
}
function oracleAad(label, fp, replyToId = 0) {
    return Buffer.concat([
        oracleField(0, Buffer.from(label, 'utf8')),
        oracleField(0, Buffer.from('3', 'utf8')),
        oracleField(0, Buffer.from(String(ALICE), 'utf8')),
        oracleField(0, Buffer.from(String(BOB), 'utf8')),
        oracleField(1, Buffer.from(fp)),
        oracleField(0, Buffer.from('a2b', 'utf8')),
        oracleField(1, Buffer.from(IV)),
        oracleField(0, Buffer.from(String(replyToId), 'utf8')),
        oracleField(1, oracleKeyMaterialBytes()),
    ]);
}
function oraclePayload(revision, bodyStr) {
    const head = Buffer.alloc(21);
    Buffer.from(MSG_ID_BYTES).copy(head, 0);
    head.writeUInt32BE(revision, 16);
    return Buffer.concat([head, Buffer.from(bodyStr, 'utf8')]);
}
function oracleKey() {
    const ss = crypto.diffieHellman({ privateKey: A.privateKey, publicKey: B.publicKey });
    return Buffer.from(crypto.hkdfSync('sha256', ss, Buffer.alloc(32), Buffer.from('Wire-E2EE-DM-v2-a2b', 'utf8'), 32));
}
function oracleEncrypt(keyBytes, aad, payload) {
    const c = crypto.createCipheriv('aes-256-gcm', keyBytes, Buffer.from(IV));
    c.setAAD(aad);
    return Buffer.concat([c.update(payload), c.final(), c.getAuthTag()]);
}

/* Pinned literals (oracle-derived, see header). */
const LIT = {
    fp: '8973e16ef446f9425e181a76e5dc2711e5791b58b13d25c6b7a47f2291e0e20c',
    textAad: '0000000009646d2d6d73672d7633000000000133000000000231320000000002333401000000208973e16ef446f9425e181a76e5dc2711e5791b58b13d25c6b7a47f2291e0e20c0000000003613262010000000ca5a5a5a5a5a5a5a5a5a5a5a5000000000130010000000c010007656364682d76320000',
    textPayload0: '000102030405060708090a0b0c0d0e0f000000000074686520717569636b2062726f776e20666f78',
    textCt0: '7f8983f2b8a0e70b14d327e436cf26828154489ba55690d82be0fc1a687bf339a4710e8ae983b534c561e12afe25539b9344abac3fc2b048',
    textCt1: '7f8983f2b8a0e70b14d327e436cf26828154489aa55690d82be0fc1a687bf339a4710e8ae983b534879ffa22fab9143652f1bb0dbfd9cdf7',
    metaAad: '0000000009646d2d6174742d7633000000000133000000000231320000000002333401000000208973e16ef446f9425e181a76e5dc2711e5791b58b13d25c6b7a47f2291e0e20c0000000003613262010000000ca5a5a5a5a5a5a5a5a5a5a5a5000000000130010000000c010007656364682d76320000',
    metaPayload0: '000102030405060708090a0b0c0d0e0f00000000007b2276223a312c226b223a2241413d3d227d',
    metaCt0: '7f8983f2b8a0e70b14d327e436cf26828154489ba559dacb29abb85f297bf161f45f38d9f4c7a71e0aea01137ac16eaefcd45558761525',
};

test('v3 KAT: oracle reproduces the pinned literals (text rev 0/1, meta rev 0)', async () => {
    const fp = crypto.createHash('sha256').update(rawPublic(A)).digest();
    assert.equal(fp.toString('hex'), LIT.fp);
    const key = oracleKey();
    for (const [label, body, rev, aadLit, payloadLit, ctLit] of [
        ['dm-msg-v3', PLAINTEXT, 0, LIT.textAad, LIT.textPayload0, LIT.textCt0],
        ['dm-msg-v3', PLAINTEXT, 1, null, null, LIT.textCt1],
        ['dm-att-v3', META_PLAINTEXT, 0, LIT.metaAad, LIT.metaPayload0, LIT.metaCt0],
    ]) {
        const aad = oracleAad(label, fp);
        if (aadLit) assert.equal(aad.toString('hex'), aadLit, `${label} AAD`);
        const payload = oraclePayload(rev, body);
        if (payloadLit) assert.equal(payload.toString('hex'), payloadLit, `${label} payload rev${rev}`);
        assert.equal(oracleEncrypt(key, aad, payload).toString('hex'), ctLit, `${label} ct rev${rev}`);
    }
});

test('v3 KAT: module AAD, payload, envelope and ciphertext match; module decrypts oracle bytes', async () => {
    const a = await wcKeys(A);
    const b = await wcKeys(B);
    const fp = await senderKeyFingerprint(rawPublic(A));
    assert.equal(hex(fp), LIT.fp);
    const key = await deriveDmV2Key(ALICE, BOB, a.privateKey, b.publicKey);
    const direction = 'a2b';
    assert.equal(directionLabel(ALICE, BOB), direction);

    const aadArgs = { fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, direction, iv: IV, keyMaterial: { scheme: 'ecdh-v2' } };
    assert.equal(hex(dmV3MessageAad(aadArgs)), LIT.textAad);
    assert.equal(hex(dmV3AttachmentAad(aadArgs)), LIT.metaAad);
    assert.equal(hex(dmV3KeyMaterialBytes({ scheme: 'ecdh-v2' })), '010007656364682d76320000');

    assert.equal(hex(buildDmV3Payload({ msgIdBytes: MSG_ID_BYTES, revision: 0, body: new TextEncoder().encode(PLAINTEXT) })), LIT.textPayload0);

    const enc0 = await encryptDmV3({ plaintext: PLAINTEXT, fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, key, iv: IV, msgIdBytes: MSG_ID_BYTES, revision: 0 });
    assert.equal(hex(fromB64(enc0.envelope.encryption.ciphertext)), LIT.textCt0);
    assert.equal(enc0.envelope.encryption.version, 3);
    assert.equal('msgId' in enc0.envelope.encryption, false, 'v3 header carries no msgId');
    assert.deepEqual(enc0.envelope.encryption.keyMaterial, { scheme: 'ecdh-v2' });

    const enc1 = await encryptDmV3({ plaintext: PLAINTEXT, fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, key, iv: IV, msgIdBytes: MSG_ID_BYTES, revision: 1 });
    assert.equal(hex(fromB64(enc1.envelope.encryption.ciphertext)), LIT.textCt1);

    const encMeta = await encryptDmAttachmentV3({ plaintext: META_PLAINTEXT, fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, key, iv: IV, msgIdBytes: MSG_ID_BYTES, revision: 0 });
    assert.equal(hex(fromB64(encMeta.envelope.encryption.ciphertext)), LIT.metaCt0);

    // Module decrypts both its own and oracle-shaped envelopes.
    const dec = await decryptDmV3({ envelope: enc0.envelope, senderKeyFp: fp, key });
    assert.equal(dec.plaintext, PLAINTEXT);
    assert.deepEqual(dec.msgIdBytes, MSG_ID_BYTES);
    assert.equal(dec.revision, 0);
    const decMeta = await decryptDmAttachmentV3({ envelope: encMeta.envelope, senderKeyFp: fp, key });
    assert.equal(decMeta.plaintext, META_PLAINTEXT);

    // Oracle opens the module's ciphertext under the oracle AAD.
    const c = crypto.createDecipheriv('aes-256-gcm', oracleKey(), Buffer.from(IV));
    const aadBytes = Buffer.from(LIT.textAad, 'hex');
    c.setAAD(aadBytes);
    const ct = Buffer.from(LIT.textCt0, 'hex');
    c.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([c.update(ct.subarray(0, ct.length - 16)), c.final()]);
    assert.equal(hex(plain), LIT.textPayload0);
});

function fromB64(s) { return Uint8Array.from(Buffer.from(s, 'base64')); }

test('v3 AAD tamper matrix: changing any committed field fails the open', async () => {
    const a = await wcKeys(A);
    const b = await wcKeys(B);
    const fp = await senderKeyFingerprint(rawPublic(A));
    const key = await deriveDmV2Key(ALICE, BOB, a.privateKey, b.publicKey);
    const { envelope } = await encryptDmV3({
        plaintext: PLAINTEXT, fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, key, iv: IV, msgIdBytes: MSG_ID_BYTES, revision: 0,
    });
    const clone = () => JSON.parse(JSON.stringify(envelope));

    const cases = {
        label: (e) => { e.encryption.version = 3; }, // placeholder replaced below
    };
    void cases;
    const tamper = (name, mutate) => ({ name, mutate });
    const list = [
        tamper('version 3->2', (e) => { e.encryption.version = 2; }),
        tamper('senderId', (e) => { e.senderId = BOB; e.recipientId = ALICE; }),
        tamper('senderFp', (e) => { const f = fromB64(e.encryption.senderFp); f[0] ^= 1; e.encryption.senderFp = b64(f); }),
        tamper('iv', (e) => { const v = fromB64(e.encryption.iv); v[0] ^= 1; e.encryption.iv = b64(v); }),
        tamper('keyMaterial scheme', (e) => { e.encryption.keyMaterial = { scheme: 'ecdh-v2x' }; }),
        tamper('header msgId added', (e) => { e.encryption.msgId = '0123456789abcdef'; }),
        tamper('ciphertext', (e) => { const c = fromB64(e.encryption.ciphertext); c[0] ^= 1; e.encryption.ciphertext = b64(c); }),
    ];
    for (const { name, mutate } of list) {
        const mutated = clone();
        mutate(mutated);
        await assert.rejects(
            () => decryptDmV3({ envelope: mutated, senderKeyFp: fp, key }),
            (e) => e instanceof Error,
            name,
        );
    }
    // replyToId is supplied by the caller (stored row): wrong value must fail.
    await assert.rejects(() => decryptDmV3({ envelope, senderKeyFp: fp, key, replyToId: 56 }));
    // Wrong-direction label swap: meta envelope must not open as text and vice versa.
    const metaEnc = await encryptDmAttachmentV3({
        plaintext: META_PLAINTEXT, fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, key, iv: IV, msgIdBytes: MSG_ID_BYTES, revision: 0,
    });
    await assert.rejects(() => decryptDmV3({ envelope: metaEnc.envelope, senderKeyFp: fp, key }));
    await assert.rejects(() => decryptDmAttachmentV3({ envelope, senderKeyFp: fp, key }));
});

test('v3 payload: truncation and reserved flags rejected; builder refuses flags', () => {
    const body = new TextEncoder().encode('x');
    const payload = buildDmV3Payload({ msgIdBytes: MSG_ID_BYTES, revision: 3, body });
    assert.equal(payload.length, 22);
    assert.throws(() => parseDmV3Payload(payload.subarray(0, 20)), (e) => e.code === 'DM_V3_PAYLOAD_INVALID');
    assert.throws(() => parseDmV3Payload(payload.subarray(0, 10)), (e) => e.code === 'DM_V3_PAYLOAD_INVALID');
    const flagged = new Uint8Array(payload);
    flagged[20] = 0x01;
    assert.throws(() => parseDmV3Payload(flagged), (e) => e.code === 'DM_V3_PAYLOAD_INVALID');
    assert.throws(() => buildDmV3Payload({ msgIdBytes: MSG_ID_BYTES, revision: 0, flags: 1, body }));
    // Empty body is a valid payload shape (empty text is rejected at encrypt, not parse).
    const parsed = parseDmV3Payload(buildDmV3Payload({ msgIdBytes: MSG_ID_BYTES, revision: 7, body: new Uint8Array(0) }));
    assert.equal(parsed.revision, 7);
    assert.equal(parsed.body.length, 0);
});

test('v3 unknown scheme: DM_V3_UNSUPPORTED before any decryption attempt', async () => {
    const a = await wcKeys(A);
    const b = await wcKeys(B);
    const fp = await senderKeyFingerprint(rawPublic(A));
    const key = await deriveDmV2Key(ALICE, BOB, a.privateKey, b.publicKey);
    const { envelope } = await encryptDmV3({
        plaintext: PLAINTEXT, fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, key, iv: IV, msgIdBytes: MSG_ID_BYTES,
    });
    const mutated = JSON.parse(JSON.stringify(envelope));
    mutated.encryption.keyMaterial = { scheme: 'fs1' };
    await assert.rejects(
        () => decryptDmV3({ envelope: mutated, senderKeyFp: fp, key }),
        (e) => e instanceof DmV3Error && e.code === 'DM_V3_UNSUPPORTED',
    );
    // Even with a garbage key: scheme is rejected first (no derivation oracle).
    const garbageKey = await crypto.webcrypto.subtle.importKey('raw', new Uint8Array(32), { name: 'AES-GCM' }, false, ['decrypt']);
    await assert.rejects(
        () => decryptDmV3({ envelope: mutated, senderKeyFp: fp, key: garbageKey }),
        (e) => e.code === 'DM_V3_UNSUPPORTED',
    );
});

test('v3 validate: header msgId present is invalid; v2 shape rejected by v3 validator and vice versa', () => {
    const fpBytes = Buffer.from(LIT.fp, 'hex');
    const env = buildDmV3Envelope({
        ciphertext: b64(new Uint8Array(18)), iv: IV, senderFp: fpBytes, senderId: ALICE, recipientId: BOB,
    });
    assert.equal(validateDmV3Envelope(env).version, 3);
    const withMsgId = JSON.parse(JSON.stringify(env));
    withMsgId.encryption.msgId = '0123456789abcdef';
    assert.throws(() => validateDmV3Envelope(withMsgId));
    const v2shape = JSON.parse(JSON.stringify(env));
    v2shape.encryption.version = 2;
    assert.throws(() => validateDmV3Envelope(v2shape));
});

test('v3 msgId: fresh mints are 16 bytes and encrypt defaults to revision 0', async () => {
    const a = await wcKeys(A);
    const b = await wcKeys(B);
    assert.equal(newDmV3MsgId().length, 16);
    assert.notDeepEqual(newDmV3MsgId(), newDmV3MsgId());
    const fp = await senderKeyFingerprint(rawPublic(A));
    const key = await deriveDmV2Key(ALICE, BOB, a.privateKey, b.publicKey);
    const { envelope, msgIdBytes, revision } = await encryptDmV3({
        plaintext: 'hi', fromUserId: ALICE, toUserId: BOB, senderKeyFp: fp, key,
    });
    assert.equal(msgIdBytes.length, 16);
    assert.equal(revision, 0);
    const dec = await decryptDmV3({ envelope, senderKeyFp: fp, key });
    assert.equal(dec.plaintext, 'hi');
    assert.deepEqual(dec.msgIdBytes, msgIdBytes);
});

test('static: no production send path calls a v2 DM encoder (12.2 sender switch)', () => {
    // v2 encoders may stay exported in crypto/messages for tests and legacy
    // fixtures until 12.3, but no production module may call them.
    const v2EncoderNames = /encryptDmTextV2|encryptDmAttachmentMetaV2|buildDmV2Content|buildDmV2AttachmentMetaContent/;
    const cryptoDir = path.join(ROOT, 'public/js/crypto/messages');
    const offenders = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js')) {
                if (full.startsWith(cryptoDir + path.sep)) continue;
                const rel = path.relative(ROOT, full);
                const source = fs.readFileSync(full, 'utf8');
                if (v2EncoderNames.test(source)) offenders.push(rel);
            }
        }
    };
    walk(path.join(ROOT, 'public/js'));
    assert.deepEqual(offenders, [], 'every production DM send path must use the v3 encoders');

    const dm = fs.readFileSync(path.join(ROOT, 'public/js/chat/dm.js'), 'utf8');
    assert.match(dm, /encryptDmTextV3\(/, 'text, reply and edit sends must use the v3 text encoder');
    assert.doesNotMatch(dm, /encryptDmTextV2/, 'dm.js must not call the legacy v2 text encoder');

    const att = fs.readFileSync(path.join(ROOT, 'public/js/media/attachment-e2ee.js'), 'utf8');
    assert.match(att, /encryptDmAttachmentMetaV3\(/, 'attachment metadata must use the v3 meta encoder');
    assert.match(att, /encryptDmCaptionV3\(/, 'attachment captions must use the v3 caption encoder');
    assert.doesNotMatch(att, /encryptDmTextV2|encryptDmAttachmentMetaV2/, 'attachment upload must not call v2 encoders');
});

/* ---------------------------------------------------------- 12.3: properties the deleted v2 suite pinned */

test('normalised: v3 ciphertext is re-encoded to canonical base64', () => {
    const fp = new Uint8Array(32).fill(7);
    const ciphertext = Buffer.from('hello');
    const canonical = ciphertext.toString('base64');
    assert.match(canonical, /=$/);
    const good = buildDmV3Envelope({
        ciphertext: canonical, iv: IV, senderFp: fp, senderId: ALICE, recipientId: BOB
    });
    for (const spelling of [canonical.replace(/=+$/, ''), canonical.slice(0, 4) + '\n' + canonical.slice(4)]) {
        const parsed = validateDmV3Envelope({
            ...good, encryption: { ...good.encryption, ciphertext: spelling }
        });
        assert.equal(parsed.ciphertext, canonical,
            `ciphertext spelling ${JSON.stringify(spelling)} must normalise to ${canonical}`);
    }
});

test('the four HKDF infos are distinct and none is a prefix of another', async () => {
    const { DM_V2_INFO_A2B, DM_V2_INFO_B2A } = await import('../public/js/crypto/messages/dm-v2.js');
    const { GROUP_KDM_INFO } = await import('../public/js/crypto/keys/key-derivation.js');
    const infos = {
        'DM directional a2b': DM_V2_INFO_A2B,
        'DM directional b2a': DM_V2_INFO_B2A,
        // The v1 info string, retired with the v1 envelope; pinned as a literal.
        'DM v1 (retired)': 'Wire-E2EE-v1',
        'Group KDM': new TextDecoder().decode(GROUP_KDM_INFO),
    };
    assert.equal(DM_V2_INFO_A2B.length, 19);
    assert.equal(DM_V2_INFO_B2A.length, 19);
    assert.equal(infos['DM v1 (retired)'].length, 12);
    assert.equal(infos['Group KDM'].length, 22);
    assert.equal(new Set(Object.values(infos)).size, 4, 'all four must be distinct');
    const entries = Object.entries(infos);
    for (const [an, av] of entries) {
        for (const [bn, bv] of entries) {
            if (an === bn) continue;
            assert.ok(!bv.startsWith(av), `${bn} ("${bv}") must not start with ${an} ("${av}")`);
        }
    }
});
