// tests/secret-key-ui-browser.test.mjs
//
// ROADMAP 13.3b live UI in real Chromium (+ the real server):
//   1. The login form (never registration) always shows the optional Secret
//      Key field, the visible web server-can-see warning and the never-store
//      label; a keyed account needs its Secret Key at every web sign-in.
//   2. Malformed input and a pasted Recovery Key are rejected locally, with
//      zero network requests; server failures keep the generic message; a
//      zero-slot account is unchanged and the login request shape is
//      identical with and without a key.
//   3. The in-memory slot survives TOTP and email verification and reaches
//      identity initialization.
//   4. Web storage, the DOM and network bodies contain no Secret Key material.
//   5. Bundled mode (fake preload electronAPI + real wireHost host contract):
//      saved key used, typed key
//      overrides, a key is stored only after the whole login succeeded,
//      failed saved-key attempts never delete/overwrite and offer the two
//      fallbacks, and a late saved-key read for a previous username is
//      ignored.
//   6. Server-loaded Electron (electronAPI but no bundled wireHost): exactly
//      like web — the warning and never-store label are visible and there are
//      zero get/store/clear calls, including after a successful keyed login.
//
// Real Electron safeStorage is NOT exercised here (the fake preload only
// models the renderer contract); see the report's manual steps.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
    startRealServer,
    newUserPage,
    registerUser,
    closeUserBrowsers,
    jsonClient,
    PASSWORD,
    sleep,
    waitFor,
} from './_acceptance-harness.mjs';
import { pollUntil } from './_dm-ui-helpers.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Database = require('better-sqlite3');
const totp = require(path.join(ROOT, 'services/totp.service.js'));

const SECRET_KEY_LABEL = 'Secret Key (optional)';
const SECRET_KEY_PLACEHOLDER = 'WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX';
const SECRET_KEY_HINT = 'Only enter a Secret Key if you turned one on for this account.';
const WEB_WARNING = 'This page is supplied by the server, so the server can see the Secret Key you type here. It protects your account data in a database dump; it does not protect you from a malicious server.';
const WEB_NEVER_STORE = 'This browser never stores your Secret Key. You must type it at every sign-in.';
const SAVED_INDICATOR = 'Using the Secret Key saved for this username on this device';
const USE_DIFFERENT = 'Use a different Secret Key';
const FORGET_SAVED = 'Forget saved Secret Key';
const SIGN_IN_WITHOUT = 'Sign in without the saved Secret Key';
const CLEAR_NOTE = 'This removes the saved Secret Key for this username from this device.';
const NOTHING_SAVED = 'Nothing is saved for this username on this device.';
const INVALID_KEY_MESSAGE = 'That does not look like a Secret Key. Check it for typos and try again.';
const RECOVERY_KEY_MESSAGE = 'That looks like a Recovery Key, not a Secret Key. Enter the Secret Key you saved when you turned it on, or leave this field blank if you don\'t use one.';
const GENERIC_LOGIN_FAILURE = 'Username, password or Secret Key is wrong.';
const RECOVERY_OFFER_KEY = 'wire.recovery-key.offer-dismissed.v1';

const SHOTS = path.join(os.tmpdir(), 'wire-13-3b-screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

let server = null;
let sink = null;
let origin = '';
let accounts = null;
let wrongKeyText = '';
let auth = null;
let realSk = null;
let deriveCredentials = null;
/*
 * TOTP replay protection is global per account: last_accepted_step only
 * moves forward. Enrollment confirm consumes one step, and each later
 * successful 2FA login needs a strictly newer step, so track the last step
 * used here and wait for the next one when two successes fall in one step.
 */
const totpLastStep = new Map();

async function freshTotpCode(username, secretBase32) {
    const secretBytes = totp.base32Decode(secretBase32);
    const last = totpLastStep.has(username) ? totpLastStep.get(username) : -1;
    let step = Math.max(totp.totpStepAt(Date.now()), last + 1);
    for (;;) {
        const now = Date.now();
        if (totp.totpStepAt(now) >= step) break;
        await sleep(Math.max(20, step * 30000 - now + 30));
    }
    /* Our step must still be inside the server's +-1 window. */
    const actual = totp.totpStepAt(Date.now());
    if (actual - step > 1) step = actual;
    totpLastStep.set(username, step);
    return totp.totpCode(secretBytes, step * 30000);
}

/* =========================================================
 * Minimal SMTP sink (email verification delivery)
 * ========================================================= */

async function startSmtpSink() {
    const messages = [];
    const sockets = new Set();
    const srv = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        let buffer = '';
        let inData = false;
        let data = '';
        socket.write('220 wire-test ESMTP\r\n');
        socket.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            let idx;
            while ((idx = buffer.indexOf('\r\n')) >= 0) {
                const line = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 2);
                if (inData) {
                    if (line === '.') {
                        messages.push(data);
                        inData = false;
                        data = '';
                        socket.write('250 OK queued\r\n');
                    } else {
                        data += line.replace(/^\.\./, '.') + '\n';
                    }
                    continue;
                }
                const verb = line.slice(0, 4).toUpperCase();
                if (verb === 'EHLO' || verb === 'HELO') socket.write('250-wire-test\r\n250 OK\r\n');
                else if (verb === 'MAIL' || verb === 'RCPT' || verb === 'RSET' || verb === 'NOOP') socket.write('250 OK\r\n');
                else if (verb === 'DATA') {
                    inData = true;
                    data = '';
                    socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
                } else if (verb === 'QUIT') {
                    socket.write('221 Bye\r\n');
                    socket.end();
                } else socket.write('250 OK\r\n');
            }
        });
    });
    await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', resolve);
    });
    return {
        port: srv.address().port,
        messages,
        close: () => new Promise((resolve) => {
            for (const socket of sockets) socket.destroy();
            srv.close(resolve);
        }),
    };
}

function codeFromLastEmail() {
    const body = sink.messages[sink.messages.length - 1] || '';
    const match = body.match(/\b(\d{6})\b/);
    return match ? match[1] : null;
}

