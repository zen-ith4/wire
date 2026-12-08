// tests/_blackout-electron-connect.mjs  (blackout-only test, not picked up by npm test)
//
// The Electron client's connect screen used to link Google Fonts
// (electron-client/renderer/connect.html). It now uses the platform UI font
// stack, and the web app serves its fonts from /fonts/, so nothing in this
// blackout set should request an external font.
//
// This test loads the real connect.html from disk through the shared browser
// harness, and lets tests/_blackout.mjs fail the run if the page leaves
// loopback.
//
// The name deliberately does not end in .test.mjs: scripts/run-tests.mjs only
// walks *.test.mjs, so `npm test` does not pick it up. scripts/run-blackout-tests.mjs
// passes it to `node --test` explicitly.

import { test, after } from 'node:test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { launchBrowser, ROOT } from './_acceptance-harness.mjs';
import { attachBlackout } from './_blackout.mjs';

const PAGE = path.join(ROOT, 'electron-client/renderer/connect.html');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let browser = null;

async function closeBrowser(b) {
    if (!b) return;
    // Chromium in @sparticuz's --single-process mode can leave the child alive
    // after a failed external request. Close politely, then make sure it is gone.
    await Promise.race([b.close().catch(() => {}), sleep(5000)]);
    try { b.process()?.kill('SIGKILL'); } catch { /* already gone */ }
}

after(async () => {
    await closeBrowser(browser);
    browser = null;
});

test('Electron connect screen: external requests are measured', async () => {
    const launched = await launchBrowser();
    browser = launched.browser;
    if (!browser) throw new Error(`no Chromium: ${launched.reason}`);

    try {
        const page = await browser.newPage();
        await attachBlackout(page);
        await page.goto(pathToFileURL(PAGE).href, { waitUntil: 'domcontentloaded' });
        // The font <link> request starts after parsing; give the recorder a
        // moment to see the failed request.
        await sleep(1500);
        await page.close().catch(() => {});
    } finally {
        await closeBrowser(browser);
        browser = null;
    }
});
