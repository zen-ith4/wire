// tests/ui/settings-notifications-sounds.playwright.mjs
//
// Settings → Notifications / Message sounds / Keyboard shortcuts (file 11).
//
//   notifications — DM-notifications toggle default/state, storage key,
//                   keyboard (focus + Space) toggle, permission-denied toast
//                   (headless Chromium reports Notification.permission
//                   'denied'), persistence across reload
//   sounds        — master toggle (controls disabled while off), volume
//                   slider, preset selection, invalid custom upload (inline
//                   error, nothing stored), hostile filename (inert), valid
//                   WAV upload → IndexedDB-backed custom sound, remove,
//                   reset-to-defaults (cancel + confirm)
//   shortcuts     — rows/chips, recording state, reserved-combo toast,
//                   Escape cancels, conflict cancel + reassign, reload
//                   persistence, global Alt+key dispatch, reset-all,
//                   per-row reset button visibility
//   responsive    — 320/390/768/1280: no horizontal scroll per category,
//                   real touch tap on the notifications toggle (390px)
//   csp           — zero CSP violations, no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/settings-notifications-sounds.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openSettingsTab, openSettingsCategory, reloadAndUnlock,
    noHScroll, shot, step,
    failures, log, assertNoCsp, cspProblems, SHOTS,
} from './_helpers.mjs';

const USER = 'notifs';

let browser = null;
let server = null;
let io = null;
let origin = '';
let page = null;

const toastHas = (p, text) =>
    p.waitForFunction(
        (t) => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes(t)),
        text, { timeout: 8000 });

const ls = (p, key) => p.evaluate((k) => localStorage.getItem(k), key);

const prefs = (p) => p.evaluate(
    () => JSON.parse(localStorage.getItem('wire-message-sounds:prefs') || 'null'));

// A valid, tiny 16-bit PCM mono WAV (0.4 s, 8 kHz) — decodes cleanly and
// stays far under the 1 MB / 3 s custom-sound limits.
function makeWav(seconds = 0.4, freq = 440, rate = 8000) {
    const n = Math.floor(rate * seconds);
    const data = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
        const s = Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 6000);
        data.writeInt16LE(Math.max(-32768, Math.min(32767, s)), i * 2);
    }
    const h = Buffer.alloc(44);
    h.write('RIFF', 0);
    h.writeUInt32LE(36 + data.length, 4);
    h.write('WAVE', 8);
    h.write('fmt ', 12);
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20);          // PCM
    h.writeUInt16LE(1, 22);          // mono
    h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * 2, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write('data', 36);
    h.writeUInt32LE(data.length, 40);
    return Buffer.concat([h, data]);
}

/** Click a button that opens the native file picker, then feed it a file.
 * The chooser promise must be armed BEFORE the click — awaiting it first
 * deadlocks (the event can't fire until the click happens). */
async function uploadViaChooser(p, buttonSel, file) {
    const chooser = p.waitForEvent('filechooser', { timeout: 10000 });
    await p.click(buttonSel);
    await (await chooser).setFiles(file);
}

const chipTexts = (p, id) =>
    p.$$eval(`.shortcut-edit-btn[data-id="${id}"] .shortcut-key`,
        (els) => els.map((e) => e.textContent.trim()));

