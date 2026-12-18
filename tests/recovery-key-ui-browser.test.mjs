// tests/recovery-key-ui-browser.test.mjs
//
// Roadmap 11.2 live UI in real Chromium (+ the real server):
//   1. First-identity offer appears once after login (first creation),
//      can be skipped, and does not reappear on the next login.
//   2. Settings -> Security: status starts "not set", set-up shows the
//      key once, a wrong retype blocks saving, the correct retype saves,
//      reload shows status only (key gone from the page), replace and
//      remove work, and a storage scan finds no key material.
//   3. The same set-up/remove flow with TOTP 2FA enabled.
//   4. Network capture of the FULL set-up: every fetch URL/body is
//      recorded in-page; neither the Recovery Key (text/bytes) nor the
//      wrap key may appear in any form — only recovery_auth_key (base64)
//      and the wrapped record go out to /api/me/recovery-key.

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
    PASSWORD,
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

async function openSecurity(page) {
    await clickReal(page, '.nav-link[data-view="settings"]');
    await page.waitForSelector('#settings-category-row-security', { timeout: 20000 });
    await page.click('#settings-category-row-security');
    await page.waitForSelector('#recovery-key-setup-btn', { timeout: 20000 });
}

async function statusText(page) {
    return page.$eval('#recovery-key-status', (el) => el.textContent.trim()).catch(() => '');
}

async function waitStatus(page, pattern, what) {
    return pollUntil(async () => {
        const t = await statusText(page);
        return pattern.test(t) ? t : null;
    }, {
        timeout: 25000, what,
        describe: async (last) => {
            const err = await page.$eval('#recovery-key-error', (el) => el.textContent.trim()).catch(() => '');
            return `${what}; last status=${JSON.stringify(last)} panel error=${JSON.stringify(err)}`;
        },
    });
}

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

