// tests/recovery-login-ui-browser.test.mjs
//
// Roadmap 11.3 live recovery login in real Chromium (+ the real server):
//
//   1. A user sets a Recovery Key in Settings, sends a DM to a second user
//      (who replies) and a group message, then — in a FRESH browser profile
//      with no local state — recovers the account with username + Recovery
//      Key, chooses a new password and lands signed in. The old DM thread
//      (both directions) and the old group message decrypt with the
//      recovered identity, which is the point of the Recovery Key.
//   2. Roadmap 11.4: BEFORE /complete is sent, the new Recovery Key is shown
//      and 3 groups must be re-typed; no /complete request exists while the
//      new-key card is open, a wrong retype sends nothing, and after the
//      confirm the user is signed in with no forced-step modal. Leaving the
//      card without confirming leaves the old password and old key valid.
//   3. The network record of the whole recovery proves the key text never
//      leaves the page: start carries only username + recoveryAuthKey, and
//      complete carries the ticket, new auth key, salt, wrapper AND the
//      atomic new_recovery_key record (whose auth key is derived from the
//      new key text).
//   4. The old session is revoked (old page falls back to the login card,
//      old password no longer works, new password does) and the old
//      Recovery Key is spent (a second recovery with it gets the generic
//      401).
//   5. TOTP variant: recovery asks for the second factor, a wrong code
//      leaves the flow on the 2FA card (no ticket) with reuse/expiry help,
//      the right code reaches the new-key confirmation, and reload after
//      recovery shows no forced-step modal.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
    startRealServer,
    registerUser,
    newUserPage,
    closeUserBrowsers,
    loginUi,
    sessionFromPage,
    openDmUi,
    openGroupUi,
    sendDmTextUi,
    sendGroupTextUi,
    PASSWORD,
    rand,
} from './_acceptance-harness.mjs';
import { clickReal, pollUntil, sleep } from './_dm-ui-helpers.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const totp = require(path.join(ROOT, 'services/totp.service.js'));
const rk = await import(path.join(ROOT, 'public/js/crypto/recovery-key.js'));

let server = null;

before(async () => {
    server = await startRealServer({ csp: 'true' });
});

after(async () => {
    await closeUserBrowsers();
    if (server) await server.stop().catch(() => {});
});

/* ------------------------------------------------------------ helpers */

async function bodyText(page) {
    return page.evaluate(() => document.body.innerText || '');
}

async function secretForms(keyText) {
    const keyBytes = rk.parseRecoveryKey(keyText);
    const { wrapKeyBytes, recoveryAuthKeyBytes } = await rk.deriveRecoveryKeys(keyBytes);
    const forms = [
        keyText,
        keyText.replaceAll('-', ''),
        Buffer.from(keyBytes).toString('base64'),
        Buffer.from(keyBytes).toString('base64url'),
        Buffer.from(keyBytes).toString('hex'),
        Buffer.from(wrapKeyBytes).toString('base64'),
        Buffer.from(wrapKeyBytes).toString('base64url'),
        Buffer.from(wrapKeyBytes).toString('hex'),
    ];
    const authB64 = Buffer.from(recoveryAuthKeyBytes).toString('base64');
    keyBytes.fill(0);
    wrapKeyBytes.fill(0);
    recoveryAuthKeyBytes.fill(0);
    return { forms, authB64 };
}

async function storageScan(page, secrets) {
    const dump = await page.evaluate(async () => {
        const parts = [];
        for (const store of [window.localStorage, window.sessionStorage]) {
            for (let i = 0; i < store.length; i++) {
                const k = store.key(i);
                parts.push(String(k), String(store.getItem(k)));
            }
        }
        try {
            const dbs = await indexedDB.databases();
            for (const info of dbs) {
                if (!info.name) continue;
                const rows = await new Promise((resolve) => {
                    const req = indexedDB.open(info.name);
                    req.onerror = () => resolve([]);
                    req.onsuccess = () => {
                        const db = req.result;
                        const names = [...db.objectStoreNames];
                        if (!names.length) { db.close(); resolve([]); return; }
                        const out = [];
                        let remaining = names.length;
                        const done = () => { remaining--; if (remaining === 0) { db.close(); resolve(out); } };
                        for (const name of names) {
                            try {
                                const getAll = db.transaction(name, 'readonly').objectStore(name).getAll();
                                getAll.onsuccess = () => { out.push(JSON.stringify(getAll.result)); done(); };
                                getAll.onerror = done;
                            } catch { done(); }
                        }
                    };
                });
                parts.push(...rows);
            }
        } catch { /* indexedDB unavailable: web storage above still scanned */ }
        return parts.join('\n');
    });
    for (const secret of secrets) {
        assert.ok(secret && !dump.includes(secret), 'storage scan found key material');
    }
    return dump;
}

