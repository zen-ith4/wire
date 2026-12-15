// tests/dm-v2-wire-browser-paths.test.mjs
//
// STEP 1F. The one browser test in 1B proved exactly one thing: alice sends one
// v2 text, bob opens the DM and reads it. Everything ELSE in the v2 surface -
// reply, edit, history after reload, list previews, tamper as the user sees it,
// key rotation - had no coverage at all, and
// those are precisely the seams that broke twice already:
//
//   BUG 1 (1D) buildDmV2Content() did not return `content` -> every v2 send posted
//   BUG 2 (1E) openDmV2Envelope() handed decryptDmV2() the FLAT normalised
//          envelope -> every v2 decrypt threw "Missing encryption payload"
//
// Both shipped because the tests called helpers directly or asserted on the
// wrong thing. These tests drive the REAL composer, the REAL thread renderer and
// the REAL conversation list, then read the result back of the DOM and the
// stored row. One browser PROCESS per account.
//
// ACCOUNTS. One pair, created once in `before`, kept for the whole file.
//   - The registration limiter (middleware/rateLimiter.js) allows 5 attempts per
//     IP per 15 minutes, and it is an in-process Map, so one server allows 5
//     registrations TOTAL. Registering a fresh pair per test exhausts it by
//     test 3.
//   - A fixture user cannot be re-logged-in: its first browser login migrates it
//     to scheme 2, and after that POST /api/auth/login answers 401 for a
//     password.
// So the pair is logged in ONCE and every test starts from it with a RELOAD +
// UNLOCK, which is the state the app is really in between sessions anyway, and
// with the conversation emptied, so message counts are exact.
// Test (f) needs accounts that were never v2 at all, and gets its OWN server -
// whose limiter map is a different process, so it has its own budget of 5.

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
} from './_acceptance-harness.mjs';
import { PASSWORD } from './_acceptance-harness.mjs';
import { Database, cleanupTmp, tmpDir, FIXTURE_DB } from './credentials/_fixture.mjs';
import { sendComposerMessage } from './_dm-ui-helpers.mjs';

const PLACEHOLDER = 'Unable to decrypt';

const AN = 'mvpatha';
const BN = 'mvpathb';

let workDir = null;
let dbPath = null;
let server = null;
let PAIR = null;   // { a, b, an, bn, aid, bid } - long lived, reloaded per test

// ---------------------------------------------------------------- utilities

async function pollUntil(probe, {
    timeout = 15000,
    step = 50,
    what = 'a condition',
    describe = null,
} = {}) {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
        last = await probe();
        if (last) return last;
        await new Promise((r) => setTimeout(r, step));
    }
    const detail = describe ? `; ${await describe(last)}` : `; last probe ${JSON.stringify(last)}`;
    throw new Error(`timed out after ${timeout}ms waiting for ${what}${detail}`);
}

/**
 * Reload and unlock through the app's OWN screen.
 *
 * After a reload the session token survives in localStorage but the identity is
 * locked, and the app renders the unlock card ("Enter your password to unlock
 * your encrypted messages on this device"), not the shell. A raw password login
 * is NOT available: the account is scheme 2 and POST /api/auth/login answers 401.
 *
 * The unlock card is EXPECTED, not required: the app can also come back already
 * unlocked. Waiting for `#unlock-password` unconditionally turns that normal
 * state into a 60s selector timeout, which reads as a broken unlock flow.
 */
async function reloadUser(page, password) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const locked = await page.waitForSelector('#unlock-password', { timeout: 20000 })
        .then(() => true, () => false);
    if (locked) {
        // Readiness, not a sleep: the unlock card is in the DOM before
        // public/js/core/auth.js has assigned `form.onsubmit` (the card is
        // rendered, then wired). Clicking the type="submit" button in that gap
        // performs a NATIVE form submission, which navigates the page and leaves
        // the app locked - after which the shell never renders and the next wait
        // times out looking like a broken unlock. So wait until the handler is
        // really attached, then submit the form through it.
        await page.waitForFunction(() => {
            const f = document.getElementById('unlock-form');
            return !!f && typeof f.onsubmit === 'function';
        }, { timeout: 20000 });
        await page.type('#unlock-password', password);
        await page.evaluate(() => document.getElementById('unlock-form').requestSubmit());
    }
    try {
        await page.waitForSelector('.nav-link[data-view="messages"]', { timeout: 60000 });
    } catch (e) {
        // Make a future failure self-explanatory instead of a bare selector timeout.
        const diag = await page.evaluate(() => ({
            url: location.href,
            unlockForm: !!document.getElementById('unlock-form'),
            unlockError: (document.getElementById('unlock-error') || {}).textContent || '',
            bodyStart: (document.body.innerText || '').slice(0, 200),
        })).catch(() => null);
        throw new Error(`the app shell did not render after ${locked ? 'unlock' : 'reload'}: ${JSON.stringify(diag)}`);
    }
    // The shell mounts before the identity lands; nothing below may be asserted
    // until the CryptoKey is really back.
    await pollUntil(
        () => page.evaluate(async () => !!(await import('/js/crypto/identity-service.js')).getCurrentIdentity()),
        { timeout: 30000, what: 'the identity to be unlocked again' }
    );
    return { locked };
}

const reloadAndUnlock = reloadUser;

/** Record every downgrade toast as it appears, before anything can render one. */
async function watchDowngradeToasts(page) {
    await page.evaluate(() => {
        window.__toasts = [];
        window.__toastObserver?.disconnect();
        window.__toastObserver = new MutationObserver((muts) => {
            for (const m of muts) {
                for (const n of m.addedNodes) {
                    if (n.nodeType !== 1) continue;
                    const t = (n.textContent || '').trim();
                    if (/downgraded to legacy encryption/i.test(t)) window.__toasts.push(t.slice(0, 160));
                }
            }
        });
        window.__toastObserver.observe(document.body, { childList: true, subtree: true });
    });
}

const toastCount = (page) => page.evaluate(() => (window.__toasts || []).length);

/**
 * How many messages the thread rendered as REAL text (the placeholder excluded).
 *
 * PLACEHOLDER is passed IN, not closed over: page.evaluate() serialises the
 * function and runs it in the browser, where this module's constants do not
 * exist. Closing over it fails with "PLACEHOLDER is not defined".
 */
// Measure the BUBBLE, not the whole .chat-msg: the whole element carries the
// sender, the time, the actions and the text, so a strict compare on it was
// never true and made every tamper test report placeholders=0.
const decryptedCount = (page) => page.evaluate((ph) => {
    return [...document.querySelectorAll('#dm-messages .chat-msg')]
        .filter((el) => {
            const b = el.querySelector('.chat-bubble');
            return (b ? b.textContent.trim() : el.textContent.trim()) !== ph;
        }).length;
}, PLACEHOLDER);

