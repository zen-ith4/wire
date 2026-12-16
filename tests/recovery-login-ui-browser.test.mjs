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
//   2. The forced new-Recovery-Key step blocks the app (Escape/backdrop do
//      nothing), shows the exact copy, saves a new key through the same
//      retype flow, and leaves no key material in the page or in web
//      storage.
//   3. The network record of the whole recovery proves the key text never
//      leaves the page: start carries only username + recoveryAuthKey, and
//      complete carries only the ticket, new auth key, salt and wrapper.
//   4. The old session is revoked (old page falls back to the login card,
//      old password no longer works, new password does) and the old
//      Recovery Key is spent (a second recovery with it gets the generic
//      401).
//   5. TOTP variant: recovery asks for the second factor, a wrong code
//      leaves the flow on the 2FA card (no ticket), the right code
//      completes, and the explicit "I understand I will have no way back"
//      acknowledgement is honoured on the next login.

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

test('recovery login UI: fresh profile recovers with the key, keeps DM/group history, forces a new key', async () => {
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
    await pageR.waitForSelector('.nav-link', { timeout: 60000 });

    // Forced new-key step: blocking, exact copy, Escape does nothing.
    await pageR.waitForSelector('#recovery-key-required', { timeout: 30000 });
    const modalText = await pageR.$eval('#recovery-key-required', (el) => el.innerText);
    assert.match(modalText, /Set up a new Recovery Key/);
    assert.match(modalText, /that key is spent/i);
    assert.match(modalText, /I understand I will have no way back/);
    await pageR.keyboard.press('Escape');
    await sleep(400);
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-key-required')),
        true,
        'Escape must not dismiss the forced step'
    );
    await pageR.mouse.click(5, 5);
    await sleep(300);
    assert.equal(
        await pageR.evaluate(() => !!document.getElementById('recovery-key-required')),
        true,
        'backdrop click must not dismiss the forced step'
    );

    // Save a new key through the forced step.
    await pageR.click('#recovery-key-required-setup');
    await pageR.type('#recovery-key-required-password', newPassword);
    await pageR.click('#recovery-key-required-begin');
    const newKeyText = await pollUntil(async () => {
        const v = await pageR.$eval('#recovery-key-required-text', (el) => el.value).catch(() => '');
        return v && v.includes('-') ? v : null;
    }, { timeout: 25000, what: 'the new Recovery Key in the forced step' });
    await fillCheckGroups(pageR, '#recovery-key-required-checks', newKeyText);
    await pageR.click('#recovery-key-required-confirm');
    await pollUntil(async () => {
        const gone = await pageR.evaluate(() => !document.getElementById('recovery-key-required')).catch(() => false);
        return gone ? true : null;
    }, { timeout: 20000, what: 'the forced step to close after saving' });

    const newKey = await secretForms(newKeyText);
    await storageScan(pageR, [...oldKey.forms, ...newKey.forms]);
    const pageText = await bodyText(pageR);
    for (const secret of [...oldKey.forms, ...newKey.forms]) {
        assert.ok(!pageText.includes(secret), 'key material must not be left in the page');
    }

    // The network record: the key text never goes out; only the derived
    // recoveryAuthKey in start, and no public key in complete.
    const captured = await pageR.evaluate(() => window.__wireCapture || []);
    const startReq = captured.find((r) => r.method === 'POST' && r.url.includes('/api/auth/recovery/start'));
    const completeReq = captured.find((r) => r.method === 'POST' && r.url.includes('/api/auth/recovery/complete'));
    assert.ok(startReq, 'start request must be captured');
    assert.ok(completeReq, 'complete request must be captured');
    assert.deepEqual(Object.keys(JSON.parse(startReq.body)).sort(), ['recovery_auth_key', 'username']);
    assert.equal(JSON.parse(startReq.body).recovery_auth_key, oldKey.authB64);
    const completeBody = JSON.parse(completeReq.body);
    assert.deepEqual(Object.keys(completeBody).sort(), [
        'identity', 'new_auth_key', 'new_kdf_iterations', 'new_kdf_salt', 'ticket',
    ]);
    assert.equal(completeBody.identity_public_key, undefined);
    for (const req of captured) {
        const haystack = `${req.url}\n${req.body}`;
        for (const secret of oldKey.forms) {
            assert.ok(!haystack.includes(secret), 'recovery traffic must not contain the Recovery Key');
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
        return /invalid|incorrect/i.test(t) ? t : null;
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
});

/* ------------------------------------------------------------ TOTP variant */

test('recovery login UI: TOTP second factor cannot be skipped, wrong code keeps the flow, ack is honoured', async () => {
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

    // Correct code completes.
    await pageR.type('#recovery-2fa-code', await freshCode(secretBytes, usedStep));
    await pageR.click('#recovery-2fa-form button[type="submit"]');
    const newPassword = 'TotpRecovered!42';
    await fillNewPassword(pageR, newPassword);
    await pageR.waitForSelector('.nav-link', { timeout: 60000 });

    // Forced step: take the explicit no-way-back acknowledgement.
    await pageR.waitForSelector('#recovery-key-required', { timeout: 30000 });
    const ack = await pageR.$eval('#recovery-key-required-ack', (el) => el.textContent.trim());
    assert.equal(ack, 'I understand I will have no way back');
    await pageR.click('#recovery-key-required-ack');
    await pollUntil(async () => {
        const gone = await pageR.evaluate(() => !document.getElementById('recovery-key-required')).catch(() => false);
        return gone ? true : null;
    }, { timeout: 15000, what: 'the acknowledgement to close the forced step' });

    // The acknowledgement is remembered for this recovery event: a reload
    // does not force it again, but the account still has no Recovery Key.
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
        'an acknowledged forced step must not reappear on reload'
    );
});
