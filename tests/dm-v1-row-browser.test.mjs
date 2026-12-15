// tests/dm-v1-row-browser.test.mjs
//
// STEP 05 "done when", the client half: a v1 DM row inserted straight into the
// database must never render as a message. v1 has no AAD, so a server can
// relabel or reflect such a row; the client can prove nothing about it. It gets
// the same fixed, non-interactive "Unable to decrypt" placeholder as any other
// row this device cannot open, and none of its bytes reach the DOM.
//
// WHY THE ROW IS A REAL v1 ENVELOPE. A random v1-shaped blob would fail the
// AEAD and show a placeholder for the wrong reason: the assertion would pass
// on code that still has the whole v1 read path. This test derives the exact
// v1 session key (the SAME ECDH, with the v1 HKDF info) from the pinned keys
// the DM exchange just established, and encrypts the marker with it. On the old
// code Bob decrypts it and reads the marker, so the test is RED; on the new code
// the version gate refuses it before any key is derived.
//
// The plaintext is a marker, never a real message, and the only thing asserted
// about the DOM is that the marker is absent.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
    startRealServer,
    newUserPage,
    closeUserBrowsers,
    openDmUi,
    registerUser,
    loginUi,
    sendDmTextUi,
} from './_acceptance-harness.mjs';
import { Database, cleanupTmp, tmpDir, FIXTURE_DB } from './credentials/_fixture.mjs';

const PLACEHOLDER = 'Unable to decrypt';
const MARKER = 'v1-row-must-not-render';
const AN = 'v1rowa';
const BN = 'v1rowb';

let dir;
let dbPath;
let server;
let a;
let b;
let aid;
let bid;

/** Poll a probe on the Node side: page.waitForFunction() runs the predicate in
 *  an isolated world, where this app's dynamic imports are not reliably
 *  available. A plain page.evaluate() is, and that is also what the debug of
 *  the failure used. */
async function until(probe, timeout = 30000, what = 'a condition') {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await probe()) return;
        await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`timed out after ${timeout}ms waiting for ${what}`);
}

before(async () => {
    dir = tmpDir();
    dbPath = path.join(dir, 'wire.db');
    fs.copyFileSync(FIXTURE_DB, dbPath);
    const db = new Database(dbPath, { readonly: false });
    const { runMigrations } = await import('../database/migrations.js');
    runMigrations(db);
    db.prepare('DELETE FROM direct_messages').run();
    db.close();

    server = await startRealServer({ work: dir, extraEnv: { DB_PATH: dbPath } });
    await registerUser(server.origin, AN);
    await registerUser(server.origin, BN);
    a = await newUserPage();
    b = await newUserPage();
    await loginUi(a.page, server.origin, AN);
    await loginUi(b.page, server.origin, BN);

    aid = await a.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id);
    bid = await b.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id);

    // Alice opens the thread and sends ONE real (v3 since 12.2) message.
    // Sending pins Bob's key in Alice's device, which the v1 envelope below is
    // sealed to.
    await openDmUi(a.page, bid, BN);
    await sendDmTextUi(a.page, 'pin-before-v1');

    // Wait for the SERVER to hold it. Bob renders it after the reload below
    // (the live socket is not what this test is about, and waiting on it made
    // the setup depend on socket delivery timing).
    await until(() => a.page.evaluate(async (peerId) => {
        const { api } = await import('/js/core/api.js');
        const rows = await api(`/api/dm/messages/${peerId}/recent`);
        const list = Array.isArray(rows) ? rows : (rows?.messages || []);
        return list.some((r) => {
            try { return JSON.parse(r.content)?.encryption?.version === 3; } catch { return false; }
        });
    }, bid), 30000, 'the server to hold the v3 message');
});

after(async () => {
    await closeUserBrowsers();
    await server?.stop();
    cleanupTmp();
});

