// tests/ui/groups-ui.playwright.mjs
//
// Standalone Playwright check of the Groups UI (NOT part of `npm test`).
//   node --env-file=tests/test.env tests/ui/groups-ui.playwright.mjs
//
// Starts the real app in-process (same wiring as tests/groups/group-e2e-browser.test.mjs,
// CSP enforced) and drives it with Playwright. Checks, at desktop and phone widths:
//   1. nav order Files, Messages, Groups, Settings (sidebar top-to-bottom, bottom bar left-to-right)
//   2. create-group flow: empty-name validation, chips, success
//   3. add-member flow: picker excludes existing members, member count updates
//   4. messaging between two users: own/other alignment, sender name only on others, grouping,
//      RTL (dir=auto), action bar (reply/react/copy), reply flow
//   5. zero CSP violations for the whole run
//   6. no horizontal scroll at 320 / 390 px on list, chat and both dialogs
// Screenshots go to SHOTS_DIR (default ./shots). Set STEPS=nav,create,... to run a subset.
//
// Browser: Playwright's own download is not required. CHROMIUM_DIR (default /tmp/browser-check)
// must contain playwright-core and @sparticuz/chromium; on a machine with `npx playwright install`
// set PW_USE_BUNDLED=1 to use Playwright's bundled Chromium instead.

import '../groups/_env.mjs';

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { listenEphemeral } from '../_port.mjs';

const require = createRequire(import.meta.url);
const CHROMIUM_DIR = process.env.CHROMIUM_DIR || '/tmp/browser-check';
const SHOTS = process.env.SHOTS_DIR || path.resolve('shots');
const STEPS = (process.env.STEPS || 'nav,create,members,messages,overflow').split(',');
const PASSWORD = 'Passw0rd!x-long';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[pw]', ...a);

fs.mkdirSync(SHOTS, { recursive: true });

let server = null;
let io = null;
let browser = null;

async function startRealApp() {
    const express = require('express');
    const { initDatabase } = require('../../config/database');
    const { setupSocketIO } = require('../../config/socket');
    const { errorHandler } = require('../../middleware/errorHandler');
    initDatabase();
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use(express.static(path.resolve(import.meta.dirname, '../../public')));
    app.use('/api/version', require('../../routes/version.routes'));
    app.use('/api/auth', require('../../routes/auth.routes'));
    app.use('/api/me', require('../../routes/me.routes'));
    app.use('/api/share', require('../../routes/share.routes'));
    app.use('/api/groups', require('../../routes/groups.routes'));
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    app.use(errorHandler);
    server = http.createServer(app);
    io = setupSocketIO(server);
    await listenEphemeral(server);
    return `http://127.0.0.1:${server.address().port}`;
}

async function launch() {
    const req = createRequire(path.join(CHROMIUM_DIR, 'noop.js'));
    const pw = await import(pathToFileURL(req.resolve('playwright-core')).href);
    const chromium = pw.chromium || pw.default.chromium;
    if (process.env.PW_USE_BUNDLED) return chromium.launch();
    const sparticuz = (await import(pathToFileURL(req.resolve('@sparticuz/chromium')).href)).default;
    return chromium.launch({
        // --single-process (part of sparticuz's serverless args) makes Playwright's page.screenshot() hang
        args: [
            ...sparticuz.args.filter((a) => a !== '--single-process'),
            '--no-sandbox',
        ],
        executablePath: await sparticuz.executablePath(),
        headless: true,
    });
}

const failures = [];
async function step(name, fn) {
    if (!STEPS.includes(name)) return log('skip', name);
    const t0 = Date.now();
    try {
        await fn();
        log('PASS', name, `${Math.round((Date.now() - t0) / 1000)}s`);
    } catch (e) {
        failures.push(`${name}: ${e.message}`);
        log('FAIL', name, e.message.split('\n')[0]);
    }
}