async function fillCheckGroups(page, selector, keyText, { wrongFirst = false } = {}) {
    const groups = keyText.split('-');
    const handles = await page.$$(`${selector} input`);
    assert.equal(handles.length, 3, 'exactly 3 retype inputs');
    for (let i = 0; i < handles.length; i++) {
        const label = await handles[i].evaluate((input) => input.getAttribute('aria-label') || '');
        const m = /Group (\d+)/.exec(label);
        assert.ok(m, `check input ${i} must name its group, got: ${label}`);
        const value = groups[Number(m[1]) - 1];
        await handles[i].evaluate((input) => { input.value = ''; input.focus(); });
        await handles[i].type(wrongFirst && i === 0 ? 'XXXX' : value);
    }
}

async function dismissOfferIfShown(page) {
    const shown = await pollUntil(async () => {
        const found = await page.evaluate(() => {
            const el = document.getElementById('recovery-key-offer');
            return el && el.getClientRects().length > 0 ? true : null;
        }).catch(() => null);
        return found;
    }, { timeout: 25000, what: 'the first-identity Recovery Key offer' });
    assert.ok(shown);
    await clickReal(page, '#recovery-key-offer-skip');
    await pollUntil(async () => {
        const gone = await page.evaluate(() => !document.getElementById('recovery-key-offer')).catch(() => false);
        return gone ? true : null;
    }, { timeout: 15000, what: 'the offer to disappear after skipping' });
}

async function openSecurity(page) {
    await clickReal(page, '.nav-link[data-view="settings"]');
    await page.waitForSelector('#settings-category-row-security', { timeout: 20000 });
    await page.click('#settings-category-row-security');
    await page.waitForSelector('#recovery-key-setup-btn', { timeout: 20000 });
}

async function waitStatus(page, pattern, what) {
    return pollUntil(async () => {
        const t = await page.$eval('#recovery-key-status', (el) => el.textContent.trim()).catch(() => '');
        return pattern.test(t) ? t : null;
    }, {
        timeout: 25000, what,
        describe: async (last) => {
            const err = await page.$eval('#recovery-key-error', (el) => el.textContent.trim()).catch(() => '');
            return `${what}; last status=${JSON.stringify(last)} panel error=${JSON.stringify(err)}`;
        },
    });
}

/** Sets (or replaces) the Recovery Key through Settings; returns the key text. */
async function setRecoveryKeyViaUi(page, password, { code = null, nav = true } = {}) {
    if (nav) await openSecurity(page);
    await page.click('#recovery-key-setup-btn');
    await page.waitForSelector('#recovery-key-password', { timeout: 15000 });
    await page.type('#recovery-key-password', password);
    await page.click('#recovery-key-begin');
    const keyText = await pollUntil(async () => {
        const v = await page.$eval('#recovery-key-text', (el) => el.value).catch(() => '');
        return v && v.includes('-') ? v : null;
    }, { timeout: 25000, what: 'the Recovery Key to be shown once' });
    assert.match(keyText, /^([0-9A-Z]{4}-){13}[0-9A-Z]{3}$/);
    await fillCheckGroups(page, '#recovery-key-checks', keyText);
    if (code) await page.type('#recovery-key-code', code);
    await page.click('#recovery-key-confirm');
    await waitStatus(page, /set on \d{4}-\d{2}-\d{2}/i, 'status "set on <date>"');
    const cleared = await page.$eval('#recovery-key-text', (el) => el.value).catch(() => '');
    assert.equal(cleared, '', 'key textarea must be cleared after save');
    return keyText;
}