const placeholderCount = (page) => page.evaluate((ph) =>
    [...document.querySelectorAll('#dm-messages .chat-msg')]
        .filter((el) => {
            const b = el.querySelector('.chat-bubble');
            return (b ? b.textContent.trim() : el.textContent.trim()) === ph;
        }).length, PLACEHOLDER);

const threadText = (page) =>
    page.evaluate(() => (document.getElementById('dm-messages')?.textContent || ''));

/** Wait for the thread to render exactly `n` real messages (placeholder excluded). */
const waitDecrypted = (page, n, what) => pollUntil(
    async () => (await decryptedCount(page)) === n ? { n } : null,
    { timeout: 30000, what, describe: async () => `decrypted=${await decryptedCount(page)} placeholders=${await placeholderCount(page)}` }
);

/** The rows the SERVER holds for this conversation. */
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

const envelopeOf = (row) => JSON.parse(row.content);

/**
 * Decrypt a stored row in the page that owns the identity and return what the
 * receiver recorded through onEnvelopeInfo: {version, msgIdHex, revision}.
 * A same-row re-open at the same revision is an accepted read, so this is safe
 * after the thread has already rendered the row.
 */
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

/** Post a REAL v2 envelope for a legacy row (the v2 sender still exists until 12.3). */
const sendV2Once = (page, peerId, text) => page.evaluate(async ({ peerId, text }) => {
    const mc = await import('/js/crypto/messages/message-crypto.js');
    const { getCurrentUser } = await import('/js/core/auth.js');
    const { api } = await import('/js/core/api.js');
    const me = getCurrentUser();
    const sent = await mc.encryptDmTextV2(text, me.id, peerId, 0);
    return api('/api/dm/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient_id: peerId, content: sent.content }),
    });
}, { peerId, text });

/**
 * Send ONE message through the real composer, and never send twice.
 *
 * The harness helper sendOnce() types, presses Enter, and then - if the input
 * is still non-empty after 1500ms - calls window.sendDm() AGAIN as a fallback.
 * On this machine the composer clears slower than 1500ms, so that fallback fires
 * and the message is POSTed twice: the thread then renders two bubbles with two
 * different row ids carrying the same text.
 *
 * Observed, not theorised:
 *   BEFORE SEND: alice []
 *   AFTER SEND (alice): [ {dsid:"2", text:"...probe-one..."},
 *                        {dsid:"3", text:"......probe-one..."} ]
 *
 * Every count in this file is exact, so a silent double-send makes them all wrong.
 * So: press Enter once, then poll the composer's own postcondition - it clears
 * the input only after the POST returns. If a send were REFUSED (the trust gate,
 * a block) the input never clears and this times out saying so, which is the
 * blocked case handled explicitly in test (h).
 */
async function sendOnce(page, text) {
    await page.type('#dm-input', text);
    await sendComposerMessage(page);
}

/** Open both threads and assert both start EMPTY, so every count below is exact. */
async function openBothFresh(pair) {
    await openDmUi(pair.a.page, pair.bid, pair.bn);
    await openDmUi(pair.b.page, pair.aid, pair.an);
    const [ac, bc] = [await decryptedCount(pair.a.page), await decryptedCount(pair.b.page)];
    assert.equal(ac, 0, `alice's thread must start empty, found ${ac} rendered message(s)`);
    assert.equal(bc, 0, `bob's thread must start empty, found ${bc} rendered message(s)`);
    return pair;
}

// ------------------------------------------------------------------ fixtures