async function assertAbsent(page, secrets, where) {
    const text = await bodyText(page);
    for (const secret of secrets) {
        assert.ok(secret && !text.includes(secret), `${where}: page must not contain key material`);
    }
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

async function fillCheckGroups(page, keyText, { wrongFirst = false } = {}) {
    const groups = keyText.split('-');
    const handles = await page.$$('#recovery-key-checks input');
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

async function reloadAndUnlock(page) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const locked = await page.waitForSelector('#unlock-password', { timeout: 20000 })
        .then(() => true, () => false);
    if (locked) {
        await page.waitForFunction(() => {
            const f = document.getElementById('unlock-form');
            return !!f && typeof f.onsubmit === 'function';
        }, { timeout: 20000 });
        await page.type('#unlock-password', PASSWORD);
        await page.evaluate(() => document.getElementById('unlock-form').requestSubmit());
    }
    await page.waitForSelector('.nav-link', { timeout: 30000 });
    await pollUntil(
        () => page.evaluate(async () => !!(await import('/js/crypto/identity-service.js')).getCurrentIdentity()),
        { timeout: 30000, what: 'identity unlocked after reload' },
    );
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

/* ------------------------------------------------------------ offer + live flow */

test('recovery UI: first-identity offer appears once and can be skipped; settings set/replace/remove', async () => {
    const username = 'rk-ui-user';
    await registerUser(server.origin, username);
    const { page } = await newUserPage({});

    await loginUi(page, server.origin, username);
    await dismissOfferIfShown(page);

    const dismissed = await page.evaluate(() => {
        const raw = localStorage.getItem('wire.recovery-key.offer-dismissed.v1');
        const obj = raw ? JSON.parse(raw) : {};
        return Object.values(obj).includes(1);
    });
    assert.ok(dismissed, 'dismissal flag must be recorded (no secret material)');

    // Second login goes through the restore branch: no offer.
    await page.evaluate(async () => {
        const m = await import('/js/core/auth.js');
        m.logout();
    });
    await page.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-username', { timeout: 30000 });
    await page.type('#auth-username', username);
    await page.type('#auth-password', PASSWORD);
    await page.click('#auth-form button');
    await page.waitForSelector('.nav-link', { timeout: 30000 });
    await sleep(3000);
    const offerAgain = await page.evaluate(() => !!document.getElementById('recovery-key-offer'));
    assert.equal(offerAgain, false, 'offer must appear only once');

    // Settings: set up.
    await openSecurity(page);
    await waitStatus(page, /not set/i, 'status "not set"');
    const setupLabel = await page.$eval('#recovery-key-setup-btn', (el) => el.textContent.trim());
    assert.match(setupLabel, /Set up/i);
    await page.click('#recovery-key-setup-btn');
    await page.waitForSelector('#recovery-key-password', { timeout: 15000 });
    await page.type('#recovery-key-password', PASSWORD);
    await page.click('#recovery-key-begin');

    const keyText1 = await pollUntil(async () => {
        const v = await page.$eval('#recovery-key-text', (el) => el.value).catch(() => '');
        return v && v.includes('-') ? v : null;
    }, { timeout: 25000, what: 'the Recovery Key to be shown once' });
    assert.match(keyText1, /^([0-9A-Z]{4}-){13}[0-9A-Z]{3}$/);
    const secrets1 = await secretForms(keyText1);

    // Typo in a retyped group blocks saving.
    await fillCheckGroups(page, keyText1, { wrongFirst: true });
    await page.click('#recovery-key-confirm');
    await pollUntil(async () => {
        const t = await page.$eval('#recovery-key-error', (el) => el.textContent.trim()).catch(() => '');
        return /do not match/i.test(t) ? t : null;
    }, { timeout: 15000, what: 'retype mismatch error' });
    await waitStatus(page, /not set/i, 'still not set after typo');

    // Correct retype saves; key is cleared from the page.
    await fillCheckGroups(page, keyText1);
    await page.click('#recovery-key-confirm');
    await waitStatus(page, /set on \d{4}-\d{2}-\d{2}/i, 'status "set on <date>"');
    const afterSave = await page.$eval('#recovery-key-text', (el) => el.value).catch(() => null);
    assert.ok(!afterSave || !afterSave.includes(keyText1), 'key textarea must be cleared after save');
    await assertAbsent(page, secrets1.forms, 'after save');
    await storageScan(page, secrets1.forms);

    // Reload shows status only, key still nowhere.
    await reloadAndUnlock(page);
    await openSecurity(page);
    await waitStatus(page, /set on \d{4}-\d{2}-\d{2}/i, 'status after reload');
    await assertAbsent(page, secrets1.forms, 'after reload');
    await storageScan(page, secrets1.forms);

    // Replace.
    const replaceLabel = await page.$eval('#recovery-key-setup-btn', (el) => el.textContent.trim());
    assert.match(replaceLabel, /Replace/i);
    await page.click('#recovery-key-setup-btn');
    await page.type('#recovery-key-password', PASSWORD);
    await page.click('#recovery-key-begin');
    const keyText2 = await pollUntil(async () => {
        const v = await page.$eval('#recovery-key-text', (el) => el.value).catch(() => '');
        return v && v.includes('-') ? v : null;
    }, { timeout: 25000, what: 'the replacement Recovery Key' });
    assert.notEqual(keyText2, keyText1);
    const secrets2 = await secretForms(keyText2);
    await fillCheckGroups(page, keyText2);
    await page.click('#recovery-key-confirm');
    await waitStatus(page, /set on \d{4}-\d{2}-\d{2}/i, 'status after replace');
    await assertAbsent(page, [...secrets1.forms, ...secrets2.forms], 'after replace');

    // Remove.
    await page.waitForSelector('#recovery-key-remove-btn', { timeout: 15000 });
    await page.click('#recovery-key-remove-btn');
    await page.type('#recovery-key-password', PASSWORD);
    await page.click('#recovery-key-remove-confirm');
    await waitStatus(page, /not set/i, 'status after remove');
    await assertAbsent(page, [...secrets1.forms, ...secrets2.forms], 'after remove');
    await storageScan(page, [...secrets1.forms, ...secrets2.forms]);
});

/* ------------------------------------------------------------ 2FA variant */

test('recovery UI: set-up and remove with TOTP 2FA enabled', async () => {
    const username = 'rk-ui-totp';
    await registerUser(server.origin, username);
    const { page } = await newUserPage({});
    await loginUi(page, server.origin, username);
    await dismissOfferIfShown(page);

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

    // Recovery set-up now demands the code too.
    await page.waitForSelector('#recovery-key-setup-btn', { timeout: 20000 });
    await page.click('#recovery-key-setup-btn');
    const codeVisible = await page.$eval('#recovery-key-code', (el) => el.style.display !== 'none');
    assert.ok(codeVisible, 'code input must be shown when TOTP is enabled');
    await page.type('#recovery-key-password', PASSWORD);
    await page.click('#recovery-key-begin');
    const keyText = await pollUntil(async () => {
        const v = await page.$eval('#recovery-key-text', (el) => el.value).catch(() => '');
        return v && v.includes('-') ? v : null;
    }, { timeout: 25000, what: 'Recovery Key with 2FA' });
    await fillCheckGroups(page, keyText);
    await page.type('#recovery-key-code', await freshCode(secretBytes, usedStep));
    await page.click('#recovery-key-confirm');
    await waitStatus(page, /set on \d{4}-\d{2}-\d{2}/i, 'status set with 2FA');

    // Remove demands password + fresh code again.
    await page.waitForSelector('#recovery-key-remove-btn', { timeout: 15000 });
    await page.click('#recovery-key-remove-btn');
    await page.type('#recovery-key-password', PASSWORD);
    await page.type('#recovery-key-code', await freshCode(secretBytes, usedStep));
    await page.click('#recovery-key-remove-confirm');
    await waitStatus(page, /not set/i, 'status removed with 2FA');
});

/* ------------------------------------------------------------ network capture */

test('recovery network capture: full set-up sends neither key nor wrap key in any form', async () => {
    const username = 'rk-net-user';
    await registerUser(server.origin, username);
    const { page } = await newUserPage({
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

    await loginUi(page, server.origin, username);
    await dismissOfferIfShown(page);

    await openSecurity(page);
    await waitStatus(page, /not set/i, 'status not set (capture user)');
    await page.click('#recovery-key-setup-btn');
    await page.type('#recovery-key-password', PASSWORD);
    await page.click('#recovery-key-begin');
    const keyText = await pollUntil(async () => {
        const v = await page.$eval('#recovery-key-text', (el) => el.value).catch(() => '');
        return v && v.includes('-') ? v : null;
    }, { timeout: 25000, what: 'Recovery Key (capture user)' });
    const { forms, authB64 } = await secretForms(keyText);
    await fillCheckGroups(page, keyText);
    await page.click('#recovery-key-confirm');
    await waitStatus(page, /set on \d{4}-\d{2}-\d{2}/i, 'status set (capture user)');

    const captured = await page.evaluate(() => window.__wireCapture || []);
    assert.ok(captured.length > 5, `expected a full request record, got ${captured.length}`);

    const puts = captured.filter((r) => r.method === 'PUT' && r.url.includes('/api/me/recovery-key'));
    assert.equal(puts.length, 1, `exactly one enrolment PUT expected, saw ${puts.length}`);
    const putBody = JSON.parse(puts[0].body);
    assert.deepEqual(
        Object.keys(putBody).sort(),
        ['current_auth_key', 'identity_public_key', 'record', 'recovery_auth_key'],
    );
    assert.equal(putBody.recovery_auth_key, authB64, 'only recoveryAuthKey (base64) of the derived pair goes out');
    assert.equal(Buffer.from(putBody.recovery_auth_key, 'base64').length, 32);
    assert.equal(putBody.record.version, 1);
    assert.equal(Buffer.from(putBody.record.iv, 'base64').length, 12);
    assert.ok(Buffer.from(putBody.record.ciphertext, 'base64').length > 0);

    for (const req of captured) {
        const haystack = `${req.url}\n${req.body}`;
        for (const secret of forms) {
            assert.ok(!haystack.includes(secret), `key material leaked in ${req.method} ${req.url}`);
        }
    }
});
