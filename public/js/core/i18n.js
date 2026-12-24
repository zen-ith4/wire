// ============================================================
// String catalog (roadmap R5.3)
// ------------------------------------------------------------
// t(key, params) is the single place user-facing strings come
// from once a surface has been extracted. Catalogs are plain
// JSON loaded lazily per language (same-origin fetch, covered by
// the CSP's connect-src 'self'), so adding a language never
// ships code and a missing catalog degrades to English instead
// of breaking the screen.
//
// Lookup chain for a call at runtime:
//   1. the catalog of document.documentElement.lang (set by
//      js/core/lang.js on every load and on switch);
//   2. the English catalog;
//   3. the key itself (so an untranslated surface still shows
//      something readable, and missing keys are obvious in QA).
//
// Plurals: pass { count } and give the catalog entry an object
// with plural forms ("one", "other", ...). Intl.PluralRules picks
// the form per the active language; any category the catalog does
// not define falls back to "other".
//
// Wave 1 extracts the auth/unlock surface (core/auth.js). The
// screens do NOT re-render on a live language switch except the
// ones that call t() again on open; a full re-render bus is a
// later wave (roadmap R5.3 waves).
// ============================================================

export const DEFAULT_LANG = 'en';

/** lang -> Promise<catalog|null>, resolved once per language. */
const pending = new Map();

/** lang -> catalog, only for languages whose fetch succeeded. */
const resolved = new Map();

function fetchCatalog(lang) {
  return fetch(`/js/i18n/${lang}.json`)
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null)
    .then((catalog) => {
      if (catalog) resolved.set(lang, catalog);
      return catalog;
    });
}

/** Load (once) and return the catalog promise for a language. */
export function loadCatalog(lang) {
  if (!pending.has(lang)) {
    pending.set(lang, fetchCatalog(lang));
  }
  return pending.get(lang);
}

/** True once the catalog for `lang` is loaded (sync check). */
export function isCatalogLoaded(lang) {
  return resolved.has(lang);
}

/**
 * Test seam: seed a catalog directly instead of fetching it.
 * node:test has no server serving /js/i18n/*.json, so tests that
 * assert on rendered English wording seed it here — the same
 * strings the browser renders. Lookup still happens per t() call,
 * so seeding at any point before the first render works.
 */
export function seedCatalog(lang, catalog) {
  if (catalog && typeof catalog === 'object') resolved.set(lang, catalog);
}

export function activeLang() {
  // Guarded so modules importing this work in non-browser contexts
  // (node:test); those fall back to the English catalog, and a
  // catalog-less environment resolves keys to the key itself.
  const lang =
    typeof document !== 'undefined' && document.documentElement
      ? document.documentElement.lang
      : DEFAULT_LANG;
  return lang || DEFAULT_LANG;
}

function currentCatalog() {
  const lang = activeLang();
  const own = resolved.get(lang);
  if (own) return own;
  return resolved.get(DEFAULT_LANG) || null;
}

/**
 * Resolve a key. Params substitute {name} placeholders. When
 * params.count is given and the value is a plural-forms object,
 * Intl.PluralRules picks the form.
 */
export function t(key, params) {
  const cat = currentCatalog();
  let value = cat ? cat[key] : undefined;

  if (value === undefined) {
    // Unknown key: show the key itself so gaps are visible.
    return key;
  }

  if (
    params &&
    typeof params.count === 'number' &&
    typeof value === 'object' &&
    value !== null
  ) {
    const form = new Intl.PluralRules(activeLang()).select(params.count);
    value = value[form] ?? value.other ?? value.one ?? Object.values(value)[0];
  }

  if (typeof value !== 'string') return key;

  return Object.entries(params ?? {}).reduce(
    (acc, [name, v]) => acc.replaceAll(`{${name}}`, String(v)),
    value
  );
}

// Kick off the English catalog (and the active language's if
// different) as soon as this module loads, so the first screen
// that calls t() usually finds English already resolved.
{
  const lang = activeLang();
  loadCatalog(DEFAULT_LANG);
  if (lang !== DEFAULT_LANG) loadCatalog(lang);
}