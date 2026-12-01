// public/js/april-fools.js
//
// April Fools — "End-to-End Confusion" edition.
//
// A feature-flagged prank overlay. It changes NOTHING about what the app
// encrypts, verifies, or stores — no key schedule, no AAD, no trust check is
// touched. When the flag is off (the real app) every line below is inert.
//
// CSP-safe by design: no inline styles and no inline event handlers — see
// middleware/csp.js, which drops both. Banner styling lives in
// /css/april-fools.css and every interaction is wired with addEventListener.

import { showToast } from './core/utils.js';

const FLAG = 'wire.april-fools'; // 'off' disables the whole prank
const DISMISS = 'wire.april-fools.dismissed';
const BANNER = 'april-banner';

// The app ships with the flag ON for this edition. A fresh install has no value
// yet, so ABSENCE means ON — turning it OFF is an explicit choice.
function enabled() {
    return localStorage.getItem(FLAG) !== 'off';
}

export const aprilFools = {
    enabled,
    on() { localStorage.setItem(FLAG, 'on'); },
    off() { localStorage.setItem(FLAG, 'off'); },
    dismissed() { return localStorage.getItem(DISMISS) === '1'; },
    dismiss() { localStorage.setItem(DISMISS, '1'); hideBanner(); },
    show() { localStorage.setItem(DISMISS, '0'); showBanner(); },
};

// The settings page and a couple of chat strings read this global.
window.APRIL_FOOLS = aprilFools;

/* ============================================================
 * Banner
 * ============================================================ */

const BANNER_EYEBROW = '🎉 April Fools edition';
const BANNER_TITLE = 'This build ships <strong>End-to-End Confusion™</strong>.';
const BANNER_BODY = 'Your messages are now encrypted with 256 bits of pure mystery. '
    + 'Nobody can read them — not us, not you, and especially not you after you forget your password.';
const BANNER_FOOT = 'Confidence level: 100%. (Unverified.)';

function renderBannerMarkup() {
    return `<div class="${BANNER}__bar" role="status" aria-live="polite">`
        + `<button type="button" class="${BANNER}__close" aria-label="Hide this announcement">✕</button>`
        + `<span class="${BANNER}__eyebrow">${BANNER_EYEBROW}</span>`
        + `<p class="${BANNER}__title">${BANNER_TITLE}</p>`
        + `<p class="${BANNER}__body">${BANNER_BODY}</p>`
        + `<p class="${BANNER}__foot">${BANNER_FOOT}</p>`
        + `</div>`;
}

function insertBanner() {
    if (document.getElementById(BANNER)) return;
    const topbar = document.querySelector('.topbar');
    if (!topbar) return;
    const wrap = document.createElement('div');
    wrap.id = BANNER;
    wrap.className = BANNER;
    wrap.innerHTML = renderBannerMarkup();
    // Above the topbar row, in normal flow.
    topbar.before(wrap);
    wrap.querySelector(`.${BANNER}__close`)
        .addEventListener('click', () => aprilFools.dismiss());
}

function showBanner() {
    if (!enabled()) return;
    let banner = document.getElementById(BANNER);
    if (!banner) { insertBanner(); banner = document.getElementById(BANNER); }
    if (banner) banner.classList.remove('hidden');
}

function hideBanner() {
    const banner = document.getElementById(BANNER);
    if (banner) banner.classList.add('hidden');
}

/* ============================================================
 * Title / brand puns
 * ============================================================ */

const ROUTE_PUNS = {
    'My Files': 'My Misfiles',
    'Messages': 'Mystifications',
    'Groups': 'Gropery',
    'Settings': 'Confusions',
};

function punTitle() {
    const el = document.getElementById('topbar-title');
    if (!el) return;
    document.title = 'Wire — End-to-End Confusion';
    const route = el.textContent.trim();
    if (Object.prototype.hasOwnProperty.call(ROUTE_PUNS, route)) {
        el.textContent = ROUTE_PUNS[route];
    }
}

function punBrand() {
    const brand = document.querySelector('.brand-name');
    if (brand && enabled()) brand.textContent = 'Whir?';
}

/* ============================================================
 * Logo easter egg
 * ============================================================ */

function installLogoEgg() {
    const brand = document.querySelector('.brand-name');
    if (!brand) return;
    const spellings = ['Whir?', 'W̶r̶i̶r̶e', 'Wire?', 'Whire', 'Whir?'];
    let i = 0;
    brand.addEventListener('click', () => {
        i = (i + 1) % spellings.length;
        brand.textContent = spellings[i];
        brand.classList.add('april-spin');
        setTimeout(() => brand.classList.remove('april-spin'), 900);
        showToast('It is spelled wrong on purpose. April Fools.', 'info');
    });
}

/* ============================================================
 * Re-apply the pun across navigation.
 *
 * router.js overwrites #topbar-title on every navigation, so a
 * MutationObserver re-applies the pun (and the document title)
 * whenever the title or brand changes. Covers both the
 * synchronous and async render paths.
 * ============================================================ */

function applyPun() {
    if (!enabled()) return;
    punTitle();
}

function installPunObserver() {
    const title = document.getElementById('topbar-title');
    if (!title) return;
    const observer = new MutationObserver(applyPun);
    observer.observe(title, {
        childList: true,
        subtree: true,
        characterData: true
    });
}

function init() {
    if (!enabled()) return;
    insertBanner();
    punBrand();
    installPunObserver();
    installLogoEgg();
    installLoginObserver();
}

/* ============================================================
 * Login tagline
 *
 * The auth card renders after the app has booted, so watch
 * #login-wrap and patch the hint whenever the card appears.
 * Keeps the rebrand honest even on the lock screen.
 * ============================================================ */

const LOGIN_HINT = 'Your private drive over WireGuard';
const LOGIN_HINT_PUN = 'Your confused drive over End-to-End Confusion';

function patchLoginHint() {
    if (!enabled()) return;
    const hint =
        document.querySelector(
            '.login-card .hint'
        );
    if (
        hint &&
        hint.textContent !== LOGIN_HINT_PUN
    ) {
        hint.textContent = LOGIN_HINT_PUN;
    }
}

function installLoginObserver() {
    const wrap =
        document.getElementById(
            'login-wrap'
        );
    if (!wrap) return;
    const observer =
        new MutationObserver(
            () => patchLoginHint()
        );
    observer.observe(wrap, {
        childList: true,
        subtree: true
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
