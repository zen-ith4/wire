// tests/dm-v2-attachments-server.test.mjs
//
// STEP 2A.3: real server, no browser. What the upload route now accepts and
// refuses:
//   - the v2 envelope shape for BOTH attachment_meta and the caption
//   - a v1 envelope in EITHER field is refused with DM_V1_REJECTED
//   - the server never alters a stored byte
//
// There is no per-recipient version floor any more: every recipient is
// treated identically (v2 accepted, v1 refused).

import './dm-attachments/_env.mjs';

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { startDmServer, createUser, postUpload, authGet } = await import('./dm-attachments/_harness.mjs');
const {
    encryptAttachmentStream,
    generateAttachmentKeyMaterial,
    streamBytesToBase64
} = await import('../public/js/crypto/messages/attachment-stream.js');

const DM_DIR = process.env.DM_UPLOAD_DIR;
let server, alice, bob, carol;

function v1Envelope(text) {
    return JSON.stringify({
        encryption: {
            version: 1,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12, 3).toString('base64'),
            ciphertext: Buffer.from(text, 'utf8').toString('base64')
        },
        senderId: 2,
        recipientId: 34
    });
}

/** A well-formed v2 envelope. Overrides let a test break one field on purpose. */
function v2Envelope(from, to, overrides = {}, msgId = '0123456789abcdef') {
    const enc = {
        version: 2,
        algorithm: 'AES-GCM',
        iv: Buffer.alloc(12, 5).toString('base64'),
        ciphertext: Buffer.from('aabbccdd', 'hex').toString('base64'),
        senderFp: Buffer.alloc(32, 7).toString('base64'),
        msgId
    };
    Object.assign(enc, overrides);
    const payload = { encryption: enc, senderId: from, recipientId: to };
    if (overrides.__dropSenderFp) delete payload.encryption.senderFp;
    if (overrides.__dropMsgId) delete payload.encryption.msgId;
    return JSON.stringify(payload);
}


function v3Envelope(from, to, overrides = {}) {
    const enc = {
        version: 3,
        algorithm: 'AES-GCM',
        iv: Buffer.alloc(12, 5).toString('base64'),
        ciphertext: Buffer.from('aabbccdd', 'hex').toString('base64'),
        senderFp: Buffer.alloc(32, 7).toString('base64'),
        keyMaterial: { scheme: 'ecdh-v2' }
    };
    Object.assign(enc, overrides);
    return JSON.stringify({ encryption: enc, senderId: from, recipientId: to });
}

/** A real encrypted STREAM file, exactly as production builds it. */
async function streamUpload() {
    const material = generateAttachmentKeyMaterial();
    const { blob } = await encryptAttachmentStream(new Blob([new Uint8Array(128)]), material);
    return {
        file: new File([blob], 'attachment.bin', { type: 'application/octet-stream' }),
        iv: streamBytesToBase64(material.baseIv)
    };
}

async function upload(peer, fields, extra = {}) {
    const s = await streamUpload();
    return postUpload(server, alice, peer.id, {
        file: s.file,
        fields: { attachment_iv: s.iv, ...fields, ...extra }
    });
}

