// tests/invites-ui-browser.test.mjs
//
// Roadmap 07.3 in real Chromium: the admin Registration panel (mode control,
// invite creation with the code shown once plus a locally generated QR, and
// revoke), the invite link (#invite=<code>) opening a prefilled register card
// that creates a working account with NO email address, and the honest
// "Registration is closed" card. Every page is checked for external requests:
// with the email feature off nothing may leave the origin.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
    startRealServer,
    registerUser,
    newUserPage,
    closeUserBrowsers,
    loginUi,
    sessionFromPage,
    jsonClient,
    PASSWORD,
    ROOT,
} from './_acceptance-harness.mjs';
import { clickReal, pollUntil } from './_dm-ui-helpers.mjs';
import { registerPayload } from './helpers/scheme3.mjs';

const require = createRequire(import.meta.url);
const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const INVITE_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
// The client enforces a longer minimum than the harness constant.
const REGISTER_PASSWORD = 'Invite-pass-1!';

let server = null;
let adminName;
let adminPage;
let adminToken;
const externalRequests = [];
const pages = [];

const query = (sql, ...args) => {
    const db = new Database(server.dbPath);
    try {
        return db.prepare(sql).get(...args);
    } finally {
        db.close();
    }
};

function watch(page) {
    page.on('request', (req) => {
        const url = req.url();
        if (/^https?:\/\//.test(url) && !url.startsWith(server.origin)) {
            externalRequests.push(url);
        }
    });
    pages.push(page);
    return page;
}

async function openAdminPanel() {
    await adminPage.evaluate(() => { window.location.hash = '#admin-registration'; });
    await adminPage.waitForSelector('#registration-mode', { timeout: 30000 });
}

async function setModeThroughApi(mode) {
    const api = jsonClient(server.origin, adminToken);
    const res = await api('/api/admin/registration', { method: 'PUT', body: JSON.stringify({ mode }) });
    assert.equal(res.status, 200, `set mode ${mode}: ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.registration_mode, mode);
}

before(async () => {
    server = await startRealServer({ csp: 'true' });
    adminName = `adm-${Date.now().toString(36)}`;
    await registerUser(server.origin, adminName);

    const db = new Database(server.dbPath);
    try {
        db.prepare('UPDATE users SET is_admin = 1 WHERE username = ?').run(adminName);
    } finally {
        db.close();
    }

    adminPage = watch((await newUserPage({})).page);
    await loginUi(adminPage, server.origin, adminName);
    adminToken = (await sessionFromPage(adminPage, server.origin, adminName)).token;
});

after(async () => {
    await closeUserBrowsers();
    if (server) await server.stop().catch(() => {});
});

test('admin panel: set invite mode, create an invite (code shown once + local QR), then revoke it', async () => {
    await openAdminPanel();

    // The mode control is a real select driven through the panel.
    await adminPage.select('#registration-mode', 'invite');
    await clickReal(adminPage, '#save-registration-mode');
    await pollUntil(async () => {
        const mode = query('SELECT registration_mode FROM server_settings WHERE id = 1');
        return mode && mode.registration_mode === 'invite' ? true : null;
    }, { timeout: 20000, what: 'invite mode to be persisted' });

    // Create an invite with a label and a single use.
    await adminPage.type('#invite-label', 'browser batch');
    await adminPage.evaluate(() => {
        const uses = document.getElementById('invite-max-uses');
        uses.value = '1';
    });
    await clickReal(adminPage, '#create-invite');

    await adminPage.waitForSelector('.admin-invite-code', { timeout: 30000 });
    const code = await adminPage.$eval('.admin-invite-code', (el) => el.textContent.trim());
    assert.match(code, INVITE_CODE_RE, `invite code shape, got "${code}"`);

    // The link keeps the code in the fragment, and the QR is a local data URL.
    const linkText = await adminPage.$eval('.admin-invite-created .text-muted', (el) => el.textContent.trim());
    assert.ok(linkText.endsWith(`#invite=${code}`), `invite link uses the fragment: ${linkText}`);
    const qrSrc = await adminPage.$eval('#invite-qr', (el) => el.getAttribute('src') || '');
    assert.ok(
        qrSrc.startsWith('data:image/svg+xml;base64,'),
        `QR must be generated locally, got: ${qrSrc.slice(0, 60)}`
    );

    // Only the hash is stored.
    const row = query('SELECT * FROM invites WHERE id = (SELECT MAX(id) FROM invites)');
    assert.equal(row.code_hash, require('node:crypto').createHash('sha256').update(code).digest('hex'));
    assert.equal(row.uses, 0);

    // The new invite appears in the list with its label.
    const listed = await adminPage.evaluate(() =>
        Array.from(document.querySelectorAll('[data-revoke-invite]')).map((b) => b.dataset.revokeInvite)
    );
    assert.ok(listed.includes(String(row.id)), `invite #${row.id} listed with a revoke button`);

    // Revoke through the real confirm dialog.
    await adminPage.click(`[data-revoke-invite="${row.id}"]`);
    await adminPage.waitForSelector('#confirm-modal.active', { timeout: 15000 });
    await adminPage.click('#confirm-modal-ok');

    await pollUntil(async () => {
        const revoked = query('SELECT revoked_at FROM invites WHERE id = ?', row.id);
        return revoked && revoked.revoked_at ? true : null;
    }, { timeout: 20000, what: 'the invite to be revoked' });

    // A revoked code cannot register anyone.
    const refused = await jsonClient(server.origin)('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify(registerPayload(
            `revoked-${Date.now().toString(36)}`,
            undefined,
            REGISTER_PASSWORD,
            { invite_code: code }
        ).body),
    });
    assert.equal(refused.status, 403, `${refused.status} ${JSON.stringify(refused.body)}`);
    assert.deepEqual(refused.body, { error: 'Invalid invite' });
});