/* =========================================================
 * Node setup: real accounts + Secret Key / TOTP / recovery keys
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

function dbGet(sql, ...params) {
    const db = new Database(server.dbPath);
    try {
        db.pragma('busy_timeout = 5000');
        return db.prepare(sql).get(...params);
    } finally {
        db.close();
    }
}

function seedKey(username) {
    return `${origin}::${String(username).trim().toLowerCase()}`;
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
    return { storageMap };
}

async function expectedAuthKeyFor(username, secretKeyBytes) {
    const row = dbGet(
        'SELECT kdf_salt, kdf_iterations FROM users WHERE username = ? COLLATE NOCASE',
        username
    );
    assert.ok(row && row.kdf_salt, `KDF params for ${username}`);
    const derived = await deriveCredentials(
        PASSWORD,
        row.kdf_salt,
        row.kdf_iterations,
        secretKeyBytes
    );
    derived.wrapKeyBytes.fill(0);
    return derived.authKey;
}

async function registerVerifiedAccount(username) {
    const reg = await registerUser(origin, username);
    dbExec('UPDATE users SET email_verified = 1 WHERE username = ?', username);
    return reg;
}

async function setupSecretKeyAccount(username, { withTotp = false, withEmail = false } = {}) {
    const reg = await registerUser(origin, username);
    let registrationEmailCode = null;
    if (withEmail) {
        registrationEmailCode = codeFromLastEmail();
        assert.match(registrationEmailCode || '', /^\d{6}$/, 'registration email code captured');
    }
    dbExec('UPDATE users SET email_verified = 1 WHERE username = ?', username);

    const login0 = await auth.login(username, PASSWORD);
    assert.equal(login0.username, username);
    assert.ok(login0.id > 0);

    globalThis.localStorage.setItem(
        RECOVERY_OFFER_KEY,
        JSON.stringify({ [`${origin}|${login0.id}`]: 1 })
    );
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
    assert.equal(typeof enabled.secretKeyText, 'string');
    assert.equal(enabled.secretKeyText, enabled.secretKeyText.toUpperCase());
    const secretKeyBytes = realSk.parseSecretKey(enabled.secretKeyText);
    auth.setToken(enabled.token);

    let totpSecretBase32 = null;
    if (withTotp) {
        const kdf = await (await fetch(
            `${origin}/api/auth/kdf-params?username=${encodeURIComponent(username)}`
        )).json();
        const { authKey, wrapKeyBytes } = await deriveCredentials(
            PASSWORD,
            kdf.salt,
            kdf.iterations,
            secretKeyBytes
        );
        wrapKeyBytes.fill(0);
        const client = jsonClient(origin, auth.getToken());
        const begin = await client('/api/settings/2fa/totp/enable', {
            method: 'POST',
            body: JSON.stringify({ current_auth_key: authKey }),
        });
        assert.equal(begin.status, 200, `TOTP enable for ${username}: ${JSON.stringify(begin.body)}`);
        totpSecretBase32 = begin.body.secretBase32;
        const secretBytes = totp.base32Decode(totpSecretBase32);
        const confirmStep = totp.totpStepAt(Date.now());
        const code = totp.totpCode(secretBytes, confirmStep * 30000);
        const confirm = await client('/api/settings/2fa/totp/confirm', {
            method: 'POST',
            body: JSON.stringify({ code }),
        });
        assert.equal(confirm.status, 200, `TOTP confirm for ${username}: ${JSON.stringify(confirm.body)}`);
        totpLastStep.set(username, confirmStep);
    }

    await auth.logout();
    await sleep(20);

    if (withEmail) {
        dbExec('UPDATE users SET email_verified = 0 WHERE username = ?', username);
    }

    return {
        username,
        userId: login0.id,
        email: `${username}@example.com`,
        secretKeyText: enabled.secretKeyText,
        secretKeyBytes,
        recoveryKeyText,
        totpSecretBase32,
        registrationEmailCode,
        registrationAuthKey: reg.authKey,
    };
}

/* =========================================================
 * Browser helpers
 * ========================================================= */

function installFakeElectron() {
    window.__skStore = new Map();
    window.__skSeed = {};
    window.__skCalls = [];
    window.__skHoldUser = null;
    window.__skHoldWaiters = [];

    const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
    const keyOf = (o, u) => `${o}::${norm(u)}`;
    window.__skKeyOf = keyOf;

    const api = {
        isElectron: true,
        async getSecretKey(o, u) {
            const key = keyOf(o, u);
            window.__skCalls.push({ op: 'get', origin: o, username: u, key });
            if (window.__skHoldUser && norm(window.__skHoldUser) === norm(u)) {
                window.__skHoldUser = null;
                await new Promise((resolve) => {
                    window.__skHoldWaiters.push(resolve);
                });
            }
            const text = window.__skStore.has(key)
                ? window.__skStore.get(key)
                : (window.__skSeed[key] ?? null);
            return text == null ? null : { secretKey: text };
        },
        async storeSecretKey(o, u, secretKey) {
            const key = keyOf(o, u);
            const appMounted = !!document.querySelector('.nav-link');
            window.__skCalls.push({
                op: 'store',
                origin: o,
                username: u,
                key,
                secretKey,
                appMounted,
            });
            window.__skStore.set(key, secretKey);
            window.__skSeed[key] = secretKey;
            return { success: true };
        },
        async clearSecretKey(o, u) {
            const key = keyOf(o, u);
            window.__skCalls.push({ op: 'clear', origin: o, username: u, key });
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
    window.electronAPI = api;
}

function captureRequests(page) {
    const requests = [];
    page.on('request', (req) => {
        let raw = null;
        try {
            raw = req.postData();
        } catch {
            raw = null;
        }
        let body = raw ?? null;
        if (typeof raw === 'string') {
            try { body = JSON.parse(raw); } catch { body = raw; }
        }
        let pathname = '';
        try {
            pathname = new URL(req.url()).pathname;
        } catch {
            pathname = req.url();
        }
        requests.push({ method: req.method(), url: req.url(), path: pathname, body });
    });
    return requests;
}

async function openPage({ electron = false, bundled = false, seed = null } = {}) {
    assert.equal(bundled && !electron, false, 'bundled mode requires electron: true');
    const { page, browser } = await newUserPage({
        viewport: { width: 1280, height: 900 },
        timeout: 30000,
        onNewDocument: electron ? installFakeElectron : undefined,
    });
    if (electron && bundled) {
        /*
         * The real bundled signal (preload.js): a frozen wireHost host
         * contract. Tests load from the real HTTP origin, so inject the same
         * contract before the app's modules evaluate; server-loaded Electron
         * deliberately gets electronAPI without wireHost.
         */
        await page.evaluateOnNewDocument((endpoint) => {
            window.wireHost = Object.freeze({ serverEndpoint: endpoint });
        }, origin);
    }
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-secret-key', { timeout: 20000 });
    await page.waitForFunction(() => {
        const el = document.getElementById('auth-secret-key-label');
        return !!el && el.textContent.trim().length > 0;
    });
    if (electron && bundled) {
        assert.equal(
            await page.evaluate(() => window.wireHost && window.wireHost.serverEndpoint),
            origin,
            'bundled test page must receive the real wireHost signal'
        );
    }
    if (electron && seed) {
        await page.evaluate((values) => {
            Object.assign(window.__skSeed, values);
        }, seed);
    }
    const requests = captureRequests(page);
    return {
        page,
        browser,
        requests,
        close: () => browser.close().catch(() => {}),
    };
}

async function fillLogin(page, { username, password = PASSWORD, secretKey = null }) {
    if (username !== undefined) await setInput(page, '#auth-username', username);
    if (password !== undefined) await setInput(page, '#auth-password', password);
    if (secretKey !== null) await setInput(page, '#auth-secret-key', secretKey);
}

/* Puppeteer typing helper (this harness is Puppeteer, not Playwright). */
async function setInput(page, selector, value) {
    const text = String(value == null ? '' : value);
    await page.$eval(selector, (el) => { el.value = ''; });
    if (text.length > 0) {
        await page.type(selector, text);
    } else {
        await page.$eval(selector, (el) => {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        });
    }
}

async function textOf(page, selector) {
    return page.$eval(selector, (el) => (el.textContent || '').trim());
}

async function attrOf(page, selector, name) {
    return page.$eval(selector, (el, attr) => el.getAttribute(attr), name);
}

async function inputOf(page, selector) {
    return page.$eval(selector, (el) => el.value);
}

async function submitLogin(page) {
    await page.click('#auth-form button[type="submit"]');
}

async function waitText(page, selector, expected, timeout = 20000) {
    return pollUntil(async () => {
        const info = await page.$eval(selector, (el) => ({
            text: (el.textContent || '').trim(),
            hidden: !!el.hidden || el.getClientRects().length === 0,
        })).catch(() => null);
        if (!info || info.hidden) return null;
        const ok = expected instanceof RegExp ? expected.test(info.text) : info.text === expected;
        return ok ? info.text : null;
    }, { timeout, what: `${selector} to show ${expected}` });
}

async function waitAuthError(page, expected = GENERIC_LOGIN_FAILURE, timeout = 20000) {
    return waitText(page, '#auth-error', expected, timeout);
}

async function waitApp(page) {
    await page.waitForSelector('.nav-link', { timeout: 60000 });
    await waitFor(
        () => page.evaluate(() => !!(localStorage.getItem('token') || localStorage.getItem(`token::${location.origin}`))),
        15000,
        50
    );
    /*
     * The app mounts inside onSuccess; finalizeLoginSecretKey() (session
     * marker, bundled store, slot zeroing) runs right after onSuccess
     * resolves. Wait for that marker so assertions never race it.
     */
    await pollUntil(
        () => page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey() || m.sessionUsedZeroSecretKey();
        }),
        { timeout: 20000, what: 'the session Secret Key marker after login' }
    );
}