/** Fresh page (no storage) -> login card -> recovery link. */
async function openRecoveryCard(page) {
    await page.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-recovery-link', { timeout: 30000 });
    const label = await page.$eval('#auth-recovery-link', (el) => el.textContent.trim());
    assert.equal(label, 'Forgot password? Use your Recovery Key');
    await page.click('#auth-recovery-link');
    await page.waitForSelector('#recovery-form', { timeout: 15000 });
    const heading = await page.$eval('#login-wrap .login-card h1', (el) => el.textContent.trim());
    assert.equal(heading, 'Recover your account');
}

async function submitRecoveryKey(page, username, keyText) {
    await page.type('#recovery-username', username);
    await page.type('#recovery-key', keyText);
    await page.click('#recovery-form button[type="submit"]');
}

async function fillNewPassword(page, newPassword, { confirm = newPassword } = {}) {
    await page.waitForSelector('#recovery-password-form', { timeout: 25000 });
    const heading = await page.$eval('#login-wrap .login-card h1', (el) => el.textContent.trim());
    assert.equal(heading, 'Choose a new password');
    await page.type('#recovery-new-password', newPassword);
    await page.type('#recovery-confirm-password', confirm);
    await page.click('#recovery-password-form button[type="submit"]');
}

async function readNewRecoveryKey(page) {
    await page.waitForSelector('#recovery-new-key-text', { timeout: 30000 });
    const heading = await page.$eval('#login-wrap .login-card h1', (el) => el.textContent.trim());
    assert.equal(heading, 'Save your new Recovery Key');
    const newKeyText = await pollUntil(async () => {
        const v = await page.$eval('#recovery-new-key-text', (el) => el.value).catch(() => '');
        return v && v.includes('-') ? v : null;
    }, { timeout: 20000, what: 'the new Recovery Key to be shown before /complete' });
    assert.match(newKeyText, /^([0-9A-Z]{4}-){13}[0-9A-Z]{3}$/);
    return newKeyText;
}

async function confirmNewRecoveryKey(page, newKeyText) {
    await fillCheckGroups(page, '#recovery-new-key-checks', newKeyText);
    await page.click('#recovery-new-key-confirm');
}

async function completeRequests(page) {
    return page.evaluate(() => (window.__wireCapture || [])
        .filter((r) => r.method === 'POST' && r.url.includes('/api/auth/recovery/complete')));
}

async function loginUiWithPassword(page, origin, username, password) {
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-username');
    await page.type('#auth-username', username);
    await page.type('#auth-password', password);
    await page.click('#auth-form button');
}

async function freshCode(secretBytes, usedStepRef) {
    for (let i = 0; i < 200; i++) {
        const s = totp.totpStepAt(Date.now());
        if (s > usedStepRef.value) {
            usedStepRef.value = s;
            return totp.hotpCode(secretBytes, s);
        }
        await sleep(250);
    }
    throw new Error('timed out waiting for next TOTP step');
}

async function enableTotpViaUi(page) {
    await clickReal(page, '.nav-link[data-view="settings"]');
    await page.waitForSelector('#settings-category-row-security', { timeout: 20000 });
    await page.click('#settings-category-row-security');
    await page.waitForSelector('#totp-2fa-toggle', { timeout: 20000 });
    await page.click('#totp-2fa-toggle');
    await page.type('#totp-current-password', PASSWORD);
    await page.click('#totp-enable-begin');
    const secretText = await pollUntil(async () => {
        const v = await page.$eval('#totp-secret', (el) => el.textContent.trim()).catch(() => '');
        return v || null;
    }, { timeout: 20000, what: 'TOTP secret' });
    const secretBytes = totp.base32Decode(secretText);
    const usedStep = { value: totp.totpStepAt(Date.now()) };
    await page.type('#totp-confirm-code', totp.totpCode(secretBytes, Date.now()));
    await page.click('#totp-confirm-enable');
    await pollUntil(async () => {
        const v = await page.$eval('#totp-recovery-codes', (el) => el.value).catch(() => '');
        return v && v.split('\n').filter(Boolean).length === 10 ? v : null;
    }, { timeout: 20000, what: 'TOTP recovery codes' });
    return { secretBytes, usedStep };
}