test('invite link: opens the register card prefilled, creates a working email-less account', async () => {
    await setModeThroughApi('invite');

    // Create the invite over the API; the panel flow is covered above.
    const api = jsonClient(server.origin, adminToken);
    const created = await api('/api/admin/invites', {
        method: 'POST',
        body: JSON.stringify({ label: 'ui link', max_uses: 1, link_base: server.origin }),
    });
    assert.equal(created.status, 201, `${created.status} ${JSON.stringify(created.body)}`);
    const code = created.body.code;

    const page = watch((await newUserPage({})).page);
    await page.goto(`${server.origin}/#invite=${code}`, { waitUntil: 'domcontentloaded' });

    // The invite link lands on the REGISTER card (not the login card) with the
    // code already filled in, and the code is stripped from the address bar.
    await page.waitForSelector('#auth-invite', { timeout: 30000 });
    const prefilled = await page.$eval('#auth-invite', (el) => el.value);
    assert.equal(prefilled, code, 'the invite code is prefilled from the link');
    assert.ok(await page.$('#auth-password-confirm'), 'the register card is shown, not the login card');
    assert.equal(await page.evaluate(() => window.location.hash), '', 'the code is removed from the URL');

    // Email is optional with the email feature off, and the honest sentence is
    // shown instead of an email box the user cannot use.
    const emailRequired = await page.$eval('#auth-email', (el) => el.required);
    assert.equal(emailRequired, false, 'email is not required while the email feature is off');
    const post = (await page.$eval('.auth-email-hint', (el) => el.textContent)).replace(/\s+/g, ' ');
    assert.match(post, /no email-based password recovery/i);
    assert.match(post, /administrator cannot reset your password or restore your encrypted keys and message history/i);

    await page.type('#auth-username', `invitee-${Date.now().toString(36)}`);
    await page.type('#auth-password', REGISTER_PASSWORD);
    await page.type('#auth-password-confirm', REGISTER_PASSWORD);
    await clickReal(page, '#auth-form button');

    await page.waitForSelector('.nav-link', { timeout: 60000 });

    const stored = query('SELECT * FROM users WHERE id = (SELECT MAX(id) FROM users)');
    assert.equal(stored.email, null, 'the account was created without an email address');
    const invite = query('SELECT uses, max_uses FROM invites WHERE id = ?', created.body.id);
    assert.equal(invite.uses, 1, 'the invite was consumed exactly once');

    // The session is real.
    const me = await page.evaluate(async () => (await import('/js/core/api.js')).api('/api/me'));
    assert.ok(me && me.id, `the new session works: ${JSON.stringify(me)}`);

    // Nothing left the origin on any page in this file.
    assert.deepEqual(externalRequests, [], `no external requests in blackout, saw: ${externalRequests.join(', ')}`);
});

