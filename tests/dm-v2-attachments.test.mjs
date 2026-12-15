// tests/dm-v2-attachments.test.mjs
//
// STEP 2A.4: the DM attachment client path. REAL Express + Socket.IO + SQLite
// server and REAL client code (jsdom actors running the unmodified public/js
// modules, real session crypto). No mocks, no spies on the code under test.
//
// What is pinned here:
//   - the seam: the REAL prepare function's output is accepted by the REAL
//     server, and the REAL receive path opens what came back
//   - no version selection any more: every peer gets v2 for BOTH meta and caption
//   - the peer-key gate runs BEFORE the file is read or encoded
//   - a v2 caption over the server's 2000-char cap is refused client-side
//   - a text envelope can never be opened as attachment meta, or the reverse
//   - decryptDmTextV2 refuses a non-v2 payload before any key work
//   - nothing imports the deleted encryptAttachmentForDm/decryptAttachmentForDm
//
// There is no per-recipient version floor any more, so nothing can select
// v1 for one peer and v2 for another.

import './dm-attachments/_env.mjs';

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { startDmServer, createUser, authGet, captionBindingForRow, captionEnvelopeInfoForRow } = await import('./dm-attachments/_harness.mjs');
const {
    decryptAttachmentStream
} = await import('../public/js/crypto/messages/attachment-stream.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let server, alice, bob, carol;

function bytesPattern(n, seed = 1) {
    const out = new Uint8Array(n);
    let x = seed;
    for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out[i] = x >>> 16; }
    return out;
}

/** The REAL client prepare function, run in the sender's own module graph. */
async function prepare(sender, peer, { bytes, name = 'file.bin', mime = 'application/octet-stream', caption = '', isVoice = false, replyToId = 0 }) {
    sender.actor.use();
    const e2ee = await sender.actor.importModule('media/attachment-e2ee.js');
    const file = new sender.actor.window.File([bytes], name, { type: mime });
    const prepared = await e2ee.prepareDmAttachmentUpload({
        file, caption, isVoice, senderId: sender.id, recipientId: peer.id, replyToId
    });
    return { ...prepared, e2ee };
}

async function send(sender, peer, opts) {
    const prepared = await prepare(sender, peer, opts);
    const form = new FormData();
    form.append('file', prepared.file, prepared.file.name);
    form.append('recipient_id', String(peer.id));
    for (const [k, v] of Object.entries(prepared.fields)) form.append(k, v);
    if (opts.replyToId) form.append('reply_to_id', String(opts.replyToId));
    const res = await globalThis.__nodeFetch(`${server.origin}/api/dm/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sender.token}` },
        body: form
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { prepared, status: res.status, body };
}

/** The REAL recipient-side path on a real stored row. */
async function receive(recipient, sender, row) {
    recipient.actor.use();
    const e2ee = await recipient.actor.importModule('media/attachment-e2ee.js');
    const binding = await captionBindingForRow(recipient, sender.id, row);
    const msg = await e2ee.applyAttachmentMeta(row, sender.id, 'dm', binding);
    let blob = null;
    let error = null;
    if (!msg.attachment_unreadable) {
        const res = await authGet(server, recipient, `/api/dm/attachments/${row.id}?download=1`);
        const secret = e2ee.getAttachmentSecret('dm', row.id);
        try {
            blob = await decryptAttachmentStream(new Uint8Array(await res.arrayBuffer()), secret.rawKey, secret.baseIv, msg.attachment_mime);
        } catch (e) { error = e; }
    }
    return { msg, blob, error, e2ee };
}

const stored = (id) => server.db.prepare(
    'SELECT id, content, attachment_meta, reply_to_id FROM direct_messages WHERE id = ?'
).get(id);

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

// ---------------------------------------------------------------- seam

test('2A.4 seam: the real prepare output is accepted by the real server and the real receive path opens it', async () => {
    const bytes = bytesPattern(4096, 3);
    const sent = await send(alice, carol, { bytes, name: 'report.bin', caption: 'the quarterly report', mime: 'application/zip' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));

    const row = stored(sent.body.id);
    assert.equal(JSON.parse(row.attachment_meta).encryption.version, 3);
    assert.equal(JSON.parse(row.content).encryption.version, 3);

    const { msg, blob, error } = await receive(carol, alice, row);
    assert.equal(error, null);
    assert.equal(msg.attachment_name, 'report.bin');
    assert.equal(msg.attachment_mime, 'application/zip');
    assert.equal(msg.attachment_e2ee, true);
    assert.equal(msg.attachment_unreadable, undefined);
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
});

