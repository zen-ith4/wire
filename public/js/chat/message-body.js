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
  });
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

    const open = card.classList.toggle('is-expanded');
    btn.setAttribute('aria-expanded', String(open));
    btn.textContent = open ? 'Show less' : 'Show all';
    if (!open) body.scrollTop = 0;
  },
});