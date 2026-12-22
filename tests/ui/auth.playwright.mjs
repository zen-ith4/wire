// tests/ui/auth.playwright.mjs
//
// Authentication and session lifecycle, all through the real forms:
//   register-validation — empty (native validation), short password, mismatched
//                         passwords, and an invalid email rejected by the server
//   register-duplicate  — duplicate username and duplicate email messages
//   register-success    — a real registration signs in and mounts the app
//   login-failure       — wrong password and unknown user show the same message
//   login-success       — Enter submits the login form and stores a token
//   remember-me         — reload → unlock screen without it; auto-unlock with it
//   unlock              — wrong then right password, field type/clearing
//   unlock-sign-out     — "Not you? Sign out" clears the token and shows login
//   sign-out            — Settings → Account → Sign out clears the session
//   hostile             — a hostile username renders inert on the login screen
//   csp                 — zero CSP violations and no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/auth.playwright.mjs   [STEPS=...]

import assert from 'node:assert/strict';
import {
    startRealApp,
    launch,
    newPage,
    registerUser,
    resetRegisterRateLimit,
    waitForAppShell,
    PASSWORD,
    shot,
    step,
    failures,
    log,
    assertNoCsp,
    cspProblems,
    SHOTS,
} from './_helpers.mjs';

let server = null;
let io = null;
let browser = null;

/** Every page this file opens, for the final CSP sweep. */
const tracked = [];
const track = (label, opened) => {
    opened.page.__label = label;
    tracked.push(opened);
    return opened;
};

const openLogin = async (label) => track(label, await newPage(origin, { label }));

let origin = '';

const fillRegister = async (page, {
    user, email, password = PASSWORD, confirm = password,
}) => {
    await page.fill('#auth-username', user);
    await page.fill('#auth-email', email);
    await page.fill('#auth-password', password);
    await page.fill('#auth-password-confirm', confirm);
};

const submitAuth = (page) => page.click('#auth-form button[type="submit"]');

const authError = (page) => page.evaluate(() => (document.getElementById('auth-error')?.textContent || '').trim());

const waitAuthError = (page, pattern) => page.waitForFunction(
    (src) => new RegExp(src, 'i').test(document.getElementById('auth-error')?.textContent || ''),
    pattern.source,
    { timeout: 20000 },
);

const toRegister = async (page) => {
    await page.click('#switch-auth');
    await page.waitForSelector('#auth-email');
    assert.match(await page.textContent('.login-card h1'), /Create your Wire account/);
};

const loginViaForm = async (page, user, { password = PASSWORD, remember = false } = {}) => {
    await page.fill('#auth-username', user);
    await page.fill('#auth-password', password);
    if (remember) await page.check('#auth-remember-me');
    await submitAuth(page);
};

// auth.js stores the bearer under a per-server scoped key
// ('token::' + location.origin), migrated once from the legacy 'token'.
const tokenOf = (page) => page.evaluate(() =>
    localStorage.getItem('token::' + location.origin) || localStorage.getItem('token'));