// ---------------------------------------------------------------- 12.2: v3 for everyone

test('12.2: a peer gets v3 meta and a v3 caption with ONE fresh msgId at revision 0', async () => {
    const sent = await send(alice, bob, { bytes: bytesPattern(64, 9), name: 'modern.bin', caption: 'modern caption' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));

    const row = stored(sent.body.id);
    const meta = JSON.parse(row.attachment_meta);
    const caption = JSON.parse(row.content);
    assert.equal(meta.encryption.version, 3);
    assert.equal(caption.encryption.version, 3);
    assert.equal('msgId' in meta.encryption, false, 'v3 has no header msgId');
    assert.equal('msgId' in caption.encryption, false, 'v3 has no header msgId');
    assert.equal(meta.encryption.keyMaterial.scheme, 'ecdh-v2');
    assert.equal(caption.encryption.keyMaterial.scheme, 'ecdh-v2');
    assert.notEqual(meta.encryption.iv, caption.encryption.iv);

    // The caption opens as v3 revision 0; the meta opens ONLY with that
    // caption's authenticated msgId, which proves the sender used one msgId for
    // both envelopes.
    const info = await captionEnvelopeInfoForRow(bob, alice.id, row);
    assert.equal(info.version, 3);
    assert.equal(info.revision, 0);
    const binding = { captionVersion: info.version, expectedMsgIdHex: info.msgIdHex };
    bob.actor.use();
    const e2ee = await bob.actor.importModule('media/attachment-e2ee.js');
    const opened = await e2ee.decryptAttachmentMetaEnvelope(row.attachment_meta, alice.id, {
        replyToId: row.reply_to_id || 0,
        rowId: row.id,
        ...binding,
    });
    assert.ok(opened, 'the meta must open with the caption msgId');
    const wrong = await e2ee.decryptAttachmentMetaEnvelope(row.attachment_meta, alice.id, {
        replyToId: row.reply_to_id || 0,
        rowId: row.id,
        captionVersion: 3,
        expectedMsgIdHex: '00'.repeat(16),
    });
    assert.equal(wrong, null, 'a different caption msgId must not open the meta');
});

test('12.2: another peer also gets v3 meta and v3 caption, with a fresh msgId', async () => {
    const sent = await send(alice, carol, { bytes: bytesPattern(64, 10), name: 'fresh.bin', caption: 'fresh caption' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));

    const row = stored(sent.body.id);
    const meta = JSON.parse(row.attachment_meta);
    const caption = JSON.parse(row.content);
    assert.equal(meta.encryption.version, 3);
    assert.equal(caption.encryption.version, 3);
    assert.equal('msgId' in meta.encryption, false);
    assert.equal('msgId' in caption.encryption, false);
    // Two envelopes, two different ivs: the replay key must not collide.
    assert.notEqual(meta.encryption.iv, caption.encryption.iv);

    const info = await captionEnvelopeInfoForRow(carol, alice.id, row);
    assert.equal(info.version, 3);
    assert.equal(info.revision, 0);
});