const cspProblems = [];
async function signIn(origin, user) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    // Remote web fonts are not reachable from every sandbox, and page.screenshot() waits for
    // document.fonts to settle: fail them fast so screenshots never hang on them.
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    const page = await ctx.newPage();
    page.setDefaultTimeout(25000);
    await page.addInitScript(() => {
        window.__csp = [];
        document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) cspProblems.push(`${user}: ${m.text()}`); });
    page.on('pageerror', (e) => log(`${user} pageerror:`, e.message));
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    await page.fill('#auth-username', user);
    await page.fill('#auth-password', PASSWORD);
    await Promise.all([page.click('#auth-form button'), page.waitForSelector('.nav-link', { timeout: 30000 })]);
    await sleep(800);
    return { ctx, page, user };
}

// Screenshots with a modal <dialog> open can hang on page.screenshot() in headless-shell builds
// (it waits for animations/frames); fall back to a raw CDP capture so a screenshot never fails a run.
async function shot(page, name) {
    const file = path.join(SHOTS, `${name}.png`);
    try {
        await page.screenshot({ path: file, animations: 'disabled', timeout: 6000 });
    } catch {
        const cdp = await page.context().newCDPSession(page);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        await cdp.detach().catch(() => {});
    }
}
const bubbleTexts = (page) => page.$$eval('#group-messages .chat-bubble', (els) => els.map((e) => e.textContent.trim()));
const waitBubble = (page, text) => page.waitForFunction((tx) => [...document.querySelectorAll('#group-messages .chat-bubble')].some((e) => e.textContent.trim() === tx), text, { timeout: 25000 });

async function send(page, text) {
    await page.fill('#group-input', text);
    await page.click('[data-action="group-send"]');
    await waitBubble(page, text);
}
async function openGroupsTab(page) {
    await page.click('.nav-link[data-view="groups"]');
    await page.waitForSelector('#group-list');
}
async function openGroupByName(page, name) {
    await openGroupsTab(page);
    await page.waitForFunction((n) => [...document.querySelectorAll('#group-list .group-row')].some((r) => r.textContent.includes(n)), name, { timeout: 25000 });
    await page.evaluate((n) => [...document.querySelectorAll('#group-list .group-row')].find((r) => r.textContent.includes(n)).click(), name);
    await page.waitForSelector('#group-input');
    await sleep(1200);
}
const noHScroll = (page) => page.evaluate(() => ({
    w: window.innerWidth,
    sw: document.documentElement.scrollWidth,
    bodySw: document.body.scrollWidth,
}));