const shellVisible = (page) => page.evaluate(() => [...document.querySelectorAll('.nav-link, .bottom-nav-item')]
    .some((e) => e.getBoundingClientRect().width > 0));

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());

    await step('register-validation', async () => {
        resetRegisterRateLimit();
        const { page } = await openLogin('register');
        await toRegister(page);
        assert.equal(await page.locator('#auth-password').getAttribute('type'), 'password');
        assert.equal(await page.locator('#auth-password-confirm').getAttribute('type'), 'password');

        let posts = 0;
        page.on('request', (r) => {
            if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/auth/register') posts++;
        });

        // Empty form: native constraint validation blocks the submit, no request.
        await submitAuth(page);
        assert.equal(await page.evaluate(() => document.getElementById('auth-form').checkValidity()), false,
            'the empty form is invalid');
        assert.equal(await page.locator('#auth-username:invalid').count(), 1, 'the username is marked invalid');
        assert.equal(await authError(page), '', 'no server error for an empty form');
        assert.equal(posts, 0, 'an empty form sends no registration request');

        // Short password: rejected client-side before any request (min is 12).
        await fillRegister(page, { user: 'authshort', email: 'authshort@example.com', password: 'shortpass' });
        await submitAuth(page);
        await waitAuthError(page, /at least 12 characters/);
        assert.equal(posts, 0, 'a short password is rejected before the request');

        // Mismatched confirmation: also rejected client-side.
        await fillRegister(page, {
            user: 'authmismatch', email: 'authmismatch@example.com', confirm: 'DifferentPass1!',
        });
        await submitAuth(page);
        await waitAuthError(page, /Passwords do not match/);
        assert.equal(posts, 0, 'a mismatch is rejected before the request');

        // Invalid email: the server rejects it when native validation is bypassed.
        await page.evaluate(() => { document.getElementById('auth-form').noValidate = true; });
        await fillRegister(page, { user: 'authemail', email: 'not-an-email' });
        await submitAuth(page);
        await waitAuthError(page, /Invalid email address/);
        assert.equal(posts, 1, 'the invalid email reached the server and was rejected');
        assert.equal(await page.locator('#auth-email').count(), 1, 'the register form stays open');
    });

    await step('register-duplicate', async () => {
        resetRegisterRateLimit();
        await registerUser(origin, 'authdupe');
        resetRegisterRateLimit();

        const { page } = await openLogin('register-dupe');
        await toRegister(page);

        await fillRegister(page, { user: 'authdupe', email: 'fresh-dupe@example.com' });
        await submitAuth(page);
        await waitAuthError(page, /Username already exists/);
        assert.equal(await page.locator('#auth-email').count(), 1, 'still on the register form');

        await fillRegister(page, { user: 'authdupe2', email: 'authdupe@example.com' });
        await submitAuth(page);
        await waitAuthError(page, /Email already exists/);
        assert.equal(await page.locator('#auth-email').count(), 1, 'still on the register form');
    });

    await step('register-success', async () => {
        resetRegisterRateLimit();
        const { page } = await openLogin('register-ok');
        await toRegister(page);
        await fillRegister(page, { user: 'authnew', email: 'authnew@example.com' });
        await submitAuth(page);
        await waitForAppShell(page);
        assert.ok(await tokenOf(page), 'the registration stored a session token');
        assert.equal(await page.textContent('#profile-username'), 'authnew', 'the shell shows the new user');
        await shot(page, 'auth-register-success');
    });

    await step('login-failure', async () => {
        const { page } = await openLogin('login-fail');

        await loginViaForm(page, 'authnew', { password: 'WrongPass123!' });
        await waitAuthError(page, /Username, password or Secret Key is wrong/);
        const wrongPassword = await authError(page);
        assert.equal(await page.inputValue('#auth-password'), '', 'the password field is cleared');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'auth-password', 'focus returns to the password');
        assert.equal(await shellVisible(page), false, 'a failed login does not mount the app');

        await page.fill('#auth-username', 'nosuchuser_auth');
        await page.fill('#auth-password', 'WrongPass123!');
        await submitAuth(page);
        await waitAuthError(page, /Username, password or Secret Key is wrong/);
        assert.equal(await authError(page), wrongPassword,
            'a wrong password and an unknown user are indistinguishable');
    });

    await step('login-success', async () => {
        const { page } = await openLogin('login-ok');
        await page.fill('#auth-username', 'authnew');
        await page.fill('#auth-password', PASSWORD);
        await page.press('#auth-password', 'Enter');
        await waitForAppShell(page);
        assert.ok(await tokenOf(page), 'login stored a token');
        assert.equal(await page.locator('#auth-form').isVisible(), false, 'the login form is hidden');
        await shot(page, 'auth-login-success');
    });

    await step('remember-me', async () => {
        // Unchecked (the default): the token survives a reload but the identity is locked.
        const off = await openLogin('remember-off');
        await loginViaForm(off.page, 'authnew');
        await waitForAppShell(off.page);
        const tokenBefore = await tokenOf(off.page);
        await off.page.reload({ waitUntil: 'domcontentloaded' });
        await off.page.waitForSelector('#unlock-form');
        assert.ok(tokenBefore, 'the session token existed before the reload');
        assert.equal(await tokenOf(off.page), tokenBefore, 'the token survives the reload');
        assert.equal(await off.page.locator('#unlock-password').getAttribute('type'), 'password');
        assert.equal(await shellVisible(off.page), false, 'the app stays locked behind the unlock screen');

        // Checked: the persisted unlock key auto-unlocks on reload.
        const on = await openLogin('remember-on');
        await loginViaForm(on.page, 'authnew', { remember: true });
        await waitForAppShell(on.page);
        await on.page.reload({ waitUntil: 'domcontentloaded' });
        await waitForAppShell(on.page);
        assert.equal(await on.page.locator('#unlock-form').count(), 0,
            'remember-me skips the unlock screen after a reload');
        await shot(on.page, 'auth-remember-me');
    });

    await step('unlock', async () => {
        const { page } = await openLogin('unlock');
        await loginViaForm(page, 'authnew');
        await waitForAppShell(page);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#unlock-form');
        await shot(page, 'auth-unlock');

        await page.fill('#unlock-password', 'WrongPass123!');
        await page.press('#unlock-password', 'Enter');
        await page.waitForFunction(() => (document.getElementById('unlock-error')?.textContent || '').trim().length > 0,
            null, { timeout: 20000 });
        assert.equal(await page.inputValue('#unlock-password'), '', 'a wrong unlock password is cleared');
        assert.equal(await page.locator('#unlock-form').count(), 1, 'the unlock form stays open');
        assert.equal(await shellVisible(page), false, 'a wrong unlock password does not open the app');

        await page.fill('#unlock-password', PASSWORD);
        await page.press('#unlock-password', 'Enter');
        await waitForAppShell(page);
        assert.ok(await tokenOf(page), 'the token is still present after unlocking');
    });

    await step('unlock-sign-out', async () => {
        const { page } = await openLogin('unlock-signout');
        await loginViaForm(page, 'authnew');
        await waitForAppShell(page);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#unlock-form');
        await page.click('#unlock-sign-out');
        await page.waitForSelector('#auth-form');
        assert.equal(await tokenOf(page), null, 'sign out clears the token');
        assert.equal(await shellVisible(page), false, 'the app shell is gone');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#auth-form');
        assert.equal(await shellVisible(page), false, 'a reload after sign out stays on the login form');
    });

    await step('sign-out', async () => {
        const { page } = await openLogin('settings-signout');
        await loginViaForm(page, 'authnew', { remember: true });
        await waitForAppShell(page);
        await page.click('.nav-link[data-view="settings"]');
        await page.waitForSelector('#settings-category-row-account');
        await page.click('#settings-category-row-account');
        await page.waitForSelector('#sign-out-button');
        await page.click('#sign-out-button');
        await page.waitForSelector('#auth-form');
        assert.equal(await tokenOf(page), null, 'Settings sign out clears the token');
        assert.equal(await shellVisible(page), false, 'Settings sign out returns to the login form');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#auth-form');
        assert.equal(await shellVisible(page), false, 'the session does not come back after a reload');
    });

    await step('hostile', async () => {
        const { page } = await openLogin('hostile');
        await page.fill('#auth-username', '<img src=x onerror="window.__pwned=1">');
        await page.fill('#auth-password', 'WrongPass123!');
        await submitAuth(page);
        await waitAuthError(page, /Username, password or Secret Key is wrong/);
        const state = await page.evaluate(() => ({
            pwned: window.__pwned,
            imgs: document.querySelectorAll('#login-wrap img[src="x"]').length,
            scripts: document.querySelectorAll('#login-wrap script').length,
            text: document.getElementById('auth-error')?.textContent || '',
        }));
        assert.equal(state.pwned, undefined, 'the hostile username ran no handler');
        assert.equal(state.imgs, 0, 'no injected image element');
        assert.equal(state.scripts, 0, 'no injected script element');
        assert.match(state.text, /Username, password or Secret Key is wrong/, 'the error is the plain server message');
    });

    await step('csp', async () => {
        for (const { page } of tracked) {
            if (page.isClosed()) continue;
            await assertNoCsp(page, page.__label || 'page');
        }
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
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