test('12.2: a caption-less attachment still carries an empty v3 caption envelope', async () => {
    const sent = await send(alice, bob, { bytes: bytesPattern(16, 12), name: 'no-caption.bin', caption: '' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const row = stored(sent.body.id);
    assert.equal(JSON.parse(row.attachment_meta).encryption.version, 3);
    assert.equal(JSON.parse(row.content).encryption.version, 3, 'the caption envelope is mandatory');
    const info = await captionEnvelopeInfoForRow(bob, alice.id, row);
    assert.equal(info.version, 3);
    assert.equal(info.revision, 0);
});

// ---------------------------------------------------------------- ordering

/**
 * Records when the File is read. jsdom's Storage is Proxy-backed, so an
 * instance-level localStorage patch is never seen by the module under test;
 * ordering is therefore proven through the File instead.
 */
function instrumentedFile(actor, bytes, timeline) {
    const file = new actor.window.File([bytes], 'ordered.bin', { type: 'application/octet-stream' });
    const origArrayBuffer = file.arrayBuffer.bind(file);
    Object.defineProperty(file, 'arrayBuffer', {
        configurable: true,
        value: () => { timeline.push('read:arrayBuffer'); return origArrayBuffer(); }
    });
    const origSlice = file.slice.bind(file);
    Object.defineProperty(file, 'slice', {
        configurable: true,
        value: (...a) => { timeline.push('read:slice'); return origSlice(...a); }
    });
    return file;
}

// The ordering proof is the test below: a gate that FAILS must leave the file
// untouched, which can only hold if the version decision runs before any file
// work. An earlier leg of this tried to prove the same thing by intercepting the
// actor's fetch and asserting the peer-version call came first; it was removed
// because the actor installs its fetch in a context the test cannot wrap (two
// attempts, both saw an empty timeline). Reported rather than papered over.

test('2A.4: the peer-key gate runs before ANY file work - a failed gate leaves the file untouched', async () => {
    // resolveDmAttachmentVersion() is now only the peer-key gate (there is no
    // version to choose), and prepareDmAttachmentUpload runs it before touching
    // the file. The ORDERING is what is testable, and it is what this pins.
    alice.actor.use();
    const e2ee = await alice.actor.importModule('media/attachment-e2ee.js');
    const timeline = [];
    const file = instrumentedFile(alice.actor, bytesPattern(256, 6), timeline);

    // An invalid peer id makes the peer-key gate throw before any file work.
    await assert.rejects(
        () => e2ee.prepareDmAttachmentUpload({
            file, caption: 'x', isVoice: false, senderId: alice.id, recipientId: 0, replyToId: 0
        }),
        /Invalid user ID/
    );
    assert.deepEqual(timeline, [], `nothing may be read when the gate refuses (timeline: ${timeline.join(' -> ')})`);
});

// ---------------------------------------------------------------- caption cap

test('2B-isVoice: isVoice: true is carried in the v3 meta (node, no recorder)', async () => {
    const sent = await send(alice, carol, { bytes: bytesPattern(64, 23), name: 'voice.webm', mime: 'audio/webm', isVoice: true });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const row = stored(sent.body.id);
    const meta = JSON.parse(row.attachment_meta);
    assert.equal(meta.encryption.version, 3);
    const binding = await captionBindingForRow(carol, alice.id, row);
    carol.actor.use();
    const e2ee = await carol.actor.importModule('media/attachment-e2ee.js');
    const parsed = await e2ee.decryptAttachmentMetaEnvelope(row.attachment_meta, alice.id, { replyToId: row.reply_to_id || 0, rowId: row.id, ...binding });
    assert.equal(parsed.isVoice, true, 'isVoice must survive the v3 round trip');
    assert.equal(parsed.name, 'voice.webm');
});

test('12.2: a caption over the server cap is refused client-side, before any upload', async () => {
    const long = 'x'.repeat(2100);
    alice.actor.use();
    const e2ee = await alice.actor.importModule('media/attachment-e2ee.js');
    const file = new alice.actor.window.File([bytesPattern(32, 7)], 'cap.bin', { type: 'application/octet-stream' });
    await assert.rejects(
        () => e2ee.prepareDmAttachmentUpload({
            file, caption: long, isVoice: false, senderId: alice.id, recipientId: carol.id, replyToId: 0
        }),
        (e) => e && e.code === 'DM_V2_TOO_LARGE',
        'an over-cap v2 caption must be refused like text is'
    );
});

// ---------------------------------------------------------------- reply binding

test('12.2: the meta AAD binds replyToId - the wrong stored value does not open', async () => {
    const sent = await send(alice, carol, { bytes: bytesPattern(48, 11), name: 'reply.bin', replyToId: 4242 });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const row = stored(sent.body.id);
    const binding = await captionBindingForRow(carol, alice.id, row);

    carol.actor.use();
    const e2ee = await carol.actor.importModule('media/attachment-e2ee.js');
    const peerId = alice.id;

    // The real stored reply_to_id opens it.
    const ok = await e2ee.decryptAttachmentMetaEnvelope(row.attachment_meta, peerId, { replyToId: 4242, rowId: row.id, ...binding });
    assert.ok(ok, 'the real reply target must open the meta');
    assert.equal(ok.name, 'reply.bin');

    // A re-pointed reply does not: the server's answer is null (the caller turns
    // that into the "Attachment unavailable" placeholder), never a throw.
    const tampered = await e2ee.decryptAttachmentMetaEnvelope(row.attachment_meta, peerId, { replyToId: 9999, rowId: row.id, ...binding });
    assert.equal(tampered, null, 'a re-pointed reply must not open');

    // And applyAttachmentMeta turns that into the placeholder, nothing else changes.
    const msg = await e2ee.applyAttachmentMeta({ ...row, id: row.id, reply_to_id: 9999 }, peerId, 'dm', binding);
    assert.equal(msg.attachment_unreadable, true);
    assert.equal(msg.attachment_name, 'Attachment unavailable');
});

// ---------------------------------------------------------------- type confusion

test('2A.4: a TEXT v2 envelope in the meta slot becomes the placeholder, never a message', async () => {
    const sent = await send(alice, carol, { bytes: bytesPattern(48, 13), name: 'type-confusion.bin', caption: 'secret text' });
    assert.equal(sent.status, 200);
    const row = stored(sent.body.id);

    // Put the caption's TEXT envelope into the attachment_meta slot.
    const confused = { ...row, attachment_meta: row.content };
    const { msg } = await receive(carol, alice, confused);
    assert.equal(msg.attachment_unreadable, true);
    assert.equal(msg.attachment_name, 'Attachment unavailable');
    assert.equal(msg.attachment_mime, 'application/octet-stream');
});

test('2A.4: decryptDmTextV2 refuses a non-v2 payload before any key work', async () => {
    carol.actor.use();
    const crypto = await carol.actor.importModule('crypto/messages/message-crypto.js');
    const row = stored((await send(alice, carol, { bytes: bytesPattern(16, 17), caption: 'no context' })).body.id);
    const payload = JSON.parse(row.content);
    payload.encryption.version = 1;
    await assert.rejects(
        () => crypto.decryptDmTextV2(payload, alice.id, { replyToId: 0, rowId: row.id }),
        (e) => e && e.code === 'DM_ENVELOPE_UNSUPPORTED'
    );
});

test('2A.4: an attachment-meta envelope cannot be opened as a text message', async () => {
    const sent = await send(alice, carol, { bytes: bytesPattern(16, 19), caption: 'swapped' });
    const row = stored(sent.body.id);
    carol.actor.use();
    const crypto = await carol.actor.importModule('crypto/messages/message-crypto.js');
    // The TEXT slot holding the meta envelope: refused by the AEAD (dm-att-v2
    // label in the AAD), not opened as a caption.
    await assert.rejects(
        () => crypto.decryptDmTextV2(JSON.parse(row.attachment_meta), alice.id, { replyToId: 0, rowId: row.id }),
        (e) => /auth/i.test(String(e && e.name)) || /auth/i.test(String(e && e.message)) || e && e.name === 'OperationError'
    );
});

// ---------------------------------------------------------------- dead code

test('2A.4: nothing imports the dead encryptAttachmentForDm / decryptAttachmentForDm', () => {
    const files = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (/\.(js|mjs|cjs)$/.test(entry.name)) files.push(full);
        }
    };
    for (const dir of ['public', 'controllers', 'services', 'routes', 'utils', 'middleware', 'config', 'database']) {
        const full = path.join(ROOT, dir);
        if (fs.existsSync(full)) walk(full);
    }

    const re = /import\s*\{[^}]*\b(?:encryptAttachmentForDm|decryptAttachmentForDm)\b[^}]*\}\s*from|require\(\s*['"][^'"]*attachment-crypto[^'"]*['"]\s*\)\s*\.\s*(?:encryptAttachmentForDm|decryptAttachmentForDm)/;
    const offenders = files.filter((f) => re.test(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(offenders, [], 'attachment-crypto.js DM helpers must stay deleted');
});