// tests/ui/_helpers.mjs
//
// Shared bootstrap / launch / signIn / shot / send / openGroup helpers for the
// tests/ui/*.playwright.mjs suite. Extracted from tests/ui/groups-ui.playwright.mjs
// so every file stays standalone:
//
//   node --env-file=tests/test.env tests/ui/<name>.playwright.mjs   [STEPS=a,b]
//
// The in-process app runs with GROUPS_ENABLED=true (tests/groups/_env.mjs must be
// the first import, so the flag is set before config/constants.js is loaded).
// The groups-OFF variant cannot be switched in-process (constants.js reads the env
// once at module load), so startGroupsOffServer() spawns the real server.js as a
// child process, the same way tests/_acceptance-harness.mjs does for other tests.
//
// Browser: Playwright's own download is not required. CHROMIUM_DIR (default
// /tmp/browser-check) must contain playwright-core and @sparticuz/chromium; on a
// machine with `npx playwright install` set PW_USE_BUNDLED=1 to use Playwright's
// bundled Chromium instead.

import '../groups/_env.mjs';

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { listenEphemeral } from '../_port.mjs';
import { startRealServer, groupProtocolHeaders } from '../_acceptance-harness.mjs';

const require = createRequire(import.meta.url);

export const CHROMIUM_DIR = process.env.CHROMIUM_DIR || '/tmp/browser-check';
export const SHOTS = process.env.SHOTS_DIR || path.resolve('shots');
export const STEPS = (process.env.STEPS || '').split(',').filter(Boolean);
export const PASSWORD = 'Passw0rd!x-long';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const log = (...a) => console.log('[pw]', ...a);

export const failures = [];

fs.mkdirSync(SHOTS, { recursive: true });

let browser = null;

/** Run once per file, before any signIn(): const browser = await launch(); */
export async function launch() {
    const req = createRequire(path.join(CHROMIUM_DIR, 'noop.js'));
    const pw = await import(pathToFileURL(req.resolve('playwright-core')).href);
    const chromium = pw.chromium || pw.default.chromium;
    let b;
    if (process.env.PW_USE_BUNDLED) {
        b = await chromium.launch();
    } else {
        const sparticuz = (await import(pathToFileURL(req.resolve('@sparticuz/chromium')).href)).default;
        b = await chromium.launch({
            // --single-process (part of sparticuz's serverless args) makes Playwright's page.screenshot() hang
            args: [
                ...sparticuz.args.filter((a) => a !== '--single-process'),
                '--no-sandbox',
            ],
            executablePath: await sparticuz.executablePath(),
            headless: true,
        });
    }
    browser = b;
    return b;
}

/**
 * A fresh browser context + page on the app's login screen, with the same
 * font/CSP/error wiring signIn() uses. Use this for unauthenticated flows
 * (login, register, unlock); use signIn() when the test needs a session.
 */
