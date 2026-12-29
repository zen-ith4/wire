// tests/recovery-secret-key-ui-browser.test.mjs
//
// ROADMAP 13.3d live forced-new-Secret-Key recovery UI in real Chromium
// (+ the real server, SECRET_KEY_UPGRADE_ENABLED=true):
//
//   1. Web: /complete returns 409 secret_key_required for an account with a
//      Secret Key. The forced card shows the exact §11.4 copy, the always
//      visible web warning, the save-once sentence and loss warning, and
//      requires three randomly chosen groups to be re-typed before the
//      "Create new Secret Key" button enables. Nothing is sent before the
//      click; the retry reuses the SAME new Recovery Key (same
//      new_recovery_key/new_kdf_salt) and the SAME new Secret Key, then the
//      app signs in with the new slot. Web stores no key and calls no
//      electronAPI.
//   2. Web: leaving the forced card (Start recovery again / Back to sign in)
//      sends no retry and leaves the old password + old Secret Key valid.
//   3. Web: a lost forced-retry response commits all three secrets; the UI
//      shows the exact ambiguous copy (never "nothing changed") and the new
//      credentials work.
//   4. Web: an aborted forced retry keeps pending keys in memory; restarting
//      recovery reuses the same new Recovery Key and same new Secret Key.
//   5. Web: a local identity-restore failure after the forced commit shows
//      the exact three-secret message.
//   6. Bundled protected storage: the new Secret Key is stored exactly once
//      after success, replacing the old saved key; no store/clear before.
//   7. Bundled unprotected storage: a refused store is followed by clearing
//      the old saved key (retrying one failed clear); the new key stays only
//      in memory and still works.
//   8. Forced retry after ticket expiry is definitive (not ambiguous), keeps
//      the old credentials valid and shows the start-again message.
//   9. Accounts without a Secret Key recover unchanged: one /complete, no
//      forced card, no new_secret_key field.
//
// Limits: fake preload electronAPI + real wireHost host contract model the
// bundled renderer; real Electron safeStorage is not exercised here.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
    startRealServer,
    newUserPage,
    closeUserBrowsers,
    PASSWORD,
    rand,
    sleep,
} from './_acceptance-harness.mjs';
import { registerPayload } from './helpers/scheme3.mjs';
import { pollUntil } from './_dm-ui-helpers.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Database = require('better-sqlite3');

const NEW_PASSWORD = 'Recovered-Passw0rd!2026';

const FORCED_HEADING = 'This account had a Secret Key. Create a new one.';
const FORCED_BODY = 'Your old password and Secret Key stop working when you finish recovery. Nothing has changed yet.';
const SAVE_ONCE = 'Save it now; it cannot be shown again.';
const WEB_WARNING = 'This page is supplied by the server, so the server can see the Secret Key you type here. It protects your account data in a database dump; it does not protect you from a malicious server.';
const WEB_SAVE = 'This browser will not save it. You need it at your next sign-in. Consider changing it later in the desktop app.';
const FORMAT_HINT = 'Secret Keys start with WSK1 and look like WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX.';
const LOSS_WARNING = 'If you lose your Secret Key and your password and you have no Recovery Key, your encrypted messages cannot be recovered — not by you and not by the server operator.';
const RETYPE_PROMPT = 'Type these groups from your Secret Key to confirm you saved it:';
const CONFIRM_BUTTON = 'Create new Secret Key';
const MISMATCH = 'Those groups do not match the Secret Key above. Check them and try again.';
const AMBIGUOUS = 'We could not confirm the change. Your new password, Recovery Key and Secret Key may already be active. Keep all of them and try the new ones first.';
const LOCAL_FAILURE = 'Your password, Recovery Key and Secret Key were changed, but this device could not unlock your messages. Sign in again with your new password and Secret Key.';
const INVALID_TICKET = 'This recovery has expired or was already used. Start again.';
const SPENT_RECOVERY = 'Recovery failed. Check the username and the Recovery Key.';
const GENERIC_LOGIN_FAILURE = 'Username, password or Secret Key is wrong.';

let server = null;
let origin = '';
let auth = null;
let secretKeyService = null;
let recoveryService = null;
let accounts = null;
let registerIpCounter = 1;

/* =========================================================
 * Node setup: real accounts with Recovery Key + Secret Key
 * ========================================================= */

function dbExec(sql, ...params) {
    const db = new Database(server.dbPath);
    try {
        db.pragma('busy_timeout = 5000');
        return db.prepare(sql).run(...params);
    } finally {
        db.close();
    }
}

function installNodeStubs(base) {
    const storageMap = new Map();

    const windowStub = {
        location: {
            origin: base,
            protocol: 'http:',
            hostname: '127.0.0.1',
            pathname: '/',
            search: '',
            hash: '',
        },
        history: { replaceState() {} },
        electronAPI: {
            isElectron: true,
            async clearIdentityUnlockKey() {},
            async storeIdentityUnlockKey() { return { success: true }; },
            async getIdentityUnlockKey() { return null; },
            onUpdateAvailable() {},
            onDmNotificationClicked() {},
            showConnectScreen() {},
            showDmNotification() {},
        },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return true; },
    };
    globalThis.window = windowStub;
    globalThis.localStorage = {
        getItem(key) { return storageMap.has(key) ? storageMap.get(key) : null; },
        setItem(key, value) { storageMap.set(String(key), String(value)); },
        removeItem(key) { storageMap.delete(String(key)); },
        clear() { storageMap.clear(); },
    };
    windowStub.localStorage = globalThis.localStorage;
    globalThis.sessionStorage = {
        getItem() { return null; },
        setItem() {},
        removeItem() {},
        clear() {},
    };
    windowStub.sessionStorage = globalThis.sessionStorage;
    globalThis.document = {
        readyState: 'complete',
        addEventListener() {},
        getElementById() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        createElement() {
            return {
                style: {},
                appendChild() {},
                addEventListener() {},
                setAttribute() {},
                remove() {},
                classList: { add() {}, remove() {} },
            };
        },
        body: { appendChild() {}, insertBefore() {} },
    };

    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
        if (typeof input === 'string' && input.startsWith('/')) {
            return realFetch(base + input, init);
        }
        return realFetch(input, init);
    };
}

