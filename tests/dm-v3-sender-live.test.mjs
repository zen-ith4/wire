// tests/dm-v3-sender-live.test.mjs
//
// ROADMAP 12.2 live evidence, against a REAL server and REAL Chromium pages
// with REAL v3 composers (no page-side fixture envelopes):
//
//   E1. Alice sends a v3 text, edits it (same msgId, revision 1), Bob's device
//       opens revision 1, then the pre-edit revision-0 ciphertext is restored in
//       the throwaway DB OFFLINE. After a reload Bob's device must REFUSE it
//       (DM_V3_STALE_REVISION -> "Unable to decrypt"), not show the old text.
//   E2. Alice sends two real v3 attachments. Bob's device opens both (records
//       each authenticated msgId binding). The DB then swaps the caption of one
//       row onto the other, and separately the meta of one row onto the other,
//       while offline. After a reload both rows must refuse the mismatched pair
//       ("Attachment unavailable"), not pair a caption with another file.
//
// Plus the normal path in the same real stack: conversation, edit, attachment,
// reply to an attachment, and reload on both sides.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    startRealServer,
    newUserPage,
    closeUserBrowsers,
    openDmUi,
    registerUser,
    loginUi,
    PASSWORD,
} from './_acceptance-harness.mjs';
import { Database, cleanupTmp, tmpDir, FIXTURE_DB } from './credentials/_fixture.mjs';
import { sendComposerMessage } from './_dm-ui-helpers.mjs';

const PLACEHOLDER = 'Unable to decrypt';
const UNAVAILABLE = 'Attachment unavailable';
const AN = 'mv3livea';
const BN = 'mv3liveb';

let workDir = null;
let dbPath = null;
let server = null;
let PAIR = null;

async function pollUntil(probe, { timeout = 30000, step = 100, what = 'a condition' } = {}) {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
        last = await probe();
        if (last) return last;
        await new Promise((r) => setTimeout(r, step));
    }
    throw new Error(`timed out after ${timeout}ms waiting for ${what}; last probe ${JSON.stringify(last)}`);
}

async function reloadAndUnlock(page) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const locked = await page.waitForSelector('#unlock-password', { timeout: 20000 }).then(() => true, () => false);
    if (locked) {
        await page.waitForFunction(() => {
            const f = document.getElementById('unlock-form');
            return !!f && typeof f.onsubmit === 'function';
        }, { timeout: 20000 });
        await page.type('#unlock-password', PASSWORD);
        await page.evaluate(() => document.getElementById('unlock-form').requestSubmit());
    }
    await page.waitForSelector('.nav-link[data-view="messages"]', { timeout: 60000 });
    await pollUntil(() => page.evaluate(async () => !!(await import('/js/crypto/identity-service.js')).getCurrentIdentity()), {
        what: 'the identity to be unlocked again',
    });
}

const withDb = (fn) => {
    const db = new Database(dbPath, { readonly: false });
    try { return fn(db); } finally { db.close(); }
};
const readDb = (sql, ...args) => {
    const db = new Database(dbPath, { readonly: true });
    try { return db.prepare(sql).get(...args); } finally { db.close(); }
};
const maxDmId = () => Number(readDb('SELECT COALESCE(MAX(id), 0) AS m FROM direct_messages').m);

const threadText = (page) => page.evaluate(() => document.getElementById('dm-messages')?.textContent || '');
const placeholderCount = (page) => page.evaluate((ph) =>
    [...document.querySelectorAll('#dm-messages .chat-msg')]
        .filter((el) => (el.querySelector('.chat-bubble')?.textContent || '').trim() === ph).length, PLACEHOLDER);

const recentRows = (page, peerId) => page.evaluate(async (id) => {
    const { api } = await import('/js/core/api.js');
    const res = await api(`/api/dm/messages/${id}/recent`);
    const rows = Array.isArray(res) ? res : (res?.messages || []);
    return rows.map((r) => ({
        id: Number(r.id),
        sender_id: Number(r.sender_id),
        recipient_id: Number(r.recipient_id),
        reply_to_id: r.reply_to_id == null ? null : Number(r.reply_to_id),
        content: r.content,
    }));
}, peerId);

