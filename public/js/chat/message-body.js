// ============================================================
// Message body rendering: plain bubble vs. "message.txt" card
// ------------------------------------------------------------
// A message body longer than LONG_MESSAGE_THRESHOLD characters does
// not become an open-ended bubble: it renders as a .txt-style card —
// the same chrome media/text-preview.js uses for text-file attachment
// previews — with the FULL text present in the DOM. Collapsed, the
// body is clamped and faded; expanded, it scrolls in place. Nothing
// is truncated away (copy, select and search still see everything),
// and nothing about what gets sent/encrypted/received changes: this
// is purely a presentation transform applied when rendering.
//
// The expand/collapse toggle is a dedicated button (aria-expanded +
// aria-controls), never a click on the card itself: the body is
// selectable text and the header carries the file-card actions, so
// selecting text or tapping the header must not toggle it.
// ============================================================

import { escapeHtml, escapeHtmlAttr, formatBytes, linkifyHtml } from '../core/utils.js';
import { ICONS } from '../icons.js';
import { registerActions } from '../ui/actions.js';

// Above this, a message body renders as a collapsible card instead of
// an open-ended bubble. 600 characters is roughly a quarter of a
// phone screen of wall-of-text; below it, a bubble stays the denser
// and more scannable form.
export const LONG_MESSAGE_THRESHOLD = 600;

// aria-controls targets must be unique; message cards get a monotonic
// sequence number (file cards derive theirs from the attachment id).
let textCardSeq = 0;

/**
 * Shared chrome for both text cards (long messages and text-file
 * attachment previews): file icon + name + meta line, an expand
 * toggle, an optional extra button (file download), and the clamped
 * body. Pure markup — behaviour comes from the registered
 * 'text-card-toggle' action below.
 *
 * @param {object} opts
 * @param {string} opts.name            card header label (escaped here)
 * @param {string} opts.metaHtml        second header line (size/lines)
 * @param {string} opts.bodyId          unique id the toggle's aria-controls points at
 * @param {string} opts.bodyHtml        escaped/rendered body content
 * @param {string} [opts.cardAttrs]     extra attributes for the card element (pre-escaped)
 * @param {string} [opts.extraButtonHtml] additional header buttons (download etc.)
 */
export function textCardHtml({
  name,
  metaHtml,
  bodyId,
  bodyHtml,
  cardAttrs = '',
  extraButtonHtml = '',
}) {
  return `<div class="chat-text-card"${cardAttrs ? ' ' + cardAttrs : ''}>
    <div class="chat-text-card-head">
      <span class="chat-text-card-icon" aria-hidden="true">${ICONS.file}</span>
      <span class="chat-text-card-info">
        <span class="chat-text-card-name">${escapeHtml(name)}</span>
        <span class="chat-text-card-meta">${metaHtml}</span>
      </span>
      <button
        type="button"
        class="chat-text-card-toggle"
        data-action="text-card-toggle"
        aria-expanded="false"
        aria-controls="${escapeHtmlAttr(bodyId)}"
      >Show all</button>
      ${extraButtonHtml}
    </div>
    <div class="chat-text-card-body" id="${escapeHtmlAttr(bodyId)}" dir="auto">${bodyHtml}</div>
  </div>`;
}

/**
 * The message body itself: a plain bubble for short text (and for
 * undecryptable rows, which are always plain), or a collapsible
 * "message.txt" card for anything longer. The bubble markup is
 * byte-for-byte what buildDmMessageEl/thread.js rendered before, so
 * short messages are completely unaffected.
 *
 * @param {string} text  the decrypted message text
 * @param {object} [opts]
 * @param {boolean} [opts.undecryptable] undecryptable rows stay plain
 *   bubbles: never cards, never linkified.
 */
export function messageBodyHtml(text, { undecryptable = false } = {}) {
  const raw = text == null ? '' : String(text);

  if (!raw || undecryptable || raw.length <= LONG_MESSAGE_THRESHOLD) {
    return `<div class="chat-bubble" dir="auto">${
      undecryptable ? escapeHtml(raw) : linkifyHtml(raw)
    }</div>`;
  }

  const bytes = new TextEncoder().encode(raw).length;
  const lines = raw.split(/\r\n|\n|\r/).length;

  return textCardHtml({
    name: 'message.txt',
    metaHtml: `${formatBytes(bytes)} · ${lines} ${lines === 1 ? 'line' : 'lines'}`,
    bodyId: `msg-card-${++textCardSeq}`,
    // Same linkify pipeline the bubble uses, so URLs inside a long
    // message stay clickable and everything else stays escaped.
    bodyHtml: linkifyHtml(raw),
    // The card's body IS the message text: a download button that
    // saves exactly what is on screen as message.txt. linkify only
    // wraps URLs in <a> tags and never rewrites text, so the handler
    // ('text-card-download' below) can save body.textContent verbatim.
    extraButtonHtml: `
      <button
        type="button"
        class="chat-text-card-download"
        title="Download message.txt"
        aria-label="Download message.txt"
        data-action="text-card-download"
        data-filename="message.txt"
      >${ICONS.download}</button>`,
  });
}