export async function newPage(origin, {
    viewport = { width: 1280, height: 900 },
    isMobile = false,
    hasTouch = false,
    deviceScaleFactor = 1,
    label = 'anon',
} = {}) {
    const ctx = await browser.newContext({ viewport, isMobile, hasTouch, deviceScaleFactor });
    // Remote web fonts are not reachable from every sandbox, and page.screenshot() waits for
    // document.fonts to settle: fail them fast so screenshots never hang on them.
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    const page = await ctx.newPage();
    page.setDefaultTimeout(25000);
    await page.addInitScript(() => {
        window.__csp = [];
        document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    page.on('console', (m) => {
        if (/Content Security Policy|Refused to/i.test(m.text())) cspProblems.push(`${label}: ${m.text()}`);
    });
    page.on('pageerror', (e) => log(`${label} pageerror:`, e.message));
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    return { ctx, page };
}

/**
 * The real app in-process, exactly like tests/ui/groups-ui.playwright.mjs.
 * The app's real CSP middleware is mounted by default (tests/test.env sets
 * CSP_ENFORCE=true), so every file runs the browser under the shipped policy.
 * Pass { csp: false } only to isolate a test from CSP.
 */
export async function startRealApp({ csp: withCsp = true } = {}) {
    const express = require('express');
    const { initDatabase } = require('../../config/database');
    const { setupSocketIO } = require('../../config/socket');
    const { errorHandler } = require('../../middleware/errorHandler');
    initDatabase();
    const app = express();
    if (withCsp) app.use(require('../../middleware/csp').csp);
    app.use(express.json({ limit: '10mb' }));
    app.use(express.static(path.resolve(import.meta.dirname, '../../public')));
    app.use('/api/version', require('../../routes/version.routes'));
    app.use('/api/auth', require('../../routes/auth.routes'));
    app.use('/api/me', require('../../routes/me.routes'));
    app.use('/api/settings', require('../../routes/settings.routes'));
    app.use('/api/files', require('../../routes/files.routes'));
    app.use('/api/dm', require('../../routes/dm.routes'));
    // R4.1: Settings' fetchSettingsData() calls /api/blocks; without this
    // mount the settings page 404s and never renders.
    app.use('/api/blocks', require('../../routes/blocks.routes'));
    app.use('/api/previews', require('../../routes/preview.routes'));
    app.use('/api/groups', require('../../routes/groups.routes'));
    app.use('/api/share', require('../../routes/share.routes'));
    app.use('/api/admin', require('../../routes/admin.routes'));
    app.use('/api/admin/wireguard', require('../../routes/wireguard.routes'));
    app.use('/api/apk', require('../../routes/apk.routes'));
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    app.use(errorHandler);
    const server = http.createServer(app);
    const io = setupSocketIO(server);
    await listenEphemeral(server);
    return { origin: `http://127.0.0.1:${server.address().port}`, server, io };
}

/** A groups-OFF server (child process) for testing the feature toggled off. */
export async function startGroupsOffServer() {
    return startRealServer({ extraEnv: { GROUPS_ENABLED: 'false' }, csp: 'true' });
}

export async function registerUser(origin, username) {
    // Scheme 3 (main): the server refuses raw passwords; derive the
    // authKey client-side exactly like the browser registration form.
    const credentials = require('../../utils/credentials');
    const kdfSalt = credentials.newKdfSalt();
    const { authKey } = credentials.deriveCredentialsNode(PASSWORD, kdfSalt, credentials.KDF_ITERATIONS);
    const r = await fetch(`${origin}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            username,
            email: `${username}@example.com`,
            auth_key: authKey,
            kdf_salt: kdfSalt,
            kdf_iterations: credentials.KDF_ITERATIONS,
        }),
    });
    assert.equal(r.status, 201, `register ${username}: ${r.status}`);
}

/**
 * Clear the per-IP registration limiter (5 / 15 min). Test seeding can need many
 * accounts (50-member roster); this touches only the in-process limiter state.
 */
export function resetRegisterRateLimit() {
    require('../../middleware/rateLimiter').clearRegisterAttempts();
}

/**
 * Register `username` through the real register API and promote it to admin
 * directly in the database — there is no API to grant admin (the users table
 * has a unique index, idx_users_one_admin, allowing exactly one admin), so
 * this follows the same recipe database/seed.js uses: register, then
 * UPDATE users SET is_admin. Safe here because tests/groups/_env.mjs points
 * DB_PATH at ':memory:', so each test process gets a private database.
 * Returns { username, password } — password is PASSWORD, and the account is
 * still on legacy (scheme 1) credentials until its first UI login migrates it.
 */
export async function registerAdmin(origin, username) {
    resetRegisterRateLimit();
    await registerUser(origin, username);
    const db = require('../../config/database').getDb();
    db.prepare('UPDATE users SET is_admin = 0 WHERE username <> ?').run(username);
    db.prepare('UPDATE users SET is_admin = 1 WHERE username = ?').run(username);
    return { username, password: PASSWORD };
}

/**
 * Sign a user in through the real auth form in a fresh browser context.
 * Each context has its own localStorage/IndexedDB, like two real browsers.
 * The first login creates the user's identity keys (needed to be added to groups).
 */
export async function signIn(origin, user, {
    viewport = { width: 1280, height: 900 },
    isMobile = false,
    hasTouch = false,
    deviceScaleFactor = 1,
} = {}) {
    const { ctx, page } = await newPage(origin, { viewport, isMobile, hasTouch, deviceScaleFactor, label: user });
    await page.fill('#auth-username', user);
    await page.fill('#auth-password', PASSWORD);
    await Promise.all([
        page.click('#auth-form button'),
        // Desktop shows the sidebar, phones the bottom bar; wait for whichever
        // navigation is actually visible in this context.
        waitForAppShell(page),
    ]);
    await sleep(800);
    return { ctx, page, user };
}

/** Wait until the signed-in app shell is visible (sidebar or phone bottom bar). */
export function waitForAppShell(page) {
    return page.waitForFunction(
        () => [...document.querySelectorAll('.nav-link, .bottom-nav-item')]
            .some((e) => e.getBoundingClientRect().width > 0),
        null,
        { timeout: 30000 }
    );
}

/**
 * Screenshots with a modal <dialog> open can hang on page.screenshot() in headless-shell builds
 * (it waits for animations/frames); fall back to a raw CDP capture so a screenshot never fails a run.
 */
export async function shot(page, name) {
    const file = path.join(SHOTS, `${name}.png`);
    try {
        // caret:'initial' is important: the default caret:'hide' sets an inline
        // caret-color on the focused field and removes the value, leaving a bare
        // style="" attribute that would fail the group-UI inline-style assertion.
        await page.screenshot({ path: file, animations: 'disabled', caret: 'initial', timeout: 6000 });
    } catch {
        const cdp = await page.context().newCDPSession(page);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        await cdp.detach().catch(() => {});
    }
}

// Waits for the CONFIRMED bubble, not the optimistic pending-send preview:
// pending rows are DOM-only placeholders without a server id, and a send
// whose request is still in flight when the test moves on (reload, view
// switch) is cancelled — waiting for confirmation keeps every caller's
// "message is there" meaning exactly that.
export const waitBubble = (page, text) =>
    page.waitForFunction((tx) => [...document.querySelectorAll('#group-messages .chat-msg:not(.pending-send) .chat-bubble')].some((e) => {
        // Hostname chips (R6.5) are part of the bubble but not of the
        // message text; compare without them.
        const clone = e.cloneNode(true);
        clone.querySelectorAll('.chat-link-host').forEach((n) => n.remove());
        return clone.textContent.trim() === tx;
    }), text, { timeout: 25000 });

export async function send(page, text) {
    await page.fill('#group-input', text);
    await page.click('[data-action="group-send"]');
    await waitBubble(page, text);
}

/** Make sure the Files view is mounted and its first listing has settled. */
export async function openFilesTab(page) {
    const desktop = page.locator('.nav-link[data-view="files"]');
    if (await desktop.isVisible().catch(() => false)) await desktop.click();
    else await page.click('#bottom-nav [data-view="files"]');
    await page.waitForSelector('#files-root');
    await page.waitForFunction(
        () => document.querySelector('#files-body')?.getAttribute('aria-busy') === 'false',
        null,
        { timeout: 25000 }
    );
}

/** Names of the file/folder rows currently rendered, in on-screen order. */
export function filesRowNames(page) {
    return page.evaluate(() =>
        [...document.querySelectorAll('#files-body .files-row .files-row-name')]
            .map((e) => e.textContent.trim()));
}

/**
 * Upload in-memory fixtures through the real hidden file input.
 * Pass [{ name, mimeType?, buffer? , text? }]; text is used when no buffer is given.
 */
export async function uploadToCurrentFolder(page, fixtures) {
    await page.setInputFiles('#upload-input', fixtures.map((f) => ({
        name: f.name,
        mimeType: f.mimeType || 'application/octet-stream',
        buffer: f.buffer || Buffer.from(f.text || '', 'utf8'),
    })));
}

// ------------------------------------------------------------------ Messages
//
// DM messages are always seeded through the real composer (E2EE), never the
// REST API. Every participant must have signed in once so their identity keys
// exist before a conversation is started.

export async function openMessagesTab(page) {
    const desktop = page.locator('.nav-link[data-view="messages"]');
    if (await desktop.isVisible().catch(() => false)) await desktop.click();
    else await page.click('#bottom-nav [data-view="messages"]');
    await page.waitForSelector('#dm-conv-list');
}

/**
 * Open the Settings tab and land on the category LIST. navigate() ignores
 * duplicate navigation, so re-clicking the nav link while already on Settings
 * is a no-op — if a category is open its detail pane covers the list, so we
 * close it here too.
 */
export async function openSettingsTab(page) {
    const desktop = page.locator('.nav-link[data-view="settings"]');
    if (await desktop.isVisible().catch(() => false)) await desktop.click();
    else await page.click('#bottom-nav [data-view="settings"]');
    await page.waitForSelector('#settings-category-list');
    if (await page.locator('.settings-shell.category-open').count()) {
        await page.click('#settings-category-back');
        await page.waitForSelector('.settings-shell:not(.category-open)');
    }
}

/**
 * Open one Settings category (id is the SETTINGS_CATEGORIES id).
 * A category that is already open covers the list pane with its detail
 * pane, so close any open category first (see openSettingsTab).
 */
export async function openSettingsCategory(page, id) {
    await openSettingsTab(page);
    await page.click(`#settings-category-row-${id}`);
    await page.waitForSelector('.settings-shell.category-open');
    await page.waitForSelector(`#settings-category-row-${id}`);
}

// Same confirmed-row semantics as waitBubble above (see its comment).
export const waitDmBubble = (page, text) =>
    page.waitForFunction((tx) => [...document.querySelectorAll('#dm-messages .chat-msg:not(.pending-send) .chat-bubble')]
        .some((e) => {
            const clone = e.cloneNode(true);
            clone.querySelectorAll('.chat-link-host').forEach((n) => n.remove());
            return clone.textContent.trim() === tx;
        }), text, { timeout: 30000 });

/** Open "New message", filter to `username`, and open that conversation. */
export async function startDmFromPicker(page, username) {
    await page.click('#new-chat-fab');
    await page.click('[data-fab-action="message"]');
    await page.waitForSelector('#dm-picker-list .dm-picker-row');
    await page.fill('#dm-picker-search', username);
    await page.waitForFunction((name) => {
        const rows = [...document.querySelectorAll('#dm-picker-list .dm-picker-row')];
        return rows.length === 1 && rows[0].textContent.includes(name);
    }, username, { timeout: 20000 });
    await page.locator('#dm-picker-list .dm-picker-row').first().click();
    await page.waitForSelector('#dm-input');
    await page.waitForFunction(() => document.querySelector('.dm-layout')?.classList.contains('showing-thread'));
}

/** Send one encrypted DM through the real composer. */
export async function sendDm(page, text) {
    await page.waitForSelector('#dm-input:not([disabled])');
    await page.fill('#dm-input', text);
    await page.click('[data-action="dm-send"]');
    await waitDmBubble(page, text);
}

export async function openGroupsTab(page) {
    const desktop = page.locator('.nav-link[data-view="groups"]');
    // Phones use the bottom tab bar, not the sidebar.
    if (await desktop.isVisible().catch(() => false)) await desktop.click();
    else await page.click('#bottom-nav [data-view="groups"]');
    await page.waitForSelector('#group-list');
}

// ------------------------------------------------------------------ API setup
//
// Some list states are far too expensive to build through the UI (30+ groups,
// hostile names). The server accepts group creation over REST, so seed those
// from Node with the signed-in user's own token. Messages are still sent through
// the real composer (E2EE), never through this helper.

/** The bearer token the page is using. auth.js stores it under a
 *  per-server scoped key ('token::' + location.origin, migrated once from
 *  the legacy unscoped 'token'), so read the scoped key with the legacy
 *  key as a fallback. */
export const tokenFromPage = (page) => page.evaluate(() =>
  localStorage.getItem('token::' + location.origin) || localStorage.getItem('token')
);

/** Create one group as `token`'s user. Returns the created group JSON. */
export async function createGroupViaApi(origin, token, name) {
    const r = await fetch(`${origin}/api/groups`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...groupProtocolHeaders('/api/groups'),
        },
        body: JSON.stringify({ name }),
    });
    const body = await r.json().catch(() => null);
    assert.equal(r.status, 201, `create group "${name}": ${r.status} ${JSON.stringify(body)}`);
    return body;
}

/** Re-run the app's own group-list loader (module state is shared by URL cache). */
export async function refreshGroupList(page) {
    await page.evaluate(async () => {
        const m = await import('/js/chat/group.js');
        await m.loadGroupsList();
    });
}

/** All groups visible to `token`'s user, straight from the REST endpoint. */
export async function listGroupsViaApi(origin, token) {
    const r = await fetch(`${origin}/api/groups`, {
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...groupProtocolHeaders('/api/groups'),
        },
    });
    const body = await r.json().catch(() => null);
    assert.equal(r.status, 200, `list groups: ${r.status} ${JSON.stringify(body)}`);
    return body;
}