async function isVisible(page, selector) {
    return page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        if (el.hidden) return false;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }, selector);
}

async function waitVisible(page, selector, timeout = 15000) {
    const visible = await pollUntil(() => isVisible(page, selector), {
        timeout,
        what: `${selector} visible`,
    });
    assert.equal(visible, true);
}

async function waitHidden(page, selector, timeout = 15000) {
    const hidden = await pollUntil(async () => !(await isVisible(page, selector)), {
        timeout,
        what: `${selector} hidden`,
    });
    assert.equal(hidden, true);
}

async function screenshot(page, name) {
    const target = path.join(SHOTS, name);
    await page.screenshot({ path: target, fullPage: false });
    return target;
}

async function skCalls(page) {
    return page.evaluate(() => window.__skCalls || []);
}

async function skSeed(page) {
    return page.evaluate(() => ({ ...window.__skSeed }));
}

async function loginRequests(requests) {
    return requests.filter((r) => r.path === '/api/auth/login');
}

async function kdfRequests(requests) {
    return requests.filter((r) => r.path === '/api/auth/kdf-params');
}

async function storageScan(page) {
    return page.evaluate(async () => {
        const parts = [];
        for (const store of [window.localStorage, window.sessionStorage]) {
            for (let i = 0; i < store.length; i++) {
                const k = store.key(i);
                parts.push(`storage-key:${k}`, `storage-val:${String(store.getItem(k))}`);
            }
        }
        parts.push(`cookie:${document.cookie}`);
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
                        const done = () => {
                            remaining--;
                            if (remaining === 0) { db.close(); resolve(out); }
                        };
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
        } catch { /* unavailable: web storage and DOM are still scanned */ }
        try {
            if (window.caches) {
                for (const name of await caches.keys()) {
                    const cache = await caches.open(name);
                    for (const req of await cache.keys()) {
                        parts.push(`cache-key:${req.url}`);
                        const res = await cache.match(req);
                        if (res) parts.push(`cache-body:${await res.text()}`);
                    }
                }
            }
        } catch { /* cache unavailable */ }
        parts.push(`dom:${document.documentElement.outerHTML}`);
        parts.push(`body:${document.body.innerText}`);
        return parts.join('\n');
    });
}

function secretForms(account) {
    const key = account.secretKeyText;
    const bytes = account.secretKeyBytes;
    return {
        forms: [
            key,
            key.toLowerCase(),
            key.replaceAll('-', ''),
            showNoDashesLower(key),
            Buffer.from(bytes).toString('hex'),
            Buffer.from(bytes).toString('base64'),
            Buffer.from(bytes).toString('base64url'),
        ],
        authKey: null,
    };
}

function showNoDashesLower(key) {
    return key.replaceAll('-', '').toLowerCase();
}

/* =========================================================
 * Lifecycle
 * ========================================================= */

let secretKeyService = null;
let recoveryService = null;