/* ------------------------------------------------------------ main flow */

test('recovery login UI: fresh profile recovers with the key, shows the new key before /complete, keeps history', async () => {
    const userA = `rk-rec-a-${rand()}`;
    const userB = `rk-rec-b-${rand()}`;
    await registerUser(server.origin, userA);
    await registerUser(server.origin, userB);

    const { page: pageA } = await newUserPage({});
    await loginUi(pageA, server.origin, userA);
    await dismissOfferIfShown(pageA);
    const keyText = await setRecoveryKeyViaUi(pageA, PASSWORD);
    const oldKey = await secretForms(keyText);
    await storageScan(pageA, oldKey.forms);
    const sessA = await sessionFromPage(pageA, server.origin, userA);

    const { page: pageB } = await newUserPage({});
    await loginUi(pageB, server.origin, userB);
    await dismissOfferIfShown(pageB);
    const sessB = await sessionFromPage(pageB, server.origin, userB);

    // DM both ways.
    const dmFromA = 'dm before recovery, from a';
    const dmFromB = 'dm reply before recovery, from b';
    await openDmUi(pageA, sessB.id, userB);
    await sendDmTextUi(pageA, dmFromA);
    await openDmUi(pageB, sessA.id, userA);
    await sendDmTextUi(pageB, dmFromB);
    await pollUntil(async () => {
        const t = await pageA.$eval('#dm-thread', (el) => el.innerText).catch(() => '');
        return t.includes(dmFromA) && t.includes(dmFromB) ? t : null;
    }, { timeout: 30000, what: "B's reply to decrypt in A's thread" });

    // Group message (A is the only member; the group sender key is wrapped to
    // A's identity, which is what recovery restores).
    const created = await sessA.api('/api/groups', {
        method: 'POST',
        body: JSON.stringify({ name: `rk recovery ${rand()}` }),
    });
    const group = created.body?.group || created.body;
    assert.ok(group?.id, `group creation failed: ${created.status} ${JSON.stringify(created.body)}`);
    const gid = group.id;
    const groupText = 'group before recovery';
    await openGroupUi(pageA, gid);
    await sendGroupTextUi(pageA, sessA.api, gid, [sessA.id], groupText);

    // ---- recovery in a fresh browser profile, with the network recorded
    const { page: pageR } = await newUserPage({
        onNewDocument: () => {
            window.__wireCapture = [];
            const origFetch = window.fetch.bind(window);
            window.fetch = async (...args) => {
                try {
                    const [input, init] = args;
                    window.__wireCapture.push({
                        url: String(typeof input === 'string' ? input : input && input.url),
                        method: String((init && init.method) || (input && input.method) || 'GET'),
                        body: init && init.body ? String(init.body) : '',
                    });
                } catch { /* capture must never break the app */ }
                return origFetch(...args);
            };
        },
    });

    await openRecoveryCard(pageR);
    await submitRecoveryKey(pageR, userA, keyText);

    const newPassword = 'RecoveredPassw0rd!';
    await fillNewPassword(pageR, newPassword);

    // Roadmap 11.4: the new key card appears BEFORE /complete; nothing has
    // been sent to /complete yet.
    const newKeyText = await readNewRecoveryKey(pageR);
    assert.equal(
        (await completeRequests(pageR)).length,
        0,
        'no /complete request may exist before the new key is confirmed'
    );

    // A wrong retype is refused locally and still sends no /complete.
    await fillCheckGroups(pageR, '#recovery-new-key-checks', newKeyText, { wrongFirst: true });
    await pageR.click('#recovery-new-key-confirm');
    const retypeError = await pollUntil(async () => {
        const t = await pageR.$eval('#recovery-new-key-error', (el) => el.textContent.trim()).catch(() => '');
        return t ? t : null;
    }, { timeout: 15000, what: 'the wrong-retype error' });
    assert.match(retypeError, /do not match|match/i);
    assert.equal((await completeRequests(pageR)).length, 0, 'wrong retype must not send /complete');
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-new-key-text')),
        true,
        'the new key card must stay open after a wrong retype'
    );

    // Correct retype confirms: this is the one /complete that commits the new
    // password and the atomic replacement of the Recovery Key.
    await confirmNewRecoveryKey(pageR, newKeyText);
    await pageR.waitForSelector('.nav-link', { timeout: 60000 });

    // No forced-step modal after 11.4: the key was already installed.
    await sleep(800);
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-key-required')),
        false,
        'the removed 11.3 forced new-key modal must not appear'
    );
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-key-required-ack')),
        false
    );

    const newKey = await secretForms(newKeyText);
    await storageScan(pageR, [...oldKey.forms, ...newKey.forms]);
    const pageText = await bodyText(pageR);
    for (const secret of [...oldKey.forms, ...newKey.forms]) {
        assert.ok(!pageText.includes(secret), 'key material must not be left in the page');
    }

    // The network record: the old key text never goes out; only the derived
    // recoveryAuthKey in start. The single complete carries the ticket, new
    // password proof/wrapper AND new_recovery_key, with no public key at the
    // top level and none of the raw key material anywhere.
    const captured = await pageR.evaluate(() => window.__wireCapture || []);
    const startReq = captured.find((r) => r.method === 'POST' && r.url.includes('/api/auth/recovery/start'));
    const completes = captured.filter((r) => r.method === 'POST' && r.url.includes('/api/auth/recovery/complete'));
    assert.ok(startReq, 'start request must be captured');
    assert.equal(completes.length, 1, 'exactly one /complete after confirming the new key');
    assert.deepEqual(Object.keys(JSON.parse(startReq.body)).sort(), ['recovery_auth_key', 'username']);
    assert.equal(JSON.parse(startReq.body).recovery_auth_key, oldKey.authB64);
    const completeBody = JSON.parse(completes[0].body);
    assert.deepEqual(Object.keys(completeBody).sort(), [
        'identity', 'new_auth_key', 'new_kdf_iterations', 'new_kdf_salt',
        'new_recovery_key', 'ticket',
    ]);
    assert.equal(completeBody.identity_public_key, undefined);
    assert.deepEqual(Object.keys(completeBody.new_recovery_key).sort(), [
        'identity_public_key', 'record', 'recovery_auth_key',
    ]);
    assert.equal(completeBody.new_recovery_key.recovery_auth_key, newKey.authB64);
    assert.equal(completeBody.new_recovery_key.public_key, undefined);
    assert.equal(completeBody.new_recovery_key.record.version, 1);
    for (const req of captured) {
        const haystack = `${req.url}\n${req.body}`;
        for (const secret of [...oldKey.forms, ...newKey.forms]) {
            assert.ok(!haystack.includes(secret), 'recovery traffic must not contain Recovery Key material');
        }
        assert.ok(!haystack.includes(newPassword), 'recovery traffic must not contain the new password');
    }

    // History: both DM directions and the group message decrypt after recovery.
    await openDmUi(pageR, sessB.id, userB);
    const dmHistory = await pollUntil(async () => {
        const t = await pageR.$eval('#dm-thread', (el) => el.innerText).catch(() => '');
        return t.includes(dmFromA) && t.includes(dmFromB) ? t : null;
    }, { timeout: 30000, what: 'the old DM history to decrypt after recovery' });
    assert.match(dmHistory, /dm before recovery/);

    await openGroupUi(pageR, gid);
    await pollUntil(async () => {
        const t = await pageR.$eval('#group-messages', (el) => el.innerText).catch(() => '');
        return t.includes(groupText) ? t : null;
    }, { timeout: 30000, what: 'the old group message to decrypt after recovery' });

    // Old session revoked: the next API call from the still-open old page
    // gets the bare 401, the client runs its session-expired path (token
    // cleared), and a reload then lands on the login card.
    const revoked = await pageA.evaluate(async () => {
        try {
            const { api } = await import('/js/core/api.js');
            await api('/api/me/');
            return { resolved: true };
        } catch (e) {
            return {
                resolved: false,
                message: e.message,
                token: localStorage.getItem('token') || localStorage.getItem(`token::${location.origin}`),
            };
        }
    });
    assert.equal(revoked.resolved, false, 'a revoked session must not resolve /api/me/');
    assert.equal(revoked.message, 'Session expired');
    assert.equal(revoked.token, null, 'the session-expired path must clear the stored token');
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.waitForSelector('#auth-username', { timeout: 30000 });

    // Old password no longer works, the new one does.
    await loginUiWithPassword(pageA, server.origin, userA, PASSWORD);
    await pollUntil(async () => {
        const t = await pageA.$eval('#auth-error', (el) => el.textContent.trim()).catch(() => '');
        return /invalid|incorrect|wrong/i.test(t) ? t : null;
    }, { timeout: 20000, what: 'old password to be refused' });

    await loginUiWithPassword(pageA, server.origin, userA, newPassword);
    await pageA.waitForSelector('.nav-link', { timeout: 30000 });

    // Old Recovery Key is spent: a second recovery gets the generic 401.
    const { page: pageSpent } = await newUserPage({});
    await openRecoveryCard(pageSpent);
    await submitRecoveryKey(pageSpent, userA, keyText);
    const generic = await pollUntil(async () => {
        const t = await pageSpent.$eval('#recovery-error', (el) => el.textContent.trim()).catch(() => '');
        return t ? t : null;
    }, { timeout: 20000, what: 'the spent-key generic error' });
    assert.equal(generic, 'Recovery failed. Check the username and the Recovery Key.');
    assert.equal(
        await pageSpent.evaluate(() => !!document.getElementById('recovery-password-form')),
        false,
        'a spent key must not advance to the new-password step'
    );
    await pageSpent.close();

    // The new key from the atomic replacement works end-to-end: start is
    // accepted, prepare unwraps the new record and brings up the new-key
    // card; leaving BEFORE confirming leaves the server unchanged, so the
    // same key is still accepted afterwards (no half-committed replacement).
    const newPassword2 = 'SecondRecovered!77';
    const { page: pageNewKey } = await newUserPage({});
    await openRecoveryCard(pageNewKey);
    await submitRecoveryKey(pageNewKey, userA, newKeyText);
    await fillNewPassword(pageNewKey, newPassword2);
    const secondNewKeyText = await readNewRecoveryKey(pageNewKey);
    assert.notEqual(secondNewKeyText, newKeyText);
    assert.equal((await completeRequests(pageNewKey)).length, 0);
    await pageNewKey.close();

    const { page: pageStillNewKey } = await newUserPage({});
    await openRecoveryCard(pageStillNewKey);
    await submitRecoveryKey(pageStillNewKey, userA, newKeyText);
    await pageStillNewKey.waitForSelector('#recovery-password-form', { timeout: 30000 });
    await pageStillNewKey.close();
});