/** All users the share picker can offer (everyone except `token`'s user). */
export async function listUsersViaApi(origin, token) {
    const r = await fetch(`${origin}/api/share/users`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const body = await r.json().catch(() => null);
    assert.equal(r.status, 200, `list users: ${r.status} ${JSON.stringify(body)}`);
    return body;
}

/** Add one or more users to a group as `token`'s user (owner/admin). */
export async function addGroupMembersViaApi(origin, token, groupId, userIds) {
    const ids = Array.isArray(userIds) ? userIds : [userIds];
    const r = await fetch(`${origin}/api/groups/${groupId}/members`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...groupProtocolHeaders('/api/groups'),
        },
        body: JSON.stringify({ user_ids: ids }),
    });
    const body = await r.json().catch(() => null);
    assert.equal(r.status, 200, `add members to ${groupId}: ${r.status} ${JSON.stringify(body)}`);
    return body;
}

/** Promote a member to admin (owner only). */
export async function promoteGroupAdminViaApi(origin, token, groupId, userId) {
    const r = await fetch(`${origin}/api/groups/${groupId}/admins/${userId}`, {
        method: 'POST',
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...groupProtocolHeaders('/api/groups'),
        },
    });
    const body = await r.json().catch(() => null);
    assert.equal(r.status, 200, `promote ${userId} in ${groupId}: ${r.status} ${JSON.stringify(body)}`);
    return body;
}

