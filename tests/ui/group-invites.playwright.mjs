// tests/ui/group-invites.playwright.mjs
//
// Roadmap R6.9 acceptance (docs/GROUP_INVITES_DESIGN.md §7): invite links
// and join requests over the REAL app — real users, real server, real CSP,
// real encryption:
//
//   approve  — owner creates an approve-mode link from settings; a logged-out
//              second user opens the ?invite= URL, logs in, the token is
//              consumed exactly once (request recorded, pending member stays
//              out of the group), the owner gets the join-request toast,
//              approves from settings, and the requester lands in the group
//              with messages decryptable end-to-end
//   direct   — a direct-mode link joins its user immediately; the group shows
//              up in the list and messages flow both ways
//   desc     — description saved from settings shows as the list subtitle on
//              both clients, updates live on a second edit, and a plain
//              member sees a read-only view with no editor
//   invalid  — a well-formed but unknown token toasts once after login and
//              leaves the app intact
//   phone    — 390px viewport: settings usable, no sideways scroll
//
// Toasts live for 3s and the app may already carry one from the previous
// action, so every toast assertion polls for the EXPECTED text instead of
// grabbing whatever .toast is on screen. Every settings dialog is dismissed
// before the step starts and after it ends, so a failed step cannot leave a
// modal blocking the next one.
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/group-invites.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    newPage, waitForAppShell, openGroupsTab, openGroupByName, createGroupViaApi,
    refreshGroupList, tokenFromPage, shot, step, failures, sleep,
    assertNoCsp, cspProblems, waitBubble, assertNoEmptyStyleAttrsInGroupUI,
    PASSWORD,
} from './_helpers.mjs';

/** Parse the token out of the one-time link box's URL. */
function inviteTokenFromUrl(url) {
    const token = new URL(url).searchParams.get('invite');
    assert.ok(token && token.length === 43, `one-time link carries a 43-char token, got "${url}"`);
    return token;
}

/** Poll until SOME toast contains `pattern`, so a lingering toast from an
 *  earlier action can never satisfy the assertion. */
async function waitForToast(page, pattern, what) {
    await page.waitForFunction(
        (src) => [...document.querySelectorAll('.toast')]
            .some((t) => new RegExp(src, 'i').test(t.textContent)),
        String(pattern),
        { timeout: 20000 }
    );
    return what;
}

/** Dismiss any open modal before a step touches the page, so a failed earlier
 *  step cannot leave a dialog intercepting clicks. */
async function dismissAnyDialog(page) {
    if (await page.locator('dialog[open]').count()) {
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 10000 }).catch(() => {});
    }
}

/** Wait for the group list row of `gid` to carry subtitle `text`; on
 *  timeout, throw with the row's HTML so failures are diagnosable. */
async function waitForListSubtitle(page, gid, text, what) {
    try {
        await page.waitForFunction(
            (args) => [...document.querySelectorAll(`#group-list .group-row[data-group-id="${args.gid}"] .dm-conv-desc`)]
                .some((e) => e.textContent === args.text),
            { gid, text },
            { timeout: 15000 }
        );
    } catch (e) {
        const dump = await page.evaluate((g) => {
            const list = document.querySelector('#group-list');
            const rows = list ? [...list.querySelectorAll('.group-row')].map((r) => r.getAttribute('data-group-id')) : null;
            const view = document.querySelector('.dm-layout, .groups-layout, #content-area > *')?.className ?? '';
            return { hasList: !!list, rows, view: String(view).slice(0, 80), bodyCls: document.body.className.slice(0, 80) };
        }, gid);
        throw new Error(`${what}: subtitle "${text}" never appeared (list=${dump.hasList}, rows=${JSON.stringify(dump.rows)}, view="${dump.view}")`);
    }
}

/** Log `user` in through the real auth form while the ?invite= URL is open. */
async function signInViaInvitePage(page, user) {
    await page.waitForSelector('#auth-username', { timeout: 20000 });
    await page.fill('#auth-username', user);
    await page.fill('#auth-password', PASSWORD);
    await Promise.all([
        page.click('#auth-form button'),
        waitForAppShell(page),
    ]);
    await sleep(800);
}

/** Open the settings dialog for `groupId` from the thread top bar. */
async function openSettings(page, groupId) {
    await dismissAnyDialog(page);
    await page.locator(`[data-action="group-settings"][data-group-id="${groupId}"]`).first().click();
    const panel = page.locator('dialog.grp-dialog .grp-dialog-panel');
    await panel.waitFor({ timeout: 15000 });
    return panel;
}

