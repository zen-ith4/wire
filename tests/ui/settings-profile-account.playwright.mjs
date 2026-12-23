// tests/ui/settings-profile-account.playwright.mjs
//
// Settings → Profile / Account / Security basics.
//
//   nav          — category list (7 rows, labels, aria), open/close a
//                  category, keyboard Enter, back button
//   avatar       — initials + "Member", PNG upload, wrong-type rejection,
//                  delete with confirm modal
//   banner       — banner upload, has-banner state, delete with confirm
//   bio          — counter, maxlength 300, save toast, reload persistence,
//                  hostile bio rendered inert in the profile card
//   privacy      — both toggles, API persistence, 500 rollback, reload
//   phone        — 390px touch layout, no sideways scroll
//   password     — validation errors, successful change, old password
//                  rejected / new password accepted in a fresh context
//   signout      — login screen, token cleared, reload stays logged out
//   csp          — zero CSP violations, no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/settings-profile-account.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openSettingsTab, openSettingsCategory, reloadAndUnlock,
    newPage, noHScroll, shot, step,
    failures, log, assertNoCsp, cspProblems, SHOTS, PASSWORD,
    tokenFromPage,
} from './_helpers.mjs';

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);

const NEW_PASSWORD = 'N3wPassw0rd!x-long';

let browser = null;
let server = null;
let io = null;
let origin = '';
let page = null;

const toastHas = (p, text) =>
    p.waitForFunction(
        (t) => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes(t)),
        text, { timeout: 8000 });

/** Toggle's aria-checked, read live from the page. */
const toggleOn = async (p, sel) =>
    (await p.locator(sel).getAttribute('aria-checked')) === 'true';