async function setupSecretKeyAccount(username) {
    await registerAccount(username);
    dbExec('UPDATE users SET email_verified = 1 WHERE username = ?', username);

    const login0 = await auth.login(username, PASSWORD);
    assert.equal(login0.username, username);
    assert.ok(login0.id > 0);

    await auth.initializeIdentity(PASSWORD, null);

    const enrolment = await recoveryService.beginRecoveryEnrolment({
        password: PASSWORD,
        token: auth.getToken(),
        userId: login0.id,
    });
    const recoveryKeyText = enrolment.keyText;
    const put = await recoveryService.submitRecoveryKeyEnrolment(enrolment, {
        token: auth.getToken(),
    });
    assert.equal(put.success, true, `recovery enrolment for ${username}: ${JSON.stringify(put)}`);
    recoveryService.disposeRecoveryEnrolment(enrolment);

    const enabled = await secretKeyService.enableSecretKey({
        password: PASSWORD,
        token: auth.getToken(),
        userId: login0.id,
        confirmSecretKey: async ({ keyText }) => keyText,
    });
    assert.match(enabled.secretKeyText, /^WSK1(?:-[0-9A-Z]{4}){7}-[0-9A-Z]{2}$/);
    const secretKeyText = enabled.secretKeyText;

    auth.setToken(enabled.token);
    await auth.logout();
    await sleep(20);
    globalThis.localStorage.clear();

    return {
        username,
        userId: login0.id,
        recoveryKeyText,
        secretKeyText,
    };
}

async function setupPlainAccount(username) {
    await registerAccount(username);
    dbExec('UPDATE users SET email_verified = 1 WHERE username = ?', username);

    const login0 = await auth.login(username, PASSWORD);
    await auth.initializeIdentity(PASSWORD, null);
    const enrolment = await recoveryService.beginRecoveryEnrolment({
        password: PASSWORD,
        token: auth.getToken(),
        userId: login0.id,
    });
    const recoveryKeyText = enrolment.keyText;
    const put = await recoveryService.submitRecoveryKeyEnrolment(enrolment, {
        token: auth.getToken(),
    });
    assert.equal(put.success, true, `recovery enrolment for ${username}: ${JSON.stringify(put)}`);
    recoveryService.disposeRecoveryEnrolment(enrolment);
    await auth.logout();
    await sleep(20);
    globalThis.localStorage.clear();

    return { username, userId: login0.id, recoveryKeyText, secretKeyText: null };
}

/*
 * The registration route is limited to 5 attempts per 15 minutes per client
 * IP (middleware/rateLimiter.js). This file needs nine accounts on one test
 * server, and the test server runs on loopback with Express trust proxy =
 * 'loopback', so give each registration a distinct X-Forwarded-For address.
 */
async function registerAccount(username) {
    const { body } = registerPayload(username, `${username}@example.com`, PASSWORD);
    const ip = `10.77.0.${registerIpCounter++}`;
    const res = await fetch(`${origin}/api/auth/register`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': ip,
        },
        body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    assert.equal(res.status, 201, `register ${username}: ${res.status} ${JSON.stringify(data)}`);
    return data;
}

before(async () => {
    server = await startRealServer({
        csp: 'true',
        extraEnv: { SECRET_KEY_UPGRADE_ENABLED: 'true' },
    });
    origin = server.origin;
    installNodeStubs(origin);

    const origLog = console.log;
    const origInfo = console.info;
    const origWarn = console.warn;
    console.log = () => {};
    console.info = () => {};
    console.warn = () => {};
    try {
        auth = await import('../public/js/core/auth.js');
        secretKeyService = await import('../public/js/crypto/secret-key-service.js');
        recoveryService = await import('../public/js/crypto/recovery-service.js');

        accounts = {
            web: await setupSecretKeyAccount(`rsk-web-${rand()}`),
            leave: await setupSecretKeyAccount(`rsk-leave-${rand()}`),
            lost: await setupSecretKeyAccount(`rsk-lost-${rand()}`),
            abort: await setupSecretKeyAccount(`rsk-abort-${rand()}`),
            local: await setupSecretKeyAccount(`rsk-local-${rand()}`),
            bundled: await setupSecretKeyAccount(`rsk-bundled-${rand()}`),
            unprotected: await setupSecretKeyAccount(`rsk-unprot-${rand()}`),
            expired: await setupSecretKeyAccount(`rsk-expired-${rand()}`),
            plain: await setupPlainAccount(`rsk-plain-${rand()}`),
        };
    } finally {
        console.log = origLog;
        console.info = origInfo;
        console.warn = origWarn;
    }
});

after(async () => {
    await closeUserBrowsers();
    if (server) await server.stop().catch(() => {});
});

/* =========================================================
 * Browser helpers
 * ========================================================= */

function seedKeyFor(username) {
    return `${origin}::${String(username).trim().toLowerCase()}`;
}

function installFakeElectron({ storeFails = false, clearFailures = 0 } = {}) {
    window.__skStore = new Map();
    window.__skSeed = {};
    window.__skCalls = [];
    window.__skStoreFails = storeFails === true;
    window.__skClearFailures = clearFailures;

    const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
    const keyOf = (o, u) => `${o}::${norm(u)}`;
    window.__skKeyOf = keyOf;

    window.electronAPI = {
        isElectron: true,
        async getSecretKey(o, u) {
            const key = keyOf(o, u);
            window.__skCalls.push({ op: 'get', origin: o, username: u, key });
            const text = window.__skStore.has(key)
                ? window.__skStore.get(key)
                : (window.__skSeed[key] ?? null);
            return text == null ? null : { secretKey: text };
        },
        async storeSecretKey(o, u, secretKey) {
            const key = keyOf(o, u);
            window.__skCalls.push({ op: 'store', origin: o, username: u, key, secretKey });
            if (window.__skStoreFails) {
                return { success: false, error: 'SECURE_STORAGE_UNAVAILABLE' };
            }
            window.__skStore.set(key, secretKey);
            window.__skSeed[key] = secretKey;
            return { success: true };
        },
        async clearSecretKey(o, u) {
            const key = keyOf(o, u);
            window.__skCalls.push({ op: 'clear', origin: o, username: u, key });
            if (window.__skClearFailures > 0) {
                window.__skClearFailures--;
                return false;
            }
            window.__skStore.delete(key);
            delete window.__skSeed[key];
            return true;
        },
        async clearIdentityUnlockKey() {},
        async storeIdentityUnlockKey() { return { success: true }; },
        async getIdentityUnlockKey() { return null; },
        onUpdateAvailable() {},
        onDmNotificationClicked() {},
        showConnectScreen() {},
        showDmNotification() {},
    };
}