/* ------------------------------------------------------------ abort before confirm */

test('recovery login UI: leaving before confirming the new key keeps the old password and old key valid', async () => {
    const username = `rk-rec-abort-${rand()}`;
    await registerUser(server.origin, username);

    const { page: setup } = await newUserPage({});
    await loginUi(setup, server.origin, username);
    await dismissOfferIfShown(setup);
    const keyText = await setRecoveryKeyViaUi(setup, PASSWORD);
    await setup.close();

    const { page: pageR } = await newUserPage({
        onNewDocument: () => {
            window.__wireCapture = [];
            const origFetch = window.fetch.bind(window);
            window.fetch = async (...args) => {
                try {
                    const [input, init] = args;
                    window.__wireCapture.push({
                        url: String(typeof input === 'string' ? input : input && input.url),
                        method: String((init && init.method) || (input && input.method) || 'GET'),
                        body: init && init.body ? String(init.body) : '',
                    });
                } catch { /* capture must never break the app */ }
                return origFetch(...args);
            };
        },
    });
    await openRecoveryCard(pageR);
    await submitRecoveryKey(pageR, username, keyText);
    await fillNewPassword(pageR, 'AbandonedPass!123');
    const shownNewKey = await readNewRecoveryKey(pageR);
    assert.match(shownNewKey, /^([0-9A-Z]{4}-){13}[0-9A-Z]{3}$/);
    assert.equal((await completeRequests(pageR)).length, 0, 'no /complete before confirm');
    await pageR.close();

    // Old password still works and no forced step appears.
    const { page: pagePassword } = await newUserPage({});
    await loginUiWithPassword(pagePassword, server.origin, username, PASSWORD);
    await pagePassword.waitForSelector('.nav-link', { timeout: 30000 });
    await sleep(800);
    assert.equal(
        await pagePassword.evaluate(() => !!document.getElementById('recovery-key-required')),
        false
    );
    await pagePassword.close();

    // Old Recovery Key still starts recovery and reaches the new-password
    // card (the server record was never touched).
    const { page: pageKey } = await newUserPage({});
    await openRecoveryCard(pageKey);
    await submitRecoveryKey(pageKey, username, keyText);
    await pageKey.waitForSelector('#recovery-password-form', { timeout: 30000 });
    await pageKey.close();
});