/**
 * After a text card expands, make sure its newly revealed content is
 * actually visible: expand it inside the CHAT scroller, not only inside
 * the card's own 40vh box.
 *
 * Expanding grows the card downward, so a card near the bottom of the
 * conversation ends up half-below the fold with nowhere left to scroll
 * (it's the last content) or needing a manual scroll. This scrolls the
 * chat container just far enough for the card's expanded bottom edge to
 * be visible — scrolling by exactly the overflow, so the card's TOP
 * stays exactly where the reader had it (the reading position is
 * preserved, only the part that was cut off becomes visible).
 *
 * Two guards:
 *  - only when the reader is near the bottom: someone who has scrolled
 *    away from the card must not get yanked back down ("don't fight
 *    manual scrolling");
 *  - only when something is actually cut off: overflow <= 0 means the
 *    whole card is already visible.
 *
 * The expanded geometry is computed instead of measured after the
 * transition: the body is capped at max-height:40vh, so its rendered
 * height is min(scrollHeight, 40vh) regardless of animation state,
 * which also covers the async case — text previews load their content
 * AFTER the card is rendered, and callers (renderTextPreviewBody, the
 * group preview renderer) re-run this once the content lands and the
 * card is already expanded.
 */
export function ensureExpandedCardVisible(card) {
  if (
    !card ||
    !card.classList ||
    !card.classList.contains('is-expanded')
  ) {
    return;
  }

  // Both DM and group threads scroll in a .chat-messages container.
  const container = card.closest('.chat-messages');
  if (!container) return;

  const nearBottom =
    container.scrollHeight -
      container.scrollTop -
      container.clientHeight <=
    80;

  if (!nearBottom) return;

  const head = card.querySelector('.chat-text-card-head');
  const body = card.querySelector('.chat-text-card-body');
  if (!head || !body) return;

  // Matches `.chat-text-card.is-expanded .chat-text-card-body`'s
  // max-height: 40vh in messages.css.
  const cap =
    (window.innerHeight || 0) * 0.4;

  const cardTop = card.getBoundingClientRect().top;
  const containerBottom =
    container.getBoundingClientRect().bottom;

  const overflow =
    cardTop + head.offsetHeight + Math.min(body.scrollHeight, cap) -
    containerBottom;

  if (overflow <= 0) return;

  const maxScroll =
    Math.max(0, container.scrollHeight - container.clientHeight);

  container.scrollTop = Math.min(
    container.scrollTop + overflow,
    maxScroll
  );
}

// One delegated handler for both card kinds (DM message cards and
// text-attachment previews render the same toggle). Registered once
// at module load — both dm.js and thread.js import this module, and
// registerActions() is idempotent per action name.
registerActions({
  'text-card-toggle': (btn) => {
    const card = btn.closest('.chat-text-card');
    const body = card && card.querySelector('.chat-text-card-body');
    if (!card || !body) return;

    // Collapsing: reset the scroll position BEFORE the class flips, so
    // the collapse animation never starts from a scrolled-down position
    // and the expanded scroll position never leaks into the next expand.
    // With animations off (--motion-base: 0ms) this is instant, exactly
    // as before.
    if (card.classList.contains('is-expanded')) body.scrollTop = 0;

    const open = card.classList.toggle('is-expanded');
    btn.setAttribute('aria-expanded', String(open));
    btn.textContent = open ? 'Show less' : 'Show all';

    if (open) {
      // The card grows downward; keep the revealed part in view inside
      // the chat scroller (see ensureExpandedCardVisible above).
      ensureExpandedCardVisible(card);
    }
  },

  // The message card's download button: saves the card's own text as a
  // local file (message.txt) — same save path the Files tab uses. The
  // body is linkified text, but linkify never rewrites text, so
  // textContent is the message verbatim. The import is dynamic: the
  // save helpers (and their Capacitor imports) are only pulled in when
  // the button is actually clicked.
  'text-card-download': async (btn) => {
    const card = btn.closest('.chat-text-card');
    const body = card && card.querySelector('.chat-text-card-body');
    if (!body) return;

    const text = body.textContent;
    if (!text) return;

    const filename = btn.dataset.filename || 'message.txt';
    const { saveTextAsFile } = await import('../files/download.js');
    await saveTextAsFile(filename, text);
  },
});