const rowEnvelopeInfo = (page, peerId, row) => page.evaluate(async ({ peerId, row }) => {
    const mc = await import('/js/crypto/messages/message-crypto.js');
    let info = null;
    const plaintext = await mc.decryptDmTextV2(JSON.parse(row.content), peerId, {
        replyToId: row.reply_to_id || 0,
        rowId: row.id,
        onEnvelopeInfo: (v) => { info = v; },
    });
    return { plaintext, info };
}, { peerId, row });

async function sendOnce(page, text) {
    await page.type('#dm-input', text);
    await sendComposerMessage(page);
}

async function stageAndSend(page, filePath, caption) {
    const before = await page.$$eval('#dm-thread .chat-msg', (e) => e.length);
    await (await page.$('#dm-file-input')).uploadFile(filePath);
    await page.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
    if (caption) await page.type('#dm-input', caption);
    await page.evaluate(() => window.sendDm());
    await page.waitForFunction((n) => document.querySelectorAll('#dm-thread .chat-msg').length > n, { timeout: 30000 }, before);
}

async function freshPair() {
    await withDb((db) => db.prepare('DELETE FROM direct_messages').run());
    await reloadAndUnlock(PAIR.a.page);
    await reloadAndUnlock(PAIR.b.page);
    await openDmUi(PAIR.a.page, PAIR.bid, PAIR.bn);
    await openDmUi(PAIR.b.page, PAIR.aid, PAIR.an);
    await pollUntil(() => page2TextEmpty(PAIR.a.page) && page2TextEmpty(PAIR.b.page), { what: 'both threads to be empty' });
    return PAIR;
}
const page2TextEmpty = (page) => page.evaluate(() => document.querySelectorAll('#dm-messages .chat-msg').length === 0);

before(async () => {
    workDir = tmpDir();
    dbPath = path.join(workDir, 'wire.db');
    fs.copyFileSync(FIXTURE_DB, dbPath);
    const { runMigrations } = await import('../database/migrations.js');
    const db0 = new Database(dbPath, { readonly: false }); runMigrations(db0); db0.close();
    server = await startRealServer({
        work: workDir,
        extraEnv: { DB_PATH: dbPath, LOADTEST_DISABLE_RATE_LIMITS: 'true' },
    });
    await withDb((db) => db.prepare('DELETE FROM direct_messages').run());
    await registerUser(server.origin, AN);
    await registerUser(server.origin, BN);
    const a = await newUserPage(); const b = await newUserPage();
    await loginUi(a.page, server.origin, AN);
    await loginUi(b.page, server.origin, BN);
    const ids = await Promise.all([
        a.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id),
        b.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id),
    ]);
    PAIR = { a, b, an: AN, bn: BN, aid: ids[0], bid: ids[1] };
});

after(async () => {
    await closeUserBrowsers();
    if (server) await server.stop();
    cleanupTmp();
});