async function main() {
    let browser = null, server = null, io = null, origin = '';

    try {
        browser = await launch();
        ({ origin, server, io } = await startRealApp());
        resetRegisterRateLimit();
        await registerUser(origin, 'alice'); // owner of both groups
        await registerUser(origin, 'bob');   // approve-mode joiner
        await registerUser(origin, 'carol'); // direct-mode joiner
        await registerUser(origin, 'dave');  // invalid-token visitor
        resetRegisterRateLimit();

        // Everyone signs in once so identity keys exist before any group
        // membership happens. (bob joins through his invite URL in the
        // approve step — signing him in there creates his keys too, so no
        // separate setup sign-in is needed for him.)
        const alice = (await signIn(origin, 'alice')).page;
        const aliceToken = await tokenFromPage(alice);
        let bobPage = null; // assigned in the approve step

        const groupA = await createGroupViaApi(origin, aliceToken, 'team-a');
        const groupB = await createGroupViaApi(origin, aliceToken, 'direct-b');
        await refreshGroupList(alice);

        // ---------------------------------------------------------------- 1
        await step('approve', async () => {
            await dismissAnyDialog(alice);
            await openGroupByName(alice, 'team-a');

            // Owner: settings carries the elevated sections.
            const panel = await openSettings(alice, groupA.id);
            await panel.locator('#grp-invites-body').waitFor({ timeout: 15000 });
            await panel.locator('#grp-requests-body').waitFor({ timeout: 15000 });
            await assertNoEmptyStyleAttrsInGroupUI(alice);

            // Create an approve-mode link (the form default) with a label.
            await alice.fill('#grp-link-label', 'team link');
            await alice.click('#grp-link-create');
            const linkInput = panel.locator('.grp-mgmt-link-input');
            await linkInput.waitFor({ timeout: 15000 });
            const inviteUrl = await linkInput.inputValue();
            const token = inviteTokenFromUrl(inviteUrl);
            await waitForToast(alice, 'Invite link created', 'created toast');
            await shot(alice, 'invite-created');

            // The dialog closes before bob presents the link, so the
            // join-request toast is the notification path under test.
            await dismissAnyDialog(alice);

            // Bob arrives logged-out with the token in the URL.
            const { page: bobInvite } = await newPage(origin, { label: 'bob-invite' });
            bobPage = bobInvite;
            await bobInvite.goto(`${origin}/?invite=${token}`, { waitUntil: 'domcontentloaded' });
            // captureInviteEntry() ran during that load: the parameter is
            // gone from the address bar before any login happens.
            assert.equal(
                new URL(bobInvite.url()).searchParams.get('invite'),
                null,
                'the token is stripped from the address bar at boot'
            );

            await signInViaInvitePage(bobInvite, 'bob');

            // The stash is consumed exactly once: a "request sent" toast
            // and the groups LIST — not the group, approval is pending.
            await waitForToast(bobInvite, 'Request sent', 'sent toast');
            await sleep(600);
            assert.equal(
                await bobInvite.locator('#group-list .group-row', { hasText: 'team-a' }).count(),
                0,
                'a pending requester cannot see the group yet'
            );
            await shot(bobInvite, 'bob-requested');

            // Alice gets the join-request toast (metadata only: the
            // requester's username, no account details).
            await waitForToast(alice, 'bob requested', 'join-request toast');

            // Approve from settings.
            const panel2 = await openSettings(alice, groupA.id);
            const approveBtn = panel2.locator('[data-approve-request]');
            await approveBtn.waitFor({ timeout: 15000 });
            await approveBtn.click();
            await waitForToast(alice, 'was approved', 'approved toast');
            await dismissAnyDialog(alice);

            // Bob's client hears the membership change without a reload:
            // the group row appears and opens.
            const row = bobInvite.locator('#group-list .group-row', { hasText: 'team-a' });
            await row.waitFor({ timeout: 30000 });
            await row.click();
            await bobInvite.waitForSelector('#group-input', { timeout: 20000 });

            // End-to-end: a message alice sends is decryptable by bob.
            await alice.fill('#group-input', 'welcome to team-a');
            await alice.click('[data-action="group-send"]');
            await waitBubble(bobInvite, 'welcome to team-a');
            await shot(bobInvite, 'bob-joined');
        });

        // ---------------------------------------------------------------- 2
        await step('direct', async () => {
            await dismissAnyDialog(alice);
            await openGroupByName(alice, 'direct-b');
            const panel = await openSettings(alice, groupB.id);
            await panel.locator('#grp-invites-body').waitFor({ timeout: 15000 });

            await panel.locator('#grp-link-policy').selectOption('direct');
            await alice.click('#grp-link-create');
            const linkInput = panel.locator('.grp-mgmt-link-input');
            await linkInput.waitFor({ timeout: 15000 });
            const token = inviteTokenFromUrl(await linkInput.inputValue());
            await dismissAnyDialog(alice);

            // Carol arrives logged-out and joins IMMEDIATELY: she lands in
            // the group thread itself, with the joined toast.
            const { page: carolPage } = await newPage(origin, { label: 'carol-invite' });
            await carolPage.goto(`${origin}/?invite=${token}`, { waitUntil: 'domcontentloaded' });
            await signInViaInvitePage(carolPage, 'carol');

            await waitForToast(carolPage, 'You joined direct-b', 'joined toast');
            await carolPage.waitForSelector('#group-input', { timeout: 20000 });

            // The group is in carol's list and messages flow both ways.
            assert.equal(await carolPage.locator('#group-list .group-row', { hasText: 'direct-b' }).count(), 1);
            await carolPage.fill('#group-input', 'hi from carol');
            await carolPage.click('[data-action="group-send"]');
            await waitBubble(alice, 'hi from carol');
            await shot(carolPage, 'carol-joined');
        });

        // ---------------------------------------------------------------- 3
        await step('desc', async () => {
            await dismissAnyDialog(alice);
            await openGroupByName(alice, 'team-a');
            const panel = await openSettings(alice, groupA.id);

            // Save a description through the dedicated endpoint.
            await panel.locator('#grp-desc-input').waitFor({ timeout: 15000 });
            await panel.locator('#grp-desc-input').fill('weekly plans for team-a');
            await panel.locator('#grp-desc-save').click();
            await waitForToast(alice, 'Description updated', 'saved toast');
            await dismissAnyDialog(alice);

            // The group list carries the subtitle on the owner's client.
            await waitForListSubtitle(alice, groupA.id, 'weekly plans for team-a', 'first save');

            // A second edit propagates live to an open client without reload.
            const panel2 = await openSettings(alice, groupA.id);
            await panel2.locator('#grp-desc-input').fill('second value');
            await panel2.locator('#grp-desc-save').click();
            // No toast wait here: the first save's toast may still be on
            // screen (3s lifetime), and the subtitle assertion below is the
            // real proof the second save landed.
            await dismissAnyDialog(alice);

            // The group:updated event repaints the list without a reload.
            await waitForListSubtitle(alice, groupA.id, 'second value', 'second save');

            // Bob is a plain member: read-only view, no editor, and he sees
            // it in his own list too.
            assert.ok(bobPage, 'the approve step ran');
            await waitForListSubtitle(bobPage, groupA.id, 'second value', 'bob list');
            const bobSubtitle = bobPage.locator(`#group-list .group-row[data-group-id="${groupA.id}"] .dm-conv-desc`);
            assert.ok(await bobSubtitle.count() >= 1, 'bob sees the subtitle');

            const bobPanel = await openSettings(bobPage, groupA.id);
            assert.equal(await bobPanel.locator('#grp-desc-input').count(), 0, 'plain member gets no editor');
            const view = bobPanel.locator('.grp-desc-view');
            await view.waitFor({ timeout: 15000 });
            assert.equal(await view.textContent(), 'second value');
            await shot(bobPage, 'plain-member-description');
            await dismissAnyDialog(bobPage);
        });

        // ---------------------------------------------------------------- 4
        await step('invalid', async () => {
            // A well-formed token the server has never seen: one generic
            // toast, no crash, the visitor stays out of everything.
            const deadToken = 'A'.repeat(43);
            const { page: davePage } = await newPage(origin, { label: 'dave-invite' });
            await davePage.goto(`${origin}/?invite=${deadToken}`, { waitUntil: 'domcontentloaded' });
            await signInViaInvitePage(davePage, 'dave');

            await waitForToast(davePage, 'invalid or no longer usable', 'invalid toast');

            // The app is intact: shell visible, no group joined.
            await waitForAppShell(davePage);
            assert.equal(await davePage.locator('#group-list .group-row').count(), 0, 'dave joined nothing');
            await shot(davePage, 'invalid-token');
        });

        // ---------------------------------------------------------------- 5
        await step('phone', async () => {
            // A dedicated 390px context: its own storage, like a real phone.
            const { page: phonePage } = await signIn(origin, 'alice', {
                viewport: { width: 390, height: 844 },
                isMobile: true,
                hasTouch: true,
            });
            await openGroupsTab(phonePage);
            await phonePage.locator('#group-list .group-row', { hasText: 'team-a' }).first().click();
            await phonePage.waitForSelector('#group-input', { timeout: 20000 });

            const panel = await openSettings(phonePage, groupA.id);
            await panel.locator('#grp-invites-body').waitFor({ timeout: 15000 });
            await panel.locator('#grp-requests-body').waitFor({ timeout: 15000 });

            const scroll = await phonePage.evaluate(() => ({
                w: window.innerWidth,
                sw: document.documentElement.scrollWidth,
            }));
            assert.ok(scroll.sw <= scroll.w, `no sideways scroll at 390px (scrollWidth ${scroll.sw} > ${scroll.w})`);
            await shot(phonePage, 'phone-settings');
            await assertNoCsp(phonePage, 'phone');
        });

        // ---------------------------------------------------------------- CSP sweep
        await assertNoCsp(alice, 'alice');
        await assertNoCsp(bobPage, 'bob');
        assert.equal(
            cspProblems.length,
            0,
            `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`
        );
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
        console.log('\ngroup-invites: all steps passed');
    }
}

await main();