async function dmJson(user, method, path, body) {
    const res = await globalThis.__nodeFetch(`${server.origin}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${user.token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
}

const rows = () => server.db.prepare('SELECT COUNT(*) AS c FROM direct_messages').get().c;
const rowOf = (id) => server.db.prepare(
    'SELECT id, content, attachment_meta, attachment_iv, attachment_path FROM direct_messages WHERE id = ?'
).get(id);
const fileCount = () => fs.readdirSync(DM_DIR).length;

before(async () => {
    server = await startDmServer();
    alice = await createUser(server, 'alice');
    bob = await createUser(server, 'bob');
    carol = await createUser(server, 'carol');
});

after(async () => {
    await server.stop();
    fs.rmSync(process.env.DB_PATH, { force: true });
});

// ---------------------------------------------------------------- accepted

test('12.3: a v2 meta AND a v2 caption are refused with DM_V2_REJECTED, nothing stored', async () => {
    const meta = v2Envelope(alice.id, carol.id);
    const caption = v2Envelope(alice.id, carol.id, {}, 'fedcba9876543210');
    const before = rows();

    const res = await upload(carol, { attachment_meta: meta, content: caption });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'DM_V2_REJECTED');
    assert.equal(rows(), before);
});

test('12.3: a v2 meta with NO caption is refused with DM_V2_REJECTED', async () => {
    const meta = v2Envelope(alice.id, carol.id, {}, 'aaaabbbbccccdddd');
    const before = rows();
    const res = await upload(carol, { attachment_meta: meta });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'DM_V2_REJECTED');
    assert.equal(rows(), before);
});

// ---------------------------------------------------------------- refused: the rule

test('12.3: a v2 meta is refused for a second recipient too', async () => {
    const meta = v2Envelope(alice.id, bob.id);
    const before = rows();

    const res = await upload(bob, { attachment_meta: meta });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'DM_V2_REJECTED');
    assert.equal(rows(), before);
});

test('12.3: a v2 caption is refused for a second recipient too', async () => {
    const meta = v2Envelope(alice.id, bob.id, {}, 'aaaabbbbccccddd1');
    const caption = v2Envelope(alice.id, bob.id, {}, '1111222233334444');
    const before = rows();

    const res = await upload(bob, { attachment_meta: meta, content: caption });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'DM_V2_REJECTED');
    assert.equal(rows(), before);
});

test('12.3: a v3 meta AND a v3 caption are stored verbatim for a recipient', async () => {
    const meta = v3Envelope(alice.id, carol.id);
    const caption = v3Envelope(alice.id, carol.id);
    const before = rows();

    const res = await upload(carol, { attachment_meta: meta, content: caption });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    assert.equal(rows(), before + 1);
    const row = rowOf(res.body.id);
    assert.equal(row.attachment_meta, meta, 'the server must not alter a stored meta byte');
    assert.equal(row.content, caption, 'the server must not alter a stored caption byte');
    assert.equal(JSON.parse(row.attachment_meta).encryption.version, 3);
    assert.equal(JSON.parse(row.content).encryption.version, 3);
});

// ---------------------------------------------------------------- refused: the shape

test('12.3: malformed v2 shapes are refused by version; a broken v3 shape by Invalid attachment_meta', async () => {
    const cases = [
        ['bad iv length', v2Envelope(alice.id, carol.id, { iv: Buffer.alloc(11, 1).toString('base64') }), null],
        ['missing senderFp', v2Envelope(alice.id, carol.id, { __dropSenderFp: true }), null],
        ['missing msgId', v2Envelope(alice.id, carol.id, { __dropMsgId: true }), null],
        ['version 3', v2Envelope(alice.id, carol.id, { version: 3 }), 'Invalid attachment_meta']
    ];
    for (const [label, meta, expected] of cases) {
        const before = rows();
        const res = await upload(carol, { attachment_meta: meta });
        assert.equal(res.status, 400, `${label}: must be refused`);
        if (expected) {
            assert.equal(res.body.error, expected, `${label}: wrong error`);
        } else {
            // Version-2 defects never reach shape validation: the frozen
            // v2 refusal (by version) fires first.
            assert.equal(res.body.code, 'DM_V2_REJECTED', `${label}: wrong code`);
        }
        assert.equal(rows(), before, `${label}: nothing may be stored`);
    }

    // Same for the caption slot: a v2 meta is refused by version first.
    const capBefore = rows();
    const capRes = await upload(carol, {
        attachment_meta: v2Envelope(alice.id, carol.id, {}, '5555666677778880'),
        content: v2Envelope(alice.id, carol.id, { version: 3 }, '5555666677778888')
    });
    assert.equal(capRes.status, 400);
    assert.equal(capRes.body.code, 'DM_V2_REJECTED');
    assert.equal(rows(), capBefore, 'nothing may be stored');
});

// ---------------------------------------------------------------- unchanged

test('2A.3: v1 in either field is refused for everyone with DM_V1_REJECTED, nothing stored, upload removed', async () => {
    const expected = {
        error: 'This message uses the legacy DM encryption format (v1), which is no longer accepted',
        code: 'DM_V1_REJECTED',
    };
    const cases = [
        ['v1 meta + v1 caption', () => ({ attachment_meta: v1Envelope('{"name":"legacy.png"}'), content: v1Envelope('legacy caption') })],
        ['v2 meta + v1 caption', (peer) => ({ attachment_meta: v2Envelope(alice.id, peer.id), content: v1Envelope('legacy caption') })],
        ['v1 meta + v2 caption', (peer) => ({ attachment_meta: v1Envelope('{"name":"legacy.png"}'), content: v2Envelope(alice.id, peer.id, {}, '2222333344445555') })],
    ];

    for (const peer of [bob, carol]) {
        for (const [label, makeFields] of cases) {
            const before = rows();
            const filesBefore = fileCount();
            const res = await upload(peer, makeFields(peer));
            assert.equal(res.status, 400, `${peer.name} ${label}: ${JSON.stringify(res.body)}`);
            assert.deepEqual(res.body, expected, `${peer.name} ${label}: wrong error body`);
            assert.equal(rows(), before, `${peer.name} ${label}: nothing may be stored`);

            const deadline = Date.now() + 3000;
            while (fileCount() !== filesBefore && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 25));
            }
            assert.equal(fileCount(), filesBefore, `${peer.name} ${label}: the refused upload must leave no file behind`);
        }
    }
});

test('2A.3: the recipient can read the row back through the normal history route', async () => {
    const meta = v3Envelope(alice.id, carol.id);
    const res = await upload(carol, { attachment_meta: meta, content: v3Envelope(alice.id, carol.id) });
    assert.equal(res.status, 200);

    const seen = await authGet(server, carol, `/api/dm/messages/${alice.id}/recent`);
    assert.equal(seen.status, 200);
    const body = await seen.json();
    const rowsOut = Array.isArray(body) ? body : body.messages;
    const found = rowsOut.find((m) => m.id === res.body.id);
    assert.ok(found, 'the uploaded row must come back in history');
    assert.equal(found.attachment_meta, meta);
});

// ---------------------------------------------------------------- R2: content cap
//
// The cap rejects, it never truncates. Every 413 here uses the same shared
// constant (config/dm-stream.js) and code.

test('R2: an over-cap text DM is refused with 413, nothing stored', async () => {
    const before = rows();
    // A well-formed v2 envelope addressed to bob.
    const content = v2Envelope(alice.id, bob.id, {
        ciphertext: Buffer.alloc(1600, 9).toString('base64'),
    });
    assert.ok(content.length > 2000);

    const res = await dmJson(alice, 'POST', '/api/dm/messages', {
        recipient_id: bob.id,
        content,
    });

    assert.equal(res.status, 413);
    assert.equal(res.body.code, 'DM_CONTENT_TOO_LONG');
    assert.match(res.body.error, /max 2000 characters/);
    assert.equal(rows(), before, 'nothing may be stored');
});

test('R2: an over-cap edit is refused with 413 and leaves the stored row unchanged', async () => {
    const original = v3Envelope(alice.id, bob.id);
    const sent = await dmJson(alice, 'POST', '/api/dm/messages', {
        recipient_id: bob.id,
        content: original,
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const id = sent.body.id;
    assert.ok(Number.isInteger(id));

    const res = await dmJson(alice, 'PATCH', `/api/dm/messages/${id}`, {
        content: 'x'.repeat(2001),
    });

    assert.equal(res.status, 413);
    assert.equal(res.body.code, 'DM_CONTENT_TOO_LONG');
    assert.equal(rowOf(id).content, original, 'the old row must not be truncated or partly overwritten');
});

test('R2: an over-cap encrypted-upload caption is refused with 413 and removes the upload', async () => {
    const before = rows();
    const filesBefore = fileCount();

    const res = await upload(carol, {
        attachment_meta: v2Envelope(alice.id, carol.id),
        content: 'x'.repeat(2001),
    });

    assert.equal(res.status, 413);
    assert.equal(res.body.code, 'DM_CONTENT_TOO_LONG');
    assert.equal(rows(), before, 'nothing may be stored');

    const deadline = Date.now() + 3000;
    while (fileCount() !== filesBefore && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(fileCount(), filesBefore, 'the refused upload must leave no file behind');
});