test('a v1 row inserted straight into the database renders only the fixed placeholder', { timeout: 180000 }, async () => {
    // Build a genuinely decryptable v1 envelope in Alice's page: her identity
    // private key, Bob's PINNED public key, and the v1 HKDF info.  This is the
    // wire format the deleted encrypt.js used to produce.
    const built = await a.page.evaluate(async ({ peerId, marker }) => {
        const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
        const { getCurrentIdentity } = await import('/js/crypto/identity-service.js');
        const { getTrustedPeerKeys } = await import('/js/crypto/keys/peer-key-gate.js');
        const { deriveSessionKeyFromPeer } = await import('/js/crypto/keys/key-derivation.js');
        const { getCurrentUser } = await import('/js/core/auth.js');

        const me = getCurrentUser();
        const identity = getCurrentIdentity();
        const [peer] = await getTrustedPeerKeys(Number(peerId));
        if (!peer) throw new Error('no pinned peer key');

        const raw = Uint8Array.from(atob(peer.publicKey), (c) => c.charCodeAt(0));
        const peerPublic = await crypto.subtle.importKey('raw', raw, { name: 'X25519' }, false, []);
        const key = await deriveSessionKeyFromPeer(
            identity.privateKey,
            peerPublic,
            new TextEncoder().encode('Wire-E2EE-v1')
        );

        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv },
            key,
            new TextEncoder().encode(marker)
        );

        return {
            senderId: Number(me.id),
            recipientId: Number(peerId),
            iv: b64(iv),
            ciphertext: b64(ciphertext),
        };
    }, { peerId: bid, marker: MARKER });

    const content = JSON.stringify({
        encryption: {
            version: 1,
            algorithm: 'AES-GCM',
            iv: built.iv,
            ciphertext: built.ciphertext,
        },
        senderId: built.senderId,
        recipientId: built.recipientId,
    });

    // Insert it exactly as a hostile/rollback server would, as a new row from
    // Alice to Bob, after the v3 row that proved this device can open the
    // current envelope here.
    const db = new Database(dbPath, { readonly: false });
    let rowId;
    try {
        const info = db.prepare(
            "INSERT INTO direct_messages (sender_id, recipient_id, content, created_at) VALUES (?, ?, ?, ?)"
        ).run(built.senderId, built.recipientId, content, new Date().toISOString());
        rowId = Number(info.lastInsertRowid);
    } finally {
        db.close();
    }

    // Reload Bob and open the thread: this is the path a user sees.
    await loginUi(b.page, server.origin, BN);
    await openDmUi(b.page, aid, AN);

    await until(() => b.page.evaluate(
        (id) => !!document.querySelector(`#dm-messages .chat-msg[data-msg-id="${id}"]`),
        rowId
    ), 30000, 'the v1 row to take its place in the thread');

    const view = await b.page.evaluate((id) => {
        const el = document.querySelector(`#dm-messages .chat-msg[data-msg-id="${id}"]`);
        const bubble = el ? el.querySelector('.chat-bubble') : null;
        return {
            found: !!el,
            bubbleText: bubble ? bubble.textContent.trim() : null,
            bubbleHtml: bubble ? bubble.innerHTML : null,
            buttons: el ? el.querySelectorAll('button').length : -1,
            interactive: el ? el.querySelectorAll('a[href], img, video, audio, input, textarea, select').length : -1,
            quote: el ? el.querySelectorAll('[class*="quote"], [class*="reply-preview"]').length : -1,
            threadText: document.getElementById('dm-messages')?.textContent || '',
            bodyHtml: document.body.innerHTML,
        };
    }, rowId);

    assert.equal(view.found, true, 'the row must keep its place in the thread, not be dropped');
    assert.equal(
        view.bubbleText,
        PLACEHOLDER,
        `a v1 row must render the fixed placeholder, got ${JSON.stringify(view.bubbleText)}`
    );
    assert.equal(view.buttons, 0, 'a placeholder must have no buttons');
    assert.equal(view.interactive, 0, 'a placeholder must have no links/media/inputs');
    assert.equal(view.quote, 0, 'a placeholder must carry no reply quote');

    assert.ok(!view.threadText.includes(MARKER), 'the v1 plaintext leaked into the thread');
    assert.ok(!view.threadText.includes('"ciphertext"'), 'the raw v1 envelope reached the text');
    assert.ok(!view.bodyHtml.includes(built.ciphertext), 'the v1 ciphertext leaked into the DOM');
    assert.ok(view.bubbleHtml !== null, 'the placeholder must be a real bubble');

    // The good v3 row around it is still readable: one bad row does not blank
    // the thread.
    assert.ok(view.threadText.includes('pin-before-v1'), 'the v3 row must still render');
});
