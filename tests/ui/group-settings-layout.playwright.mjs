// tests/ui/group-settings-layout.playwright.mjs
//
// Group settings redesign (owner/admin sheet): section cards, sticky
// header/footer, themed inputs, phone stacking. Verifies at PC
// (~1280px) and phone (~375px) widths that the sheet has no horizontal
// overflow and that every settings control is present and reachable.

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openGroupsTab, openGroupByName, createGroupViaApi,
    refreshGroupList, tokenFromPage, shot, step, failures, sleep,
} from './_helpers.mjs';

async function dismissAnyDialog(page) {
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(200);
}

async function openSettings(page, groupId) {
    await dismissAnyDialog(page);
    await page.locator(`[data-action="group-settings"][data-group-id="${groupId}"]`).first().click();
    const panel = page.locator('dialog.grp-dialog .grp-dialog-panel');
    await panel.waitFor({ timeout: 15000 });
    return panel;
}

async function assertLayout(page, panel, tag) {
    const overflow = await page.evaluate(() => ({
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        panelOverflow: (() => {
            const el = document.querySelector('dialog.grp-dialog .grp-dialog-panel');
            return el ? el.scrollWidth - el.clientWidth : -1;
        })(),
        // Any element wider than its parent would push a section sideways.
        wide: [...document.querySelectorAll('dialog.grp-dialog .grp-dialog-panel *')]
            .filter((el) => el.getBoundingClientRect().width > el.parentElement.getBoundingClientRect().width + 1)
            .map((el) => el.className || el.tagName).slice(0, 5),
    }));
    assert.ok(overflow.docOverflow <= 1, `${tag}: page horizontal overflow ${overflow.docOverflow}px`);
    assert.ok(overflow.panelOverflow <= 1, `${tag}: panel horizontal overflow ${overflow.panelOverflow}px`);
    assert.deepEqual(overflow.wide, [], `${tag}: elements wider than their parent: ${overflow.wide.join(', ')}`);

    // Every owner section/control present.
    for (const sel of [
        '#grp-desc-input', '#grp-desc-save',
        '.grp-member-list .grp-member-row',
        '#add-member-btn', '#grp-link-policy', '#grp-link-label',
        '#grp-link-max-uses', '#grp-link-expiry', '#grp-link-create',
        '#grp-delete-start', '#leave-group-btn', '#group-settings-close',
    ]) {
        assert.ok(await page.locator(sel).count() > 0, `${tag}: control ${sel} missing`);
    }
    // Section cards: every major block carries the card class.
    const sections = await page.locator('.grp-section').count();
    assert.ok(sections >= 5, `${tag}: expected >=5 section cards, got ${sections}`);
    const headings = await page.locator('.grp-section-title').count();
    assert.ok(headings >= 4, `${tag}: expected >=4 section headings, got ${headings}`);
    // Inputs are themed, not raw native widgets.
    const themed = await page.evaluate(() => {
        const input = document.querySelector('#grp-link-max-uses');
        const cs = getComputedStyle(input);
        return cs.borderTopWidth !== '0px' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)';
    });
    assert.ok(themed, `${tag}: max-uses input not themed`);
    await shot(page, `group-settings-${tag}.png`);
}

async function main() {
    let browser = null, server = null, io = null, origin = '';
    try {
        browser = await launch();
        ({ origin, server, io } = await startRealApp());
        resetRegisterRateLimit();
        await registerUser(origin, 'alice');
        await registerUser(origin, 'bob');

        const alicePage = (await signIn(origin, 'alice', { viewport: { width: 1280, height: 900 } })).page;
        const group = await createGroupViaApi(origin, await tokenFromPage(alicePage), 'Layout check');
        await openGroupsTab(alicePage);
        await openGroupByName(alicePage, group.name);
        await refreshGroupList(alicePage);

        await step('desktop-1280', async () => {
            const panel = await openSettings(alicePage, group.id);
            await assertLayout(alicePage, panel, 'desktop-1280');
            await dismissAnyDialog(alicePage);
        });

        await step('phone-375', async () => {
            const { page: phonePage } = await signIn(origin, 'alice', {
                viewport: { width: 375, height: 812 },
                isMobile: true,
                hasTouch: true,
            });
            await openGroupsTab(phonePage);
            await openGroupByName(phonePage, group.name);
            await refreshGroupList(phonePage);
            const panel = await openSettings(phonePage, group.id);
            await assertLayout(phonePage, panel, 'phone-375');
            await dismissAnyDialog(phonePage);
        });
    } finally {
        if (io) io.close();
        if (server) server.close();
        if (browser) await browser.close();
    }

    if (failures.length) {
        console.error(`\n${failures.length} failure(s):`);
        for (const f of failures) console.error(`  - ${f}`);
        process.exitCode = 1;
    } else {
        console.log('OK: group-settings-layout');
    }
}

await main();