function captureRequests(page) {
    const requests = [];
    page.on('request', (req) => {
        let raw = null;
        try { raw = req.postData(); } catch { raw = null; }
        let body = raw ?? null;
        if (typeof raw === 'string') {
            try { body = JSON.parse(raw); } catch { body = raw; }
        }
        let pathname = '';
        try { pathname = new URL(req.url()).pathname; } catch { pathname = req.url(); }
        requests.push({ method: req.method(), url: req.url(), path: pathname, body });
    });
    return requests;
}

async function openPage({ electron = false, bundled = false, storeFails = false, clearFailures = 0 } = {}) {
    assert.equal(bundled && !electron, false, 'bundled mode requires electron: true');
    const { page, browser } = await newUserPage({ viewport: { width: 1280, height: 900 }, timeout: 30000 });
    if (electron) {
        await page.evaluateOnNewDocument(installFakeElectron, { storeFails, clearFailures });
    }
    if (electron && bundled) {
        await page.evaluateOnNewDocument((endpoint) => {
            window.wireHost = Object.freeze({ serverEndpoint: endpoint });
        }, origin);
    }
    const requests = captureRequests(page);
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-recovery-link', { timeout: 30000 });
    return { page, browser, requests };
}

async function textOf(page, selector) {
    return page.$eval(selector, (el) => el.textContent.trim());
}

async function clickRecoveryLink(page) {
    await page.click('#auth-recovery-link');
    await page.waitForSelector('#recovery-form', { timeout: 15000 });
}

async function submitRecoveryStart(page, account) {
    await page.waitForSelector('#recovery-form', { timeout: 15000 });
    await page.type('#recovery-username', account.username);
    await page.type('#recovery-key', account.recoveryKeyText);
    await page.click('#recovery-form button[type="submit"]');
}

async function waitPasswordCard(page) {
    await page.waitForSelector('#recovery-password-form', { timeout: 30000 });
    const heading = await textOf(page, '#login-wrap .login-card h1');
    assert.equal(heading, 'Choose a new password');
}

async function submitNewPassword(page, newPassword = NEW_PASSWORD) {
    await page.waitForSelector('#recovery-password-form', { timeout: 30000 });
    await page.type('#recovery-new-password', newPassword);
    await page.type('#recovery-confirm-password', newPassword);
    await page.click('#recovery-password-form button[type="submit"]');
}

async function readNewRecoveryKey(page) {
    await page.waitForSelector('#recovery-new-key-text', { timeout: 30000 });
    const keyText = await pollUntil(async () => {
        const v = await page.$eval('#recovery-new-key-text', (el) => el.value).catch(() => '');
        return v && v.includes('-') ? v : null;
    }, { timeout: 20000, what: 'the new Recovery Key to be shown' });
    assert.match(keyText, /^([0-9A-Z]{4}-){13}[0-9A-Z]{3}$/);
    return keyText;
}

async function fillCheckGroups(page, selector, keyText, { wrong = false } = {}) {
    const groups = keyText.split('-');
    const handles = await page.$$(`${selector} input`);
    assert.equal(handles.length, 3, 'exactly 3 retype inputs');
    for (let i = 0; i < handles.length; i++) {
        const label = await handles[i].evaluate((input) => input.getAttribute('aria-label') || '');
        const m = /Group (\d+)/.exec(label);
        assert.ok(m, `check input ${i} must name its group, got: ${label}`);
        const value = groups[Number(m[1]) - 1];
        await handles[i].evaluate((input) => { input.value = ''; input.focus(); });
        await handles[i].type(wrong && i === 0 ? 'XXXX' : value);
    }
}

async function fillForcedGroups(page, keyText, { wrong = false } = {}) {
    const groups = keyText.split('-').slice(1);
    const handles = await page.$$('#recovery-secret-key-checks input');
    assert.equal(handles.length, 3, 'exactly 3 forced Secret Key retype inputs');
    for (let i = 0; i < handles.length; i++) {
        const label = await handles[i].evaluate((input) => input.getAttribute('aria-label') || '');
        const m = /Group (\d+)/.exec(label);
        assert.ok(m, `forced check input ${i} must name its group, got: ${label}`);
        const index = Number(m[1]) - 1;
        assert.ok(index >= 0 && index < groups.length, `group number ${m[1]} is in 1..8 after WSK1`);
        const value = groups[index];
        await handles[i].evaluate((input) => { input.value = ''; input.focus(); });
        await handles[i].type(wrong && i === 0 ? 'XXXX' : value);
    }
}

async function waitForcedCard(page) {
    await page.waitForSelector('#recovery-secret-key-card', { timeout: 30000 });
    const heading = await textOf(page, '#recovery-secret-key-heading');
    assert.equal(heading, FORCED_HEADING);
    const keyText = await pollUntil(async () => {
        const v = await page.$eval('#recovery-secret-key-text', (el) => el.value).catch(() => '');
        return /^WSK1(?:-[0-9A-Z]{4}){7}-[0-9A-Z]{2}$/.test(v) ? v : null;
    }, { timeout: 20000, what: 'the forced new Secret Key to be shown' });
    return keyText;
}

function completeRequests(requests) {
    return requests.filter((r) => r.method === 'POST' && r.path === '/api/auth/recovery/complete');
}

async function waitApp(page) {
    await page.waitForSelector('.nav-link', { timeout: 30000 });
}

async function pollLoginOutcome(page) {
    return pollUntil(async () => {
        const outcome = await page.evaluate(() => {
            if (document.querySelector('.nav-link')) return { ok: true };
            const err = document.getElementById('auth-error')?.textContent?.trim() || '';
            return err ? { ok: false, error: err } : null;
        }).catch(() => null);
        return outcome;
    }, { timeout: 30000, what: 'the login outcome' });
}

