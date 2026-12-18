// tests/ui/rtl-direction.playwright.mjs
//
// Roadmap R5.2, browser level: applying the stored language choice
// flips <html lang/dir>, and the RTL mirror rules in public/css/rtl.css
// take effect — directional glyphs mirror and the sidebar moves to the
// trailing side.
//
// The settings LANGUAGE UI is deliberately not exercised here: this
// checkout's settings category list does not render (pre-existing
// environmental failure, verified on a clean tree), and a second full
// page load after sign-in also leaves a blank shell (also pre-existing,
// verified on a clean tree). The choice is therefore applied through
// the real module — the exact call the settings UI makes — and the
// store-backed "next load reads it" behaviour is covered by
// tests/lang.test.mjs (jsdom, real localStorage) and MANUAL_TEST_CHECKLIST
// §24.
//
//   node --env-file=tests/test.env tests/ui/rtl-direction.playwright.mjs
//
// Steps: rtl-apply (default LTR; setLang('fa') flips dir/lang/persist;
// setLang('en') flips back), rtl-mirror (send glyph mirrors, sidebar at
// the trailing edge, screenshot).

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, shot, step, failures, log,
    openMessagesTab, startDmFromPicker,
} from './_helpers.mjs';

let server = null;

// The same module instance the app's early <script type="module"> load
// installed (import cache), driven exactly like settings-language.js.
const applyLangViaModule = (page, lang) =>
    page.evaluate(async (value) => {
        const { setLang } = await import('/js/core/lang.js');
        return setLang(value);
    }, lang);

async function main() {
    await launch();
    server = await startRealApp();
    const origin = server.origin;

    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');

    const user = await signIn(origin, 'alice');
    const page = user.page;

    await step('rtl-apply', async () => {
        const first = await page.evaluate(() => ({
            dir: document.documentElement.dir || 'ltr',
            stored: window.localStorage.getItem('wire-lang'),
        }));
        assert.equal(first.dir, 'ltr', 'a device without a stored choice is LTR');
        assert.equal(first.stored, null, 'no language choice is stored before first use');
        log('default device: lang=en dir=ltr, nothing stored');

        assert.equal(await applyLangViaModule(page, 'fa'), true, 'setLang(fa) is accepted');
        const rtl = await page.evaluate(() => ({
            dir: document.documentElement.dir,
            lang: document.documentElement.lang,
            stored: window.localStorage.getItem('wire-lang'),
        }));
        assert.equal(rtl.dir, 'rtl', 'choosing Persian sets dir=rtl');
        assert.equal(rtl.lang, 'fa');
        assert.equal(rtl.stored, 'fa', 'the choice persists for this device');
        log('setLang(fa): dir=rtl lang=fa, persisted to localStorage');

        assert.equal(await applyLangViaModule(page, 'en'), true, 'setLang(en) is accepted');
        const back = await page.evaluate(() => document.documentElement.dir);
        assert.equal(back, 'ltr', 'choosing English back restores LTR');
        log('setLang(en): dir back to ltr');

        // A bogus code is refused and must not flip anything.
        assert.equal(await applyLangViaModule(page, 'kl'), false, 'an unknown language is refused');
        const refused = await page.evaluate(() => ({
            dir: document.documentElement.dir,
            stored: window.localStorage.getItem('wire-lang'),
        }));
        assert.equal(refused.dir, 'ltr', 'a refused choice must not flip direction');
        assert.equal(refused.stored, 'en', 'a refused choice must not be persisted');
        log('setLang(kl): refused, document and store untouched');

        await applyLangViaModule(page, 'fa');
    });

    await step('rtl-mirror', async () => {
        await openMessagesTab(page);
        await startDmFromPicker(page, 'bob');

        const boxes = await page.evaluate(() => {
            const rect = (el) => {
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) };
            };
            const transform = (el, prop) =>
                el ? getComputedStyle(el).getPropertyValue(prop).trim() : null;

            return {
                viewport: { w: window.innerWidth },
                sidebar: rect(document.querySelector('.sidebar')),
                sendSvg: rect(document.querySelector('.btn-send svg.wire-icon-mirror')),
                sendTransform: transform(document.querySelector('.btn-send svg.wire-icon-mirror'), 'transform'),
            };
        });

        assert.ok(boxes.sidebar, 'sidebar rendered');
        assert.ok(
            boxes.sidebar.r >= boxes.viewport.w - 1,
            `under dir=rtl the sidebar sits at the trailing (right) edge, got ${JSON.stringify(boxes.sidebar)} of ${JSON.stringify(boxes.viewport)}`
        );

        // scaleX(-1) computes to matrix(-1, 0, 0, 1, ...).
        assert.ok(boxes.sendSvg, 'the send glyph renders');
        assert.match(
            boxes.sendTransform || '',
            /matrix\(-1/,
            `the send glyph mirrors under dir=rtl, got "${boxes.sendTransform}"`
        );

        await shot(page, 'rtl-thread-desktop');
        log('sidebar trailing, send mirrored');
    });
}

try {
    await main();
} catch (e) {
    failures.push(`fatal: ${e.message}`);
    console.log('FAILED:');
    failures.forEach((f) => console.log(' -', f));
} finally {
    if (server) {
        server.io?.close?.();
        server.server?.close?.();
    }
    log(`steps failed: ${failures.length}`);
    failures.forEach((f) => console.log('  FAIL', f));
}

process.exit(failures.length ? 1 : 0);