/** Privacy state straight from the API (bearer from localStorage). */
const privacyState = async (p) => {
    const tok = await tokenFromPage(p);
    return p.evaluate(async (tok) => {
        const r = await fetch('/api/settings/privacy', {
            headers: { Authorization: `Bearer ${tok}` },
        });
        return r.json();
    }, tok);
};

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    resetRegisterRateLimit();

    page = (await signIn(origin, 'alice')).page;

    // ---------------------------------------------------------------- 1
    await step('nav', async () => {
        await openSettingsTab(page);

        const rows = page.locator('#settings-category-list .settings-category-row');
        assert.equal(await rows.count(), 9, 'nine settings categories (Sessions added after Security)');

        const ids = await rows.evaluateAll((els) => els.map((el) => el.dataset.category));
        assert.deepEqual(ids.sort(), [
            'account', 'appearance', 'keyboard-shortcuts', 'language',
            'message-sounds', 'notifications', 'profile', 'security', 'sessions',
        ], 'the nine SETTINGS_CATEGORIES, in render order');

        const labels = await rows.evaluateAll((els) =>
            els.map((el) => ({
                id: el.dataset.category,
                label: el.querySelector('.settings-category-row-label')?.textContent.trim(),
                sub: el.querySelector('.settings-category-row-sublabel')?.textContent.trim(),
                aria: el.getAttribute('aria-label'),
            })));
        for (const r of labels) {
            assert.ok(r.label && r.sub, `row ${r.id} has label + sublabel`);
            assert.match(r.aria || '', new RegExp(`${r.label}: ${r.sub}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
                `row ${r.id} aria-label is "label: sublabel"`);
        }

        // Detail pane is closed on the list view.
        assert.ok(!(await page.locator('.settings-shell').evaluate(
            (el) => el.classList.contains('category-open'))),
            'detail pane closed on the list view');

        // Keyboard: a focused row opens on Enter (they are <button>s).
        await page.locator('#settings-category-row-profile').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.settings-shell.category-open');
        assert.equal(await page.textContent('#settings-category-title'), 'Profile');
        await page.waitForSelector('#settings-bio', { timeout: 10000 });

        // Back returns to the list.
        await page.click('#settings-category-back');
        await page.waitForSelector('.settings-shell:not(.category-open)');
        await shot(page, 'settings-list');
    });

    // ---------------------------------------------------------------- 2
    await step('avatar', async () => {
        await openSettingsCategory(page, 'profile');

        const avatar = page.locator('#settings-avatar');
        assert.equal((await avatar.evaluate((el) => el.textContent.trim())).slice(0, 1), 'A',
            'avatar shows the username initial');
        assert.match(await page.locator('#settings-avatar').evaluate(
            (el) => el.closest('.settings-row')?.textContent),
            /Member/, 'plain member label');
        assert.equal(await page.locator('[data-action="settings-remove-avatar"]').count(), 0,
            'no Remove button before an avatar exists');

        // Wrong file type: rejected with an error toast, avatar untouched.
        await page.setInputFiles('#avatar-input', {
            name: 'not-an-image.txt', mimeType: 'text/plain', buffer: Buffer.from('x'),
        });
        await toastHas(page, 'Please choose a JPG, PNG, WEBP, or GIF image');
        assert.equal(await avatar.evaluate((el) => el.style.backgroundImage), '',
            'rejected upload leaves no background image');

        // A real PNG upload sets a blob background and adds the Remove button.
        await page.setInputFiles('#avatar-input', {
            name: 'avatar.png', mimeType: 'image/png', buffer: PNG,
        });
        await page.waitForFunction(
            () => document.getElementById('settings-avatar')?.style.backgroundImage?.includes('blob:'),
            null, { timeout: 10000 });
        await toastHas(page, 'Photo updated');
        await page.waitForSelector('[data-action="settings-remove-avatar"]', { timeout: 5000 });

        // Remove → confirm dialog; Cancel keeps the avatar.
        await page.click('[data-action="settings-remove-avatar"]');
        await page.waitForSelector('#confirm-modal.active');
        assert.equal(await page.textContent('#confirm-modal-title'), 'Remove photo');
        await page.click('#confirm-modal-cancel');
        await page.waitForFunction(() =>
            !document.getElementById('confirm-modal').classList.contains('active'));
        assert.ok((await avatar.evaluate((el) => el.style.backgroundImage)).includes('blob:'),
            'cancel keeps the avatar');

        // Confirm removes it.
        await page.click('[data-action="settings-remove-avatar"]');
        await page.waitForSelector('#confirm-modal.active');
        await page.click('#confirm-modal-ok');
        await page.waitForFunction(() =>
            !document.getElementById('confirm-modal').classList.contains('active'),
            null, { timeout: 5000 });
        await page.waitForFunction(
            () => document.getElementById('settings-avatar')?.textContent.trim() === 'A',
            null, { timeout: 10000 });
        assert.equal(await page.locator('[data-action="settings-remove-avatar"]').count(), 0,
            'Remove button is gone again');
        await shot(page, 'settings-profile');
    });

    // ---------------------------------------------------------------- 3
    await step('banner', async () => {
        await openSettingsCategory(page, 'profile');

        await page.setInputFiles('#banner-input', {
            name: 'banner.png', mimeType: 'image/png', buffer: PNG,
        });
        await page.waitForFunction(
            () => {
                const el = document.querySelector('#profile-banner-wrap .profile-banner');
                return el && el.classList.contains('has-banner')
                    && el.style.backgroundImage.includes('blob:');
            },
            null, { timeout: 10000 });
        await toastHas(page, 'Banner updated');

        await page.click('[data-action="settings-remove-banner"]');
        await page.waitForSelector('#confirm-modal.active');
        assert.match(await page.textContent('#confirm-modal-message'), /banner/i);
        await page.click('#confirm-modal-ok');
        await page.waitForFunction(() =>
            !document.querySelector('#profile-banner-wrap .profile-banner.has-banner'),
            null, { timeout: 10000 });
    });

    // ---------------------------------------------------------------- 4
    await step('bio', async () => {
        await openSettingsCategory(page, 'profile');

        const bio = page.locator('#settings-bio');
        assert.equal(await bio.getAttribute('maxlength'), '300');
        assert.equal((await bio.inputValue()).trim(), '', 'new account starts with an empty bio');

        await bio.fill('');
        await bio.type('x'.repeat(350));
        assert.equal((await bio.inputValue()).length, 300, 'maxlength clamps input at 300');
        assert.match(await page.textContent('#bio-counter'), /300\/300/);

        const hostile = '<img src=x onerror="window.__pwned=1">hello';
        await bio.fill(hostile);
        await page.click('[data-action="settings-save-bio"]');
        await toastHas(page, 'Bio saved');

        // Persists across a reload (unlock with the current password).
        await reloadAndUnlock(page);
        await openSettingsCategory(page, 'profile');
        assert.equal((await page.locator('#settings-bio').inputValue()), hostile,
            'bio persisted across reload');

        // Hostile bio renders as literal text in the profile card.
        await page.click('#sidebar-profile-section');
        await page.waitForSelector('#profile-card-modal.active .profile-card-bio');
        assert.equal(await page.locator('#profile-card-modal .profile-card-bio').textContent(),
            hostile, 'bio rendered as escaped text');
        assert.equal(await page.locator('#profile-card-modal img').count(), 0, 'no injected img');
        assert.equal(await page.evaluate(() => window.__pwned), undefined, 'hostile script did not run');
        await page.click('[data-action="profile-card-close"]');
        await page.waitForFunction(() =>
            !document.getElementById('profile-card-modal').classList.contains('active'));
    });

    // ---------------------------------------------------------------- 5
    await step('privacy', async () => {
        await openSettingsCategory(page, 'security');

        // Both toggles start on (DB defaults).
        assert.ok(await toggleOn(page, '#show-last-seen-toggle'), 'last-seen defaults on');
        assert.ok(await toggleOn(page, '#send-read-receipts-toggle'), 'read receipts default on');

        // Toggle last-seen OFF; the PUT persists and the other key is untouched.
        await page.click('#show-last-seen-toggle');
        await page.waitForFunction(() =>
            document.getElementById('show-last-seen-toggle')?.getAttribute('aria-checked') === 'false');
        let state = await privacyState(page);
        assert.equal(state.show_last_seen, false, 'PUT persisted show_last_seen=false');
        assert.equal(state.send_read_receipts, true, 'the other key is untouched');

        // A failed write rolls the optimistic flip back and shows the error.
        await page.route('**/api/settings/privacy', (route) =>
            route.request().method() === 'PUT'
                ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"nope"}' })
                : route.continue());
        await page.click('#show-last-seen-toggle');   // flips on optimistically…
        await page.waitForFunction(() =>
            document.getElementById('privacy-settings-error')?.textContent, null, { timeout: 5000 });
        await page.unroute('**/api/settings/privacy');
        assert.ok(!(await toggleOn(page, '#show-last-seen-toggle')),
            'failed PUT rolled the toggle back to off');
        state = await privacyState(page);
        assert.equal(state.show_last_seen, false, 'failed PUT did not persist');

        // Turn read-receipts off too, then confirm both persist across a reload.
        await page.click('#send-read-receipts-toggle');
        await page.waitForFunction(() =>
            document.getElementById('send-read-receipts-toggle')?.getAttribute('aria-checked') === 'false');
        state = await privacyState(page);
        assert.equal(state.send_read_receipts, false);

        await reloadAndUnlock(page);
        await openSettingsCategory(page, 'security');
        assert.ok(!(await toggleOn(page, '#show-last-seen-toggle')),
            'last-seen off persisted across reload');
        assert.ok(!(await toggleOn(page, '#send-read-receipts-toggle')),
            'read receipts off persisted across reload');
    });

    // ---------------------------------------------------------------- 6
    await step('phone', async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        // openSettingsTab switches to the bottom nav below 900px.
        await openSettingsTab(page);
        let scroll = await noHScroll(page);
        assert.ok(scroll.sw <= scroll.w + 1, `settings list fits 390px: ${JSON.stringify(scroll)}`);

        await page.click('#settings-category-row-profile');
        await page.waitForSelector('#settings-bio');
        scroll = await noHScroll(page);
        assert.ok(scroll.sw <= scroll.w + 1, `open category fits 390px: ${JSON.stringify(scroll)}`);
        await shot(page, 'settings-phone');

        await page.click('#settings-category-back');
        await page.waitForSelector('.settings-shell:not(.category-open)');
        scroll = await noHScroll(page);
        assert.ok(scroll.sw <= scroll.w + 1, `back to list fits 390px: ${JSON.stringify(scroll)}`);
        await page.setViewportSize({ width: 1280, height: 900 });
    });

    // ---------------------------------------------------------------- 7
    await step('password', async () => {
        await openSettingsCategory(page, 'security');
        await page.waitForSelector('#pw-current');

        // Client-side validation before any request.
        await page.click('[data-action="settings-change-password"]');
        assert.equal(await page.textContent('#pw-error'), 'Current password is required');

        await page.fill('#pw-current', PASSWORD);
        await page.fill('#pw-new', 'short');
        await page.fill('#pw-confirm', 'short');
        await page.click('[data-action="settings-change-password"]');
        assert.match(await page.textContent('#pw-error'), /at least 12 characters/);

        // Mismatched confirm → client-side error (valid length, mismatched).
        await page.fill('#pw-new', NEW_PASSWORD);
        await page.fill('#pw-confirm', 'different');
        await page.click('[data-action="settings-change-password"]');
        assert.match(await page.textContent('#pw-error'), /don't match/);

        // Wrong current password: the client can't decrypt the identity
        // with it, so the server is never reached — the inline error is the
        // client-side decryption failure and the form stays intact.
        // (Confirm must still match, else the client-side mismatch check
        // fires before decryption ever runs.)
        await page.fill('#pw-current', 'wrong-password');
        await page.fill('#pw-confirm', NEW_PASSWORD);
        await page.click('[data-action="settings-change-password"]');
        await page.waitForFunction(
            () => document.getElementById('pw-error')?.textContent,
            null, { timeout: 15000 });
        const decryptErr = await page.textContent('#pw-error');
        assert.match(decryptErr, /unable to decrypt/i,
            `wrong password fails client-side, got: ${decryptErr}`);
        assert.equal(await page.inputValue('#pw-new'), NEW_PASSWORD,
            'typed values survive a failure');

        // Server-side rejection: with a valid password the client derives
        // correctly and PUTs; force the server's real 401 shape back.
        await page.route('**/api/me/password', (route) =>
            route.request().method() === 'PUT'
                ? route.fulfill({
                    status: 401,
                    contentType: 'application/json',
                    body: '{"error":"Current password is incorrect"}',
                })
                : route.continue());
        await page.fill('#pw-current', PASSWORD);
        await page.click('[data-action="settings-change-password"]');
        await page.waitForFunction(
            () => document.getElementById('pw-error')?.textContent
                ?.includes('Current password is incorrect'),
            null, { timeout: 15000 });
        await page.unroute('**/api/me/password');
        assert.equal(await page.inputValue('#pw-new'), NEW_PASSWORD,
            'typed values survive a server rejection');
        assert.equal(await page.inputValue('#pw-confirm'), NEW_PASSWORD,
            'confirm survives a server rejection');

        // Correct change: success toast, fields cleared, session survives
        // on the newly minted token.
        await page.fill('#pw-current', PASSWORD);
        await page.click('[data-action="settings-change-password"]');
        await toastHas(page, 'Password updated');
        await page.waitForSelector('#pw-current', { timeout: 5000 });
        assert.equal(await page.inputValue('#pw-current'), '', 'fields cleared after success');
        const meStatus = await page.evaluate(async (tok) =>
            (await fetch('/api/me', {
                headers: { Authorization: `Bearer ${tok}` },
            })).status, await tokenFromPage(page));
        assert.equal(meStatus, 200, 'session survives the password change (new token works)');

        // A fresh context: the old password is rejected, the new one works.
        const old = await newPage(origin, { label: 'old-pw' });
        await old.page.fill('#auth-username', 'alice');
        await old.page.fill('#auth-password', PASSWORD);
        await old.page.click('#auth-form button');
        await old.page.waitForFunction(
            () => document.getElementById('auth-error')?.textContent?.includes('Username, password or Secret Key is wrong'),
            null, { timeout: 10000 });
        await old.ctx.close();

        const fresh = await newPage(origin, { label: 'new-pw' });
        await fresh.page.fill('#auth-username', 'alice');
        await fresh.page.fill('#auth-password', NEW_PASSWORD);
        await Promise.all([
            fresh.page.click('#auth-form button'),
            fresh.page.waitForFunction(
                () => [...document.querySelectorAll('.nav-link, .bottom-nav-item')]
                    .some((e) => e.getBoundingClientRect().width > 0),
                null, { timeout: 30000 }),
        ]);
        await fresh.ctx.close();
    });

    // ---------------------------------------------------------------- 8
    await step('signout', async () => {
        await openSettingsTab(page);
        await page.click('#settings-category-row-account');
        await page.waitForSelector('#sign-out-button');
        assert.match(await page.textContent('#settings-category-body'), /Sign out/);

        await page.click('#sign-out-button');
        await page.waitForSelector('#auth-form', { timeout: 15000 });
        assert.equal(await tokenFromPage(page), null,
            'session token cleared');

        // A reload after sign-out stays on the login form (sign-out also
        // clears the persisted unlock key, so there is no unlock screen).
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#auth-form', { timeout: 15000 });
        assert.equal(await tokenFromPage(page), null);
        await shot(page, 'settings-signed-out');
    });

    // ---------------------------------------------------------------- 9
    await step('csp', async () => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await assertNoCsp(page, 'settings page');
        assert.equal(cspProblems.length, 0,
            `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
    });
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