async function freshPage() {
    const opened = await newUserPage({ viewport: { width: 1280, height: 900 }, timeout: 30000 });
    return opened;
}

async function attemptLogin({ username, password, secretKey = null }) {
    const { page, browser } = await freshPage();
    try {
        await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
        await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#auth-username', { timeout: 30000 });
        await page.type('#auth-username', username);
        await page.type('#auth-password', password);
        if (secretKey !== null) await page.type('#auth-secret-key', secretKey);
        await page.click('#auth-form button');
        return await pollLoginOutcome(page);
    } finally {
        await browser.close().catch(() => {});
    }
}

async function attemptRecoveryStart({ username, recoveryKeyText }) {
    const { page, browser } = await freshPage();
    try {
        await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
        await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#auth-recovery-link', { timeout: 30000 });
        await clickRecoveryLink(page);
        await page.type('#recovery-username', username);
        await page.type('#recovery-key', recoveryKeyText);
        await page.click('#recovery-form button[type="submit"]');
        return await pollUntil(async () => {
            const outcome = await page.evaluate(() => {
                if (document.getElementById('recovery-password-form')) return { ok: true };
                const err = document.getElementById('recovery-error')?.textContent?.trim() || '';
                return err ? { ok: false, error: err } : null;
            }).catch(() => null);
            return outcome;
        }, { timeout: 30000, what: 'the recovery start outcome' });
    } finally {
        await browser.close().catch(() => {});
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
        } catch { /* indexedDB unavailable: localStorage/sessionStorage still scanned */ }
        return parts.join('\n');
    });
    for (const secret of secrets) {
        assert.ok(secret && !dump.includes(secret), 'storage scan found key material');
    }
    return dump;
}

async function domScan(page, secrets) {
    const dump = await page.evaluate(() => {
        const values = [...document.querySelectorAll('input, textarea')]
            .map((el) => el.value || '')
            .join('\n');
        return `${document.body?.innerText || ''}\n${values}`;
    });
    for (const secret of secrets) {
        assert.ok(secret && !dump.includes(secret), 'DOM scan found key material');
    }
}

function assertNoRawKeysInRequests(requests, secrets) {
    const dump = requests.map((r) => JSON.stringify(r.body ?? null)).join('\n');
    for (const secret of secrets) {
        assert.ok(secret && !dump.includes(secret), 'network request body contained raw key material');
    }
}

async function expireRecoveryTicket(userId) {
    dbExec(
        'UPDATE recovery_attempts SET ticket_expires_at_ms = ? WHERE user_id = ?',
        Date.now() - 60_000,
        userId
    );
}

async function goToForcedCard(page, account, { newPassword = NEW_PASSWORD } = {}) {
    await clickRecoveryLink(page);
    await submitRecoveryStart(page, account);
    await waitPasswordCard(page);
    await submitNewPassword(page, newPassword);
    const newRecoveryKeyText = await readNewRecoveryKey(page);
    await fillCheckGroups(page, '#recovery-new-key-checks', newRecoveryKeyText);
    await page.click('#recovery-new-key-confirm');
    const forcedKeyText = await waitForcedCard(page);
    return { newRecoveryKeyText, forcedKeyText };
}

/* =========================================================
 * 1. Web forced flow + retry reuse + sign-in with new slot
 * ========================================================= */

test('recovery Secret Key UI: web forces a new key, re-types 3 groups, and retries with the same Recovery Key', async () => {
    const account = accounts.web;
    const { page, browser, requests } = await openPage({ electron: true, bundled: false });
    let forcedKeyText = '';
    try {
        const gate = await goToForcedCard(page, account);
        forcedKeyText = gate.forcedKeyText;
        const newRecoveryKeyText = gate.newRecoveryKeyText;

        assert.equal(await textOf(page, '#recovery-secret-key-body'), FORCED_BODY);
        assert.equal(await textOf(page, '#recovery-secret-key-save-once'), SAVE_ONCE);
        assert.equal(await textOf(page, '#recovery-secret-key-format-hint'), FORMAT_HINT);
        assert.equal(await textOf(page, '#recovery-secret-key-loss'), LOSS_WARNING);
        assert.equal(await textOf(page, '#recovery-secret-key-retype-prompt'), RETYPE_PROMPT);
        assert.equal(await textOf(page, '#recovery-secret-key-confirm'), CONFIRM_BUTTON);
        assert.equal(await textOf(page, '#auth-secret-key-warning'), WEB_WARNING);
        assert.equal(await textOf(page, '#auth-secret-key-never-store'), WEB_SAVE);
        await page.waitForSelector('#auth-secret-key-web', { visible: true, timeout: 10000 });
        assert.equal(await page.$eval('#recovery-secret-key-text', (el) => el.readOnly), true);

        /* The first /complete was the zero-slot refusal: ticket untouched. */
        let completes = completeRequests(requests);
        assert.equal(completes.length, 1, 'exactly the initial /complete before the forced card');
        assert.equal(Object.hasOwn(completes[0].body, 'new_secret_key'), false, 'initial /complete carries no new_secret_key');
        assert.equal(completes[0].body.new_recovery_key.recovery_auth_key !== '', true);

        /* Nothing was sent while the forced card is open. */
        await sleep(300);
        assert.equal(completeRequests(requests).length, 1, 'opening the forced card sends nothing');

        /* Confirm is disabled until all three groups match; wrong input disables and explains. */
        assert.equal(await page.$eval('#recovery-secret-key-confirm', (el) => el.disabled), true);
        await fillForcedGroups(page, forcedKeyText, { wrong: true });
        assert.equal(await page.$eval('#recovery-secret-key-confirm', (el) => el.disabled), true);
        assert.equal(await textOf(page, '#recovery-secret-key-error'), MISMATCH);
        await sleep(200);
        assert.equal(completeRequests(requests).length, 1, 'a wrong retype sends nothing');

        /* Correcting the groups enables the button and clears the mismatch error. */
        await fillForcedGroups(page, forcedKeyText);
        assert.equal(await page.$eval('#recovery-secret-key-confirm', (el) => el.disabled), false);
        assert.equal(await textOf(page, '#recovery-secret-key-error'), '');

        await page.click('#recovery-secret-key-confirm');
        await waitApp(page);

        completes = completeRequests(requests);
        assert.equal(completes.length, 2, 'exactly one retry /complete after confirmation');
        const initial = completes[0].body;
        const retry = completes[1].body;
        assert.equal(Object.hasOwn(initial, 'new_secret_key'), false);
        assert.equal(retry.new_secret_key, true);
        assert.equal(retry.ticket, initial.ticket, 'retry keeps the same recovery ticket');
        assert.deepEqual(retry.new_recovery_key, initial.new_recovery_key, 'retry reuses the SAME new Recovery Key');
        assert.equal(retry.new_kdf_salt, initial.new_kdf_salt, 'retry reuses the SAME new KDF salt');
        assert.notEqual(retry.new_auth_key, initial.new_auth_key, 'the new Secret Key changes the auth key');

        /* Web must never touch electron storage even though a fake preload exists. */
        assert.deepEqual(await page.evaluate(() => window.__skCalls), [], 'web forced flow calls no electronAPI');
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        }), true);

        await storageScan(page, [forcedKeyText, account.secretKeyText, newRecoveryKeyText, account.recoveryKeyText]);
        await domScan(page, [forcedKeyText, account.secretKeyText]);
        assertNoRawKeysInRequests(requests, [forcedKeyText, account.secretKeyText, newRecoveryKeyText, account.recoveryKeyText]);
    } finally {
        await browser.close().catch(() => {});
    }

    /* New slot works; old password/old Redovery Key and old Secret Key do not. */
    const newLogin = await attemptLogin({
        username: account.username,
        password: NEW_PASSWORD,
        secretKey: forcedKeyText,
    });
    assert.deepEqual(newLogin, { ok: true }, 'new password + new Secret Key signs in');
    const oldPasswordNewKey = await attemptLogin({
        username: account.username,
        password: PASSWORD,
        secretKey: forcedKeyText,
    });
    assert.equal(oldPasswordNewKey.ok, false);
    assert.equal(oldPasswordNewKey.error, GENERIC_LOGIN_FAILURE);
    const newPasswordOldKey = await attemptLogin({
        username: account.username,
        password: NEW_PASSWORD,
        secretKey: account.secretKeyText,
    });
    assert.equal(newPasswordOldKey.ok, false);
    assert.equal(newPasswordOldKey.error, GENERIC_LOGIN_FAILURE);
    const oldRecovery = await attemptRecoveryStart({
        username: account.username,
        recoveryKeyText: account.recoveryKeyText,
    });
    assert.equal(oldRecovery.ok, false);
    assert.equal(oldRecovery.error, SPENT_RECOVERY);
});