async function main() {
    browser = await launch();
    const origin = await startRealApp();
    const credentials = require('../../utils/credentials');
    for (const u of ['alice', 'bob', 'carol']) {
        // Scheme 3: derive the authKey client-side; raw passwords are refused.
        const kdfSalt = credentials.newKdfSalt();
        const { authKey } = credentials.deriveCredentialsNode(PASSWORD, kdfSalt, credentials.KDF_ITERATIONS);
        const r = await fetch(`${origin}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, email: `${u}@example.com`, auth_key: authKey, kdf_salt: kdfSalt, kdf_iterations: credentials.KDF_ITERATIONS }) });
        assert.equal(r.status, 201, `register ${u}`);
    }
    // carol and bob sign in once so their identity keys exist (needed to add them to a group)
    const carol = await signIn(origin, 'carol');
    const bob = await signIn(origin, 'bob');
    const alice = await signIn(origin, 'alice');
    const A = alice.page;
    const B = bob.page;

    await step('nav', async () => {
        // desktop: sidebar top to bottom
        await A.setViewportSize({ width: 1280, height: 800 });
        const side = await A.$$eval('#nav-links .nav-link', (els) => els.map((n) => n.dataset.view).filter((v) => !v.startsWith('admin-')));
        assert.deepEqual(side, ['files', 'messages', 'groups', 'settings'], 'sidebar order');
        // phone: bottom bar left to right
        await A.setViewportSize({ width: 390, height: 844 });
        await sleep(500);
        const bar = await A.$$eval('.bottom-nav-item', (els) => els.map((n) => ({ v: n.dataset.view, x: Math.round(n.getBoundingClientRect().left) })));
        const ordered = [...bar].sort((a, b) => a.x - b.x).map((b) => b.v);
        assert.deepEqual(ordered, ['files', 'messages', 'groups', 'settings'], 'bottom bar order (left to right)');
        await shot(A, 'nav-mobile');
        await A.setViewportSize({ width: 1280, height: 900 });
    });

    await step('create', async () => {
        await openGroupsTab(A);
        await A.click('#new-chat-fab');
        await A.click('[data-fab-action="group"]');
        await A.waitForSelector('#new-group-create:not([disabled])');
        await A.click('#new-group-create'); // empty name
        assert.equal(await A.isVisible('#new-group-name-error'), true, 'validation error is shown');
        assert.equal(await A.isVisible('dialog[open] #new-group-name'), true, 'dialog stays open');
        await shot(A, 'create-validation');
        await A.fill('#new-group-name', 'Weekend plans');
        await A.locator('#new-group-list .grp-picker-row', { hasText: 'bob' }).click();
        assert.equal(await A.locator('#new-group-chips .grp-chip').count(), 1, 'one chip after selecting bob');
        await shot(A, 'create-filled');
        await A.click('#new-group-create');
        await A.waitForSelector('#group-input');
        await sleep(1200);
        await openGroupsTab(A);
        assert.ok(await A.locator('#group-list .group-row', { hasText: 'Weekend plans' }).count(), 'group appears in the list');
        await A.locator('#group-list .group-row', { hasText: 'Weekend plans' }).click();
        await A.waitForSelector('#group-input');
    });

    await step('members', async () => {
        await A.click('[data-action="group-settings"]');
        await A.waitForSelector('#add-member-list');
        const offered = await A.$$eval('#add-member-list .dm-picker-name', (els) => els.map((e) => e.textContent.trim()));
        assert.ok(!offered.includes('bob'), 'bob (already a member) is not offered');
        assert.ok(offered.includes('carol'), 'carol is offered');
        assert.equal(await A.isDisabled('#add-member-btn'), true, 'Add is disabled until someone is picked');
        await A.locator('#add-member-list .grp-picker-row', { hasText: 'carol' }).click();
        assert.equal(await A.isDisabled('#add-member-btn'), false, 'Add enabled after picking');
        await A.click('#add-member-btn');
        await A.waitForFunction(() => document.querySelectorAll('.grp-member-row').length === 3, null, { timeout: 25000 });
        await shot(A, 'members-3');
        await A.click('#group-settings-close');
        await sleep(400);
        await A.waitForFunction(() => /3 members/.test(document.getElementById('group-member-bar')?.textContent || ''), null, { timeout: 10000 });
    });

    await step('messages', async () => {
        await send(A, 'Hey team');
        await send(A, 'Who is in for Saturday?');
        await openGroupByName(B, 'Weekend plans');
        await waitBubble(B, 'Who is in for Saturday?');
        await send(B, 'سلام، من هستم');
        await waitBubble(A, 'سلام، من هستم');
        await sleep(500);

        // Alice's view
        const rowInfo = await A.$$eval('#group-messages .chat-msg', (rows) => rows.map((r) => ({
            text: r.querySelector('.chat-bubble')?.textContent.trim(),
            own: r.classList.contains('own'),
            joinedPrev: r.classList.contains('chat-msg--joined-prev'),
            sender: r.querySelector('.chat-sender')?.textContent.trim(),
            senderVisible: !!r.querySelector('.chat-meta') && getComputedStyle(r.querySelector('.chat-meta')).display !== 'none',
            avatarVisible: !!r.querySelector('.chat-avatar') && getComputedStyle(r.querySelector('.chat-avatar')).visibility !== 'hidden',
            dir: r.querySelector('.chat-bubble')?.getAttribute('dir'),
            align: getComputedStyle(r).flexDirection,
        })));
        const first = rowInfo.find((r) => r.text === 'Hey team');
        const second = rowInfo.find((r) => r.text === 'Who is in for Saturday?');
        const bobMsg = rowInfo.find((r) => r.text === 'سلام، من هستم');
        assert.ok(first.own && second.own, 'Alice\'s messages are own');
        assert.equal(second.joinedPrev, true, 'consecutive own messages are grouped');
        assert.equal(bobMsg.own, false, "Bob's message is not own");
        assert.equal(bobMsg.sender, 'bob', 'sender name is shown on others\' messages');
        assert.equal(bobMsg.senderVisible && bobMsg.avatarVisible, true, 'sender name and avatar visible on the first of a run');
        assert.equal(bobMsg.dir, 'auto', 'bubbles carry dir=auto (RTL text)');
        assert.notEqual(first.align, bobMsg.align, 'own and other rows are laid out on opposite sides');
        await shot(A, 'chat-desktop');

        // action bar: on desktop a right-click on the bubble opens it (same as DM: tap-reveal.js bindContextMenu)
        const bobRow = A.locator('#group-messages .chat-msg:not(.own)', { hasText: 'سلام' }).first();
        await bobRow.locator('.chat-bubble').click({ button: 'right' });
        await A.waitForSelector('#group-messages .chat-msg.is-actions-open', { timeout: 5000 });
        await shot(A, 'chat-action-bar');
        for (const sel of ['.chat-msg-reply', '.chat-msg-react', '.chat-msg-copy']) {
            assert.ok(await bobRow.locator(sel).isVisible(), `${sel} is visible in the opened action bar`);
        }
        // reply flow with a REAL click on the button
        await bobRow.locator('.chat-msg-reply').click({ timeout: 6000 });
        await A.waitForFunction(() => document.querySelector('#group-reply-preview')?.textContent.trim().length > 0, null, { timeout: 5000 });
        await send(A, 'Great, see you');
        const quoted = await A.$$eval('#group-messages .reply-quote', (els) => els.length);
        assert.ok(quoted >= 1, 'reply quote is rendered');
    });

    await step('overflow', async () => {
        for (const w of [390, 320]) {
            await A.setViewportSize({ width: w, height: 780 });
            await sleep(500);
            const checks = [];
            checks.push(['chat', await noHScroll(A)]);
            await A.click('[data-action="group-settings"]');
            await A.waitForSelector('#add-member-list');
            await sleep(300);
            checks.push(['settings dialog', await noHScroll(A)]);
            await shot(A, `settings-${w}`);
            await A.click('#group-settings-close');
            await sleep(300);
            await A.click('[data-action="group-back"]').catch(() => {});
            await sleep(400);
            checks.push(['group list', await noHScroll(A)]);
            await shot(A, `list-${w}`);
            await A.click('#new-chat-fab').catch(() => {});
            await A.click('[data-fab-action="group"]').catch(() => {});
            await A.waitForSelector('#new-group-create').catch(() => {});
            await sleep(500);
            checks.push(['create dialog', await noHScroll(A)]);
            await shot(A, `create-${w}`);
            await A.keyboard.press('Escape');
            await sleep(300);
            for (const [what, m] of checks) {
                assert.ok(m.sw <= m.w && m.bodySw <= m.w, `${w}px ${what}: horizontal scroll (scrollWidth ${m.sw} > ${m.w})`);
            }
            await A.locator('#group-list .group-row').first().click().catch(() => {});
            await A.waitForSelector('#group-input').catch(() => {});
        }
        await A.setViewportSize({ width: 1280, height: 900 });
    });

    // CSP: nothing from the browser's own violation events, nor console
    for (const { page, user } of [alice, bob, carol]) {
        const v = await page.evaluate(() => window.__csp || []);
        for (const x of v) cspProblems.push(`${user}: ${x}`);
    }
    if (cspProblems.length) failures.push(`csp: ${cspProblems.slice(0, 5).join(' | ')}`);
    else log('PASS csp (no violations)');
}

try {
    await main();
} catch (e) {
    failures.push(`fatal: ${e.stack || e.message}`);
} finally {
    await browser?.close().catch(() => {});
    if (io) await new Promise((r) => io.close(() => r()));
    if (server?.listening) await new Promise((r) => server.close(r));
}

if (failures.length) {
    console.error('\nFAILED:\n - ' + failures.join('\n - '));
    process.exit(1);
}
log('ALL PASSED. Screenshots in', SHOTS);
process.exit(0);
