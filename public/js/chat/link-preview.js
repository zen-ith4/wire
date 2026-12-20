// ============================================================
// Link previews (roadmap R6.6, decision D3)
// ------------------------------------------------------------
// A preview is a suffix marker inside the encrypted plaintext
// (docs/LINK_PREVIEWS_DESIGN.md): the sender's client asks the
// server proxy for title/description of the first URL in the
// message, then appends `⟦preview⟧{json}` before encryption.
// Recipients render a card from the marker alone — they never fetch
// anything. The marker is presentation data, not provenance: the
// card only renders when the marker's URL is the first URL in the
// text, so a crafted marker cannot point at a URL the reader did
// not see.
//
// Setting is opt-in (default off) and session-only state (D1) is
// the only cache: successful proxy responses are memoised in
// memory for the page lifetime.
// ============================================================

import { escapeHtml } from '../core/utils.js';
import { api } from '../core/api.js';

export const PREVIEW_MARKER = '\u27E6preview\u27E7';

const STORAGE_KEY = 'wire-link-previews';
const URL_RE = /\bhttps?:\/\/[^\s<>"']+/;

const previewCache = new Map();

export function getLinkPreviewsEnabled() {
    try {
        return localStorage.getItem(STORAGE_KEY) === 'on';
    } catch {
        return false;
    }
}

export function setLinkPreviewsEnabled(enabled) {
    try {
        localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off');
    } catch { /* private mode: the setting just does not persist */ }
    return enabled;
}

/** The first http(s) URL in the text, or null. */
export function firstUrlIn(text) {
    if (!text) return null;
    const m = URL_RE.exec(String(text));
    return m ? m[0] : null;
}

/**
 * Appends a preview marker for the first URL in `content` when the
 * setting is on. Never throws and never blocks the send: any
 * failure returns the content unchanged.
 *
 * @param {string} content
 * @param {(url: string) => Promise<{url: string, title: string|null, description: string|null}>} [fetchImpl]
 * @returns {Promise<string>}
 */
export async function attachPreviewMarker(content, fetchImpl) {
    if (!getLinkPreviewsEnabled()) return content;
    const url = firstUrlIn(content);
    if (!url) return content;
    try {
        let preview = previewCache.get(url);
        if (!preview) {
            preview = await (fetchImpl
                ? fetchImpl(url)
                : api('/api/previews', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url }),
                }));
            previewCache.set(url, preview);
        }
        if (!preview || typeof preview !== 'object') return content;
        // `u` is always the URL the user typed (the first URL in the
        // text) — the proxy may have followed redirects, but the card
        // must point at the visible URL, so title/description come
        // from the response and `u` comes from the text.
        return `${content}${PREVIEW_MARKER}${JSON.stringify({ u: url, t: preview.title ?? null, d: preview.description ?? null })}`;
    } catch {
        return content;
    }
}

/**
 * Splits a preview marker off decrypted text. Returns
 * `{ text, preview }` where preview is `{ url, title, description }`
 * or null. A marker is only honoured when its `u` is the first URL
 * in the text and the shape is exactly right; anything else is
 * stripped silently with no card.
 */
export function splitPreviewMarker(text) {
    const raw = text == null ? '' : String(text);
    const idx = raw.lastIndexOf(PREVIEW_MARKER);
    if (idx === -1) return { text: raw, preview: null };
    const body = raw.slice(0, idx);
    try {
        const parsed = JSON.parse(raw.slice(idx + PREVIEW_MARKER.length));
        if (parsed && typeof parsed === 'object' &&
            typeof parsed.u === 'string' &&
            (parsed.t === null || typeof parsed.t === 'string') &&
            (parsed.d === null || typeof parsed.d === 'string') &&
            firstUrlIn(body) === parsed.u) {
            return {
                text: body,
                preview: { url: parsed.u, title: parsed.t ?? null, description: parsed.d ?? null },
            };
        }
    } catch { /* malformed marker: stripped, no card */ }
    return { text: body, preview: null };
}

/**
 * The preview card under a bubble. The href is re-validated as
 * http(s) here even though the caller bound it to the visible URL;
 * all fields are escaped. Returns '' when the preview is unusable.
 */
export function previewCardHtml(preview) {
    if (!preview || typeof preview.url !== 'string') return '';
    let parsed;
    try {
        parsed = new URL(preview.url);
    } catch {
        return '';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const title = preview.title ? escapeHtml(preview.title) : escapeHtml(preview.url);
    const desc = preview.description ? `<div class="chat-preview-desc">${escapeHtml(preview.description)}</div>` : '';
    return `<div class="chat-preview-card">
      <a class="chat-preview-title" href="${escapeHtml(preview.url)}" target="_blank" rel="noopener noreferrer">${title}</a>
      ${desc}
      <div class="chat-preview-host" dir="ltr">${escapeHtml(parsed.hostname)}</div>
    </div>`;
}