/* =========================================================
 * 2. Leaving the forced card sends nothing (both leave paths)
 * ========================================================= */

test('recovery Secret Key UI: web leaving the forced card sends no retry and old credentials still work', async () => {
    const account = accounts.leave;
    const { page, browser, requests } = await openPage({ electron: false });
    try {
        const first = await goToForcedCard(page, account);
        assert.equal(completeRequests(requests).length, 1);

        /* Start recovery again: keep pending keys, send nothing, clear display. */
        await page.click('#recovery-secret-key-restart');
        await page.waitForSelector('#recovery-form', { timeout: 15000 });
        assert.equal(await page.$('#recovery-secret-key-card'), null, 'forced card gone after restart');
        assert.equal(await page.evaluate(() => document.getElementById('recovery-key')?.value), '', 'recovery form starts empty');
        await sleep(300);
        assert.equal(completeRequests(requests).length, 1, 'Start recovery again sends no retry');
        await domScan(page, [first.forcedKeyText]);

        /* Restart with the same new password: same new Recovery Key + same new Secret Key. */
        await submitRecoveryStart(page, account);
        await waitPasswordCard(page);
        await submitNewPassword(page);
        const secondNewRecoveryKey = await readNewRecoveryKey(page);
        await fillCheckGroups(page, '#recovery-new-key-checks', secondNewRecoveryKey);
        await page.click('#recovery-new-key-confirm');
        const secondForcedKey = await waitForcedCard(page);
        const completes = completeRequests(requests);
        assert.equal(completes.length, 2, 'restart included only the initial zero-slot /complete');
        assert.equal(completes[1].body.new_recovery_key.recovery_auth_key,
            completes[0].body.new_recovery_key.recovery_auth_key,
            'pending Recovery Key reused across Start recovery again');
        assert.equal(secondNewRecoveryKey, first.newRecoveryKeyText, 'same new Recovery Key shown after restart');
        assert.equal(secondForcedKey, first.forcedKeyText, 'same new Secret Key shown after restart');

        /* Back to sign in: clear the card and pending keys, still send no retry. */
        await page.click('#recovery-secret-key-signin');
        await page.waitForSelector('#auth-username', { timeout: 15000 });
        assert.equal(await page.$('#recovery-secret-key-card'), null, 'forced card gone after Back to sign in');
        await sleep(300);
        assert.equal(completeRequests(requests).length, 2, 'Back to sign in sends no retry');
        assert.equal(await page.$eval('#auth-error', (el) => el.textContent.trim()), '');
    } finally {
        await browser.close().catch(() => {});
    }

    const oldLogin = await attemptLogin({
        username: account.username,
        password: PASSWORD,
        secretKey: account.secretKeyText,
    });
    assert.deepEqual(oldLogin, { ok: true }, 'old password + old Secret Key still work');

    const oldRecovery = await attemptRecoveryStart({
        username: account.username,
        recoveryKeyText: account.recoveryKeyText,
    });
    assert.deepEqual(oldRecovery, { ok: true }, 'old Recovery Key is still valid after leaving');
});

/* =========================================================
 * 3. Lost forced-retry response after commit
 * ========================================================= */

