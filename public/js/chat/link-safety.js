// ============================================================
// Link safety (roadmap R6.5)
// ------------------------------------------------------------
// Two things happen around every linkified URL in a message:
//
//   1. a hostname CHIP is shown next to the link so the reader can
//      see where it actually goes without hovering;
//   2. hosts that look suspicious get an "open external link"
//      confirmation instead of navigating on click.
//
// "Suspicious" is deliberately narrow and honest — two signals:
//
//   - punycode: an IDN label (xn--…) can hide lookalike domains;
//   - lookalikes: a hostname within edit distance 1 of a small
//     list of well-known domains (g00gle.com, paypa1.com, …).
//
// This is NOT an anti-phishing guarantee: a crafted domain far
// from any known name still opens without a prompt. The chip
// (always shown) is what lets the reader check the destination.
//
// Classification is cached per hostname; rendering happens on
// every paint of every message, so the distance check must not
// redo known work.
// ============================================================

// Classification only — no UI imports, deliberately. This module sits
// in the message-RENDER chain (formatting.js calls classifyHostname
// on every paint) which Node tests import headlessly; ui/confirm.js
// touches `window` at module top level, so the click-time confirmation
// glue lives in chat/link-safety-actions.js, imported by the app
// bootstrap only. Keep that boundary.

// A deliberately small list. Every entry is a real domain people
// type from memory; the more entries, the more false positives.
const KNOWN_DOMAINS = [
  'google.com', 'gmail.com', 'youtube.com',
  'facebook.com', 'instagram.com', 'whatsapp.com',
  'telegram.org', 'signal.org',
  'apple.com', 'icloud.com',
  'microsoft.com', 'office.com',
  'amazon.com', 'paypal.com',
  'netflix.com', 'spotify.com',
  'linkedin.com', 'twitter.com', 'x.com',
  'tiktok.com', 'discord.com',
  'github.com', 'stackoverflow.com',
  'proton.me', 'protonmail.com',
];

// Early-exit cap: anything farther than this from every known
// domain is classified by the punycode rule only.
const MAX_DISTANCE = 1;

// hostname -> null | { reason: 'punycode' } | { reason: 'lookalike', known }
const classificationCache = new Map();

/**
 * Levenshtein distance, capped via the length-difference bound:
 * beyond that many edits the answer can only be bigger, and the
 * caller only cares about "≤ cap". No per-row pruning — hostnames
 * are at most 63 characters, so the whole matrix is ~4k steps, and
 * an earlier row-max shortcut is unsound (row minima can decrease
 * when a string grows, so a big row value proves nothing).
 */
function editDistanceCapped(a, b, cap) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;

  let prev = new Array(b.length + 1);
  let cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

/**
 * Classify a hostname: null when it looks normal, or a reason
 * object when it should get the confirmation prompt. Result is
 * cached per hostname.
 *
 * @param {string} hostname  URL.hostname (already normalized by the
 *   platform — non-ASCII hostnames arrive as xn-- labels)
 * @returns {null|{reason:'punycode'}|{reason:'lookalike',known:string}}
 */
export function classifyHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().trim();
  const cached = classificationCache.get(host);
  if (cached !== undefined) return cached;

  let result = null;
  if (host && host.includes('xn--')) {
    result = { reason: 'punycode' };
  } else if (host) {
    for (const known of KNOWN_DOMAINS) {
      // The known domain itself and its subdomains are legitimate
      // destinations, not lookalikes (mail.google.com is Google).
      // Without this, every real link to a listed host would be
      // "suspicious" — distance 0 is still within the cap.
      if (host === known || host.endsWith(`.${known}`)) continue;
      if (editDistanceCapped(host, known, MAX_DISTANCE) <= MAX_DISTANCE) {
        result = { reason: 'lookalike', known };
        break;
      }
    }
  }

  classificationCache.set(host, result);
  return result;
}

/**
 * Test hook: forget every cached classification (tests that mutate
 * the known-domain list or assert cache behavior).
 */
export function resetLinkSafetyCache() {
  classificationCache.clear();
}