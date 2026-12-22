// tests/dm-v3-server.test.mjs
//
// Roadmap 12.1/12.3: the REAL server accepts only strict v3 envelope
// SHAPES on every route that stores encrypted DM text (text send, edit,
// attachment meta/caption); plaintext, malformed v3, and v1/v2 envelopes
// are refused (the DM_E2EE_TEXT_ENFORCED rollback switch no longer exists).
//
// 12.1 still sends v2 from the client; these requests are hand-built v3
// envelopes (no crypto is performed here: the server treats the envelope as
// opaque bytes once its shape is valid).

import './dm-attachments/_env.mjs';
import { TEST_ROOT } from './dm-attachments/_env.mjs';

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { startDmServer, postUpload } = await import('./dm-attachments/_harness.mjs');
const {
    encryptAttachmentStream,
    generateAttachmentKeyMaterial,
    streamBytesToBase64
} = await import('../public/js/crypto/messages/attachment-stream.js');
import { scheme3Credentials, KDF_ITERATIONS } from './helpers/scheme3.mjs';

let server;
let alice;
let bob;
let carol;

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

/** A well-formed v3 envelope (no header msgId; keyMaterial = ecdh-v2). */
function v3Envelope(from, to, overrides = {}) {
    const enc = {
        version: 3,
        algorithm: 'AES-GCM',
        iv: Buffer.alloc(12, 5).toString('base64'),
        ciphertext: Buffer.from('aabbccddee', 'hex').toString('base64'),
        senderFp: Buffer.alloc(32, 7).toString('base64'),
        keyMaterial: { scheme: 'ecdh-v2' },
    };
    Object.assign(enc, overrides);
    const payload = {
        encryption: enc,
        senderId: typeof from === 'object' ? from.id : from,
        recipientId: typeof to === 'object' ? to.id : to,
    };
    if (overrides.__noKeyMaterial) delete payload.encryption.keyMaterial;
    if (overrides.__headerMsgId) payload.encryption.msgId = overrides.__headerMsgId;
    if (overrides.__ephemeral) payload.encryption.keyMaterial = { scheme: 'ecdh-v2', ephemeralPublicKey: b64(new Uint8Array(32)) };
    if (overrides.__extraKeyMaterial) payload.encryption.keyMaterial = { scheme: 'ecdh-v2', extra: true };
    delete payload.encryption.__noKeyMaterial;
    delete payload.encryption.__headerMsgId;
    delete payload.encryption.__ephemeral;
    delete payload.encryption.__extraKeyMaterial;
    return JSON.stringify(payload);
}

function v2Envelope(from, to, msgId = '0123456789abcdef') {
    return JSON.stringify({
        encryption: {
            version: 2,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12, 2).toString('base64'),
            ciphertext: Buffer.from('aabbccddee', 'hex').toString('base64'),
            senderFp: Buffer.alloc(32, 3).toString('base64'),
            msgId,
        },
        senderId: from.id,
        recipientId: to.id,
    });
}

function v1Envelope(from, to) {
    return JSON.stringify({
        encryption: {
            version: 1,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12, 1).toString('base64'),
            ciphertext: Buffer.from('aabbccddee', 'hex').toString('base64'),
        },
        senderId: from.id,
        recipientId: to.id,
    });
}

const rowCount = () => server.db.prepare('SELECT COUNT(*) AS n FROM direct_messages').get().n;
const readRow = (id) => server.db.prepare(
    'SELECT id, content, attachment_meta, attachment_iv, edited_at FROM direct_messages WHERE id = ?'
).get(id);