test('recovery Secret Key UI: web lost response after forced commit shows the exact ambiguous copy', async () => {
    const account = accounts.lost;
    const { page, browser, requests } = await openPage({ electron: false });
    let forcedKeyText = '';
    try {
        ({ forcedKeyText } = await goToForcedCard(page, account));

        await page.evaluate(() => {
            const realFetch = window.fetch.bind(window);
            window.__rskDropMode = 'drop-after';
            window.__rskRealFetch = realFetch;
            window.fetch = async (input, init) => {
                const url = typeof input === 'string' ? input : (input?.url || '');
                const method = String(init?.method || input?.method || 'GET').toUpperCase();
                const body = typeof init?.body === 'string' ? init.body : '';
                const forcedComplete = window.__rskDropMode &&
                    method === 'POST' &&
                    url.includes('/api/auth/recovery/complete') &&
                    body.includes('"new_secret_key":true');
                if (forcedComplete) {
                    const mode = window.__rskDropMode;
                    window.__rskDropMode = null;
                    if (mode === 'abort-before') throw new TypeError('Failed to fetch');
                    const response = await realFetch(input, init);
                    if (mode === 'drop-after') throw new TypeError('Failed to fetch');
                    return response;
                }
                return realFetch(input, init);
            };
        });

        await fillForcedGroups(page, forcedKeyText);
        await page.click('#recovery-secret-key-confirm');

        const message = await pollUntil(async () => {
            const t = await page.$eval('#auth-error', (el) => el.textContent.trim()).catch(() => '');
            return t || null;
        }, { timeout: 30000, what: 'the ambiguous recovery message' });
        assert.equal(message, AMBIGUOUS);
        assert.equal(message.includes('Nothing has changed'), false, 'ambiguous copy must not claim nothing changed');
        assert.equal(await page.$('#recovery-secret-key-card'), null, 'forced card leaves the DOM after ambiguous retry');
        assert.equal(await page.$eval('#auth-username', (el) => el.value), account.username);
        assert.equal(completeRequests(requests).length, 2, 'lost response followed a real committed retry');
        await storageScan(page, [forcedKeyText, account.secretKeyText]);
        await domScan(page, [forcedKeyText, account.secretKeyText]);
    } finally {
        await browser.close().catch(() => {});
    }

    const newLogin = await attemptLogin({
        username: account.username,
        password: NEW_PASSWORD,
        secretKey: forcedKeyText,
    });
    assert.deepEqual(newLogin, { ok: true }, 'new password + new Secret Key work after the committed retry');
    const oldLogin = await attemptLogin({
        username: account.username,
        password: PASSWORD,
        secretKey: account.secretKeyText,
    });
    assert.equal(oldLogin.ok, false);
    assert.equal(oldLogin.error, GENERIC_LOGIN_FAILURE);
    const oldRecovery = await attemptRecoveryStart({
        username: account.username,
        recoveryKeyText: account.recoveryKeyText,
    });
    assert.equal(oldRecovery.ok, false);
    assert.equal(oldRecovery.error, SPENT_RECOVERY);
});

/* =========================================================
 * 4. Aborted forced retry keeps pending keys and reuses them
 * ========================================================= */

test('recovery Secret Key UI: web aborted forced retry keeps pending keys and reuses them on restart', async () => {
    const account = accounts.abort;
    const { page, browser, requests } = await openPage({ electron: false });
    let forcedKeyText = '';
    try {
        const first = await goToForcedCard(page, account);

        await page.evaluate(() => {
            const realFetch = window.fetch.bind(window);
            window.__rskDropMode = 'abort-before';
            window.fetch = async (input, init) => {
                const url = typeof input === 'string' ? input : (input?.url || '');
                const method = String(init?.method || input?.method || 'GET').toUpperCase();
                const body = typeof init?.body === 'string' ? init.body : '';
                const forcedComplete = window.__rskDropMode &&
                    method === 'POST' &&
                    url.includes('/api/auth/recovery/complete') &&
                    body.includes('"new_secret_key":true');
                if (forcedComplete) {
                    window.__rskDropMode = null;
                    throw new TypeError('Failed to fetch');
                }
                return realFetch(input, init);
            };
        });

        await fillForcedGroups(page, first.forcedKeyText);
        await page.click('#recovery-secret-key-confirm');
        const message = await pollUntil(async () => {
            const t = await page.$eval('#auth-error', (el) => el.textContent.trim()).catch(() => '');
            return t || null;
        }, { timeout: 30000, what: 'the ambiguous message after a request that never left' });
        assert.equal(message, AMBIGUOUS);
        assert.equal(completeRequests(requests).length, 1, 'aborted-before retry never reached the server');

        /* Old credentials must still work because nothing committed. */
        const oldLogin = await attemptLogin({
            username: account.username,
            password: PASSWORD,
            secretKey: account.secretKeyText,
        });
        assert.deepEqual(oldLogin, { ok: true }, 'old password + old Secret Key still work after aborted retry');

        /* Restart recovery with the old Recovery Key and the SAME new password. */
        await clickRecoveryLink(page);
        await submitRecoveryStart(page, account);
        await waitPasswordCard(page);
        await submitNewPassword(page);
        const newRecoveryKeyText = await readNewRecoveryKey(page);
        assert.equal(newRecoveryKeyText, first.newRecoveryKeyText, 'pending new Recovery Key was reused, not regenerated');

        await fillCheckGroups(page, '#recovery-new-key-checks', newRecoveryKeyText);
        await page.click('#recovery-new-key-confirm');
        forcedKeyText = await waitForcedCard(page);
        assert.equal(forcedKeyText, first.forcedKeyText, 'retained new Secret Key was reused, not regenerated');
        assert.equal(completeRequests(requests).length, 2, 'restart sent only the zero-slot refusal again');
        assert.equal(completeRequests(requests)[1].body.new_secret_key, undefined);

        await fillForcedGroups(page, forcedKeyText);
        await page.click('#recovery-secret-key-confirm');
        await waitApp(page);

        const completes = completeRequests(requests);
        assert.equal(completes.length, 3, 'successful retry was the only forced /complete sent');
        const retry = completes[2].body;
        assert.equal(retry.new_secret_key, true);
        assert.deepEqual(retry.new_recovery_key, completes[0].body.new_recovery_key,
            'the retried new Recovery Key is unchanged');
        await storageScan(page, [forcedKeyText, account.secretKeyText, newRecoveryKeyText]);
        assertNoRawKeysInRequests(requests, [forcedKeyText, account.secretKeyText, newRecoveryKeyText]);
    } finally {
        await browser.close().catch(() => {});
    }

    const newLogin = await attemptLogin({
        username: account.username,
        password: NEW_PASSWORD,
        secretKey: forcedKeyText,
    });
    assert.deepEqual(newLogin, { ok: true }, 'reused new password + Secret Key sign in after retry');
    const oldLoginAfter = await attemptLogin({
        username: account.username,
        password: PASSWORD,
        secretKey: account.secretKeyText,
    });
    assert.equal(oldLoginAfter.ok, false);
    assert.equal(oldLoginAfter.error, GENERIC_LOGIN_FAILURE);
});