/* ------------------------------------------------------------ TOTP variant */

test('recovery login UI: TOTP second factor cannot be skipped, wrong code keeps the flow, new key confirms before commit', async () => {
    const username = `rk-rec-totp-${rand()}`;
    await registerUser(server.origin, username);

    const { page } = await newUserPage({});
    await loginUi(page, server.origin, username);
    await dismissOfferIfShown(page);

    const { secretBytes, usedStep } = await enableTotpViaUi(page);
    const keyText = await setRecoveryKeyViaUi(page, PASSWORD, {
        code: await freshCode(secretBytes, usedStep),
        nav: false,
    });

    const { page: pageR } = await newUserPage({});
    await openRecoveryCard(pageR);
    await submitRecoveryKey(pageR, username, keyText);

    // Second factor required; the key alone issues no ticket.
    await pageR.waitForSelector('#recovery-2fa-form', { timeout: 25000 });
    const hint = await pageR.$eval('#login-wrap .login-card p.hint', (el) => el.textContent.trim());
    assert.match(hint, /authenticator app|recovery code/i);
    const cardText = await pageR.$eval('#login-wrap .login-card', (el) => el.innerText);
    assert.match(cardText, /cannot be used twice/i);
    assert.match(cardText, /30 minutes/i);
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-password-form')),
        false,
        'the key alone must not reach the new-password step'
    );

    // Wrong code: error, still on the 2FA card, still no ticket.
    await pageR.type('#recovery-2fa-code', '000000');
    await pageR.click('#recovery-2fa-form button[type="submit"]');
    const codeError = await pollUntil(async () => {
        const t = await pageR.$eval('#recovery-2fa-error', (el) => el.textContent.trim()).catch(() => '');
        return t ? t : null;
    }, { timeout: 20000, what: 'the wrong-code error' });
    assert.match(codeError, /invalid|not valid/i);
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-password-form')),
        false,
        'a failed second factor must not advance'
    );

    // Correct code -> new password -> new key shown BEFORE /complete ->
    // retype -> signed in, no forced-step modal.
    await pageR.type('#recovery-2fa-code', await freshCode(secretBytes, usedStep));
    await pageR.click('#recovery-2fa-form button[type="submit"]');
    const newPassword = 'TotpRecovered!42';
    await fillNewPassword(pageR, newPassword);
    const newKeyText = await readNewRecoveryKey(pageR);
    await confirmNewRecoveryKey(pageR, newKeyText);
    await pageR.waitForSelector('.nav-link', { timeout: 60000 });
    await sleep(800);
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-key-required')),
        false,
        'no forced new-key modal after TOTP recovery'
    );

    const newKey = await secretForms(newKeyText);
    await storageScan(pageR, [...(await secretForms(keyText)).forms, ...newKey.forms]);

    // Reload: normal unlock with the new password; no forced modal.
    await pageR.reload({ waitUntil: 'domcontentloaded' });
    const locked = await pageR.waitForSelector('#unlock-password', { timeout: 20000 })
        .then(() => true, () => false);
    if (locked) {
        await pageR.type('#unlock-password', newPassword);
        await pageR.evaluate(() => document.getElementById('unlock-form').requestSubmit());
    }
    await pageR.waitForSelector('.nav-link', { timeout: 30000 });
    await sleep(1500);
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-key-required')),
        false,
        'no forced step on reload either'
    );
});