before(async () => {
    sink = await startSmtpSink();
    server = await startRealServer({
        csp: 'true',
        extraEnv: {
            SECRET_KEY_UPGRADE_ENABLED: 'true',
            EMAIL_ENABLED: 'true',
            EMAIL_2FA_SECRET: 'e'.repeat(32),
            SMTP_HOST: '127.0.0.1',
            SMTP_PORT: String(sink.port),
            SMTP_FROM: 'wire@test.invalid',
        },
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
        realSk = await import('../public/js/crypto/secret-key.js');
        deriveCredentials = (await import('../public/js/crypto/credentials.js')).deriveCredentials;
        const generated = realSk.generateSecretKey();
        wrongKeyText = realSk.formatSecretKey(generated);
        generated.fill(0);

        const zeroReg = await registerVerifiedAccount('skzero');
        const alice = await setupSecretKeyAccount('skalice');
        const totpAccount = await setupSecretKeyAccount('sktotp', { withTotp: true });
        const emailAccount = await setupSecretKeyAccount('skemail', { withEmail: true });
        const emailStoreAccount = await setupSecretKeyAccount('skemailstore', { withEmail: true });

        accounts = {
            alice,
            zero: {
                username: 'skzero',
                authKey: zeroReg.authKey,
                secretKeyText: null,
                secretKeyBytes: null,
            },
            totp: totpAccount,
            email: emailAccount,
            emailStore: emailStoreAccount,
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
    if (sink) await sink.close().catch(() => {});
});

/* =========================================================
 * 1. Web warning, field presence and "required every login"
 * ========================================================= */

test('secret key UI: the web login shows the visible server-can-see warning and requires the Secret Key every login', async () => {
    const session = await openPage();
    const { page, requests } = session;
    try {
        /* Login form copy is always present on a fresh login card. */
        assert.equal(await textOf(page, '#auth-secret-key-label'), SECRET_KEY_LABEL);
        assert.equal(await attrOf(page, '#auth-secret-key', 'placeholder'), SECRET_KEY_PLACEHOLDER);
        assert.equal(await textOf(page, '#auth-secret-key-hint'), SECRET_KEY_HINT);
        assert.equal(await textOf(page, '#auth-secret-key-warning'), WEB_WARNING);
        assert.equal(await textOf(page, '#auth-secret-key-never-store'), WEB_NEVER_STORE);
        await waitVisible(page, '#auth-secret-key-web');
        await waitHidden(page, '#auth-secret-key-saved');
        await waitHidden(page, '#auth-secret-key-failed');
        await waitHidden(page, '#auth-secret-key-empty');

        /* Registration never shows the Secret Key field. */
        await page.click('#switch-auth');
        await page.waitForSelector('#auth-email');
        assert.equal(await page.$('#auth-secret-key'), null, 'register card has no Secret Key field');
        assert.equal(await page.$('#auth-secret-key-field'), null);
        await page.click('#switch-auth');
        await page.waitForSelector('#auth-secret-key');
        await waitVisible(page, '#auth-secret-key-web');

        /* Normal state screenshot (web). */
        await fillLogin(page, { username: accounts.alice.username, password: PASSWORD, secretKey: '' });
        await screenshot(page, 'web-login-normal.png');

        /* Correct key succeeds and sends only the existing wire fields. */
        requests.length = 0;
        await setInput(page, '#auth-secret-key', accounts.alice.secretKeyText);
        await submitLogin(page);
        await waitApp(page);

        const expectedAliceAuthKey = await expectedAuthKeyFor(
            accounts.alice.username,
            accounts.alice.secretKeyBytes
        );
        const firstLogins = await loginRequests(requests);
        assert.equal(firstLogins.length, 1, 'one login request with the correct key');
        assert.deepEqual(
            Object.keys(firstLogins[0].body).sort(),
            ['auth_key', 'username'],
            'login request body is unchanged: no secret_key field'
        );
        assert.equal(firstLogins[0].body.username, accounts.alice.username);
        assert.equal(firstLogins[0].body.auth_key, expectedAliceAuthKey);
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        }), true);

        /* Log out and reload to the login card. */
        await page.evaluate(async () => {
            const a = await import('/js/core/auth.js');
            a.logout();
        });
        await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#auth-secret-key');
        await waitVisible(page, '#auth-secret-key-web');
        assert.equal(await textOf(page, '#auth-secret-key-warning'), WEB_WARNING);
        assert.equal(await inputOf(page, '#auth-secret-key'), '', 'fresh login card starts with an empty Secret Key field');

        /* Blank field on a keyed account fails generically. */
        requests.length = 0;
        await fillLogin(page, { username: accounts.alice.username, password: PASSWORD, secretKey: '' });
        await submitLogin(page);
        const errorText = await waitAuthError(page);
        assert.equal(errorText, GENERIC_LOGIN_FAILURE);
        const wrongLogins = await loginRequests(requests);
        assert.equal(wrongLogins.length, 1);
        assert.deepEqual(Object.keys(wrongLogins[0].body).sort(), ['auth_key', 'username']);
        assert.equal(await inputOf(page, '#auth-secret-key'), '', 'field cleared on submit');

        /* Error state screenshot (web). */
        await screenshot(page, 'web-login-error.png');
        await waitVisible(page, '#auth-secret-key-web');
        assert.equal(await textOf(page, '#auth-secret-key-warning'), WEB_WARNING);

        /* The same account must re-enter the Secret Key on the next sign-in. */
        requests.length = 0;
        assert.equal(await inputOf(page, '#auth-password'), '', 'password cleared after failure');
        await fillLogin(page, {
            username: accounts.alice.username,
            password: PASSWORD,
            secretKey: accounts.alice.secretKeyText,
        });
        await submitLogin(page);
        await waitApp(page);
        const secondLogins = await loginRequests(requests);
        assert.equal(secondLogins.length, 1);
        assert.equal(secondLogins[0].body.auth_key, expectedAliceAuthKey);
    } finally {
        await session.close();
    }
});

/* =========================================================
 * 2. Local validation, generic failure and identical shape
 * ========================================================= */