/* =========================================================
 * 5. Local identity restore failure after forced commit
 * ========================================================= */

test('recovery Secret Key UI: forced local identity failure uses the three-secret message after commit', async () => {
    const account = accounts.local;
    const { page, browser, requests } = await openPage({ electron: false });
    let forcedKeyText = '';
    try {
        ({ forcedKeyText } = await goToForcedCard(page, account));

        await page.evaluate(() => {
            const realFetch = window.fetch.bind(window);
            window.__rskFailIdentity = true;
            window.fetch = async (input, init) => {
                const url = typeof input === 'string' ? input : (input?.url || '');
                if (window.__rskFailIdentity && url.includes('/api/me/identity-key')) {
                    window.__rskFailIdentity = false;
                    return new Response(JSON.stringify({ error: 'simulated local restore failure' }), {
                        status: 500,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                return realFetch(input, init);
            };
        });

        await fillForcedGroups(page, forcedKeyText);
        await page.click('#recovery-secret-key-confirm');

        const message = await pollUntil(async () => {
            const t = await page.$eval('#auth-error', (el) => el.textContent.trim()).catch(() => '');
            return t || null;
        }, { timeout: 30000, what: 'the forced local-failure message' });
        assert.equal(message, LOCAL_FAILURE);
        assert.equal(message.includes('Nothing has changed'), false);
        assert.equal(await page.$('#recovery-secret-key-card'), null, 'forced card gone after local restore failure');
        assert.equal(await page.$eval('#auth-username', (el) => el.value), account.username);
        assert.equal(completeRequests(requests).length, 2, 'the forced retry committed before local restore failed');
        await storageScan(page, [forcedKeyText, account.secretKeyText]);
        await domScan(page, [forcedKeyText, account.secretKeyText]);
    } finally {
        await browser.close().catch(() => {});
    }

    const newLogin = await attemptLogin({
        username: account.username,
        password: NEW_PASSWORD,
        secretKey: forcedKeyText,
    });
    assert.deepEqual(newLogin, { ok: true }, 'the committed new password + Secret Key work after the local failure');
    const oldRecovery = await attemptRecoveryStart({
        username: account.username,
        recoveryKeyText: account.recoveryKeyText,
    });
    assert.equal(oldRecovery.ok, false);
    assert.equal(oldRecovery.error, SPENT_RECOVERY);
});

/* =========================================================
 * 6. Bundled protected storage
 * ========================================================= */

test('recovery Secret Key UI: bundled protected storage saves the new key only after success and replaces the old one', async () => {
    const account = accounts.bundled;
    const { page, browser, requests } = await openPage({ electron: true, bundled: true });
    let forcedKeyText = '';
    try {
        const key = seedKeyFor(account.username);
        await page.evaluate(({ key, oldText }) => {
            window.__skSeed[key] = oldText;
            window.__skStore.set(key, oldText);
            window.__skCalls.length = 0;
        }, { key, oldText: account.secretKeyText });

        ({ forcedKeyText } = await goToForcedCard(page, account));

        /* Bundled card: no web warning/sentence, save-once shown. */
        assert.equal(await page.$('#auth-secret-key-web'), null, 'bundled forced card has no web warning box');
        assert.equal(await textOf(page, '#recovery-secret-key-save-once'), SAVE_ONCE);
        assert.equal(await textOf(page, '#recovery-secret-key-loss'), LOSS_WARNING);

        const beforeCalls = await page.evaluate(() => window.__skCalls.slice());
        assert.equal(beforeCalls.filter((c) => c.op === 'store' || c.op === 'clear').length, 0,
            'no store/clear before confirmation');

        await fillForcedGroups(page, forcedKeyText);
        await page.click('#recovery-secret-key-confirm');
        await waitApp(page);

        const calls = await page.evaluate(() => window.__skCalls.slice());
        const stores = calls.filter((c) => c.op === 'store');
        const clears = calls.filter((c) => c.op === 'clear');
        assert.equal(stores.length, 1, 'new Secret Key stored exactly once');
        assert.equal(clears.length, 0, 'protected store success needs no clear');
        assert.equal(stores[0].origin, origin);
        assert.equal(stores[0].username, account.username);
        assert.equal(stores[0].key, key);
        assert.equal(stores[0].secretKey, forcedKeyText);

        const stored = await page.evaluate((k) => window.__skStore.get(k), key);
        assert.equal(stored, forcedKeyText, 'new Secret Key replaced the old record for the username');
        const seeded = await page.evaluate((k) => window.__skSeed[k] ?? null, key);
        assert.equal(seeded, forcedKeyText);
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        }), true);
        assert.equal(completeRequests(requests).length, 2);
        await storageScan(page, [forcedKeyText, account.secretKeyText]);
        await domScan(page, [forcedKeyText, account.secretKeyText]);
        assertNoRawKeysInRequests(requests, [forcedKeyText, account.secretKeyText]);
    } finally {
        await browser.close().catch(() => {});
    }

    const newLogin = await attemptLogin({
        username: account.username,
        password: NEW_PASSWORD,
        secretKey: forcedKeyText,
    });
    assert.deepEqual(newLogin, { ok: true }, 'new password + new Secret Key work');
    const oldPasswordNewKey = await attemptLogin({
        username: account.username,
        password: PASSWORD,
        secretKey: forcedKeyText,
    });
    assert.equal(oldPasswordNewKey.ok, false);
    const newPasswordOldKey = await attemptLogin({
        username: account.username,
        password: NEW_PASSWORD,
        secretKey: account.secretKeyText,
    });
    assert.equal(newPasswordOldKey.ok, false);
});