/** Make sure the Groups list is on screen (on phones, leave an open thread). */
export async function ensureGroupsList(page) {
    if (!(await page.locator('#group-list').count())) await openGroupsTab(page);
    if (await page.locator('.dm-layout.showing-thread').count()) {
        const back = page.locator('[data-action="group-back"]');
        // The Back button only exists visually on phones; on desktop the list and
        // thread are side by side, so the class is harmless there.
        if (await back.isVisible().catch(() => false)) await back.click();
    }
}

/** Open the "New group" dialog and wait until its people list has loaded. */
export async function openCreateGroupDialog(page) {
    await ensureGroupsList(page);
    await page.click('#new-chat-fab');
    await page.click('[data-fab-action="group"]');
    await page.waitForSelector('dialog[open] #new-group-create:not([disabled])');
    await page.waitForSelector('#new-group-list .grp-picker-row');
}

/** Close any open dialog with Escape and wait for it to leave the DOM. */
export async function closeDialog(page) {
    if (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 10000 });
}

export async function openGroupByName(page, name) {
    await openGroupsTab(page);
    await page.waitForFunction((n) => [...document.querySelectorAll('#group-list .group-row')].some((r) => r.textContent.includes(n)), name, { timeout: 25000 });
    await page.evaluate((n) => [...document.querySelectorAll('#group-list .group-row')].find((r) => r.textContent.includes(n)).click(), name);
    await page.waitForSelector('#group-input');
    await sleep(1200);
}