test('secret key UI: web local validation rejects malformed and Recovery Key input with zero requests', async () => {
    const session = await openPage();
    const { page, requests } = session;
    try {
        /* Malformed input: local error, zero network requests, field cleared. */
        await fillLogin(page, {
            username: accounts.alice.username,
            password: PASSWORD,
            secretKey: 'WSK1-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HH',
        });
        requests.length = 0;
        await submitLogin(page);
        assert.equal(await waitAuthError(page, INVALID_KEY_MESSAGE), INVALID_KEY_MESSAGE);
        await sleep(400);
        assert.equal(requests.length, 0, 'malformed key sends zero requests (no kdf-params, no login)');
        assert.equal(await inputOf(page, '#auth-secret-key'), '');
        assert.equal(await page.$('#two-factor-form'), null);

        /* Pasted Recovery Key: local error, zero network requests. */
        await fillLogin(page, {
            username: accounts.alice.username,
            password: PASSWORD,
            secretKey: accounts.alice.recoveryKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        assert.equal(await waitAuthError(page, RECOVERY_KEY_MESSAGE), RECOVERY_KEY_MESSAGE);
        await sleep(400);
        assert.equal(requests.length, 0, 'pasted Recovery Key sends zero requests');
        assert.equal(await inputOf(page, '#auth-secret-key'), '');

        /* Wrong valid key and empty field both use the generic server error. */
        await fillLogin(page, {
            username: accounts.alice.username,
            password: PASSWORD,
            secretKey: wrongKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        assert.equal(await waitAuthError(page), GENERIC_LOGIN_FAILURE);
        let logins = await loginRequests(requests);
        assert.equal(logins.length, 1, 'wrong valid key reaches login');
        assert.deepEqual(Object.keys(logins[0].body).sort(), ['auth_key', 'username']);
        assert.equal(Object.hasOwn(logins[0].body, 'secret_key'), false);
        assert.ok((await kdfRequests(requests)).length >= 1, 'wrong valid key fetches kdf-params like a normal login');
        await sleep(200);

        await fillLogin(page, {
            username: accounts.alice.username,
            password: PASSWORD,
            secretKey: '',
        });
        requests.length = 0;
        await submitLogin(page);
        assert.equal(await waitAuthError(page), GENERIC_LOGIN_FAILURE);
        logins = await loginRequests(requests);
        assert.equal(logins.length, 1, 'empty field on a keyed account reaches login');
        assert.deepEqual(Object.keys(logins[0].body).sort(), ['auth_key', 'username']);
        await sleep(200);

        /* Zero-slot account is unchanged and succeeds with the original key. */
        await fillLogin(page, {
            username: accounts.zero.username,
            password: PASSWORD,
            secretKey: '',
        });
        requests.length = 0;
        await submitLogin(page);
        await waitApp(page);
        logins = await loginRequests(requests);
        assert.equal(logins.length, 1, 'zero-slot account logs in with one request');
        const zeroBody = logins[0].body;
        assert.deepEqual(Object.keys(zeroBody).sort(), ['auth_key', 'username']);
        assert.equal(zeroBody.username, accounts.zero.username);
        assert.equal(zeroBody.auth_key, accounts.zero.authKey, 'zero-slot account auth_key unchanged');

        /* Keyed login request has the exact same shape as the zero-slot one. */
        await page.evaluate(async () => {
            const a = await import('/js/core/auth.js');
            a.logout();
        });
        await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#auth-secret-key');
        await fillLogin(page, {
            username: accounts.alice.username,
            password: PASSWORD,
            secretKey: accounts.alice.secretKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        await waitApp(page);
        logins = await loginRequests(requests);
        assert.equal(logins.length, 1);
        assert.deepEqual(
            Object.keys(logins[0].body).sort(),
            Object.keys(zeroBody).sort(),
            'with and without a Secret Key the login wire shape is identical'
        );
    } finally {
        await session.close();
    }
});

/* =========================================================
 * 3. TOTP: slot survives wrong code and reaches identity init
 * ========================================================= */

test('secret key UI: a web login with a Secret Key carries the slot through TOTP to identity init', async () => {
    const session = await openPage();
    const { page, requests } = session;
    try {
        const expected = await expectedAuthKeyFor(accounts.totp.username, accounts.totp.secretKeyBytes);
        await fillLogin(page, {
            username: accounts.totp.username,
            password: PASSWORD,
            secretKey: accounts.totp.secretKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        await page.waitForSelector('#two-factor-form', { timeout: 20000 });

        let logins = await loginRequests(requests);
        assert.equal(logins.length, 1);
        assert.equal(logins[0].body.auth_key, expected);
        assert.deepEqual(Object.keys(logins[0].body).sort(), ['auth_key', 'username']);

        const correctCode = await freshTotpCode(accounts.totp.username, accounts.totp.totpSecretBase32);
        const wrongCode = correctCode === '000000' ? '111111' : '000000';

        /* Wrong TOTP code: stay on the 2FA card, keep the slot. */
        await setInput(page, '#two-factor-code', wrongCode);
        await page.click('#two-factor-form button[type="submit"]');
        await pollUntil(async () => {
            const t = await page.$eval('#two-factor-error', (el) => (el.textContent || '').trim()).catch(() => '');
            return t.length > 0 ? t : null;
        }, { timeout: 20000, what: 'wrong TOTP error' });
        assert.ok(await page.$('#two-factor-form'), 'still on the TOTP card after a wrong code');

        const twoFactorBodiesBefore = requests
            .filter((r) => r.path === '/api/auth/verify-2fa')
            .map((r) => JSON.stringify(r.body));
        for (const text of twoFactorBodiesBefore) {
            assert.equal(text.includes(accounts.totp.secretKeyText), false);
            assert.equal(Object.hasOwn(JSON.parse(text), 'secret_key'), false);
        }

        /* Correct TOTP code: identity init uses the retained Secret Key slot. */
        requests.length = 0;
        await setInput(page, '#two-factor-code', correctCode);
        await page.click('#two-factor-form button[type="submit"]');
        await waitApp(page);
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        }), true);
        assert.ok(
            await page.evaluate(async () => {
                const m = await import('/js/crypto/identity-service.js');
                return !!m.getCurrentIdentity()?.publicKey;
            }),
            'identity initialized/unlocked after TOTP'
        );
        assert.equal(
            requests.some((r) => JSON.stringify(r.body || '').includes(accounts.totp.secretKeyText)),
            false,
            'Secret Key text never appears in a 2FA request body'
        );
    } finally {
        await session.close();
    }
});

/* =========================================================
 * 4. Email verification: slot survives wrong/right code
 * ========================================================= */

test('secret key UI: a web login with a Secret Key carries the slot through email verification to identity init', async () => {
    const session = await openPage();
    const { page, requests } = session;
    try {
        const expected = await expectedAuthKeyFor(accounts.email.username, accounts.email.secretKeyBytes);
        await fillLogin(page, {
            username: accounts.email.username,
            password: PASSWORD,
            secretKey: accounts.email.secretKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        await page.waitForSelector('#verification-form', { timeout: 20000 });

        let logins = await loginRequests(requests);
        assert.equal(logins.length, 1);
        assert.equal(logins[0].body.auth_key, expected);

        const correctCode = accounts.email.registrationEmailCode;
        const wrongCode = correctCode === '000000' ? '111111' : '000000';

        /* Wrong code: stay on the verification card, keep the slot. */
        await setInput(page, '#verification-code', wrongCode);
        await page.click('#verification-form button[type="submit"]');
        await pollUntil(async () => {
            const t = await page.$eval('#verification-error', (el) => (el.textContent || '').trim()).catch(() => '');
            return t.length > 0 ? t : null;
        }, { timeout: 20000, what: 'wrong email verification code error' });
        assert.ok(await page.$('#verification-form'), 'still on the verification card after a wrong code');
        for (const r of requests.filter((x) => x.path === '/api/auth/verify-email')) {
            assert.equal(Object.hasOwn(r.body, 'secret_key'), false);
            assert.equal(JSON.stringify(r.body).includes(accounts.email.secretKeyText), false);
        }

        /* Correct code: the slot reaches identity initialization. */
        requests.length = 0;
        await setInput(page, '#verification-code', correctCode);
        await page.click('#verification-form button[type="submit"]');
        await waitApp(page);
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        }), true);
        assert.ok(
            await page.evaluate(async () => {
                const m = await import('/js/crypto/identity-service.js');
                return !!m.getCurrentIdentity()?.publicKey;
            }),
            'identity initialized/unlocked after email verification'
        );
        assert.equal(
            requests.some((r) => JSON.stringify(r.body || '').includes(accounts.email.secretKeyText)),
            false,
            'Secret Key text never appears in an email-verification request body'
        );
    } finally {
        await session.close();
    }
});

/* =========================================================
 * 5. Web storage/DOM/network sentinel scan
 * ========================================================= */

test('secret key UI: web storage contains no Secret Key material after a keyed login', async () => {
    const session = await openPage();
    const { page, requests } = session;
    try {
        const expected = await expectedAuthKeyFor(accounts.alice.username, accounts.alice.secretKeyBytes);
        await fillLogin(page, {
            username: accounts.alice.username,
            password: PASSWORD,
            secretKey: accounts.alice.secretKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        await waitApp(page);
        await sleep(300);

        const keyForms = secretForms(accounts.alice).forms;
        const storageSecrets = [...keyForms, expected];
        const dump = await storageScan(page);
        for (const secret of storageSecrets) {
            assert.ok(secret && secret.length >= 16, 'sentinel has enough entropy');
            assert.equal(
                dump.includes(secret),
                false,
                `web storage/DOM must not contain Secret Key material (${secret.slice(0, 8)}...)`
            );
        }

        /* Request URLs and bodies must not contain the Secret Key either. */
        for (const req of requests) {
            const serialized = `${req.url}\n${typeof req.body === 'string' ? req.body : JSON.stringify(req.body)}`;
            for (const secret of keyForms) {
                assert.equal(
                    serialized.includes(secret),
                    false,
                    `request must not contain Secret Key material (${req.method} ${req.path})`
                );
            }
        }
        for (const req of await loginRequests(requests)) {
            assert.deepEqual(Object.keys(req.body).sort(), ['auth_key', 'username']);
            assert.equal(Object.hasOwn(req.body, 'secret_key'), false);
        }
        assert.ok(await page.evaluate(() => !!localStorage.getItem('token') || !!localStorage.getItem(`token::${location.origin}`)), 'session token still present');
    } finally {
        await session.close();
    }
});

/* =========================================================
 * 6. Bundled: saved key used; typed key overrides
 * ========================================================= */

test('secret key UI: bundled login uses the saved Secret Key and a typed key overrides it', async () => {
    /* --- saved key used with an empty field --- */
    const first = await openPage({
        electron: true,
        bundled: true,
        seed: { [seedKey(accounts.alice.username)]: accounts.alice.secretKeyText },
    });
    try {
        const { page, requests } = first;
        const expected = await expectedAuthKeyFor(accounts.alice.username, accounts.alice.secretKeyBytes);
        await fillLogin(page, { username: accounts.alice.username, password: PASSWORD, secretKey: '' });
        await waitVisible(page, '#auth-secret-key-saved');
        assert.equal(await textOf(page, '#auth-secret-key-saved-indicator'), SAVED_INDICATOR);
        assert.equal(await textOf(page, '#auth-secret-key-different'), USE_DIFFERENT);
        assert.equal(await textOf(page, '#auth-secret-key-forget'), FORGET_SAVED);
        assert.equal(await isVisible(page, '#auth-secret-key-web'), false, 'bundled shows no web warning');
        await screenshot(page, 'bundled-login-saved-normal.png');

        requests.length = 0;
        await submitLogin(page);
        await waitApp(page);
        const logins = await loginRequests(requests);
        assert.equal(logins.length, 1);
        assert.equal(logins[0].body.auth_key, expected, 'saved Secret Key was used');
        const calls = await skCalls(page);
        assert.equal(calls.filter((c) => c.op === 'store').length, 0, 'a saved key is not stored again');
        assert.equal(calls.filter((c) => c.op === 'get').length >= 1, true);
        assert.equal((await skSeed(page))[seedKey(accounts.alice.username)], accounts.alice.secretKeyText);
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        }), true);
    } finally {
        await first.close();
    }

    /* --- typed key overrides a different saved record --- */
    const second = await openPage({
        electron: true,
        bundled: true,
        seed: { [seedKey(accounts.alice.username)]: wrongKeyText },
    });
    try {
        const { page, requests } = second;
        const expected = await expectedAuthKeyFor(accounts.alice.username, accounts.alice.secretKeyBytes);
        await fillLogin(page, { username: accounts.alice.username, password: PASSWORD, secretKey: '' });
        await waitVisible(page, '#auth-secret-key-saved');

        await setInput(page, '#auth-secret-key', accounts.alice.secretKeyText);
        await waitHidden(page, '#auth-secret-key-saved');
        await fillLogin(page, { password: PASSWORD });
        requests.length = 0;
        await submitLogin(page);
        await waitApp(page);

        const logins = await loginRequests(requests);
        assert.equal(logins.length, 1);
        assert.equal(logins[0].body.auth_key, expected, 'typed key overrode the saved record');
        const calls = await skCalls(page);
        const stores = calls.filter((c) => c.op === 'store');
        assert.equal(stores.length, 1, 'typed key stored once after success');
        assert.equal(stores[0].username, accounts.alice.username);
        assert.equal(stores[0].secretKey, accounts.alice.secretKeyText);
        assert.equal(stores[0].appMounted, true, 'store happens after the app mounted');
        assert.equal((await skSeed(page))[seedKey(accounts.alice.username)], accounts.alice.secretKeyText);
    } finally {
        await second.close();
    }
});

/* =========================================================
 * 7. Bundled: store only after TOTP + identity completion
 * ========================================================= */

test('secret key UI: bundled login stores a typed Secret Key only after the whole login succeeds', async () => {
    const session = await openPage({ electron: true, bundled: true });
    const { page, requests } = session;
    try {
        await fillLogin(page, { username: accounts.totp.username, password: PASSWORD, secretKey: '' });
        await waitVisible(page, '#auth-secret-key-empty');
        assert.equal(await textOf(page, '#auth-secret-key-empty'), NOTHING_SAVED);

        await setInput(page, '#auth-secret-key', accounts.totp.secretKeyText);
        await fillLogin(page, { password: PASSWORD });
        requests.length = 0;
        await submitLogin(page);
        await page.waitForSelector('#two-factor-form', { timeout: 20000 });

        /* 2FA is pending: nothing may be stored yet. */
        assert.equal((await skCalls(page)).filter((c) => c.op === 'store').length, 0, 'no store before TOTP is solved');
        assert.equal(Object.keys((await skSeed(page))).length, 0);

        const correctCode = await freshTotpCode(accounts.totp.username, accounts.totp.totpSecretBase32);
        const wrongCode = correctCode === '000000' ? '111111' : '000000';

        /* Wrong TOTP: still nothing stored. */
        await setInput(page, '#two-factor-code', wrongCode);
        await page.click('#two-factor-form button[type="submit"]');
        await pollUntil(async () => {
            const t = await page.$eval('#two-factor-error', (el) => (el.textContent || '').trim()).catch(() => '');
            return t.length > 0 ? t : null;
        }, { timeout: 20000, what: 'wrong TOTP error' });
        assert.equal((await skCalls(page)).filter((c) => c.op === 'store').length, 0, 'no store after a wrong TOTP code');

        /* Correct TOTP + identity init: now the key is stored, once, for this username. */
        await setInput(page, '#two-factor-code', correctCode);
        await page.click('#two-factor-form button[type="submit"]');
        await waitApp(page);
        await waitFor(async () => (await skCalls(page)).some((c) => c.op === 'store'), 10000, 100);

        const stores = (await skCalls(page)).filter((c) => c.op === 'store');
        assert.equal(stores.length, 1, 'stored exactly once');
        assert.equal(stores[0].username, accounts.totp.username);
        assert.equal(stores[0].secretKey, accounts.totp.secretKeyText);
        assert.equal(stores[0].appMounted, true, 'store only after the app mounted (whole login succeeded)');
        assert.equal((await skSeed(page))[seedKey(accounts.totp.username)], accounts.totp.secretKeyText);
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        }), true);
    } finally {
        await session.close();
    }
});