/* =========================================================
 * 7. Bundled unprotected storage
 * ========================================================= */

test('recovery Secret Key UI: bundled unprotected storage refuses the new key and clears the old one', async () => {
    const account = accounts.unprotected;
    const { page, browser, requests } = await openPage({
        electron: true,
        bundled: true,
        storeFails: true,
        clearFailures: 1,
    });
    let forcedKeyText = '';
    try {
        const key = seedKeyFor(account.username);
        await page.evaluate(({ key, oldText }) => {
            window.__skSeed[key] = oldText;
            window.__skStore.set(key, oldText);
            window.__skCalls.length = 0;
        }, { key, oldText: account.secretKeyText });

        ({ forcedKeyText } = await goToForcedCard(page, account));
        assert.equal(await page.$('#auth-secret-key-web'), null, 'bundled unprotected card stays bundled');

        await fillForcedGroups(page, forcedKeyText);
        await page.click('#recovery-secret-key-confirm');
        await waitApp(page);

        const calls = await page.evaluate(() => window.__skCalls.slice());
        const stores = calls.filter((c) => c.op === 'store');
        const clears = calls.filter((c) => c.op === 'clear');
        assert.equal(stores.length, 1, 'one store attempt with the new key');
        assert.equal(stores[0].secretKey, forcedKeyText);
        assert.equal(clears.length, 2, 'refused store clears the old saved key, retrying one failed clear');
        assert.equal(await page.evaluate((k) => window.__skStore.has(k), key), false, 'no saved key remains for the username');
        assert.equal(await page.evaluate((k) => window.__skSeed[k] ?? null, key), null);
        assert.equal(completeRequests(requests).length, 2);
        await storageScan(page, [forcedKeyText, account.secretKeyText]);
        await domScan(page, [forcedKeyText, account.secretKeyText]);
    } finally {
        await browser.close().catch(() => {});
    }

    const newLogin = await attemptLogin({
        username: account.username,
        password: NEW_PASSWORD,
        secretKey: forcedKeyText,
    });
    assert.deepEqual(newLogin, { ok: true }, 'new Secret Key still works from in-memory entry');
});

/* =========================================================
 * 8. Forced retry after ticket expiry
 * ========================================================= */

test('recovery Secret Key UI: forced retry after ticket expiry is definitive, not ambiguous', async () => {
    const account = accounts.expired;
    const { page, browser, requests } = await openPage({ electron: false });
    try {
        const { forcedKeyText } = await goToForcedCard(page, account);
        await expireRecoveryTicket(account.userId);

        await fillForcedGroups(page, forcedKeyText);
        await page.click('#recovery-secret-key-confirm');

        const error = await pollUntil(async () => {
            const t = await page.$eval('#recovery-secret-key-error', (el) => el.textContent.trim()).catch(() => '');
            return t || null;
        }, { timeout: 30000, what: 'the expired-ticket message on the forced card' });
        assert.equal(error, INVALID_TICKET);
        assert.notEqual(error, AMBIGUOUS);
        assert.equal(await page.$eval('#recovery-secret-key-text', (el) => el.value), forcedKeyText, 'candidate key stays visible on definitive expiry');
        assert.equal(await page.$eval('#recovery-secret-key-confirm', (el) => el.disabled), true);
        assert.equal(await page.$eval('#recovery-secret-key-text', (el) => el.readOnly), true);
        assert.equal(await page.$eval('#recovery-secret-key-restart', (el) => el.disabled), false);
        assert.equal(await page.$eval('#recovery-secret-key-signin', (el) => el.disabled), false);
        assert.equal(completeRequests(requests).length, 2, 'the expired retry reached the server and was refused');

        /* Start recovery again keeps the pending keys and returns to the start card. */
        await page.click('#recovery-secret-key-restart');
        await page.waitForSelector('#recovery-form', { timeout: 15000 });
        assert.equal(await page.$('#recovery-secret-key-card'), null);
        await sleep(200);
        assert.equal(completeRequests(requests).length, 2, 'leaving the expired forced card sends nothing');
    } finally {
        await browser.close().catch(() => {});
    }

    const oldLogin = await attemptLogin({
        username: account.username,
        password: PASSWORD,
        secretKey: account.secretKeyText,
    });
    assert.deepEqual(oldLogin, { ok: true }, 'old password + old Secret Key still work after expired ticket');
    const oldRecovery = await attemptRecoveryStart({
        username: account.username,
        recoveryKeyText: account.recoveryKeyText,
    });
    assert.deepEqual(oldRecovery, { ok: true }, 'old Recovery Key is still valid after expired ticket');
});

/* =========================================================
 * 9. No-Secret-Key account recovery is unchanged
 * ========================================================= */

test('recovery Secret Key UI: accounts without a Secret Key recover unchanged and never see the forced card', async () => {
    const account = accounts.plain;
    const { page, browser, requests } = await openPage({ electron: false });
    try {
        await clickRecoveryLink(page);
        await submitRecoveryStart(page, account);
        await waitPasswordCard(page);
        await submitNewPassword(page);
        const newRecoveryKeyText = await readNewRecoveryKey(page);
        await fillCheckGroups(page, '#recovery-new-key-checks', newRecoveryKeyText);
        await page.click('#recovery-new-key-confirm');
        await waitApp(page);
        assert.equal(await page.$('#recovery-secret-key-card'), null, 'no forced Secret Key card for a no-SK account');
        const completes = completeRequests(requests);
        assert.equal(completes.length, 1, 'one /complete and no retry');
        assert.equal(Object.hasOwn(completes[0].body, 'new_secret_key'), false, 'no new_secret_key field for a no-SK account');
        assert.equal(completes[0].body.new_recovery_key.recovery_auth_key !== '', true);
    } finally {
        await browser.close().catch(() => {});
    }

    const newLogin = await attemptLogin({ username: account.username, password: NEW_PASSWORD });
    assert.deepEqual(newLogin, { ok: true }, 'no-SK account signs in with its new password');
    const oldLogin = await attemptLogin({ username: account.username, password: PASSWORD });
    assert.equal(oldLogin.ok, false);
});