async function http(method, path, { token, body } = {}) {
    const res = await globalThis.__nodeFetch(`${server.origin}${path}`, {
        method,
        headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
}

const send = (from, to, content) => http('POST', '/api/dm/messages', {
    token: from.token,
    body: { recipient_id: to.id, content },
});
const edit = (from, id, content) => http('PATCH', `/api/dm/messages/${id}`, {
    token: from.token,
    body: { content },
});

let regSeq = 0;
async function registered(name) {
    const username = `${name}${++regSeq}`;
    const c = scheme3Credentials(`pw-${username}-long-enough`);
    const reg = await http('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, auth_key: c.authKey, kdf_salt: c.salt, kdf_iterations: KDF_ITERATIONS },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await http('POST', '/api/auth/login', { body: { username, auth_key: c.authKey } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    return { token: login.body.token, id: login.body.id, name: username };
}

/** A real encrypted stream upload, with the given meta/caption fields. */
async function upload(peer, fields) {
    const material = generateAttachmentKeyMaterial();
    const { blob } = await encryptAttachmentStream(new Blob([new Uint8Array(128)]), material);
    return postUpload(server, alice, peer.id, {
        file: new File([blob], 'attachment.bin', { type: 'application/octet-stream' }),
        fields: { attachment_iv: streamBytesToBase64(material.baseIv), ...fields },
    });
}

before(async () => {
    server = await startDmServer();
    alice = await registered('v3srv-alice');
    bob = await registered('v3srv-bob');
    carol = await registered('v3srv-carol');
});

after(async () => {
    await server?.stop();
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

/* ================================================================
 * text send
 * ================================================================ */

test('send: a well-formed v3 envelope is accepted and stored byte-identically', async () => {
    const env = v3Envelope(alice, bob);
    const res = await send(alice, bob, env);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(readRow(res.body.id).content, env, 'the server must not rewrite a v3 envelope');
});

test('send: a v2 envelope is refused with DM_V2_REJECTED and nothing is stored (12.3)', async () => {
    const beforeRows = rowCount();
    const env = v2Envelope(alice, bob, 'feedfacecafebeef');
    const res = await send(alice, bob, env);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.deepEqual(res.body, {
        error: 'This message uses the legacy DM encryption format (v2), which is no longer accepted',
        code: 'DM_V2_REJECTED',
    });
    assert.equal(rowCount(), beforeRows);
});

const INVALID_V3 = [
    ['header msgId present', { __headerMsgId: '0123456789abcdef' }],
    ['missing keyMaterial', { __noKeyMaterial: true }],
    ['unknown scheme', { keyMaterial: { scheme: 'fs1' } }],
    ['ephemeralPublicKey with ecdh-v2', { __ephemeral: true }],
    ['extra keyMaterial member', { __extraKeyMaterial: true }],
    ['keyMaterial is a string', { keyMaterial: 'ecdh-v2' }],
    ['wrong algorithm', { algorithm: 'AES-CBC' }],
    ['iv is not 12 bytes', { iv: Buffer.alloc(11, 1).toString('base64') }],
    ['senderFp is not 32 bytes', { senderFp: Buffer.alloc(31, 1).toString('base64') }],
    ['empty ciphertext', { ciphertext: '' }],
];

function assertInvalidShape(label, overrides) {
    const env = v3Envelope(alice, bob, overrides);
    assert.equal(JSON.parse(env).encryption.version, 3, label);
    return env;
}

test('send: malformed v3 shapes are refused with 400 DM_NOT_ENCRYPTED and nothing is stored', async () => {
    for (const [label, overrides] of INVALID_V3) {
        const env = assertInvalidShape(label, overrides);
        const beforeRows = rowCount();
        const res = await send(alice, bob, env);
        assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.code, 'DM_NOT_ENCRYPTED', `${label}: wrong code`);
        assert.equal(rowCount(), beforeRows, `${label}: refused message must not be stored`);
    }
});

test('send: v1 is still refused unconditionally with DM_V1_REJECTED', async () => {
    const beforeRows = rowCount();
    const res = await send(alice, bob, v1Envelope(alice, bob));
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, {
        error: 'This message uses the legacy DM encryption format (v1), which is no longer accepted',
        code: 'DM_V1_REJECTED',
    });
    assert.equal(rowCount(), beforeRows);
});

test('send: leftover DM_E2EE_TEXT_ENFORCED=false changes nothing (plaintext, v2, invalid v3 and v1 refused; v3 accepted)', async () => {
    const previous = process.env.DM_E2EE_TEXT_ENFORCED;
    process.env.DM_E2EE_TEXT_ENFORCED = 'false';
    try {
        // The switch was removed in 12.3: setting it must have no effect.
        const plain = await send(alice, bob, 'plain text under leftover flag');
        assert.equal(plain.status, 400, JSON.stringify(plain.body));
        assert.equal(plain.body.code, 'DM_NOT_ENCRYPTED');
        const v2res = await send(alice, bob, v2Envelope(alice, bob, 'aaaabbbbccccdddd'));
        assert.equal(v2res.status, 400, JSON.stringify(v2res.body));
        assert.equal(v2res.body.code, 'DM_V2_REJECTED');

        // A malformed v3 must never be stored.
        for (const [label, overrides] of INVALID_V3) {
            const beforeRows = rowCount();
            const res = await send(alice, bob, assertInvalidShape(label, overrides));
            assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.body)}`);
            assert.equal(res.body.code, 'DM_NOT_ENCRYPTED', `${label}: wrong code`);
            assert.equal(rowCount(), beforeRows, `${label}: nothing may be stored`);
        }

        // A well-formed v3 is still accepted.
        const v3 = await send(alice, bob, v3Envelope(alice, bob));
        assert.equal(v3.status, 200, JSON.stringify(v3.body));
        assert.equal(JSON.parse(readRow(v3.body.id).content).encryption.version, 3);

        // And v1 remains refused unconditionally.
        const v1 = await send(alice, bob, v1Envelope(alice, bob));
        assert.equal(v1.status, 400);
        assert.equal(v1.body.code, 'DM_V1_REJECTED');
    } finally {
        if (previous === undefined) delete process.env.DM_E2EE_TEXT_ENFORCED;
        else process.env.DM_E2EE_TEXT_ENFORCED = previous;
    }
});

/* ================================================================
 * edit
 * ================================================================ */

test('edit: a v3 envelope replaces a message and is stored verbatim', async () => {
    const sent = await send(alice, bob, v3Envelope(alice, bob, { ciphertext: Buffer.from('original-content', 'utf8').toString('base64') }));
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const env = v3Envelope(alice, bob, { ciphertext: Buffer.from('edited-content', 'utf8').toString('base64') });

    const res = await edit(alice, sent.body.id, env);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const row = readRow(sent.body.id);
    assert.equal(row.content, env);
    assert.ok(row.edited_at, 'an accepted edit must mark the row edited');
});

test('edit: malformed v3 shapes are refused and leave the stored row byte-identical', async () => {
    const original = v3Envelope(alice, bob, { ciphertext: Buffer.from('5555-original', 'utf8').toString('base64') });
    const sent = await send(alice, bob, original);
    assert.equal(sent.status, 200);

    for (const [label, overrides] of INVALID_V3) {
        const res = await edit(alice, sent.body.id, v3Envelope(alice, bob, overrides));
        assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.code, 'DM_NOT_ENCRYPTED', `${label}: wrong code`);
        const row = readRow(sent.body.id);
        assert.equal(row.content, original, `${label}: stored row must stay byte-identical`);
        assert.equal(row.edited_at, null, `${label}: a refused edit must not mark the row edited`);
    }
});

test('edit: leftover DM_E2EE_TEXT_ENFORCED=false changes nothing (plaintext, malformed v3 and v1 edits refused)', async () => {
    const sent = await send(alice, bob, v3Envelope(alice, bob, { ciphertext: Buffer.from('9999-original', 'utf8').toString('base64') }));
    assert.equal(sent.status, 200);
    const original = readRow(sent.body.id).content;

    const previous = process.env.DM_E2EE_TEXT_ENFORCED;
    process.env.DM_E2EE_TEXT_ENFORCED = 'false';
    try {
        const plain = await edit(alice, sent.body.id, 'plain edit under leftover flag');
        assert.equal(plain.status, 400, JSON.stringify(plain.body));
        assert.equal(plain.body.code, 'DM_NOT_ENCRYPTED');
        assert.equal(readRow(sent.body.id).content, original);

        const bad = await edit(alice, sent.body.id, v3Envelope(alice, bob, { __headerMsgId: '0123456789abcdef' }));
        assert.equal(bad.status, 400, JSON.stringify(bad.body));
        assert.equal(bad.body.code, 'DM_NOT_ENCRYPTED');
        assert.equal(readRow(sent.body.id).content, original);

        const v1 = await edit(alice, sent.body.id, v1Envelope(alice, bob));
        assert.equal(v1.status, 400);
        assert.equal(v1.body.code, 'DM_V1_REJECTED');
        assert.equal(readRow(sent.body.id).content, original);

        const v2res = await edit(alice, sent.body.id, v2Envelope(alice, bob, '9999aaaabbbbcccc'));
        assert.equal(v2res.status, 400);
        assert.equal(v2res.body.code, 'DM_V2_REJECTED');
        assert.equal(readRow(sent.body.id).content, original);
    } finally {
        if (previous === undefined) delete process.env.DM_E2EE_TEXT_ENFORCED;
        else process.env.DM_E2EE_TEXT_ENFORCED = previous;
    }
});

/* ================================================================
 * attachment upload: meta and caption
 * ================================================================ */

test('upload: v3 meta and a v3 caption are accepted and stored verbatim', async () => {
    const meta = v3Envelope(alice, carol);
    const caption = v3Envelope(alice, carol);
    const beforeRows = rowCount();

    const res = await upload(carol, { attachment_meta: meta, content: caption });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(rowCount(), beforeRows + 1);
    const row = readRow(res.body.id);
    assert.equal(row.attachment_meta, meta);
    assert.equal(row.content, caption);
    assert.equal(JSON.parse(row.attachment_meta).encryption.version, 3);
    assert.equal(JSON.parse(row.content).encryption.version, 3);
});

test('upload: a v3 meta requires a v3 caption; missing caption refused, any v2 field refused with DM_V2_REJECTED', async () => {
    const v3Meta = v3Envelope(alice, carol);
    const v3Caption = v3Envelope(alice, carol);
    const v2Meta = v2Envelope(alice, carol, 'feedfacecafebeef');
    const v2Caption = v2Envelope(alice, carol, 'feedfacecafebeef');

    // Missing caption for a v3 meta: the pair-rule error.
    {
        const beforeRows = rowCount();
        const res = await upload(carol, { attachment_meta: v3Meta });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.error, 'Caption must be end-to-end encrypted');
        assert.equal(rowCount(), beforeRows);
    }

    // Any v2 field (meta or caption): the frozen v2 refusal, checked first.
    for (const [label, fields] of [
        ['v3 meta + v2 caption', { attachment_meta: v3Meta, content: v2Caption }],
        ['v2 meta + v3 caption', { attachment_meta: v2Meta, content: v3Caption }],
        ['v2 meta, no caption', { attachment_meta: v2Meta }],
        ['v2 meta + v2 caption', { attachment_meta: v2Meta, content: v2Caption }],
    ]) {
        const beforeRows = rowCount();
        const res = await upload(carol, fields);
        assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.code, 'DM_V2_REJECTED', `${label}: wrong code`);
        assert.equal(rowCount(), beforeRows, `${label}: nothing may be stored`);
    }

    // A v3 meta with its v3 caption is accepted (empty-plaintext captions
    // are indistinguishable shape-wise; the receiver still binds msgIds).
    const ok = await upload(carol, { attachment_meta: v3Meta, content: v3Caption });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(readRow(ok.body.id).attachment_meta, v3Meta);
    assert.equal(readRow(ok.body.id).content, v3Caption);
});

test('upload: malformed v3 meta or caption is refused and nothing is stored', async () => {
    const goodMeta = v3Envelope(alice, carol);
    const goodCaption = v3Envelope(alice, carol);

    for (const [label, overrides] of INVALID_V3) {
        const beforeRows = rowCount();
        const meta = v3Envelope(alice, carol, overrides);
        const resMeta = await upload(carol, { attachment_meta: meta });
        assert.equal(resMeta.status, 400, `meta ${label}: ${JSON.stringify(resMeta.body)}`);
        assert.equal(resMeta.body.error, 'Invalid attachment_meta', `meta ${label}: wrong error`);
        assert.equal(rowCount(), beforeRows, `meta ${label}: nothing may be stored`);

        const cap = v3Envelope(alice, carol, overrides);
        const resCap = await upload(carol, { attachment_meta: goodMeta, content: cap });
        assert.equal(resCap.status, 400, `caption ${label}: ${JSON.stringify(resCap.body)}`);
        assert.equal(resCap.body.error, 'Caption must be end-to-end encrypted', `caption ${label}: wrong error`);
        assert.equal(rowCount(), beforeRows, `caption ${label}: nothing may be stored`);
    }

    // A malformed v3 meta must not sneak through because the caption is fine.
    const res = await upload(carol, { attachment_meta: v3Envelope(alice, carol, { __ephemeral: true }), content: goodCaption });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'Invalid attachment_meta');
});

test('upload: v1 in either field is still refused with DM_V1_REJECTED; valid v3 passes with leftover flag set', async () => {
    const expected = {
        error: 'This message uses the legacy DM encryption format (v1), which is no longer accepted',
        code: 'DM_V1_REJECTED',
    };
    const previous = process.env.DM_E2EE_TEXT_ENFORCED;
    process.env.DM_E2EE_TEXT_ENFORCED = 'false';
    try {
        for (const fields of [
            { attachment_meta: v1Envelope(alice, carol), content: v3Envelope(alice, carol) },
            { attachment_meta: v3Envelope(alice, carol), content: v1Envelope(alice, carol) },
        ]) {
            const beforeRows = rowCount();
            const res = await upload(carol, fields);
            assert.equal(res.status, 400, JSON.stringify(res.body));
            assert.deepEqual(res.body, expected);
            assert.equal(rowCount(), beforeRows);
        }

        // Positive control: valid v3 uploads remain accepted.
        const ok = await upload(carol, { attachment_meta: v3Envelope(alice, carol), content: v3Envelope(alice, carol) });
        assert.equal(ok.status, 200, JSON.stringify(ok.body));
    } finally {
        if (previous === undefined) delete process.env.DM_E2EE_TEXT_ENFORCED;
        else process.env.DM_E2EE_TEXT_ENFORCED = previous;
    }
});