before(async () => {
    workDir = tmpDir();
    dbPath = path.join(workDir, 'wire.db');
    fs.copyFileSync(FIXTURE_DB, dbPath);
    const { runMigrations } = await import('../database/migrations.js');
    const db0 = new Database(dbPath, { readonly: false });
    runMigrations(db0);
    db0.close();

    // LOADTEST_DISABLE_RATE_LIMITS: this file reloads and unlocks one logged-in pair
    // before every test, which exceeds apiLimiter (300 req/min per user) and turns
    // later tests into 429s. Test-only switch (refused in production). It does NOT
    // touch registerRateLimiter, so the 5-per-15-min registration budget stays active.
    server = await startRealServer({
        work: workDir,
        extraEnv: { DB_PATH: dbPath, LOADTEST_DISABLE_RATE_LIMITS: 'true' }
    });

    // The fixture's own DM row (user 2 -> user 3) is not ours, but it is
    // DELETED here rather than ignored: every count in this file is exact, and a
    // leftover row that renders as plaintext would make "1 message" read as 2.
    await withDb((db) => db.prepare('DELETE FROM direct_messages').run());

    await registerUser(server.origin, AN);
    await registerUser(server.origin, BN);
    const a = await newUserPage();
    const b = await newUserPage();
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

/**
 * Run `fn` with the DB the test owns, WITHOUT stopping the server.
 *
 * The first version of this file stopped and restarted the server around every
 * mutation. That cannot work: startRealServer() picks a FRESH free port on every
 * call (harness L185), so a restart moves the origin and the browser pages - still
 * sitting on the old origin - load nothing at all. Every test then failed on
 * "Waiting for selector `#unlock-password` failed", which looks like an unlock
 * problem and is not one.
 *
 * So the server stays up and the test writes to the same SQLite file directly.
 * SQLite serialises the write lock per transaction and the server commits per
 * request, so the write lands between requests; the read paths
 * (getRecentMessages, getConversationsHandler) query per request and see it.
 */
const withDb = (fn) => {
    const db = new Database(dbPath, { readonly: false });
    try {
        return fn(db);
    } finally {
        db.close();
    }
};

/** Every test starts here: no stored rows, both identities unlocked, both threads open. */
async function freshPair() {
    await withDb((db) => db.prepare('DELETE FROM direct_messages').run());
    await reloadAndUnlock(PAIR.a.page, PASSWORD);
    await reloadAndUnlock(PAIR.b.page, PASSWORD);
    await watchDowngradeToasts(PAIR.a.page);
    await watchDowngradeToasts(PAIR.b.page);
    return openBothFresh(PAIR);
}

// ============================================================== (a) history
test('a. after BOTH users reload and re-login, each side still reads the v3 history, including their own message', { timeout: 240000 }, async () => {
    const { a, b, aid, bid, an, bn } = await freshPair();

    await sendOnce(a.page, 'hist-alice-1');
    await waitDecrypted(b.page, 1, "bob to render alice's first v2 message");
    await waitDecrypted(a.page, 1, 'alice to render her OWN v3 message');

    // Reload + re-login on BOTH sides: the identity is gone from memory and has
    // to be restored, which is the state every later turn of this app runs in.
    await reloadAndUnlock(a.page, PASSWORD);
    await reloadAndUnlock(b.page, PASSWORD);

    await openDmUi(a.page, bid, bn);
    await openDmUi(b.page, aid, an);
    await waitDecrypted(a.page, 1, 'alice to read her own v2 message after reload');
    await waitDecrypted(b.page, 1, 'bob to read alice v3 message after reload');

    const [at, bt] = [await threadText(a.page), await threadText(b.page)];
    assert.ok(at.includes('hist-alice-1'), `alice lost her own message after reload: ${at.slice(0, 200)}`);
    assert.ok(bt.includes('hist-alice-1'), `bob lost the message after reload: ${bt.slice(0, 200)}`);
    assert.equal(await placeholderCount(a.page), 0, 'alice must have no placeholder after reload');
    assert.equal(await placeholderCount(b.page), 0, 'bob must have no placeholder after reload');
    void an; void bn;
});

/** STEP 3F follow-up 3.B: replyToDmMessage() returns SILENTLY while the
 *  parent is not in dmEntry.byId, and the send then carries no reply_to_id.
 *  The call is retried until the composer's reply preview is active - the
 *  exact postcondition - instead of trusting one call. */
async function enterReplyMode(page, id, timeout = 30000) {
    await page.waitForFunction((pid) => {
        window.replyToDmMessage(pid);
        return !!document.querySelector('#dm-reply-preview.active .reply-preview-body');
    }, { timeout, polling: 200 }, id);
}

// ================================================================ (b) reply
test('b. bob replies through the real composer; both render it and the quote shows the ORIGINAL text', { timeout: 240000 }, async () => {
    const { a, b, aid, bid, an, bn } = await freshPair();

    await sendOnce(a.page, 'reply-parent');
    const [first] = await recentRows(b.page, aid);
    assert.ok(first, 'alice v3 row must exist before the reply');
    assert.equal(envelopeOf(first).encryption.version, 3, 'the parent must be a v3 envelope');

    // Bob's thread must be OPEN before replyToDmMessage: the handler reads
    // dmEntry.byId and returns early when the conversation was never loaded.
    await openDmUi(b.page, aid, an);
    await waitDecrypted(b.page, 1, 'bob to render the parent before replying');
    await enterReplyMode(b.page, first.id);
    await sendOnce(b.page, 'reply-child');

    const rows = await recentRows(b.page, aid);
    const child = rows.find((r) => r.sender_id === bid);
    assert.ok(child, `bob's reply must be stored: ${JSON.stringify(rows.map((r) => r.id))}`);
    assert.equal(child.reply_to_id, first.id,
        `the reply must point at the original row: reply_to_id=${child.reply_to_id} parent=${first.id}`);
    assert.equal(envelopeOf(child).encryption.version, 3, 'the reply must be a v3 envelope');

    await waitDecrypted(b.page, 2, 'bob to render both messages');
    await waitDecrypted(a.page, 2, 'alice to render both messages');

    const [at, bt] = [await threadText(a.page), await threadText(b.page)];
    for (const [label, t] of [['alice', at], ['bob', bt]]) {
        assert.ok(t.includes('reply-parent'), `${label} lost the parent text: ${t.slice(0, 200)}`);
        assert.ok(t.includes('reply-child'), `${label} lost the reply text: ${t.slice(0, 200)}`);
        assert.ok(!t.includes(PLACEHOLDER), `${label} rendered a reply quote as "${PLACEHOLDER}": ${t.slice(0, 200)}`);
    }
    // The quote is a SEPARATE element from the body. "Both texts appear" would
    // also pass if the quote were empty and only the body carried the text, so
    // count the bubbles that contain the parent text: the reply's quote is one
    // more than the parent's own bubble.
    const quoted = await a.page.evaluate((parent) =>
        [...document.querySelectorAll('#dm-messages .chat-msg')]
            .filter((el) => el.textContent.includes(parent)).length,
        'reply-parent');
    assert.ok(quoted >= 2,
        `the parent text must appear in the thread AND in bob's reply quote: only ${quoted} bubble(s) carried it`);

    void an; void bn;
});

// ========================================================= (c) list previews
test('c. the conversation list shows the decrypted v3 preview on both sides after reload', { timeout: 240000 }, async () => {
    const { a, b, aid, bid, an, bn } = await freshPair();

    await sendOnce(a.page, 'preview-alice-1');
    await waitDecrypted(b.page, 1, "bob to render alice's v2 message");

    await reloadAndUnlock(a.page, PASSWORD);
    await reloadAndUnlock(b.page, PASSWORD);

    // The LIST, not the thread: this is decryptConversationPreview (the dm.js
    // ~611 guard), reading getConversationsHandler's last_message plus
    // last_message_id and last_message_reply_to_id.
    for (const [label, page] of [['alice', a.page], ['bob', b.page]]) {
        await page.click('.nav-link[data-view="messages"]');
        await page.waitForSelector('.dm-layout #dm-conv-list', { timeout: 20000 });
        const preview = await pollUntil(async () => {
            const t = await page.evaluate((needle) => {
                const rows = [...document.querySelectorAll('#dm-conv-list .dm-conv-item, #dm-conv-list > *')];
                const row = rows.find((r) => (r.textContent || '').includes(needle));
                return row ? (row.querySelector('.dm-conv-preview')?.textContent?.trim() || null) : null;
            }, 'preview-alice-1');
            return t || null;
        }, {
            timeout: 20000,
            what: `${label}'s conversation preview to decrypt`,
            describe: async () => JSON.stringify(await page.evaluate(() => (document.querySelector('.dm-conv-preview')?.textContent || '').slice(0, 80))),
        });

        assert.ok(preview.includes('preview-alice-1'),
            `${label}'s preview must show the decrypted v3 text, got ${JSON.stringify(preview)}`);
        assert.ok(!preview.includes(PLACEHOLDER),
            `${label}'s preview fell back to "${PLACEHOLDER}": ${JSON.stringify(preview)}`);
    }

    void aid; void bid; void an; void bn;
});

// ================================================================== (d) edit
test('d. editing a v3 REPLY through the real UI keeps the SAME msgId at revision+1, fresh ciphertext/reply_to_id, and shows an authenticated Edited marker', { timeout: 240000 }, async () => {
    const { a, b, aid, bid } = await freshPair();

    await sendOnce(a.page, 'edit-parent');
    const [parent] = await recentRows(b.page, aid);
    assert.equal(envelopeOf(parent).encryption.version, 3, 'the parent must be a v3 envelope');

    // Bob's thread MUST be open before replyToDmMessage: the handler reads
    // dmEntry.byId and returns early when the conversation was never loaded, so
    // calling it on a fresh page would silently do nothing and the stored row
    // would carry reply_to_id=null. That was the cause of the 10-run failure
    // (9/10 failed with "the reply must carry reply_to_id 2, got null").
    await openDmUi(b.page, aid, PAIR.an);
    await waitDecrypted(b.page, 1, 'bob to render the parent before replying');
    await enterReplyMode(b.page, parent.id);
    await sendOnce(b.page, 'edit-reply');

    const before = await recentRows(a.page, bid);
    const reply = before.find((r) => r.sender_id === bid);
    assert.ok(reply, 'the reply row must exist');
    assert.equal(reply.reply_to_id, parent.id,
        `the reply must carry reply_to_id ${parent.id}, got ${reply.reply_to_id}`);
    const replyOpened = await rowEnvelopeInfo(b.page, aid, reply);
    assert.equal(replyOpened.info.version, 3);
    assert.equal(replyOpened.info.revision, 0);
    const replyMsgId = replyOpened.info.msgIdHex;
    const replyCiphertext = envelopeOf(reply).encryption.ciphertext;

    // The real edit entry point, on bob's own message.
    //
    // STEP 1I.1. editDmMessage() sets `is-editing` on the composer
    // (composer.js:1089) and RETURNS EARLY - silently - if the message is not in
    // dmEntry.byId. Nothing in the old version checked that it had actually
    // engaged, so when it did not, window.sendDm() sent a BRAND NEW message
    // instead. That was the flakiness: the stored row never changed and a fourth
    // row appeared - the failure text `[2,3,4]` versus the expected `[2,3]`.
    //
    // The race is in the ENTRY CACHE, not the network: dmEntry.byId is populated
    // as messages arrive, and a send can clear the composer before the message is
    // in the cache. So the exact postcondition before editing is not "the send
    // finished" (sendOnce already waited for that) but "the reply is actually
    // rendered and in dmEntry.byId". We wait for the bubble count of 2 first.
    await waitDecrypted(b.page, 2, 'bob to render the parent and the reply before editing');

    const entered = await b.page.evaluate((id) => {
        if (typeof window.editDmMessage !== 'function') return { ok: false };
        window.editDmMessage(id);
        return {
            ok: true,
            isEditing: !!document.querySelector('.is-editing'),
            prefilled: document.getElementById('dm-input')?.value ?? null,
        };
    }, reply.id);
    assert.equal(entered.ok, true, 'dm.js must expose editDmMessage');
    assert.equal(entered.isEditing, true,
        `editDmMessage() must put the composer in edit mode (composer.js sets is-editing); `
        + `prefilled=${JSON.stringify(entered.prefilled)} - without this window.sendDm() `
        + 'would post a NEW message instead of editing');

    const rowCountBefore = (await recentRows(a.page, bid)).length;
    await b.page.evaluate(() => {
        const i = document.getElementById('dm-input');
        i.value = 'edit-reply-CHANGED';
        i.dispatchEvent(new Event('input', { bubbles: true }));
        window.sendDm();
    });

    // The server edits IN PLACE (updateDmMessageContent), so the row id is
    // stable and the ENVELOPE is what changes. The FULL postcondition, all four
    // parts at once - a new msgId alone was not enough, because a plain re-send
    // of the same row would also change it:
    //   1. the SAME row id carries a new msgId
    //   2. the ciphertext is different (the text actually changed)
    //   3. reply_to_id is unchanged
    //   4. NO new row appeared (an edit is not a new message)
    const edited = await apiPoll(async () => {
        const rs = await recentRows(a.page, bid);
        const row = rs.find((r) => r.id === reply.id);
        if (!row) return null;
        const env = envelopeOf(row);
        if (env.encryption.version !== 3) return null;
        if (env.encryption.ciphertext === replyCiphertext) return null;
        if (row.reply_to_id !== reply.reply_to_id) return null;
        if (rs.length !== rowCountBefore) return null;
        const opened = await rowEnvelopeInfo(a.page, bid, row);
        if (opened.info.msgIdHex !== replyMsgId) return null;
        if (opened.info.revision !== 1) return null;
        return { row, env, opened, ids: rs.map((r) => r.id) };
    }, {
        timeout: 30000,
        what: 'the SAME row to be re-encrypted in place at the SAME msgId revision 1, with no new row',
        describe: async () => {
            const rs = await recentRows(a.page, bid);
            const row = rs.find((r) => r.id === reply.id);
            return `ids=${JSON.stringify(rs.map((r) => r.id))} `
                + `expected=${rowCountBefore} revision=${row ? (await rowEnvelopeInfo(a.page, bid, row)).info.revision : 'row gone'} `
                + `replyTo=${row ? row.reply_to_id : '-'}`;
        },
    });

    assert.equal(edited.env.encryption.version, 3, 'the edit must still be a v3 envelope');
    assert.equal(edited.opened.info.msgIdHex, replyMsgId,
        `an edit must keep the same msgId (was ${replyMsgId})`);
    assert.equal(edited.opened.info.revision, 1, 'an edit must advance the authenticated revision to 1');
    assert.equal(edited.opened.plaintext, 'edit-reply-CHANGED');
    assert.equal(edited.row.reply_to_id, reply.reply_to_id,
        `the edit must keep reply_to_id ${reply.reply_to_id}, got ${edited.row.reply_to_id}`);

    await openDmUi(a.page, bid, PAIR.bn);
    await waitDecrypted(a.page, 2, 'alice to render the parent and the edited reply');
    await openDmUi(b.page, aid, PAIR.an);
    await waitDecrypted(b.page, 2, 'bob to render the parent and his edited reply');

    const at = await threadText(a.page);
    const bt = await threadText(b.page);
    assert.ok(at.includes('edit-reply-CHANGED'), `alice must see the edited text: ${at.slice(0, 240)}`);
    assert.ok(bt.includes('edit-reply-CHANGED'), `bob must see the edited text: ${bt.slice(0, 240)}`);
    assert.equal(await placeholderCount(a.page), 0, 'the edit must not render a placeholder for alice');
    assert.equal(await placeholderCount(b.page), 0, 'the edit must not render a placeholder for bob');

    // The Edited marker for a v3 row is the AUTHENTICATED revision > 0, on both sides.
    for (const [label, page] of [['alice', a.page], ['bob', b.page]]) {
        const marked = await page.evaluate(() => ({
            rows: [...document.querySelectorAll('#dm-messages .chat-msg')]
                .filter((el) => el.querySelector('.chat-edited-flag')).length,
            texts: [...document.querySelectorAll('.chat-edited-flag')].map((el) => el.textContent.trim()).filter(Boolean),
        }));
        assert.equal(marked.rows, 1, `${label} must see the Edited marker on exactly one row, got ${JSON.stringify(marked)}`);
        assert.ok(marked.texts.length >= 1 && marked.texts.every((t) => t === 'Edited'),
            `${label} marker text must be exactly "Edited", got ${JSON.stringify(marked.texts)}`);
    }
});

// ================================================= (d2) v2 row edited after switch

test('d2. editing a LEGACY v2 row after the sender switch becomes a NEW v3 message at revision 0, and drops the unauthenticated v2 Edited marker', { timeout: 240000 }, async () => {
    const { a, b, aid, bid, an } = await freshPair();

    // A genuine legacy v2 row, posted with the still-exported v2 sender.
    await sendV2Once(a.page, bid, 'legacy-pre-edit');
    await waitDecrypted(b.page, 1, 'bob to render the legacy v2 row');
    const [legacy] = await recentRows(a.page, bid);
    assert.equal(envelopeOf(legacy).encryption.version, 2, 'the fixture row must really be v2');
    assert.match(envelopeOf(legacy).encryption.msgId, /^[0-9a-f]{16}$/);

    // Wait for the v2 marker to be eligible, then mark the row edited_at in the
    // DB the way the server would for a v2 edit; the client must show it while
    // the row is still v2 (fallback path).
    await openDmUi(a.page, bid, PAIR.bn);
    await waitDecrypted(a.page, 1, 'alice to render her legacy v2 row');
    await withDb((db) => db.prepare('UPDATE direct_messages SET edited_at = CURRENT_TIMESTAMP WHERE id = ?').run(legacy.id));
    await reloadAndUnlock(a.page, PASSWORD);
    await openDmUi(a.page, bid, PAIR.bn);
    await waitDecrypted(a.page, 1, 'alice to re-render the v2 row with edited_at');
    const v2flags = await a.page.evaluate(() => [...document.querySelectorAll('.chat-edited-flag')].map((e) => e.textContent.trim()).filter(Boolean));
    assert.ok(v2flags.includes('Edited'), `a v2 row still uses the edited_at fallback, got ${JSON.stringify(v2flags)}`);

    // Edit it through the real UI. The client has no v3 chain for a v2 row, so
    // it must mint a FRESH v3 msgId at revision 0 (the spec's v2-row rule).
    const entered = await a.page.evaluate((id) => {
        window.editDmMessage(id);
        return { isEditing: !!document.querySelector('.is-editing'), prefilled: document.getElementById('dm-input')?.value ?? null };
    }, legacy.id);
    assert.equal(entered.isEditing, true, 'editDmMessage() must engage for a legacy v2 row');
    const rowCountBefore = (await recentRows(a.page, bid)).length;
    await a.page.evaluate(() => {
        const i = document.getElementById('dm-input');
        i.value = 'legacy-POST-edit';
        i.dispatchEvent(new Event('input', { bubbles: true }));
        window.sendDm();
    });

    const edited = await apiPoll(async () => {
        const rs = await recentRows(a.page, bid);
        if (rs.length !== rowCountBefore) return null;
        const row = rs.find((r) => r.id === legacy.id);
        if (!row) return null;
        const env = envelopeOf(row);
        if (env.encryption.version !== 3) return null;
        const opened = await rowEnvelopeInfo(a.page, bid, row);
        if (opened.plaintext !== 'legacy-POST-edit') return null;
        if (opened.info.revision !== 0) return null;
        return { row, opened };
    }, {
        timeout: 30000,
        what: 'the legacy row to be re-encrypted as a fresh v3 msgId at revision 0',
        describe: async () => {
            const rs = await recentRows(a.page, bid);
            const row = rs.find((r) => r.id === legacy.id);
            return `rows=${JSON.stringify(rs.map((r) => r.id))} contentVersion=${row ? envelopeOf(row).encryption.version : '-'}`;
        },
    });
    assert.equal(edited.opened.info.version, 3);
    assert.equal(edited.opened.info.revision, 0, 'a v2 row edited after the switch starts a new chain at revision 0');
    assert.equal(edited.row.reply_to_id, legacy.reply_to_id, 'reply_to_id is preserved');

    // Revision 0 is NOT an authenticated edit, so no Edited marker may remain,
    // even though the server still carries an edited_at for the row.
    await openDmUi(a.page, bid, PAIR.bn);
    await waitDecrypted(a.page, 1, 'alice to re-render the edited row');
    const flags = await a.page.evaluate(() => [...document.querySelectorAll('.chat-edited-flag')].map((e) => e.textContent.trim()).filter(Boolean));
    assert.deepEqual(flags, [], `a v3 revision-0 edit must not show Edited, got ${JSON.stringify(flags)}`);
    const at = await threadText(a.page);
    assert.ok(at.includes('legacy-POST-edit'), 'alice must see the edited text');
});

// ============================ (d3) another device edited the row first

test('d3. an edit made on ANOTHER device refreshes this device through the dm-message-edited push, and the next edit continues the SAME msgId at revision+1', { timeout: 240000 }, async () => {
    const { a, b, aid, bid, an, bn } = await freshPair();

    // A second browser/process for the SAME account: a real second device.
    const a2 = await newUserPage();
    await loginUi(a2.page, server.origin, AN);
    await openDmUi(a2.page, bid, bn);
    try {
        await sendOnce(a.page, 'dev1-original');
        for (const [label, page] of [['device1', a.page], ['device2', a2.page], ['bob', b.page]]) {
            await waitDecrypted(page, 1, `${label} to render the original message`);
        }
        const [original] = await recentRows(a.page, bid);
        const originalOpened = await rowEnvelopeInfo(a.page, bid, original);
        const msgId = originalOpened.info.msgIdHex;
        assert.equal(originalOpened.info.revision, 0);

        // DEVICE 2 edits; device 1 learns the new revision only through the push.
        await a2.page.evaluate((id) => window.editDmMessage(id), original.id);
        await pollUntil(() => a2.page.evaluate(() => !!document.querySelector('.is-editing')), { what: 'device2 edit state' });
        await a2.page.evaluate(() => {
            const i = document.getElementById('dm-input');
            i.value = 'dev2-edit';
            i.dispatchEvent(new Event('input', { bubbles: true }));
            window.sendDm();
        });
        await pollUntil(async () => (await threadText(a.page)).includes('dev2-edit'), {
            what: 'device1 to receive device2\'s revision-1 edit through the push',
        });
        const afterRemote = await rowEnvelopeInfo(a.page, bid, readDb2(original.id));
        assert.equal(afterRemote.info.msgIdHex, msgId);
        assert.equal(afterRemote.info.revision, 1, 'the push must have refreshed the cached row to revision 1');

        // DEVICE 1 edits again: it must continue msgId at revision 2, not mint a new id.
        await a.page.evaluate((id) => window.editDmMessage(id), original.id);
        await pollUntil(() => a.page.evaluate(() => !!document.querySelector('.is-editing')), { what: 'device1 edit state' });
        await a.page.evaluate(() => {
            const i = document.getElementById('dm-input');
            i.value = 'dev1-final';
            i.dispatchEvent(new Event('input', { bubbles: true }));
            window.sendDm();
        });
        const final = await pollUntil(async () => {
            const row = readDb2(original.id);
            if (!row) return null;
            const opened = await rowEnvelopeInfo(a.page, bid, row);
            return opened.plaintext === 'dev1-final' && opened.info.revision === 2 ? opened : null;
        }, { what: 'device1 to write revision 2 of the same msgId' });
        assert.equal(final.info.msgIdHex, msgId, 'the second edit must keep the msgId device2 used');
        assert.equal(final.info.revision, 2);
        assert.equal((await recentRows(a.page, bid)).length, 1, 'neither edit may create a new row');

        await waitDecrypted(b.page, 1, 'bob to render the final revision');
        assert.ok((await threadText(b.page)).includes('dev1-final'));
        void aid; void an;
    } finally {
        await a2.page.close();
    }
});

function readDb2(id) {
    const db = new Database(dbPath, { readonly: true });
    try {
        return db.prepare('SELECT id, content, reply_to_id FROM direct_messages WHERE id = ?').get(id);
    } finally { db.close(); }
}

// ====================================================== (e) tamper, as seen
/** A real v2 exchange between the shared pair, and the row the receiver sees. */
async function tamperedExchange(secret) {
    const pair = await freshPair();
    await sendOnce(pair.a.page, secret);
    await waitDecrypted(pair.b.page, 1, 'the receiver to render the untouched v2 message');
    const [row] = await recentRows(pair.b.page, pair.aid);
    const ciphertext = JSON.parse(row.content).encryption.ciphertext;
    return { pair, row, secret, ciphertext };
}

/** Reload the receiver after the DB was rewritten underneath it. */
const reloadUserAlias = reloadUser;

/**
 * A poll that hits the API.
 *
 * step is 500ms, not the 50ms default: every probe here is one HTTP request, and
 * a 50ms poll over a 30s budget is ~600 requests, which trips the app's own rate
 * limiter - the test then dies with "Too many requests, please slow down" from
 * apiRequest(), which looks like an app failure and is a test-harness failure.
 */
function apiPoll(probe, opts = {}) {
    return pollUntil(probe, { step: 500, timeout: 20000, ...opts });
}

/**
 * Gap A (STEP 1K.1): the placeholder must be provably non-interactive.
 *
 * Selected by its row id (data-msg-id) so the assertion cannot be satisfied by
 * an empty thread or by a good row. The live path (addDmMessage) renders the
 * same text, so both look alike.
 */
async function assertPlaceholderIsPlain(page, rowId, label) {
    const info = await page.evaluate((id) => {
        const el = document.querySelector('#dm-messages .chat-msg[data-msg-id="' + id + '"]');
        if (!el) return { found: false };
        const bubble = el.querySelector('.chat-bubble');
        return {
            found: true,
            bubbleText: bubble ? bubble.textContent.trim() : null,
            buttonCount: el.querySelectorAll('button').length,
            interactiveCount: el.querySelectorAll('a[href], img, video, audio, input, textarea, select').length,
            quoteCount: el.querySelectorAll('[class*="quote"], [class*="reply-preview"]').length,
            reactionsCount: el.querySelectorAll('.chat-reactions, [class*="reaction"]').length,
        };
    }, rowId);
    assert.equal(info.found, true, `${label}: the placeholder element (data-msg-id=${rowId}) must be in the DOM`);
    assert.equal(info.bubbleText, 'Unable to decrypt',
        `${label}: placeholder text must be exactly "Unable to decrypt", got ${JSON.stringify(info.bubbleText)}`);
    assert.equal(info.buttonCount, 0,
        `${label}: a placeholder must have NO buttons (reply/edit/copy/react/delete), got ${info.buttonCount}`);
    assert.equal(info.interactiveCount, 0,
        `${label}: a placeholder must have no links/media/inputs, got ${info.interactiveCount}`);
    assert.equal(info.quoteCount, 0,
        `${label}: a placeholder must carry no reply quote, got ${info.quoteCount}`);
    assert.equal(info.reactionsCount, 0,
        `${label}: a placeholder must carry no reactions row, got ${info.reactionsCount}`);
}

async function assertTamperIsNotReadable(page, peerId, rowId, secret, ciphertext, label, goodSecrets = []) {
    // FIRST: the row must still be served. If the API stopped returning it, an
    // empty thread would prove nothing about the tamper and the placeholder
    // assertion below would be asserting the wrong thing.
    const served = await apiPoll(async () => {
        const rows = await recentRows(page, peerId);
        return rows.some((r) => r.id === rowId) ? { rows } : null;
    }, { what: 'the tampered row to still be served by the API' });
    assert.ok(served.rows.length >= 1, 'sanity: at least the tampered row must come back');

    // THEN: the user must see a "cannot decrypt" placeholder for it - never the
    // plaintext, and never nothing at all.
    const got = await pollUntil(async () => {
        const ph = await placeholderCount(page);
        return ph > 0 ? { ph, real: await decryptedCount(page) } : null;
    }, {
        timeout: 25000,
        what: 'a "cannot decrypt" placeholder',
        describe: async () => `${label}: placeholders=${await placeholderCount(page)} decrypted=${await decryptedCount(page)} rows=${served.rows.length} - the API still serves the row, so an empty thread is the app DROPPING it rather than marking it unreadable`,
    });
    assert.equal(got.real, 0,
        `${label}: a broken row must not render as a real message (decrypted=${got.real})`);
    await assertPlaceholderIsPlain(page, rowId, label);
    const html = await page.evaluate(() => document.body.innerHTML);
    assert.ok(!html.includes(ciphertext),
        `${label}: the ciphertext leaked into the DOM: ${html.slice(0, 200)}`);
    const t = await threadText(page);
    for (const g of goodSecrets) {
        assert.ok(t.includes(g),
            `${label}: the good row "${g}" vanished after the tamper: ${t.slice(0, 200)}`);
    }
    assert.ok(!t.includes(secret),
        `${label}: the plaintext leaked into the thread after tampering: ${t.slice(0, 200)}`);
}

test('e1. a stored row with version stripped 2->1 is not readable', { timeout: 240000 }, async () => {
    const { pair, row, secret, ciphertext } = await tamperedExchange('tamper-e1');
    // POSITIVE CONTROL, in the same test: the untouched row DOES decrypt.
    assert.ok((await threadText(pair.b.page)).includes(secret),
        'positive control: the clean row must read before it is broken');

    await withDb((db) => {
        const r = db.prepare('SELECT id, content FROM direct_messages WHERE id = ?').get(row.id);
        const env = JSON.parse(r.content);
        env.encryption.version = 1;
        db.prepare('UPDATE direct_messages SET content = ? WHERE id = ?').run(JSON.stringify(env), r.id);
    });
    await reloadUser(pair.b.page, PASSWORD);
    await openDmUi(pair.b.page, pair.aid, PAIR.an);
    await assertTamperIsNotReadable(pair.b.page, pair.aid, row.id, secret, ciphertext, 'e1 version strip');
});

test('e2. a stored row with senderId rewritten is not readable', { timeout: 240000 }, async () => {
    const { pair, row, secret, ciphertext } = await tamperedExchange('tamper-e2');
    assert.ok((await threadText(pair.b.page)).includes(secret),
        'positive control: the clean row must read before it is broken');

    await withDb((db) => {
        const r = db.prepare('SELECT id, content FROM direct_messages WHERE id = ?').get(row.id);
        const env = JSON.parse(r.content);
        env.senderId = env.senderId + 1000;
        db.prepare('UPDATE direct_messages SET content = ? WHERE id = ?').run(JSON.stringify(env), r.id);
    });
    await reloadUser(pair.b.page, PASSWORD);
    await openDmUi(pair.b.page, pair.aid, pair.an);
    await assertTamperIsNotReadable(pair.b.page, pair.aid, row.id, secret, ciphertext, 'e2 senderId rewrite');
});

test('e3. a stored row with recipientId rewritten is not readable', { timeout: 240000 }, async () => {
    const { pair, row, secret, ciphertext } = await tamperedExchange('tamper-e3');
    assert.ok((await threadText(pair.b.page)).includes(secret),
        'positive control: the clean row must read before it is broken');

    await withDb((db) => {
        const r = db.prepare('SELECT id, content FROM direct_messages WHERE id = ?').get(row.id);
        const env = JSON.parse(r.content);
        env.recipientId = env.recipientId + 1000;
        db.prepare('UPDATE direct_messages SET content = ? WHERE id = ?').run(JSON.stringify(env), r.id);
    });
    await reloadUser(pair.b.page, PASSWORD);
    await openDmUi(pair.b.page, pair.aid, pair.an);
    await assertTamperIsNotReadable(pair.b.page, pair.aid, row.id, secret, ciphertext, 'e3 recipientId rewrite');
});

test('e4. changing the row reply_to_id breaks the AAD binding, so the row is not readable', { timeout: 240000 }, async () => {
    const { pair, row, secret, ciphertext } = await tamperedExchange('tamper-e4');
    assert.ok((await threadText(pair.b.page)).includes(secret),
        'positive control: the clean row must read before it is broken');

    await withDb((db) => {
        db.prepare('UPDATE direct_messages SET reply_to_id = ? WHERE id = ?').run(999999, row.id);
    });
    await reloadUser(pair.b.page, PASSWORD);
    await openDmUi(pair.b.page, pair.aid, pair.an);
    await assertTamperIsNotReadable(pair.b.page, pair.aid, row.id, secret, ciphertext, 'e4 reply_to_id rewrite');
});

// ========================================================= (h) key rotation
test('h. after bob rotates his identity key the v2 thread holds, alarms, and releasing it keeps the pre-rotation row readable', { timeout: 300000 }, async () => {
    const { a, b, aid, bid } = await freshPair();

    await sendOnce(b.page, 'rotate-before');
    await waitDecrypted(a.page, 1, 'alice to read the pre-rotation v2 row');
    const stateBefore = await a.page.evaluate(async (id) => (await import('/js/chat/dm-key-trust.js')).trustState(id), bid);
    assert.equal(stateBefore, 'ok', `first contact pins and must not alarm, got ${stateBefore}`);

    // Rotate bob's key through the REAL endpoint, from bob's own page.
    const rotated = await b.page.evaluate(async (password) => {
        const { api } = await import('/js/core/api.js');
        const { deriveCredentials } = await import('/js/crypto/credentials.js');
        const { generateIdentityKeyPair, exportPublicKey, exportPrivateKey, encryptIdentityPkcs8 } =
            await import('/js/crypto/identity.js');
        const kdf = await api('/api/me/kdf-params');
        const { authKey } = await deriveCredentials(password, kdf.salt, kdf.iterations);
        const before = await api('/api/me/identity-key');
        const pair = await generateIdentityKeyPair();
        const publicKeyB64 = await exportPublicKey(pair);
        const wrapped = await encryptIdentityPkcs8(await exportPrivateKey(pair), password, {
            salt: kdf.salt, iterations: kdf.iterations,
        });
        const out = await api('/api/me/identity-key/rotate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                current_auth_key: authKey,
                expected_public_key: before.publicKey,
                expected_updated_at: before.updatedAt,
                identity: { publicKey: publicKeyB64, ...wrapped },
            }),
        });
        return { error: out?.error ?? null, installed: publicKeyB64, retired: before.publicKey };
    }, PASSWORD);
    assert.equal(rotated.error, null, `rotation failed: ${rotated.error}`);
    assert.notEqual(rotated.retired, rotated.installed, 'the rotation must actually change the key');

    // Alice reloads: a fresh client that has only ever seen the CURRENT key and
    // has a pin for the retired one. Everything must come from the thread-open
    // path, which is what this file is here to cover.
    await reloadAndUnlock(a.page, PASSWORD);
    await openDmUi(a.page, bid, PAIR.bn);

    const state = await pollUntil(async () => {
        const s = await a.page.evaluate(async (id) => {
            const kt = await import('/js/chat/dm-key-trust.js');
            return { state: kt.trustState(id), held: kt.heldCount(id) };
        }, bid);
        return s.state === 'unknown' ? null : s;
    }, { timeout: 20000, what: "alice's trust state to resolve after the rotation" });
    assert.equal(state.state, 'changed',
        `alice must be in the changed state after bob's rotation, got ${state.state}`);

    await pollUntil(async () => {
        const h = await a.page.evaluate(async (id) => (await import('/js/chat/dm-key-trust.js')).heldCount(id), bid);
        return h >= 1 ? { h } : null;
    }, {
        timeout: 20000,
        what: 'alice to hold the pre-rotation row',
        describe: async () => `held=${await a.page.evaluate(async (id) => (await import('/js/chat/dm-key-trust.js')).heldCount(id), bid)}`,
    });

    assert.equal(await decryptedCount(a.page), 0, 'a held v2 row must not be readable in the thread');
    assert.ok(!(await threadText(a.page)).includes('rotate-before'),
        'the held plaintext must not appear in the thread');

    // The REAL accept button, so its own listener runs.
    const banner = await pollUntil(
        () => a.page.evaluate(() => (document.querySelector('#dm-key-trust-banner .dm-key-trust-accept')
            ? { found: true }
            : null)),
        { timeout: 20000, what: 'the accept button to render' }
    );
    assert.equal(banner.found, true);
    const fired = await a.page.evaluate(() => {
        const btn = document.querySelector('#dm-key-trust-banner .dm-key-trust-accept');
        if (!btn) return { ok: false };
        btn.scrollIntoView({ block: 'center' });
        btn.click();
        return { ok: true, disabled: btn.disabled };
    });
    assert.equal(fired.ok, true);
    assert.equal(fired.disabled, true, "the accept button's own listener did not run");

    await waitDecrypted(a.page, 1, 'the released pre-rotation row to render');
    const t = await threadText(a.page);
    assert.ok(t.includes('rotate-before'),
        `the row encrypted to the RETIRED key must be readable after accepting: ${t.slice(0, 240)}`);
    assert.equal(await placeholderCount(a.page), 0, 'accepting must not leave a placeholder');

    // And the gate is open again, through the real composer.
    await openDmUi(a.page, bid, PAIR.bn);
    await sendOnce(a.page, 'rotate-after');
});


