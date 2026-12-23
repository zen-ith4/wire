// tests/ui/sessions.playwright.mjs
//
// Multi-session management UI: Settings > Sessions with two browser
// contexts (two devices). Covers: list with "This device", revoke one,
// revoke others, sign out everywhere -> login, and the forced
// sign-out message on the revoked context.
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/sessions.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openSettingsCategory, step, failures, sleep, tokenFromPage,
} from './_helpers.mjs';

async function confirmOk(page) {
    await page.waitForSelector('#confirm-modal.active', { timeout: 10000 });
    await page.click('#confirm-modal-ok');
}

async function meStatus(origin, token) {
    const r = await fetch(`${origin}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
    return r.status;
}

async function main() {
    let browser = null, server = null, io = null, origin = '';
    try {
        browser = await launch();
        ({ origin, server, io } = await startRealApp());
        resetRegisterRateLimit();
        await registerUser(origin, 'alice');
        resetRegisterRateLimit();

        const { page: pageA } = await signIn(origin, 'alice');
        const { page: pageB } = await signIn(origin, 'alice');
        const tokenB = await tokenFromPage(pageB);

        await step('list', async () => {
            await openSettingsCategory(pageA, 'sessions');
            await pageA.waitForSelector('.sessions-row', { timeout: 20000 });
            const count = await pageA.locator('.sessions-row').count();
            assert.ok(count >= 2, `expected >=2 session rows, got ${count}`);
            assert.ok(await pageA.locator('.sessions-this-device').count() >= 1, 'This device badge present');
        });

        await step('revoke-one', async () => {
            // Revoke the non-current row (the second device).
            const rows = pageA.locator('.sessions-row');
            const target = rows.filter({ hasNotText: 'This device' }).first();
            await target.waitFor();
            await target.locator('button[data-action="sessions-revoke"]').click();
            await confirmOk(pageA);
            await pageA.waitForFunction(() => document.querySelectorAll('.sessions-row').length < 3, null, { timeout: 15000 });
            // Other context's token is dead now.
            assert.equal(await meStatus(origin, tokenB), 401);
        });

        await step('forced-signout-message', async () => {
            // pageB's session was revoked. Any authenticated fetch 401s,
            // the client purges the session and flags the forced sign-out;
            // reloading lands on the login screen with the message.
            // Trigger an authenticated fetch so the 401 purge runs.
            await openSettingsCategory(pageB, 'sessions').catch(() => {});
            await sleep(1000);
            await pageB.reload();
            await pageB.waitForSelector('#auth-username', { timeout: 20000 });
            await pageB.waitForSelector('#auth-error', { timeout: 10000 });
            assert.match(await pageB.locator('#auth-error').textContent(), /signed out from another device/i);
        });

        // Fresh second device for revoke-others.
        const { page: pageC } = await signIn(origin, 'alice');
        const tokenC = await tokenFromPage(pageC);
        await step('revoke-others', async () => {
            await openSettingsCategory(pageA, 'sessions');
            await pageA.waitForSelector('.sessions-row', { timeout: 20000 });
            await pageA.locator('button[data-action="sessions-revoke-others"]').click();
            await confirmOk(pageA);
            await sleep(500);
            assert.equal(await meStatus(origin, tokenC), 401, 'other device must be revoked');
            assert.equal(await meStatus(origin, await tokenFromPage(pageA)), 200, 'caller stays signed in');
        });

        await step('sign-out-everywhere', async () => {
            await openSettingsCategory(pageA, 'sessions');
            await pageA.waitForSelector('button[data-action="sessions-revoke-all"]', { timeout: 20000 });
            await pageA.locator('button[data-action="sessions-revoke-all"]').click();
            await confirmOk(pageA);
            await pageA.waitForSelector('#auth-username', { timeout: 20000 });
        });
    } catch (e) {
        failures.push(e);
        throw e;
    } finally {
        await browser?.close().catch(() => {});
        server?.close();
    }
}

await main();
if (failures.length) {
    console.error(`sessions: ${failures.length} failure(s)`);
    process.exit(1);
}
console.log('sessions: all steps passed');
