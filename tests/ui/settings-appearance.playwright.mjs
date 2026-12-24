// tests/ui/settings-appearance.playwright.mjs
//
// Settings → Appearance (file 10).
//
//   render     — every control renders, keyboard Enter on a theme button,
//                no horizontal scroll at 320 / 390 px
//   theme      — light/dark toggle: data-theme on <html>, localStorage,
//                survives a reload
//   density-font — density + font-size toggles: dataset, CSS variable,
//                localStorage, restore
//   accent     — preset swatch (API + --accent), hostile hex rejected and
//                inert, valid hex saved server-side + survives reload,
//                restore default
//   ambient-default — KEPT FAILING: fresh profile selects ambient level 0
//                instead of DEFAULT_AMBIENT_LEVEL (3) — FINDINGS.md
//   ambient    — ambient level buttons select + persist
//   background — preset swatches, show-more expansion, custom background
//                upload → apply → remove
//   bubbles-font — bubble style, bubble-accent toggle, gradient toggle,
//                font family
//   animations — toggle, data-animations attr, scale row visibility,
//                speed scale
//   reset-all  — cancel leaves everything; confirm resets theme/density/
//                font-size/bubble style/background, keeps the custom accent
//   phone      — 390px touch layout: tap the theme toggle, no sideways scroll
//   csp        — zero CSP violations, no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/settings-appearance.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openSettingsTab, openSettingsCategory, reloadAndUnlock,
    noHScroll, shot, step,
    failures, log, assertNoCsp, cspProblems, SHOTS,
    tokenFromPage,
} from './_helpers.mjs';

// 1×1 PNG — accepted by the custom-background validator (tiny, valid PNG).
const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);

// The default accent for a user without a stored one is ACCENT_PRESETS[0].
const DEFAULT_ACCENT = '#5C5C6E'; // 'Neutral'

// --accent is stored as an "r, g, b" string, not hex.
const rgbOf = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
};

let browser = null;
let server = null;
let io = null;
let origin = '';
let page = null;

const toastHas = (p, text) =>
    p.waitForFunction(
        (t) => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes(t)),
        text, { timeout: 8000 });

const ls = (p, key) =>
    p.evaluate((k) => localStorage.getItem(k), key);

const rootAttr = (p, name) =>
    p.evaluate((n) => document.documentElement.getAttribute(n), name);

const rootDataset = (p, key) =>
    p.evaluate((k) => document.documentElement.dataset[k], key);