/**
 * Reload the page and get back into the app. The identity key is in memory
 * only, so a reload usually lands on the password unlock screen rather than
 * straight in the app.
 */
export async function reloadAndUnlock(page) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
        () => !!document.querySelector('#unlock-form')
            || [...document.querySelectorAll('.nav-link, .bottom-nav-item')]
                .some((e) => e.getBoundingClientRect().width > 0),
        null,
        { timeout: 30000 }
    );
    if (await page.locator('#unlock-form').count()) {
        await page.fill('#unlock-password', PASSWORD);
        await page.click('#unlock-form button[type="submit"]');
        await waitForAppShell(page);
    }
    await sleep(800);
}

export const noHScroll = (page) => page.evaluate(() => ({
    w: window.innerWidth,
    sw: document.documentElement.scrollWidth,
    bodySw: document.body.scrollWidth,
}));

/** Run one named step; skip it when STEPS is set and does not include the name. */
export async function step(name, fn) {
    if (STEPS.length && !STEPS.includes(name)) return log('skip', name);
    const t0 = Date.now();
    try {
        await fn();
        log('PASS', name, `${Math.round((Date.now() - t0) / 1000)}s`);
    } catch (e) {
        failures.push(`${name}: ${e.message}`);
        log('FAIL', name, e.message.split('\n')[0]);
    }
}