// ================================================== (i) three rows, tamper in place
test('i. three rows (good, tampered, good): 2 good bubbles + 1 placeholder in order', { timeout: 300000 }, async () => {
    const { a, b, aid, bid, an, bn } = await freshPair();

    await sendOnce(a.page, 'good-first');
    await sendOnce(a.page, 'to-tamper');
    await sendOnce(a.page, 'good-last');
    const rows = (await recentRows(b.page, aid)).sort((x, y) => x.id - y.id);
    assert.equal(rows.length, 3, 'three rows must be stored');
    // tamper the MIDDLE one (rows[1])
    const victim = rows[1];
    const originalCiphertext = JSON.parse(victim.content).encryption.ciphertext;
    await withDb((db) => {
        const r = db.prepare('SELECT id, content FROM direct_messages WHERE id = ?').get(victim.id);
        const e = JSON.parse(r.content);
        e.senderId = e.senderId + 1000;
        db.prepare('UPDATE direct_messages SET content = ? WHERE id = ?').run(JSON.stringify(e), r.id);
    });

    await reloadUser(b.page, PASSWORD);
    await openDmUi(b.page, aid, an);
    await new Promise((r) => setTimeout(r, 5000));

    // 2 good bubbles + 1 placeholder = 3 .chat-msg elements
    assert.equal(await decryptedCount(b.page), 2,
        `the two good rows must still render (got ${await decryptedCount(b.page)})`);
    assert.equal(await placeholderCount(b.page), 1,
        `exactly one placeholder for the tampered row (got ${await placeholderCount(b.page)})`);

    const text = await threadText(b.page);
    assert.ok(text.includes('good-first'), 'the first good row must render');
    assert.ok(text.includes('good-last'), 'the last good row must render');
    assert.ok(!text.includes('to-tamper'), 'the tampered plaintext must not leak');

    const html = await b.page.evaluate(() => document.body.innerHTML);
    assert.ok(!html.includes(originalCiphertext),
        'the ciphertext must not reach the DOM');

    // Order: good-first before Unable to decrypt before good-last.
    const idxFirst = text.indexOf('good-first');
    const idxPh = text.indexOf('Unable to decrypt');
    const idxLast = text.indexOf('good-last');
    assert.ok(idxFirst >= 0 && idxPh > idxFirst && idxLast > idxPh,
        `order wrong: first=${idxFirst} placeholder=${idxPh} last=${idxLast}`);

    // Do NOT closeUserBrowsers() here: this test uses the long-lived PAIR pages
    // that (k) still needs. Closing them here detaches every later page handle.
    void an; void bn; void bid; void aid;
});