test('invite link with a pin parameter: whole fragment is stripped, invite prefilled, pin ignored', async () => {
    await setModeThroughApi('invite');
    const api = jsonClient(server.origin, adminToken);
    const created = await api('/api/admin/invites', {
        method: 'POST',
        body: JSON.stringify({ label: 'pin+invite link', max_uses: 1, link_base: server.origin }),
    });
    assert.equal(created.status, 201, `${created.status} ${JSON.stringify(created.body)}`);
    const code = created.body.code;
    // Any well-formed pin works here: the web client must IGNORE it (pinning is
    // an Electron-client feature) and must still strip the whole fragment.
    const pin = 'sha256/n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=';
    const fragment = `#pin=${encodeURIComponent(pin)}&invite=${code}`;

    const page = watch((await newUserPage({})).page);
    await page.goto(`${server.origin}/${fragment}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-invite', { timeout: 30000 });

    const prefilled = await page.$eval('#auth-invite', (el) => el.value);
    assert.equal(prefilled, code, 'the invite is still extracted when pin comes first');
    assert.equal(await page.evaluate(() => window.location.hash), '', 'pin+invite fragment is fully removed');
    assert.equal(await page.evaluate(() => window.location.search), '', 'nothing is moved into the query');

    // Nothing pin-related is sent to the server by the web client.
    const sent = await page.evaluate(() => {
        const entry = performance.getEntriesByType('resource').map((r) => r.name);
        return entry.filter((name) => name.includes('pin=') || name.includes('sha256'));
    });
    assert.deepEqual(sent, [], `pin must not appear in any request: ${sent.join(', ')}`);
    assert.deepEqual(externalRequests, [], `no external requests, saw: ${externalRequests.join(', ')}`);
});

test('admin panel: Connect card shows the domain-mode connection string and a local QR', async () => {
    await openAdminPanel();
    await adminPage.waitForSelector('#connect-string', { timeout: 30000 });

    const info = await adminPage.evaluate(() => ({
        string: document.getElementById('connect-string').textContent.trim(),
        fingerprint: (document.getElementById('connect-fingerprint') || {}).textContent || '',
        certSha: (document.getElementById('connect-cert-sha256') || {}).textContent || '',
        noFingerprintNote: (document.getElementById('connect-fingerprint-none') || {}).textContent || '',
        qr: document.getElementById('connect-qr').getAttribute('src') || '',
        sourceNote: document.getElementById('connect-source-note').textContent.trim(),
    }));

    // Plain-HTTP test server has no TLS cert: domain mode, no pin in the string.
    assert.equal(info.string, server.origin, 'domain mode string is the https origin');
    assert.doesNotMatch(info.string, /pin=/, 'no pin for a CA/domain-mode server');
    assert.equal(info.fingerprint, '', 'no readable fingerprint without a cert');
    assert.match(info.noFingerprintNote, /publicly trusted certificate/i);
    assert.ok(info.sourceNote.length > 0, 'the card says the CLI on the server is the source of truth');
    assert.ok(
        info.qr.startsWith('data:image/svg+xml') || info.qr.startsWith('data:image/png'),
        `QR must be a local data URL, got ${info.qr.slice(0, 40)}`
    );
    // The card renders parsed values as text, never as markup.
    const injected = await adminPage.evaluate(() => document.querySelectorAll('#connect-card-body img[src^="http"]').length);
    assert.equal(injected, 0, 'the card must not load remote images');
});

test('closed mode: the register card says registration is closed and offers no form', async () => {
    await setModeThroughApi('closed');

    const page = watch((await newUserPage({})).page);
    await page.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-username', { timeout: 30000 });

    // The login card no longer offers "Create account"; it says so plainly.
    assert.equal(await page.$('#switch-auth'), null, 'no create-account button while registration is closed');
    const navText = await page.$eval('.auth-switch', (el) => el.textContent);
    assert.match(navText, /Registration is closed/i);
    assert.match(navText, /Ask an admin/i);

    // Refresh the auth config on this page and confirm the API agrees.
    const config = await page.evaluate(async () => await (await fetch('/api/auth/config')).json());
    assert.equal(config.registration_mode, 'closed');
    assert.equal(config.registration_open, false);
});