// ----------------------------------------------------------------- CSP checks

/** All console-level CSP complaints seen by any page in this file (see signIn). */
export const cspProblems = [];

/** Assert the page collected zero securitypolicyviolation events (init-script capture). */
export async function assertNoCsp(page, user) {
    const v = await page.evaluate(() => window.__csp || []);
    assert.equal(v.length, 0, `${user}: CSP violations: ${v.slice(0, 3).join(' | ')}`);
}

/**
 * Assert no element in the GROUP UI carries an empty style="" attribute (the app must not
 * use inline styles — the CSP pattern). The group UI is the group view rendered into
 * #content-area plus any open dialog (create/members). Only asserts when the group view is
 * actually rendered (#group-list present); otherwise the group UI is not on screen.
 *
 * NOTE: the auth form and the files/DM views (outside the group UI) carry empty style=""
 * attributes on hidden inputs in this environment; those are out of scope here.
 */
export async function assertNoEmptyStyleAttrsInGroupUI(page) {
    const hasGroupView = await page.evaluate(() => !!document.getElementById('group-list'));
    if (!hasGroupView) return;
    const deadline = Date.now() + 15000;
    let els = [];
    do {
        els = await page.evaluate(() =>
            [...document.querySelectorAll('#content-area [style=""], dialog[open] [style=""]')].map((e) => {
                const cls = e.className && typeof e.className === 'string' ? `.${e.className.split(/\s+/).join('.')}` : '';
                return `${e.tagName}${cls} ${e.outerHTML.slice(0, 140)}`;
            }));
        if (els.length === 0) return;
        await sleep(200);
    } while (Date.now() < deadline);
    assert.equal(els.length, 0, `group UI has ${els.length} element(s) with an empty style="" attribute: ${els.slice(0, 10).join(' || ')}`);
}