// ===================================================================== E1
test('E1. pre-edit v3 ciphertext restored offline is REFUSED by a device that already opened the newer revision', { timeout: 240000 }, async () => {
    const { a, b, aid, bid } = await freshPair();

    // The normal path first, with REAL composers.
    const m0 = maxDmId();
    await sendOnce(a.page, 'e1-original');
    await pollUntil(async () => (await threadText(b.page)).includes('e1-original'), { what: 'bob to read the original text' });
    const [original] = await recentRows(a.page, bid);
    assert.equal(JSON.parse(original.content).encryption.version, 3, 'the sender must emit a v3 envelope');
    const originalContent = original.content;
    const originalOpened = await rowEnvelopeInfo(b.page, aid, original);
    assert.equal(originalOpened.info.revision, 0);
    const originalMsgId = originalOpened.info.msgIdHex;

    // Edit through the real UI: SAME row, same msgId, revision 1, fresh IV.
    await a.page.evaluate((id) => window.editDmMessage(id), original.id);
    await pollUntil(() => a.page.evaluate(() => !!document.querySelector('.is-editing')), { what: 'the edit state to engage' });
    await a.page.evaluate(() => {
        const i = document.getElementById('dm-input');
        i.value = 'e1-edited';
        i.dispatchEvent(new Event('input', { bubbles: true }));
        window.sendDm();
    });
    const edited = await pollUntil(async () => {
        const row = readDb('SELECT id, content FROM direct_messages WHERE id = ?', original.id);
        if (!row || JSON.parse(row.content).encryption.version !== 3) return null;
        if (row.content === originalContent) return null;
        const opened = await rowEnvelopeInfo(a.page, bid, row);
        return opened.info.revision === 1 ? { row, opened } : null;
    }, { what: 'the edit to land as revision 1 in the same row' });
    assert.equal(edited.opened.info.msgIdHex, originalMsgId, 'the edit must keep the msgId');
    assert.equal(edited.opened.plaintext, 'e1-edited');
    assert.equal((await recentRows(a.page, bid)).length, 1, 'the edit must not create a second row');

    // Bob's device opens revision 1 (and the replay/revision store records it).
    await pollUntil(async () => (await threadText(b.page)).includes('e1-edited'), { what: 'bob to receive revision 1' });
    const bobSaw = await rowEnvelopeInfo(b.page, aid, edited.row);
    assert.equal(bobSaw.info.revision, 1, 'bob must have opened revision 1 before the restore');

    // OFFLINE: put the pre-edit ciphertext back into the throwaway DB.
    const changes = withDb((db) => db.prepare('UPDATE direct_messages SET content = ? WHERE id = ?').run(originalContent, original.id).changes);
    assert.equal(changes, 1);

    // Same device, same localStorage revision store, after a reload.
    await reloadAndUnlock(b.page);
    await openDmUi(b.page, aid, AN);
    await pollUntil(async () => (await placeholderCount(b.page)) === 1, { what: 'bob to refuse the rolled-back revision' });
    const text = await threadText(b.page);
    assert.ok(!text.includes('e1-original'), 'the rolled-back pre-edit plaintext must NOT be shown');
    assert.ok(!text.includes('e1-edited'), 'the row is the restored ciphertext, so the edited text is gone too');
    assert.equal(await placeholderCount(b.page), 1, 'exactly one row must render "Unable to decrypt"');

    void m0;
});