const rootVar = (p, name) =>
    p.evaluate(
        (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(),
        name);

const isClassed = (p, sel, cls, expected = true) =>
    p.evaluate(
        ({ s, c, e }) => document.querySelector(s)?.classList.contains(c) === e,
        { s: sel, c: cls, e: expected });

async function getMe(p) {
    const tok = await tokenFromPage(p);
    return p.evaluate(async (tok) => {
        const r = await fetch('/api/me', {
            headers: { Authorization: `Bearer ${tok}` },
        });
        return r.json();
    }, tok);
}

async function openAppearance(p) {
    await openSettingsCategory(p, 'appearance');
    await p.waitForSelector('#theme-toggle', { timeout: 10000 });
}

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'appearance');
    resetRegisterRateLimit();

    page = (await signIn(origin, 'appearance')).page;

    // ---------------------------------------------------------------- 1
    await step('render', async () => {
        await openAppearance(page);

        // Every documented control of the Appearance category renders.
        for (const sel of [
            '#theme-toggle', '#density-toggle', '#font-size-toggle',
            '#accent-swatches', '#custom-accent-color', '#custom-accent-hex',
            '#save-custom-accent', '#ambient-levels', '#bg-swatches-featured',
            '#bg-more-toggle', '#custom-bg-block', '#custom-bg-file',
            '#message-bubble-style', '#own-bubble-gradient-block',
            '#own-gradient-toggle', '#font-family-select',
            '#bubble-accent-toggle', '#animations-toggle',
            '#animation-scale-row', '#advanced-appearance',
            '#appearance-reset-all',
        ]) {
            assert.ok(await page.locator(sel).count() > 0, `${sel} renders`);
        }

        assert.equal(
            await page.locator('#theme-toggle .theme-toggle-btn').count(), 2,
            'two theme buttons (dark + light)');
        assert.equal(
            await page.locator('#theme-toggle .theme-toggle-btn.selected[data-theme="dark"]').count(),
            1, 'dark is the selected default');
        assert.equal(
            await page.locator('#density-toggle .theme-toggle-btn').count(), 3,
            'density: compact/default/comfortable');
        assert.equal(
            await page.locator('#font-size-toggle .theme-toggle-btn').count(), 4,
            'font size: small/default/large/extra-large');
        assert.equal(
            await page.locator('#accent-swatches .accent-swatch').count(), 7,
            'seven accent presets');
        assert.equal(
            await page.locator('#message-bubble-style .bubble-style-option').count(), 4,
            'four bubble styles');
        assert.equal(
            await page.locator('#font-family-select option').count(), 9,
            'nine interface fonts');

        // Keyboard: a focused theme button toggles on Enter.
        await page.locator('#theme-toggle .theme-toggle-btn[data-theme="light"]').focus();
        await page.keyboard.press('Enter');
        assert.equal(await rootAttr(page, 'data-theme'), 'light',
            'Enter on the light button switches the theme');
        await page.click('#theme-toggle .theme-toggle-btn[data-theme="dark"]');
        assert.equal(await rootAttr(page, 'data-theme'), null,
            'Enter-equivalent click on dark switches back');

        // No horizontal scroll at phone widths.
        for (const width of [320, 390]) {
            await page.setViewportSize({ width, height: 800 });
            const m = await noHScroll(page);
            assert.ok(m.sw <= m.w + 1,
                `no horizontal scroll at ${width}px (scrollWidth ${m.sw} > ${m.w})`);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        await shot(page, 'appearance-panel');
    });

    // ---------------------------------------------------------------- 2
    await step('theme', async () => {
        await openAppearance(page);

        // The render step's keyboard test left the theme on dark, so the
        // stored value is already 'dark' — dark is the default state.
        assert.equal(await rootAttr(page, 'data-theme'), null,
            'dark theme = no data-theme attribute');
        assert.equal(await ls(page, 'wire-theme'), 'dark');

        await page.click('#theme-toggle .theme-toggle-btn[data-theme="light"]');
        assert.equal(await rootAttr(page, 'data-theme'), 'light');
        assert.ok(await isClassed(page, '#theme-toggle .theme-toggle-btn[data-theme="light"]', 'selected'),
            'light button is selected');
        assert.equal(await ls(page, 'wire-theme'), 'light');

        await reloadAndUnlock(page);
        await openAppearance(page);
        assert.equal(await rootAttr(page, 'data-theme'), 'light',
            'light theme survives a reload');

        await page.click('#theme-toggle .theme-toggle-btn[data-theme="dark"]');
        assert.equal(await rootAttr(page, 'data-theme'), null);
        assert.equal(await ls(page, 'wire-theme'), 'dark');
    });

    // ---------------------------------------------------------------- 3
    await step('density-font', async () => {
        await openAppearance(page);

        await page.click('#density-toggle .theme-toggle-btn[data-density="compact"]');
        assert.equal(await rootDataset(page, 'density'), 'compact');
        assert.equal(await rootVar(page, '--wire-density-scale'), '0.8');
        assert.equal(await ls(page, 'wire-ui-density'), 'compact');
        assert.ok(await isClassed(page, '#density-toggle .theme-toggle-btn[data-density="compact"]', 'selected'));

        await page.click('#density-toggle .theme-toggle-btn[data-density="default"]');
        assert.equal(await rootDataset(page, 'density'), 'default');
        assert.equal(await ls(page, 'wire-ui-density'), 'default');

        await page.click('#font-size-toggle .theme-toggle-btn[data-font-size="large"]');
        assert.equal(await rootDataset(page, 'fontSize'), 'large');
        assert.equal(await rootVar(page, '--wire-font-scale'), '1.125');
        assert.equal(await ls(page, 'wire-font-size'), 'large');

        await page.click('#font-size-toggle .theme-toggle-btn[data-font-size="default"]');
        assert.equal(await rootDataset(page, 'fontSize'), 'default');
        assert.equal(await ls(page, 'wire-font-size'), 'default');
    });

    // ---------------------------------------------------------------- 4
    await step('accent', async () => {
        await openAppearance(page);

        const me0 = await getMe(page);
        assert.ok(me0.accent_color === null || me0.accent_color === DEFAULT_ACCENT,
            `fresh account has no custom accent (got ${me0.accent_color})`);

        // Preset swatch: selection moves, server stores the uppercase hex,
        // --accent follows.
        await page.click('#accent-swatches .accent-swatch[data-name="Blue"]');
        await toastHas(page, 'Accent color updated');
        assert.equal((await getMe(page)).accent_color, '#5F84AD',
            'server stores the preset hex (uppercase)');
        assert.equal(await rootVar(page, '--accent'), rgbOf('#5F84AD'));
        assert.equal(await page.locator('#accent-swatches .accent-swatch.selected').count(), 1);
        assert.equal(await page.locator('#accent-swatches .accent-swatch.selected').getAttribute('data-name'), 'Blue');

        // Hostile hex: set via evaluate (bypasses maxlength="7") and saved.
        // Must be rejected with an error toast and must never execute.
        await page.$eval('#custom-accent-hex', (el) => {
            el.value = '#FF5733<img src=x onerror="window.__pwned=1">';
        });
        await page.click('#save-custom-accent');
        await toastHas(page, 'Invalid HEX color');
        assert.equal(await page.evaluate(() => window.__pwned), undefined,
            'hostile hex never executed');
        assert.equal(await rootVar(page, '--accent'), rgbOf('#5F84AD'),
            'invalid input leaves the accent untouched');

        // Valid custom hex: saved server-side, synced into the inputs,
        // presets deselected, survives a reload (server is the source).
        await page.fill('#custom-accent-hex', '#FF5733');
        await page.click('#save-custom-accent');
        await toastHas(page, 'Custom accent saved');
        assert.equal((await getMe(page)).accent_color, '#FF5733');
        assert.equal(await rootVar(page, '--accent'), rgbOf('#FF5733'));
        assert.equal(await page.inputValue('#custom-accent-hex'), '#FF5733');
        assert.equal(await page.locator('#accent-swatches .accent-swatch.selected').count(), 0,
            'a custom accent deselects every preset');

        await reloadAndUnlock(page);
        await openAppearance(page);
        await page.waitForFunction(
            () => document.getElementById('custom-accent-hex')?.value === '#FF5733',
            null, { timeout: 10000 });
        assert.equal(await rootVar(page, '--accent'), rgbOf('#FF5733'),
            'custom accent survives a reload');
        assert.equal(await page.inputValue('#custom-accent-hex'), '#FF5733');

        // Restore the default through the UI.
        await page.click('#accent-swatches .accent-swatch[data-name="Neutral"]');
        await toastHas(page, 'Accent color updated');
        assert.equal((await getMe(page)).accent_color, DEFAULT_ACCENT);
    });

    // ---------------------------------------------------------------- 5
    // BUG [APPEARANCE-1]: a fresh profile should default the ambient
    // background glow to DEFAULT_AMBIENT_LEVEL (3, see
    // public/js/settings/theme.js). getCurrentAmbientLevel() does
    // `Number(localStorage.getItem(...))` — for a fresh profile the key is
    // missing, `Number(null) === 0` passes the `Number.isInteger && 0<=x<n`
    // check, and the `: DEFAULT_AMBIENT_LEVEL` fallback is dead code. The
    // panel therefore opens with level 0 (the faintest glow) selected.
    // KEPT FAILING ON PURPOSE — see FINDINGS.md [APPEARANCE-1].
    await step('ambient-default', async () => {
        await openAppearance(page);
        const selected = await page.evaluate(() => {
            const btns = [...document.querySelectorAll('#ambient-levels .ambient-level-btn')];
            return btns.findIndex((b) => b.classList.contains('selected'));
        });
        assert.equal(selected, 3,
            `a fresh profile should default to ambient level 3 (DEFAULT_AMBIENT_LEVEL), got level ${selected}`);
    });

    // ---------------------------------------------------------------- 6
    await step('ambient', async () => {
        await openAppearance(page);

        const buttons = page.locator('#ambient-levels .ambient-level-btn');
        assert.equal(await buttons.count(), 5, 'five ambient levels');

        // The controls themselves work: clicking selects and persists.
        await buttons.nth(3).click();
        assert.equal(await ls(page, 'wire-ambient-level'), '3');
        assert.ok(await isClassed(page, '#ambient-levels .ambient-level-btn[data-level="3"]', 'selected'));

        await buttons.nth(0).click();
        assert.equal(await ls(page, 'wire-ambient-level'), '0');
        assert.ok(await isClassed(page, '#ambient-levels .ambient-level-btn[data-level="0"]', 'selected'));
        assert.ok(!(await isClassed(page, '#ambient-levels .ambient-level-btn[data-level="3"]', 'selected')),
            'the old level is deselected');
    });

    // ---------------------------------------------------------------- 7
    await step('background', async () => {
        await openAppearance(page);

        // Featured preset.
        const ocean = page.locator('#bg-swatches-featured .bg-swatch[data-id="ocean"]');
        await ocean.click();
        assert.ok(await isClassed(page, '#bg-swatches-featured .bg-swatch[data-id="ocean"]', 'selected'));
        assert.equal(await ocean.getAttribute('aria-pressed'), 'true');
        assert.equal(await page.locator('#bg-swatches-featured .bg-swatch.selected').count(), 1);
        assert.equal(await ls(page, 'wire-background-theme'), 'ocean');

        // "Show more" reveals the extended list; picking from it works.
        assert.equal(await page.locator('#bg-more-toggle').getAttribute('aria-expanded'), 'false');
        await page.click('#bg-more-toggle');
        assert.equal(await page.locator('#bg-more-toggle').getAttribute('aria-expanded'), 'true');
        assert.ok(await isClassed(page, '#bg-more-toggle', 'is-open'));
        assert.ok(await isClassed(page, '#bg-swatches-more', 'is-open'));

        const steel = page.locator('#bg-swatches-more .bg-swatch[data-id="steel"]');
        await steel.click();
        assert.equal(await steel.getAttribute('aria-pressed'), 'true');
        assert.equal(await ls(page, 'wire-background-theme'), 'steel');
        await shot(page, 'appearance-backgrounds');

        // Custom background: upload → preview → apply → remove.
        await page.setInputFiles('#custom-bg-file', { name: 'bg.png', mimeType: 'image/png', buffer: PNG });
        await page.waitForFunction(
            () => document.getElementById('custom-bg-status')?.textContent.includes('Preview only'),
            null, { timeout: 10000 });
        assert.ok(await page.locator('#custom-bg-apply').isVisible(),
            'Apply appears after a preview is ready');

        await page.click('#custom-bg-apply');
        await toastHas(page, 'Background applied');
        await page.waitForFunction(() => {
            const t = document.getElementById('custom-bg-toggle');
            return t && !t.disabled && t.getAttribute('aria-checked') === 'true';
        }, null, { timeout: 10000 });
        assert.ok(await page.locator('#custom-bg-remove').isVisible(),
            'Remove button appears once a background is applied');
        assert.ok(await page.locator('#custom-bg-type').isVisible(), 'type badge shows');
        assert.ok((await page.locator('#custom-bg-type-badge').textContent()).trim().length > 0,
            'type badge has a label');

        await page.click('#custom-bg-remove');
        await toastHas(page, 'Custom background removed');
        await page.waitForFunction(() => {
            const t = document.getElementById('custom-bg-toggle');
            const rm = document.getElementById('custom-bg-remove');
            return t && t.disabled && rm && rm.hidden;
        }, null, { timeout: 10000 });
    });

    // ---------------------------------------------------------------- 8
    await step('bubbles-font', async () => {
        await openAppearance(page);

        // Bubble style.
        const soft = page.locator('#message-bubble-style .bubble-style-option[data-style="soft"]');
        await soft.click();
        assert.ok(await isClassed(page, '#message-bubble-style .bubble-style-option[data-style="soft"]', 'selected')
            || await soft.evaluate((el) => el.getAttribute('aria-pressed') === 'true'),
            'soft is pressed');
        assert.equal(await page.locator('#message-bubble-style .bubble-style-option[aria-pressed="true"]').count(), 1);
        assert.equal(await rootDataset(page, 'bubbleStyle'), 'soft');
        assert.equal(await ls(page, 'wire-message-bubble-style'), 'soft');
        await page.click('#message-bubble-style .bubble-style-option[data-style="filled"]');
        assert.equal(await rootDataset(page, 'bubbleStyle'), 'filled');
        assert.equal(await ls(page, 'wire-message-bubble-style'), 'filled');

        // Bubble accent toggle flips and persists.
        const bubble = page.locator('#bubble-accent-toggle');
        const before = await bubble.getAttribute('aria-checked');
        await bubble.click();
        const after = await bubble.getAttribute('aria-checked');
        assert.notEqual(before, after, 'bubble-accent toggle flips');
        assert.equal(await ls(page, 'wire-bubble-accent'), after === 'true' ? 'on' : 'off');
        await bubble.click();
        assert.equal(await bubble.getAttribute('aria-checked'), before);

        // Own-bubble gradient toggle reveals its controls; Save persists.
        const og = page.locator('#own-gradient-toggle');
        assert.equal(await og.getAttribute('aria-checked'), 'false',
            'gradient is off by default');
        await og.click();
        assert.equal(await og.getAttribute('aria-checked'), 'true');
        assert.ok(await page.locator('#own-gradient-controls').isVisible(),
            'gradient controls appear when enabled');
        await page.click('#own-gradient-save');
        await toastHas(page, 'Message colors saved');
        await og.click();
        assert.ok(!(await page.locator('#own-gradient-controls').isVisible()),
            'gradient controls hide again when disabled');

        // Interface font.
        await page.selectOption('#font-family-select', 'monospace');
        assert.equal(await rootDataset(page, 'font'), 'monospace');
        assert.match(await rootVar(page, '--wire-font-family'), /monospace/i);
        assert.equal(await ls(page, 'wire-font-family'), 'monospace');
        await page.selectOption('#font-family-select', 'inter');
        assert.equal(await rootDataset(page, 'font'), 'inter');
        assert.equal(await ls(page, 'wire-font-family'), 'inter');
    });

    // ---------------------------------------------------------------- 9
    await step('animations', async () => {
        await openAppearance(page);

        const t = page.locator('#animations-toggle');
        assert.equal(await t.getAttribute('aria-checked'), 'false',
            'animations default to off for a fresh profile');
        assert.equal(await rootAttr(page, 'data-animations'), null);
        assert.ok(!(await page.locator('#animation-scale-row').isVisible()),
            'speed row is hidden while animations are off');

        await t.click();
        assert.equal(await t.getAttribute('aria-checked'), 'true');
        assert.equal(await rootAttr(page, 'data-animations'), 'on');
        assert.equal(await ls(page, 'wire-animations'), 'on');
        assert.ok(await page.locator('#animation-scale-row').isVisible(),
            'speed row appears when animations are on');

        await page.click('#animation-scale-toggle .theme-toggle-btn[data-animation-scale="2x"]');
        assert.equal(await ls(page, 'wire-animation-scale'), '2x');
        assert.equal(await rootVar(page, '--wire-motion-scale'), '2');
        assert.ok(await isClassed(page, '#animation-scale-toggle .theme-toggle-btn[data-animation-scale="2x"]', 'selected'));

        await t.click();
        assert.equal(await t.getAttribute('aria-checked'), 'false');
        assert.equal(await rootAttr(page, 'data-animations'), null);
        assert.equal(await ls(page, 'wire-animations'), 'off');
        assert.ok(!(await page.locator('#animation-scale-row').isVisible()),
            'speed row hides again');
    });

    // ---------------------------------------------------------------- 10
    await step('reset-all', async () => {
        await openAppearance(page);

        // Dirty the panel.
        await page.click('#theme-toggle .theme-toggle-btn[data-theme="light"]');
        await page.click('#density-toggle .theme-toggle-btn[data-density="compact"]');
        await page.click('#font-size-toggle .theme-toggle-btn[data-font-size="large"]');
        await page.click('#message-bubble-style .bubble-style-option[data-style="soft"]');
        await page.selectOption('#font-family-select', 'monospace');

        // Cancel leaves everything alone.
        await page.click('#appearance-reset-all');
        await page.waitForSelector('#confirm-modal.active');
        assert.match(await page.textContent('#confirm-modal-title'), /Reset all appearance settings/i);
        await page.click('#confirm-modal-cancel');
        await page.waitForFunction(
            () => !document.getElementById('confirm-modal')?.classList.contains('active'));
        assert.equal(await rootAttr(page, 'data-theme'), 'light',
            'cancel keeps the light theme');
        assert.equal(await rootDataset(page, 'density'), 'compact',
            'cancel keeps compact density');

        // Confirm resets.
        await page.click('#appearance-reset-all');
        await page.waitForSelector('#confirm-modal.active');
        await page.click('#confirm-modal-ok');
        await toastHas(page, 'Appearance reset');
        await page.waitForFunction(
            () => !document.getElementById('confirm-modal')?.classList.contains('active'));

        assert.equal(await rootAttr(page, 'data-theme'), null, 'theme back to dark');
        assert.equal(await rootDataset(page, 'density'), 'default');
        assert.equal(await rootDataset(page, 'fontSize'), 'default');
        assert.equal(await rootDataset(page, 'bubbleStyle'), 'filled');
        assert.equal(await rootDataset(page, 'font'), 'inter');
        assert.equal(await ls(page, 'wire-theme'), 'dark');
        assert.equal(await ls(page, 'wire-ui-density'), 'default');
        assert.equal(await ls(page, 'wire-font-size'), 'default');
        assert.equal(await ls(page, 'wire-message-bubble-style'), 'filled');
        assert.equal(await ls(page, 'wire-font-family'), 'inter');
        assert.equal(await ls(page, 'wire-background-theme'), 'void',
            'background reset to the default preset');

        // Contrast with [APPEARANCE-1]: reset-all explicitly targets
        // DEFAULT_AMBIENT_LEVEL (3), and here that is what gets selected —
        // only a *fresh* profile renders level 0.
        assert.ok(await isClassed(page, '#ambient-levels .ambient-level-btn[data-level="3"]', 'selected'),
            'reset-all restores ambient level 3 (DEFAULT_AMBIENT_LEVEL)');

        // The accent is account state, not device state — it must survive.
        assert.equal((await getMe(page)).accent_color, DEFAULT_ACCENT,
            'reset-all keeps the custom accent untouched');

        // Controls re-render with the defaults.
        assert.ok(await isClassed(page, '#theme-toggle .theme-toggle-btn[data-theme="dark"]', 'selected'));
        await shot(page, 'appearance-reset');
    });

    // ---------------------------------------------------------------- 11
    await step('phone', async () => {
        const { ctx, page: p } = await signIn(origin, 'appearance', {
            viewport: { width: 390, height: 844 },
            isMobile: true,
            hasTouch: true,
            label: 'appearance-phone',
        });
        try {
            await openSettingsTab(p);
            await p.tap('#settings-category-row-appearance');
            await p.waitForSelector('#theme-toggle');
            await p.tap('#theme-toggle .theme-toggle-btn[data-theme="light"]');
            assert.equal(await rootAttr(p, 'data-theme'), 'light',
                'tap works on a touch viewport');
            const m = await noHScroll(p);
            assert.ok(m.sw <= m.w + 1,
                `no horizontal scroll at 390px touch (scrollWidth ${m.sw} > ${m.w})`);
            await shot(p, 'appearance-phone');
        } finally {
            await ctx.close();
        }
    });

    // ---------------------------------------------------------------- 12
    await step('csp', async () => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await assertNoCsp(page, 'appearance page');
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