/* =========================================================
 * 7b. Bundled: email verification also defers storage until success
 * ========================================================= */

test('secret key UI: bundled login stores a typed Secret Key only after email verification succeeds', async () => {
    const account = accounts.emailStore;
    const expected = await expectedAuthKeyFor(account.username, account.secretKeyBytes);
    const session = await openPage({ electron: true, bundled: true });
    const { page, requests } = session;
    try {
        await fillLogin(page, {
            username: account.username,
            password: PASSWORD,
            secretKey: account.secretKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        await page.waitForSelector('#verification-form', { timeout: 20000 });

        const logins = await loginRequests(requests);
        assert.equal(logins.length, 1);
        assert.equal(logins[0].body.auth_key, expected, 'email account login used the typed Secret Key');

        /* Email verification is pending: nothing may be stored yet. */
        assert.equal(
            (await skCalls(page)).filter((c) => c.op === 'store').length,
            0,
            'no store before email verification succeeds'
        );

        /* Wrong code: still nothing stored. */
        const correctCode = account.registrationEmailCode;
        const wrongCode = correctCode === '000000' ? '111111' : '000000';
        await setInput(page, '#verification-code', wrongCode);
        await page.click('#verification-form button[type="submit"]');
        await pollUntil(async () => {
            const t = await page.$eval('#verification-error', (el) => (el.textContent || '').trim()).catch(() => '');
            return t.length > 0 ? t : null;
        }, { timeout: 20000, what: 'wrong email verification code error' });
        assert.equal(
            (await skCalls(page)).filter((c) => c.op === 'store').length,
            0,
            'failed email verification does not store'
        );

        /* Correct code: the app mounts, then the key is stored once. */
        await setInput(page, '#verification-code', correctCode);
        await page.click('#verification-form button[type="submit"]');
        await waitApp(page);

        const stores = (await skCalls(page)).filter((c) => c.op === 'store');
        assert.equal(stores.length, 1, 'exactly one store after email verification + identity init');
        assert.equal(stores[0].username, account.username);
        assert.equal(stores[0].secretKey, account.secretKeyText, 'stored canonical key text');
        assert.equal(stores[0].appMounted, true, 'stored only after the app mounted');
        assert.equal(
            (await skSeed(page))[`${origin}::${account.username}`],
            account.secretKeyText,
            'saved record is for the verified username'
        );
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        }), true);
    } finally {
        await session.close();
    }
});