// ===================================================================== E2
test('E2. offline caption/meta swaps between REAL v3 attachments are REFUSED by a device that opened the originals', { timeout: 240000 }, async () => {
    const { a, b, aid, bid } = await freshPair();
    const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'v3livefx-'));
    const f1 = path.join(fx, 'first.bin'); fs.writeFileSync(f1, Buffer.from('first bytes'));
    const f2 = path.join(fx, 'second.bin'); fs.writeFileSync(f2, Buffer.from('second bytes'));
    try {
        await stageAndSend(a.page, f1, 'cap-first');
        await pollUntil(async () => (await threadText(b.page)).includes('cap-first'), { what: 'bob to read the first attachment caption' });
        await stageAndSend(a.page, f2, 'cap-second');
        await pollUntil(async () => (await threadText(b.page)).includes('cap-second'), { what: 'bob to read the second attachment caption' });
        await pollUntil(() => b.page.evaluate(() => document.querySelectorAll('.chat-attachment-name').length === 2), { what: 'bob to decode both attachment metas' });

        const att = () => {
            const db = new Database(dbPath, { readonly: true });
            try {
                return db.prepare('SELECT id, content, attachment_meta FROM direct_messages WHERE attachment_meta IS NOT NULL ORDER BY id ASC').all();
            } finally { db.close(); }
        };
        const [r1, r2] = att();
        assert.ok(r1 && r2, 'two real v3 attachment rows must exist');
        assert.equal(JSON.parse(r1.attachment_meta).encryption.version, 3);
        assert.equal(JSON.parse(r2.attachment_meta).encryption.version, 3);
        assert.equal(JSON.parse(r1.content).encryption.version, 3);
        assert.equal(JSON.parse(r2.content).encryption.version, 3);
        assert.equal('msgId' in JSON.parse(r1.attachment_meta).encryption, false, 'v3 has no cleartext msgId to compare');

        const opened1 = await rowEnvelopeInfo(b.page, aid, { id: r1.id, content: r1.content, reply_to_id: null });
        const opened2 = await rowEnvelopeInfo(b.page, aid, { id: r2.id, content: r2.content, reply_to_id: null });
        assert.equal(opened1.info.revision, 0);
        assert.equal(opened2.info.revision, 0);
        assert.notEqual(opened1.info.msgIdHex, opened2.info.msgIdHex);

        // Reply to an attachment through the real composer; the quote carries
        // the parent attachment caption (normal path in the same stack).
        const reply = await recentRows(a.page, bid);
        const parent = reply.find((r) => r.id === r2.id);
        assert.ok(parent);
        await pollUntil(() => a.page.evaluate((id) => {
            window.replyToDmMessage(id);
            return !!document.querySelector('#dm-reply-preview.active .reply-preview-body');
        }, parent.id), { what: 'the composer to enter reply mode for the attachment' });
        await sendOnce(a.page, 'reply-to-second-attachment');
        await pollUntil(async () => {
            const t = await threadText(b.page);
            return t.includes('reply-to-second-attachment') && t.includes('cap-second');
        }, { what: 'bob to see the reply and its attachment-caption quote' });

        // E2a: same row, caption from the FIRST attachment, meta still its own.
        // The caption envelope was already opened at row 1, so the replay check
        // fires before the binding check; either way the row must be REFUSED and
        // must not pair frame 1's caption with frame 2's meta/file.
        const changesA = withDb((db) => db.prepare('UPDATE direct_messages SET content = ? WHERE id = ?').run(r1.content, r2.id).changes);
        assert.equal(changesA, 1);
        await reloadAndUnlock(b.page);
        await openDmUi(b.page, aid, AN);
        await pollUntil(async () => (await placeholderCount(b.page)) >= 1 || (await threadText(b.page)).includes(UNAVAILABLE), {
            what: 'bob to refuse the swapped caption',
        });
        const refusedRows = await b.page.evaluate(() => [...document.querySelectorAll('#dm-messages .chat-msg')]
            .map((m) => m.textContent)
            .filter((t) => /Unable to decrypt|Attachment unavailable/.test(t)));
        assert.ok(refusedRows.length >= 1, 'a v3 meta + another row\'s v3 caption must render a refusal placeholder');
        assert.ok(refusedRows.every((t) => !/cap-first/.test(t)), 'the other frame\'s caption must not be paired and shown on the refused row');

        // E2b: restore the right caption, then swap only the META.
        withDb((db) => db.prepare('UPDATE direct_messages SET content = ?, attachment_meta = ? WHERE id = ?').run(r2.content, r2.attachment_meta, r2.id));
        const changesB = withDb((db) => db.prepare('UPDATE direct_messages SET attachment_meta = ? WHERE id = ?').run(r1.attachment_meta, r2.id).changes);
        assert.equal(changesB, 1);
        await reloadAndUnlock(b.page);
        await openDmUi(b.page, aid, AN);
        await pollUntil(async () => (await threadText(b.page)).includes(UNAVAILABLE), { what: 'bob to refuse a meta/caption msgId mismatch' });
        assert.ok((await threadText(b.page)).includes(UNAVAILABLE), 'a v3 caption + another row\'s v3 meta must render "Attachment unavailable"');
    } finally {
        fs.rmSync(fx, { recursive: true, force: true });
    }
});
