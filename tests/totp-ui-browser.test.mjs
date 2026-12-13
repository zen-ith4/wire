// tests/totp-ui-browser.test.mjs
//
// Roadmap 07.2 UI flow in real Chromium: enroll TOTP in Settings (QR shown
// from a local SVG data URL, secret as text, clock-difference line),
// confirm, recovery codes shown once, then log in with a TOTP code and
// with a recovery code. No external requests may leave the origin
// (blackout-style assertion on every request the page makes).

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

let server = null;
const externalRequests = [];

before(async () => {
    server = await startRealServer({ csp: 'true' });
});

after(async () => {
    await closeUserBrowsers();
    if (server) await server.stop().catch(() => {});
});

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

test('TOTP UI: enroll in settings, login with code, login with recovery code, no external requests', async () => {
    const username = 'totp-ui-user';
    await registerUser(server.origin, username);

    const { page } = await newUserPage({});
    page.on('request', (req) => {
        const url = req.url();
        if (/^https?:\/\//.test(url) && !url.startsWith(server.origin)) {
            externalRequests.push(url);
        }
    });

    await loginUi(page, server.origin, username);

    // Settings -> Security -> Authenticator (TOTP)
    await clickReal(page, '.nav-link[data-view="settings"]');
    await page.waitForSelector('#settings-category-row-security', { timeout: 20000 });
    await page.click('#settings-category-row-security');
    await page.waitForSelector('#totp-2fa-toggle', { timeout: 20000 });
    await page.click('#totp-2fa-toggle');
    await page.waitForSelector('#totp-current-password', { timeout: 20000 });
    await page.type('#totp-current-password', PASSWORD);
    await page.click('#totp-enable-begin');

    await pollUntil(async () => {
        const v = await page.$eval('#totp-secret', (el) => el.textContent.trim()).catch(() => '');
        return v || null;
    }, { timeout: 20000, what: 'the TOTP secret to appear' });

    const secretText = await page.$eval('#totp-secret', (el) => el.textContent.trim());
    assert.match(secretText, /^[A-Z2-7]{32}$/);
    const qrSrc = await page.$eval('#totp-qr', (el) => el.getAttribute('src') || '');
    assert.ok(qrSrc.startsWith('data:image/svg+xml'), `QR must be a local SVG data URL, got: ${qrSrc.slice(0, 60)}`);
    const diffText = await page.$eval('#totp-clock-diff', (el) => el.textContent.trim());
    assert.match(diffText, /clock/i, `clock difference line should be shown: ${diffText}`);

    const secretBytes = totp.base32Decode(secretText);
    const usedStep = { value: totp.totpStepAt(Date.now()) };
    await page.type('#totp-confirm-code', totp.totpCode(secretBytes, Date.now()));
    await page.click('#totp-confirm-enable');

    await pollUntil(async () => {
        const v = await page.$eval('#totp-recovery-codes', (el) => el.value).catch(() => '');
        return v && v.split('\n').filter(Boolean).length === 10 ? v : null;
    }, { timeout: 20000, what: '10 recovery codes to be shown once' });

    const recoveryCodes = (await page.$eval('#totp-recovery-codes', (el) => el.value)).split('\n').filter(Boolean);
    assert.equal(recoveryCodes.length, 10);

    async function logoutAndLoginToTotpPrompt() {
        await page.evaluate(async () => {
            const m = await import('/js/core/auth.js');
            m.logout();
        });
        // loginUi() waits for .nav-link (completed login); with TOTP on,
        // drive the same form but stop at the two-factor prompt.
        await page.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
        await page.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#auth-username', { timeout: 30000 });
        await page.type('#auth-username', username);
        await page.type('#auth-password', PASSWORD);
        await page.click('#auth-form button');
        await page.waitForSelector('#two-factor-code', { timeout: 30000 });
    }

    // Login with a TOTP code.
    await logoutAndLoginToTotpPrompt();
    const hint = await page.$eval('#two-factor-form', (f) => f.parentElement.textContent);
    assert.match(hint, /authenticator app/i);
    const loginDiff = await page.$eval('#two-factor-clock-diff', (el) => el.textContent.trim()).catch(() => '');
    assert.match(loginDiff, /clock/i, `login clock difference should be displayed: ${loginDiff}`);
    await page.type('#two-factor-code', await freshCode(secretBytes, usedStep));
    await page.click('#two-factor-form button[type="submit"]');
    await page.waitForSelector('.nav-link', { timeout: 30000 });

    // Login with a recovery code.
    await logoutAndLoginToTotpPrompt();
    await page.type('#two-factor-code', recoveryCodes[0]);
    await page.click('#two-factor-form button[type="submit"]');
    await page.waitForSelector('.nav-link', { timeout: 30000 });

    assert.deepEqual(externalRequests, [], `no external requests allowed (blackout): ${externalRequests.join(', ')}`);
});