/* =========================================================
 * 8. Bundled: failed saved-key login never mutates the record;
 *    both explicit fallbacks work (forget; sign in without + retry)
 * ========================================================= */

test('secret key UI: bundled failed login never deletes or overwrites the saved record and offers the fallback choices', async () => {
    const key = seedKey(accounts.zero.username);
    const session = await openPage({
        electron: true,
        bundled: true,
        seed: { [key]: wrongKeyText },
    });
    const { page, requests } = session;
    try {
        await fillLogin(page, { username: accounts.zero.username, password: PASSWORD, secretKey: '' });
        await waitVisible(page, '#auth-secret-key-saved');
        assert.equal(await textOf(page, '#auth-secret-key-saved-indicator'), SAVED_INDICATOR);

        /* A saved key for a zero-slot account fails generically. */
        requests.length = 0;
        await submitLogin(page);
        await waitAuthError(page);
        await waitVisible(page, '#auth-secret-key-failed');
        await waitVisible(page, '#auth-secret-key-saved');
        assert.equal(await textOf(page, '#auth-secret-key-without'), SIGN_IN_WITHOUT);
        assert.equal(await textOf(page, '#auth-secret-key-without-note'), CLEAR_NOTE);
        await waitVisible(page, '#auth-secret-key-without-note');

        let calls = await skCalls(page);
        assert.equal(calls.filter((c) => c.op === 'store').length, 0, 'failed login never stores/overwrites');
        assert.equal(calls.filter((c) => c.op === 'clear').length, 0, 'failed login never clears');
        assert.equal((await skSeed(page))[key], wrongKeyText, 'saved record still intact after failure');

        /* Screenshot: bundled failure with both fallbacks and the clearing note. */
        await screenshot(page, 'bundled-login-saved-error.png');

        /* "Use a different Secret Key": dismisses the failure choices and
           focuses the field so the typed key can override the saved one. */
        await page.click('#auth-secret-key-different');
        await waitHidden(page, '#auth-secret-key-failed');
        assert.equal(
            await page.evaluate(() => document.activeElement?.id),
            'auth-secret-key',
            'Use a different Secret Key focuses the field'
        );

        /* "Forget saved Secret Key": clears the record, does not auto-retry. */
        const loginsBeforeForget = (await loginRequests(requests)).length;
        await page.click('#auth-secret-key-forget');
        await waitHidden(page, '#auth-secret-key-saved');
        await waitVisible(page, '#auth-secret-key-empty');
        assert.equal(await textOf(page, '#auth-secret-key-empty'), NOTHING_SAVED);
        await waitFor(async () => {
            const map = await skSeed(page);
            return !(key in map);
        }, 5000, 50);
        calls = await skCalls(page);
        assert.equal(calls.filter((c) => c.op === 'clear').length, 1, 'Forget calls clearSecretKey once');
        assert.equal(calls.filter((c) => c.op === 'clear')[0].username, accounts.zero.username);
        assert.equal((await loginRequests(requests)).length, loginsBeforeForget, 'Forget does not retry login');

        /* Re-seed and trigger a fresh lookup, then fail again and choose
           "Sign in without the saved Secret Key". */
        await page.evaluate(({ k, v }) => {
            window.__skSeed[k] = v;
            const username = document.getElementById('auth-username');
            username.value = '';
            username.dispatchEvent(new Event('input', { bubbles: true }));
            username.value = k.split('::').pop();
            username.dispatchEvent(new Event('input', { bubbles: true }));
        }, { k: key, v: wrongKeyText });
        await waitVisible(page, '#auth-secret-key-saved');
        await fillLogin(page, { password: PASSWORD });

        requests.length = 0;
        await submitLogin(page);
        await waitAuthError(page);
        await waitVisible(page, '#auth-secret-key-failed');

        await page.click('#auth-secret-key-without');
        await waitApp(page);
        await waitFor(async () => {
            const map = await skSeed(page);
            return !(key in map);
        }, 5000, 50);

        const logins = await loginRequests(requests);
        assert.ok(logins.length >= 2, 'Sign in without clears then auto-retries the login');
        const retry = logins[logins.length - 1];
        assert.deepEqual(Object.keys(retry.body).sort(), ['auth_key', 'username']);
        assert.equal(retry.body.username, accounts.zero.username);
        assert.equal(
            retry.body.auth_key,
            accounts.zero.authKey,
            'auto-retry used the zero slot and the restored password'
        );
        calls = await skCalls(page);
        assert.equal(calls.filter((c) => c.op === 'clear').length, 2, 'Sign in without calls clearSecretKey once');
        assert.equal(calls.filter((c) => c.op === 'store').length, 0, 'zero-slot retry does not store');
        assert.equal(await page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedZeroSecretKey();
        }), true);
    } finally {
        await session.close();
    }
});

/* =========================================================
 * 9. Bundled: username changes drop the previous key; stale read ignored
 * ========================================================= */

