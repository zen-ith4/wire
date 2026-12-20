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

import { t } from '../core/i18n.js';
import { escapeHtml, formatBytes } from '../core/utils.js';
import { previewCardHtml } from './link-preview.js';
// R6.1: receive-side formatting (**bold**, _italic_, `code`, fenced
// blocks) on top of the linkify pipeline — marker-free text renders
// exactly as before, and undecryptable rows stay plain-escaped.
import { formatMessageHtml } from './formatting.js';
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
        aria-controls="${escapeHtml(bodyId)}"
      >${t('chat.messages.show_all')}</button>
      ${extraButtonHtml}
    </div>
    <div class="chat-text-card-body" id="${escapeHtml(bodyId)}" dir="auto">${bodyHtml}</div>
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
 * @param {Map|null} [opts.memberIndex] R6.2: group member index for
 *   @mention chips; absent for DMs and for undecryptable rows.
 * @param {object|null} [opts.preview] R6.6: {url, title, description};
 *   renders a preview card below the bubble/card.
 */
export function messageBodyHtml(text, { undecryptable = false, memberIndex = null, preview = null } = {}) {
  const raw = text == null ? '' : String(text);
  const card = preview ? previewCardHtml(preview) : '';

  if (!raw || undecryptable || raw.length <= LONG_MESSAGE_THRESHOLD) {
    return `<div class="chat-bubble" dir="auto">${
      undecryptable ? escapeHtml(raw) : formatMessageHtml(raw, { memberIndex })
    }</div>${card}`;
  }

  const bytes = new TextEncoder().encode(raw).length;
  const lines = raw.split(/\r\n|\n|\r/).length;

  return `${textCardHtml({
    name: 'message.txt',
    metaHtml: `${formatBytes(bytes)} · ${lines} ${lines === 1 ? 'line' : 'lines'}`,
    bodyId: `msg-card-${++textCardSeq}`,
    // Same formatting pipeline the bubble uses (R6.1), so URLs stay
    // clickable, markers render, and everything else stays escaped.
    bodyHtml: formatMessageHtml(raw, { memberIndex }),
    // The card's body IS the message text: a download button that
    // saves what is on screen as message.txt. The formatting tags
    // never add text characters, so the handler ('text-card-download'
    // below) saves body.textContent — the only difference from the
    // stored plaintext is the ``` fence markers themselves, which
    // Markdown semantics treat as syntax rather than content.
    extraButtonHtml: `
      <button
        type="button"
        class="chat-text-card-download"
        title="${t('chat.messages.download_message_txt')}"
        aria-label="${t('chat.messages.download_message_txt')}"
        data-action="text-card-download"
        data-filename="message.txt"
      >${ICONS.download}</button>`,
  })}${card}`;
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
 *  - only when the reader is near the bottom OR can still see the card:
 *    someone who has scrolled the card completely out of sight must not
 *    get yanked back down ("don't fight manual scrolling"). A card in
 *    the MIDDLE of a conversation counts: if the reader can see it, the
 *    expansion pushes its revealed content below the fold just like it
 *    does at the bottom of the thread, and the reveal scroll must fire
 *    there too — only an off-screen card (reachable solely through the
 *    async re-run path, after the reader has moved on) skips it. This
 *    is judged from the scroll position BEFORE the expansion — callers
 *    pass it in (see nearBottomBefore); judging it from the
 *    post-expansion geometry would fail for every expansion taller than
 *    the 80px margin, exactly when the reveal is needed.
 *  - only when something is actually cut off: overflow <= 0 means the
 *    whole card is already visible.
 *
 * With animations enabled, the reveal scroll TRACKS the expansion frame
 * by frame — every frame adds whatever the container grew that frame to
 * scrollTop — instead of waiting for the max-height transition to settle
 * and then jumping once. The scroll therefore starts with the card's
 * first growth frame (no pause before it moves), rides the expansion's
 * own easing, and lands exactly on the computed target. A manual scroll
 * during the expansion is respected: once scrollTop drifts from the
 * value we set, we stop chasing and leave the reader's position alone.
 * With animations off (--motion-base: 0ms) no transition runs and the
 * scroll is a single instant jump.
 *
 * The scroll target is computed from the FINAL layout before the card
 * has grown a pixel: body.scrollHeight is the full content height
 * regardless of the transition, and the head/card/container bottom
 * edges don't move during the expansion. The async case is covered the
 * same way — text previews load their content AFTER the card is
 * rendered, and callers (renderTextPreviewBody, the group preview
 * renderer) re-run ensureExpandedCardVisible() once the content lands
 * and the card is already expanded, passing their own pre-growth scroll
 * measurement; no transition runs there, so the scroll applies at once.
 */

// A second expand on the same container cancels the first reveal's
// frame-tracking loop, so two cards expanding at once never fight over
// scrollTop.
let revealScrollToken = 0;

export function ensureExpandedCardVisible(card, nearBottomBefore) {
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

  const head = card.querySelector('.chat-text-card-head');
  const body = card.querySelector('.chat-text-card-body');
  if (!head || !body) return;

  /*
   * "Near the bottom" MUST be judged from the scroll position BEFORE
   * the expansion: expanding grows the container's scrollHeight by
   * exactly the card's growth, so measuring after the fact judges a
   * reader who was sitting exactly at the bottom as "more than the
   * 80px margin away" for every card whose expansion exceeds that
   * margin — and skips the scroll precisely when it is needed.
   * Callers pass the pre-expansion measurement; when absent, fall back
   * to the current geometry (the async preview path measures before
   * its content lands, so its measurement is equally pre-growth).
   */
  const nearBottom =
    nearBottomBefore !== undefined && nearBottomBefore !== null
      ? nearBottomBefore
      : container.scrollHeight -
          container.scrollTop -
          container.clientHeight <=
        80;

  /*
   * Mid-conversation reveal: a card sitting in the middle of the thread
   * is not near the bottom, but the reader clicked "Show all" on a card
   * they can see — the expansion still pushes the revealed content below
   * the fold, so scroll. Only a card scrolled completely out of sight
   * (the async re-run path, where the reader has moved on since the
   * click) must not be chased.
   */
  const containerRect = container.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const cardVisible =
    cardRect.bottom > containerRect.top + 1 &&
    cardRect.top < containerRect.bottom - 1;

  if (!nearBottom && !cardVisible) return;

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

  const target = container.scrollTop + overflow;

  /*
   * Animation policy mirrors the CSS one: on while the Animations
   * setting is on AND the OS doesn't request reduced motion — the
   * stylesheet zeroes --motion-* under prefers-reduced-motion, so an
   * always-animated scroll here would keep moving where every other
   * transition has stopped.
   */
  const animationsOn =
    document.documentElement.getAttribute('data-animations') === 'on' &&
    !(window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // With animations off — or with no expand transition to track (the
  // async preview path, whose content already landed) — a single
  // instant jump is the correct reveal.
  const running =
    animationsOn && typeof body.getAnimations === 'function'
      ? body.getAnimations().filter(
          a =>
            a.transitionProperty === 'max-height' &&
            a.playState === 'running'
        )
      : [];

  if (running.length === 0) {
    container.scrollTop = Math.min(
      target,
      Math.max(0, container.scrollHeight - container.clientHeight)
    );
    return;
  }

  const token = ++revealScrollToken;
  let expected = container.scrollTop;
  let lastHeight = container.scrollHeight;
  const startedAt = performance.now();

  const follow = (now) => {
    if (token !== revealScrollToken || !container.isConnected) return;

    const height = container.scrollHeight;
    const delta = height - lastHeight;
    lastHeight = height;

    // A scroll we didn't cause is the reader taking over mid-expansion
    // — stop chasing them and leave their position alone.
    if (Math.abs(container.scrollTop - expected) > 2) return;

    const maxScroll =
      container.scrollHeight - container.clientHeight;

    if (delta > 0 && expected < target) {
      expected = Math.min(expected + delta, maxScroll);
      container.scrollTop = expected;
    }

    // Keep following while the expansion is still growing — judged by
    // the transition's own state, with the growth itself as a fallback
    // in case the transition is never observed.
    const transitioning =
      typeof body.getAnimations === 'function' &&
      body.getAnimations().some(
        a =>
          a.transitionProperty === 'max-height' &&
          a.playState === 'running'
      );

    if ((transitioning || delta > 0) && now - startedAt < 2000) {
      requestAnimationFrame(follow);
      return;
    }

    // Expansion done: land exactly on target (a no-op when the frame
    // tracking already got us there).
    container.scrollTop = Math.min(
      expected,
      Math.max(0, container.scrollHeight - container.clientHeight)
    );
  };

  requestAnimationFrame(follow);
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

    // Measure "is the reader at the bottom?" BEFORE the class flips:
    // expanding grows the thread's scrollHeight by the card's growth,
    // and measuring that against the post-expansion geometry would
    // judge a reader who was exactly at the bottom as scrolled away —
    // skipping the reveal precisely when it is needed.
    const container = card.closest('.chat-messages');
    const nearBottomBefore =
      container
        ? container.scrollHeight -
            container.scrollTop -
            container.clientHeight <= 80
        : null;

    const open = card.classList.toggle('is-expanded');
    btn.setAttribute('aria-expanded', String(open));
    btn.textContent = open ? t('chat.messages.show_less') : t('chat.messages.show_all');

    if (open) {
      // The card grows downward; keep the revealed part in view inside
      // the chat scroller (see ensureExpandedCardVisible above).
      ensureExpandedCardVisible(card, nearBottomBefore);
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