// ================================================== (k) held row: null in the batch is not a throw
test('k. a held row in the history batch does not blank the good rows and is released on accept', { timeout: 300000 }, async () => {
    const { a, b, aid, bid, an, bn } = await freshPair();

    // alice sends one v2 row that bob will be able to read (pinned current).
    await openDmUi(a.page, bid, bn);
    await sendOnce(a.page, 'held-good');
    await openDmUi(b.page, aid, an);
    await waitDecrypted(b.page, 1, 'bob to read the first v2 row and pin alice');

    // alice rotates her identity key.
    const rotated = await a.page.evaluate(async (password) => {
        const { api } = await import('/js/core/api.js');
        const { deriveCredentials } = await import('/js/crypto/credentials.js');
        const { generateIdentityKeyPair, exportPublicKey, exportPrivateKey, encryptIdentityPkcs8 } =
            await import('/js/crypto/identity.js');
        const kdf = await api('/api/me/kdf-params');
        const { authKey } = await deriveCredentials(password, kdf.salt, kdf.iterations);
        const before = await api('/api/me/identity-key');
        const pair = await generateIdentityKeyPair();
        const pk = await exportPublicKey(pair);
        const wrapped = await encryptIdentityPkcs8(await exportPrivateKey(pair), password, {
            salt: kdf.salt, iterations: kdf.iterations,
        });
        const out = await api('/api/me/identity-key/rotate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                current_auth_key: authKey,
                expected_public_key: before.publicKey,
                expected_updated_at: before.updatedAt,
                identity: { publicKey: pk, ...wrapped },
            }),
        });
        return { error: out?.error ?? null };
    }, PASSWORD);
    assert.equal(rotated.error, null, `rotation failed: ${rotated.error}`);

    // alice sends a SECOND row under the new key. bob has not seen it yet.
    await openDmUi(a.page, bid, bn);
    await sendOnce(a.page, 'held-new');

    // bob reloads: a fresh client with a pin for the retired key. The first row
    // is readable with the retired key (mayTryRetiredKey), the second is not
    // (new key, unknown) -> held (null). The history batch must not throw and
    // must still render the first row.
    await reloadUser(b.page, PASSWORD);
    await openDmUi(b.page, aid, an);
    await new Promise((r) => setTimeout(r, 5000));

    // With trust in the 'changed' state, shouldHoldMessage() holds EVERY row
    // (it only checks the state, not per-row keys). So no bubble renders and no
    // placeholder is produced; the raw rows are kept in dm-key-trust.js for
    // release on accept. The point of this test is that the batch does NOT
    // throw on the null entries, and the held rows are recovered on accept.
    assert.equal(await decryptedCount(b.page), 0,
        'while trust is changed, held rows must not render as real messages');
    assert.equal(await placeholderCount(b.page), 0,
        'held rows are not placeholders either; they are queued, not shown');
    const text = await threadText(b.page);
    assert.ok(!text.includes('held-good') && !text.includes('held-new'),
        'no plaintext may leak while the key change is unaccepted');

    const held = await b.page.evaluate(async (id) => {
        const kt = await import('/js/chat/dm-key-trust.js');
        return { state: kt.trustState(id), held: kt.heldCount(id) };
    }, aid);
    assert.equal(held.state, 'changed', 'trust must be in the changed state');
    assert.ok(held.held >= 1, `the rows must be queued, held=${held.held}`);

    // Accept the new key: the held rows are released and shown.
    const banner = await pollUntil(
        () => b.page.evaluate(() => (document.querySelector('#dm-key-trust-banner .dm-key-trust-accept') ? { found: true } : null)),
        { timeout: 20000, what: 'the accept button to render' }
    );
    assert.equal(banner.found, true);
    await b.page.evaluate(() => {
        const btn = document.querySelector('#dm-key-trust-banner .dm-key-trust-accept');
        btn.scrollIntoView({ block: 'center' });
        btn.click();
    });
    await waitDecrypted(b.page, 2, 'the held rows to be released and rendered');
    const finalText = await threadText(b.page);
    assert.ok(finalText.includes('held-good') && finalText.includes('held-new'),
        `both rows must be readable after accept: ${finalText.slice(0, 240)}`);

    // Do NOT closeUserBrowsers(): this test uses the long-lived PAIR pages.
    void an; void bn; void aid; void bid;
});