test('secret key UI: a late saved-key read for a previous username is ignored', async () => {
    /* --- switching username drops a loaded record --- */
    const first = await openPage({
        electron: true,
        bundled: true,
        seed: {
            [seedKey(accounts.alice.username)]: accounts.alice.secretKeyText,
        },
    });
    try {
        const { page, requests } = first;
        await fillLogin(page, { username: accounts.alice.username, password: '', secretKey: '' });
        await waitVisible(page, '#auth-secret-key-saved');
        await setInput(page, '#auth-username', accounts.zero.username);
        await waitVisible(page, '#auth-secret-key-empty');
        assert.equal(await textOf(page, '#auth-secret-key-empty'), NOTHING_SAVED);
        assert.equal(await isVisible(page, '#auth-secret-key-saved'), false, 'previous username saved key dropped');
        assert.equal(await inputOf(page, '#auth-username'), accounts.zero.username);

        /* The zero account has no saved record, so blank login succeeds. */
        await fillLogin(page, { password: PASSWORD });
        requests.length = 0;
        await submitLogin(page);
        await waitApp(page);
        const logins = await loginRequests(requests);
        assert.equal(logins.length, 1);
        assert.equal(logins[0].body.auth_key, accounts.zero.authKey, 'zero account used its zero slot');
    } finally {
        await first.close();
    }

    /* --- a late get() result for the old username is ignored --- */
    const second = await openPage({
        electron: true,
        bundled: true,
        seed: { [seedKey(accounts.alice.username)]: accounts.alice.secretKeyText },
    });
    try {
        const { page, requests } = second;
        await page.evaluate(() => {
            window.__skHoldUser = 'skalice';
        });
        await fillLogin(page, { username: accounts.alice.username, password: '', secretKey: '' });
        await pollUntil(async () => (await page.evaluate(() => window.__skHoldWaiters.length)) > 0, {
            timeout: 10000,
            what: 'held getSecretKey call for the old username',
        });

        await setInput(page, '#auth-username', accounts.zero.username);
        await waitVisible(page, '#auth-secret-key-empty');
        assert.equal(await textOf(page, '#auth-secret-key-empty'), NOTHING_SAVED);
        assert.equal(await isVisible(page, '#auth-secret-key-saved'), false);

        /* Release the late read for skalice now that the username is skzero. */
        await page.evaluate(() => {
            const waiters = window.__skHoldWaiters.splice(0);
            for (const resolve of waiters) resolve();
        });
        await sleep(400);
        assert.equal(await isVisible(page, '#auth-secret-key-saved'), false, 'late result must not show the old username saved indicator');
        assert.equal(await isVisible(page, '#auth-secret-key-empty'), true);
        assert.equal(await textOf(page, '#auth-secret-key-empty'), NOTHING_SAVED);

        await fillLogin(page, { password: PASSWORD });
        requests.length = 0;
        await submitLogin(page);
        await waitApp(page);
        const logins = await loginRequests(requests);
        assert.equal(logins.length, 1);
        assert.equal(logins[0].body.auth_key, accounts.zero.authKey, 'stale alice key was not used for skzero');
        const calls = await skCalls(page);
        assert.equal(calls.filter((c) => c.op === 'store').length, 0);
    } finally {
        await second.close();
    }
});

/* =========================================================
 * 10. Server-loaded Electron is web, not bundled
 * ========================================================= */

test('secret key UI: server-loaded Electron shows the warning and label and makes zero get, store or clear calls, including after a keyed login', async () => {
    async function assertServerLoadedWebSurface(page, label) {
        assert.equal(
            await page.evaluate(() => Boolean(window.electronAPI && window.electronAPI.isElectron)),
            true,
            `${label}: Electron preload API is present (as in server-loaded mode)`
        );
        assert.equal(
            await page.evaluate(() => typeof window.wireHost),
            'undefined',
            `${label}: no bundled wireHost host contract`
        );
        await waitVisible(page, '#auth-secret-key-web');
        assert.equal(await textOf(page, '#auth-secret-key-warning'), WEB_WARNING);
        assert.equal(await textOf(page, '#auth-secret-key-never-store'), WEB_NEVER_STORE);
        assert.equal(await isVisible(page, '#auth-secret-key-saved'), false, `${label}: no saved-key indicator`);
        assert.equal(await isVisible(page, '#auth-secret-key-empty'), false, `${label}: no saved-key empty note`);
        assert.deepEqual(await skCalls(page), [], `${label}: no get/store/clear before login`);
    }

    async function assertNoSecretKeyIpc(page, label) {
        assert.deepEqual(await skCalls(page), [], `${label}: zero get/store/clear calls`);
    }

    async function sessionUsedRealKey(page) {
        return page.evaluate(async () => {
            const m = await import('/js/core/secret-key-login.js');
            return m.sessionUsedRealSecretKey();
        });
    }

    /* --- plain keyed login: renderLogin controller path --- */
    const simple = await openPage({ electron: true });
    try {
        const { page, requests } = simple;
        await assertServerLoadedWebSurface(page, 'simple');
        await fillLogin(page, {
            username: accounts.alice.username,
            password: PASSWORD,
            secretKey: accounts.alice.secretKeyText,
        });
        await assertNoSecretKeyIpc(page, 'simple after typing username and key');
        assert.equal(await isVisible(page, '#auth-secret-key-saved'), false, 'simple: saved-key UI stays hidden');
        requests.length = 0;
        await submitLogin(page);
        await waitApp(page);
        assert.equal(await sessionUsedRealKey(page), true, 'simple: keyed login succeeded');
        await assertNoSecretKeyIpc(page, 'simple after successful keyed login');
    } finally {
        await simple.close();
    }

    /* --- email-verification keyed login: renderVerification finalize path --- */
    dbExec('DELETE FROM email_verification_codes WHERE user_id = (SELECT id FROM users WHERE username = ?)', accounts.email.username);
    dbExec('UPDATE users SET email_verified = 0 WHERE username = ?', accounts.email.username);
    const email = await openPage({ electron: true });
    try {
        const { page, requests } = email;
        await assertServerLoadedWebSurface(page, 'email');
        await fillLogin(page, {
            username: accounts.email.username,
            password: PASSWORD,
            secretKey: accounts.email.secretKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        await page.waitForSelector('#verification-form', { timeout: 20000 });
        await assertNoSecretKeyIpc(page, 'email before verification');

        const emailsBefore = sink.messages.length;
        await page.click('#resend-verification');
        await pollUntil(
            () => (sink.messages.length > emailsBefore ? codeFromLastEmail() : null),
            { timeout: 15000, what: 'resent email verification code' }
        );
        const correctCode = codeFromLastEmail();
        assert.match(correctCode || '', /^\d{6}$/, 'resent verification code captured');

        requests.length = 0;
        await setInput(page, '#verification-code', correctCode);
        await page.click('#verification-form button[type="submit"]');
        await waitApp(page);
        assert.equal(await sessionUsedRealKey(page), true, 'email: keyed login succeeded');
        await assertNoSecretKeyIpc(page, 'email after successful keyed login');
    } finally {
        await email.close();
    }

    /* --- TOTP keyed login: renderTwoFactor finalize path --- */
    const totpSession = await openPage({ electron: true });
    try {
        const { page, requests } = totpSession;
        await assertServerLoadedWebSurface(page, 'totp');
        await fillLogin(page, {
            username: accounts.totp.username,
            password: PASSWORD,
            secretKey: accounts.totp.secretKeyText,
        });
        requests.length = 0;
        await submitLogin(page);
        await page.waitForSelector('#two-factor-form', { timeout: 20000 });
        await assertNoSecretKeyIpc(page, 'totp before verification');

        const correctCode = await freshTotpCode(accounts.totp.username, accounts.totp.totpSecretBase32);
        await setInput(page, '#two-factor-code', correctCode);
        await page.click('#two-factor-form button[type="submit"]');
        await waitApp(page);
        assert.equal(await sessionUsedRealKey(page), true, 'totp: keyed login succeeded');
        await assertNoSecretKeyIpc(page, 'totp after successful keyed login');
    } finally {
        await totpSession.close();
    }
});