async function openCategory(p, id, rootSel) {
    await openSettingsCategory(p, id);
    await p.waitForSelector(rootSel, { timeout: 10000 });
}

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, USER);
    resetRegisterRateLimit();
    page = (await signIn(origin, USER)).page;

    // ---------------------------------------------------------------- 1
    await step('notifications', async () => {
        await openCategory(page, 'notifications', '#dm-notifications-toggle');

        const t = page.locator('#dm-notifications-toggle');
        assert.equal(await t.getAttribute('aria-checked'), 'true',
            'DM notifications default to on (fresh profile)');
        assert.equal(await t.getAttribute('role'), 'switch');
        assert.equal(await ls(page, 'wire-dm-notifications'), null,
            'nothing persisted until the toggle is touched');

        // Off.
        await t.click();
        await page.waitForFunction(
            () => document.getElementById('dm-notifications-toggle')?.getAttribute('aria-checked') === 'false',
            null, { timeout: 5000 });
        assert.equal(await ls(page, 'wire-dm-notifications'), 'off');

        // Keyboard: focus + Space toggles back on (button, not checkbox).
        await t.focus();
        await page.keyboard.press(' ');
        await page.waitForFunction(
            () => document.getElementById('dm-notifications-toggle')?.getAttribute('aria-checked') === 'true',
            null, { timeout: 5000 });
        assert.equal(await ls(page, 'wire-dm-notifications'), 'on');

        // Enabling requests the web-notification permission. Headless
        // Chromium reports 'denied', so the blocked toast is deterministic;
        // the preference still flips on (the app never bypasses the block).
        await toastHas(page, 'Notifications are blocked for Wire in your browser settings');
        await shot(page, 'notifications');

        // Persist across reload.
        await reloadAndUnlock(page);
        await openCategory(page, 'notifications', '#dm-notifications-toggle');
        assert.equal(await page.locator('#dm-notifications-toggle').getAttribute('aria-checked'), 'true',
            'preference survives reload');
    });

    // ---------------------------------------------------------------- 2
    await step('sounds', async () => {
        await openCategory(page, 'message-sounds', '#message-sounds-root');

        const toggle = page.locator('#message-sounds-toggle');
        assert.equal(await toggle.getAttribute('aria-checked'), 'true', 'sounds default on');
        assert.equal(await page.locator('#message-sound-volume').inputValue(), '100');
        assert.equal(await page.locator('#message-sound-volume-value').textContent(), '100%');
        assert.equal(await page.locator('.sound-card').count(), 2, 'sent + received cards');
        assert.equal(await page.locator('.sound-card[data-kind="sent"] .sound-option').count(), 7,
            'six presets + a custom option per card');

        // Volume slider (range input: set value + dispatch input, as a drag does).
        await page.locator('#message-sound-volume').evaluate((el) => {
            el.value = '40';
            el.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.waitForFunction(() =>
            document.getElementById('message-sound-volume-value')?.textContent === '40%');
        assert.equal((await prefs(page)).volume, 40);

        // Preset selection.
        await page.click('.sound-card[data-kind="sent"] .sound-option-select[data-choice="soft"]');
        await page.waitForFunction(() => {
            const p = JSON.parse(localStorage.getItem('wire-message-sounds:prefs') || 'null');
            return p && p.sent && p.sent.preset === 'soft';
        });
        assert.equal(await page.locator('.sound-card[data-kind="sent"] .sound-option.selected').count(), 1);
        assert.equal(await page.locator('.sound-card[data-kind="sent"] .sound-option-select[data-choice="soft"]')
            .getAttribute('aria-pressed'), 'true');

        // Master toggle off disables every control; on re-enables them.
        await toggle.click();
        await page.waitForFunction(() =>
            document.getElementById('message-sounds-toggle')?.getAttribute('aria-checked') === 'false');
        assert.equal(await page.locator('#message-sound-volume').isDisabled(), true, 'volume disabled when off');
        assert.equal(await page.locator('.sound-card[data-kind="sent"] .sound-option-select[data-choice="soft"]')
            .isDisabled(), true, 'preset options disabled when off');
        assert.equal(await ls(page, 'wire-message-sounds'), 'off');
        await toggle.click();
        await page.waitForFunction(() =>
            document.getElementById('message-sounds-toggle')?.getAttribute('aria-checked') === 'true');

        // Invalid custom file → inline error, nothing stored.
        await uploadViaChooser(page, '[data-action="upload"][data-kind="sent"]',
            { name: 'broken.wav', mimeType: 'audio/wav', buffer: Buffer.from('this is not audio at all') });
        await page.waitForSelector('.sound-card[data-kind="sent"] .sound-error[role="alert"]', { timeout: 10000 });
        assert.match(await page.locator('.sound-card[data-kind="sent"] .sound-error').textContent(),
            /couldn't be read as audio/i);
        assert.equal(await page.locator('.sound-card[data-kind="sent"] [data-action="remove"]').count(), 0,
            'failed upload stores nothing');

        // Hostile filename: the name is user input — it must render inert
        // (escaped, never parsed as markup) and no script must run.
        await uploadViaChooser(page, '[data-action="upload"][data-kind="sent"]',
            { name: 'pwn<script>.wav', mimeType: 'audio/wav', buffer: makeWav() });
        await page.waitForSelector('.sound-card[data-kind="sent"] [data-action="remove"]', { timeout: 10000 });
        const p1 = await prefs(page);
        assert.equal(p1.sent.custom.name, 'pwn<script>.wav');
        assert.equal(p1.sent.useCustom, true);
        assert.ok(p1.sent.custom.duration > 0 && p1.sent.custom.size > 0);
        assert.equal(await page.evaluate(() => window.__pwned), undefined, 'hostile name never executes');
        const cardHtml = await page.locator('.sound-card[data-kind="sent"]').evaluate((el) => el.innerHTML);
        assert.ok(!cardHtml.includes('<script'), 'hostile name is escaped, not injected');
        assert.equal(await page.locator('.sound-card[data-kind="sent"] .sound-current-name').textContent(),
            'Custom · pwn<script>.wav', 'name renders as escaped text');

        // Remove.
        await page.click('.sound-card[data-kind="sent"] [data-action="remove"]');
        await page.waitForFunction(() => {
            const p = JSON.parse(localStorage.getItem('wire-message-sounds:prefs') || 'null');
            return p && !p.sent.custom;
        });
        assert.equal(await page.locator('.sound-card[data-kind="sent"] [data-action="remove"]').count(), 0);

        // Reset to defaults — cancel first, then confirm.
        await page.click('.sound-reset-row [data-action="reset"]');
        await page.waitForSelector('#confirm-modal.active');
        assert.match(await page.textContent('#confirm-modal-title'), /Reset message sounds/i);
        await page.click('#confirm-modal-cancel');
        await page.waitForFunction(() => !document.getElementById('confirm-modal').classList.contains('active'));
        assert.equal((await prefs(page)).sent.preset, 'soft', 'cancel leaves the preset');

        await page.click('.sound-reset-row [data-action="reset"]');
        await page.waitForSelector('#confirm-modal.active');
        await page.click('#confirm-modal-ok');
        await page.waitForFunction(() => !document.getElementById('confirm-modal').classList.contains('active'));
        const p2 = await prefs(page);
        assert.equal(p2.volume, 100, 'reset restores volume');
        assert.equal(p2.sent.preset, 'default', 'reset restores the default preset');
        assert.equal(p2.sent.custom, null);
        assert.equal(await page.locator('#message-sound-volume').inputValue(), '100');
        await shot(page, 'sounds');
    });

    // ---------------------------------------------------------------- 3
    await step('shortcuts', async () => {
        await openCategory(page, 'keyboard-shortcuts', '#keyboard-shortcuts-root');

        assert.equal(await page.locator('.shortcut-row').count(), 9, 'nine shortcuts (3 nav + 6 in-chat)');
        assert.deepEqual(await chipTexts(page, 'nav-files'), ['Alt', '1']);
        assert.deepEqual(await chipTexts(page, 'nav-messages'), ['Alt', '2']);
        assert.deepEqual(await chipTexts(page, 'nav-settings'), ['Alt', '3']);
        assert.ok(await page.locator('#shortcuts-reset-all').isDisabled(),
            'reset-all disabled with no custom shortcuts');

        // Recording starts, a reserved combo is rejected, Escape cancels.
        await page.click('.shortcut-edit-btn[data-id="nav-messages"]');
        await page.waitForSelector('.shortcut-edit-btn.recording');
        await page.keyboard.press('Control+c');
        await toastHas(page, 'reserved by the browser');
        assert.ok(await page.locator('.shortcut-edit-btn.recording').count(),
            'reserved combo keeps recording');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('.shortcut-edit-btn.recording'));
        assert.deepEqual(await chipTexts(page, 'nav-messages'), ['Alt', '2'], 'Escape cancels');

        // Conflict: Alt+3 belongs to nav-settings. Cancel keeps both bindings.
        await page.click('.shortcut-edit-btn[data-id="nav-messages"]');
        await page.waitForSelector('.shortcut-edit-btn.recording');
        await page.keyboard.press('Alt+3');
        await page.waitForSelector('#confirm-modal.active');
        assert.match(await page.textContent('#confirm-modal-title'), /already in use/i);
        await page.click('#confirm-modal-cancel');
        await page.waitForFunction(() => !document.getElementById('confirm-modal').classList.contains('active'));
        assert.deepEqual(await chipTexts(page, 'nav-messages'), ['Alt', '2'], 'cancel keeps the old binding');
        assert.deepEqual(await chipTexts(page, 'nav-settings'), ['Alt', '3']);

        // Reassign Alt+3 to nav-messages; the displaced binding is cleared.
        await page.click('.shortcut-edit-btn[data-id="nav-messages"]');
        await page.waitForSelector('.shortcut-edit-btn.recording');
        await page.keyboard.press('Alt+3');
        await page.waitForSelector('#confirm-modal.active');
        await page.click('#confirm-modal-ok');
        await page.waitForFunction(() => !document.getElementById('confirm-modal').classList.contains('active'));
        assert.deepEqual(await chipTexts(page, 'nav-messages'), ['Alt', '3']);
        assert.equal(await page.locator('.shortcut-edit-btn[data-id="nav-settings"] .shortcut-key-empty').count(), 1,
            'displaced shortcut shows "Not set"');
        assert.equal(await page.locator('.shortcut-reset-btn[data-id="nav-messages"]').count(), 1,
            'rebound shortcut gets a per-row reset button');
        assert.equal(await page.locator('.shortcut-reset-btn[data-id="nav-settings"]').count(), 1,
            'the displaced shortcut also gets a reset button (stored as null)');
        assert.ok(await page.locator('#shortcuts-reset-all').isEnabled(), 'reset-all enabled once anything is custom');

        const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('wire-keyboard-shortcuts') || 'null'));
        assert.ok(stored && stored['nav-messages'] && stored['nav-messages'].code === 'Digit3');
        assert.equal(stored['nav-settings'], null, 'displaced shortcut stored as null');

        // Persist across reload.
        await reloadAndUnlock(page);
        await openCategory(page, 'keyboard-shortcuts', '#keyboard-shortcuts-root');
        assert.deepEqual(await chipTexts(page, 'nav-messages'), ['Alt', '3'], 'rebinding survives reload');
        assert.equal(await page.locator('.shortcut-edit-btn[data-id="nav-settings"] .shortcut-key-empty').count(), 1);

        // Global dispatch: Alt+1 still goes to Files (default); Alt+3 now goes
        // to Messages — the rebinding works app-wide, not just in this view.
        await page.evaluate(() => document.activeElement?.blur?.());
        await page.keyboard.press('Alt+1');
        await page.waitForSelector('#files-root', { timeout: 10000 });
        await page.evaluate(() => document.activeElement?.blur?.());
        await page.keyboard.press('Alt+3');
        await page.waitForSelector('#dm-conv-list', { timeout: 10000 });

        // Back to Settings, reset everything.
        await openSettingsTab(page);
        await openCategory(page, 'keyboard-shortcuts', '#keyboard-shortcuts-root');
        await page.click('#shortcuts-reset-all');
        await page.waitForSelector('#confirm-modal.active');
        assert.match(await page.textContent('#confirm-modal-title'), /Reset all shortcuts/i);
        await page.click('#confirm-modal-ok');
        await page.waitForFunction(() => !document.getElementById('confirm-modal').classList.contains('active'));
        assert.deepEqual(await chipTexts(page, 'nav-messages'), ['Alt', '2']);
        assert.deepEqual(await chipTexts(page, 'nav-settings'), ['Alt', '3']);
        assert.equal(await page.locator('.shortcut-reset-btn').count(), 0, 'no per-row reset buttons after reset-all');
        assert.ok(await page.locator('#shortcuts-reset-all').isDisabled(), 'reset-all disabled again');
        assert.equal(await ls(page, 'wire-keyboard-shortcuts'), '{}');
        await shot(page, 'shortcuts');
    });

    // ---------------------------------------------------------------- 4
    await step('responsive', async () => {
        for (const width of [320, 390, 768, 1280]) {
            await page.setViewportSize({ width, height: 844 });
            for (const [id, sel] of [
                ['notifications', '#dm-notifications-toggle'],
                ['message-sounds', '#message-sounds-root'],
                ['keyboard-shortcuts', '#keyboard-shortcuts-root'],
            ]) {
                await openCategory(page, id, sel);
                const m = await noHScroll(page);
                assert.ok(m.sw <= m.w + 1,
                    `no horizontal scroll at ${width}px on ${id} (scrollWidth ${m.sw} > ${m.w})`);
            }
        }
        await page.setViewportSize({ width: 1280, height: 900 });

        // A real touch context on a phone viewport: tap the toggle.
        const phone = await signIn(origin, USER, {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        });
        try {
            const pp = phone.page;
            await openSettingsTab(pp);
            await openSettingsCategory(pp, 'notifications', '#dm-notifications-toggle');
            await pp.locator('#dm-notifications-toggle').scrollIntoViewIfNeeded();
            const before = await pp.locator('#dm-notifications-toggle').getAttribute('aria-checked');
            await pp.tap('#dm-notifications-toggle');
            await pp.waitForFunction(
                (was) => document.getElementById('dm-notifications-toggle')?.getAttribute('aria-checked') !== was,
                before, { timeout: 5000 });
            await shot(pp, 'notifications-phone');
            assert.equal(await pp.evaluate(
                (k) => localStorage.getItem(k), 'wire-dm-notifications'),
                before === 'true' ? 'off' : 'on', 'tap flipped the toggle');
            const csp = await pp.evaluate(() => window.__csp || []);
            assert.equal(csp.length, 0, `phone page CSP violations: ${csp.slice(0, 3).join(' | ')}`);
        } finally {
            await phone.ctx.close();
        }
    });

    // ---------------------------------------------------------------- 5
    await step('csp', async () => {
        await assertNoCsp(page, 'settings notifications/sounds/shortcuts');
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