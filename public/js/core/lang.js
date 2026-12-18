// ============================================================
// Language & direction (roadmap R5.2)
// ------------------------------------------------------------
// The interface language is a per-DEVICE property, so it lives in
// localStorage and never leaves the browser — two devices of the
// same account can speak different languages.
//
// This module is the first <script type="module"> in index.html so
// lang/dir are applied before any other module runs. CSP forbids
// inline scripts, so there is no way to apply dir truly synchronously
// before the first paint: the server always renders the LTR default
// layout, and an RTL user's first paint may be a brief LTR frame.
// That is the accepted trade-off (roadmap R5.2: "no inline scripts
// because of CSP: do it in an early-loaded module").
//
// R5.2 ships the mechanism only — the string catalog (R5.3) is what
// turns a language choice into translated text. Until then switching
// to Persian flips direction (and the RTL mirror rules in
// public/css/rtl.css) without translating any string.
// ============================================================

export const LANGS = Object.freeze({
  en: { dir: 'ltr', label: 'English',  native: 'English' },
  fa: { dir: 'rtl', label: 'Persian',  native: 'فارسی' }
});

export const DEFAULT_LANG = 'en';

export const STORAGE_KEY = 'wire-lang';

/** Stored value, validated against LANGS; anything unreadable is the default. */
export function getLang() {
  let stored = null;

  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Private mode / storage disabled: fall back to the default.
    stored = null;
  }

  return stored && LANGS[stored] ? stored : DEFAULT_LANG;
}

/** Apply lang + dir to <html>. Idempotent; safe to call on any load. */
export function applyLang() {
  const lang = getLang();
  const root = document.documentElement;

  root.lang = lang;
  root.dir = LANGS[lang].dir;

  return lang;
}

/** Persist a choice and apply it. Returns false for unknown languages. */
export function setLang(lang) {
  if (!LANGS[lang]) return false;

  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // Storage unavailable: the choice still applies to this session.
  }

  applyLang();
  return true;
}

// Apply on load — the point of loading this module first.
applyLang();