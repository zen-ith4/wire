// ============================================================
// Optimistic-send placeholder rows
// ============================================================
//
// A "sending…" row is the optimistic half of a send: it goes up in the
// message list the moment a send starts (before the request leaves),
// so the sender sees their message instantly instead of waiting for
// the server round-trip. The composer owns the send lifecycle
// (beginPendingSend / onMessage / onSendFailed / retryPendingSend in
// composer.js); this module owns only the row itself, shared by the DM
// thread (dm.js) and the group thread (thread.js).
//
// Pending rows are DOM-only — they never enter the message caches —
// and are keyed by the composer's pending-send key. When the server
// confirms the send, the consumer swaps the row for the real message
// in place (preserving send order even when confirmations land out of
// order); on failure the row flips to a "Send failed — Retry" state.
// A pending row that never resolves (conversation switch, page reload)
// simply disappears with its container: the message itself still went
// out and reopens in the conversation from the server's copy.

import { escapeHtml, escapeHtmlAttr, formatBytes, linkifyHtml } from '../core/utils.js';
import { formatTime, formatFullDateTime } from './dm-layout.js';
import { ICONS } from '../icons.js';
import { avatarHtml } from '../ui/avatar.js';
import { buildReplyQuoteHtml } from './reply.js';

/**
 * Build the optimistic "sending…" row for one pending send.
 *
 * @param {object} opts
 * @param {string|number} opts.key composer pending-send key (the same
 *   value onMessage/onSendFailed hand back)
 * @param {object} opts.preview {kind: 'text'|'attachment'|'voice',
 *   text, files, reply} as handed to the composer's onSendStart hook
 * @param {string} [opts.scope] thread scope ('dm' | 'chat' | 'group') —
 *   the reply quote's click-to-scroll target needs it
 * @param {object} opts.currentUser the sending user (avatar + name)
 * @returns {HTMLElement} a `.chat-msg.own.pending-send` row
 */
export function buildPendingSendRow({ key, preview, scope = '', currentUser }) {
  const now = new Date();
  const iso = now.toISOString();
  const time = formatTime(iso);
  const fullName = formatFullDateTime(iso);

  const username = currentUser?.username || '';
  const avatar = avatarHtml(
    currentUser?.id ?? 0,
    username,
    'chat-avatar',
    false
  );

  const div = document.createElement('div');
  div.className = 'chat-msg own pending-send';
  div.dataset.pendingKey = String(key);
  div.setAttribute('role', 'status');

  div.innerHTML = `
    ${avatar}
    <div class="chat-msg-content">
      <div class="chat-meta">
        <span class="chat-sender">${escapeHtml(username)}</span>
        <time class="chat-time" datetime="${escapeHtmlAttr(iso)}" title="${escapeHtmlAttr(fullName)}">${escapeHtml(time)}</time>
        <span class="chat-pending-state" data-pending-state="sending">
          <span class="pending-spin" aria-hidden="true"></span>
          <span class="pending-send-label">Sending…</span>
        </span>
      </div>
      ${pendingReplyQuoteHtml(preview, scope)}
      ${previewContentHtml(preview)}
    </div>
    <time class="chat-time chat-time-side" datetime="${escapeHtmlAttr(iso)}" title="${escapeHtmlAttr(fullName)}" aria-hidden="true">${escapeHtml(time)}</time>
  `;

  return div;
}

/**
 * The quoted "replying to…" block for a pending reply row, so the
 * optimistic row looks like the message it is about to become (the
 * confirmed row renders the same quote via buildReplyQuoteHtml). The
 * composer's reply preview carries the parent in composer-internal
 * camelCase; reply.js speaks the server's snake_case — mapped here so
 * both render the same markup (and escape it the same way).
 */
function pendingReplyQuoteHtml(preview, scope) {
  const reply = preview?.reply;
  if (!reply || !reply.id) return '';

  return buildReplyQuoteHtml(
    {
      reply_to_id: reply.id,
      reply_to: {
        id: reply.id,
        username: reply.username || '',
        content: reply.content || '',
        has_attachment: !!reply.hasAttachment,
        attachment_name: reply.attachmentName || null,
        attachment_mime: reply.attachmentMime || null,
        is_voice_message: !!reply.isVoiceMessage,
      },
    },
    scope
  );
}

/**
 * Flip a pending row between its two states.
 *
 * @param {HTMLElement} row a row from buildPendingSendRow()
 * @param {'sending'|'failed'} state
 * @param {() => void} [onRetry] retry handler, wired when state is
 *   'failed' (the row is replaced on success, so no cleanup is needed)
 */
export function setPendingSendState(row, state, onRetry = null) {
  if (!row || !row.isConnected) return;

  const stateEl = row.querySelector('.chat-pending-state');
  if (!stateEl) return;

  if (state === 'failed') {
    row.classList.add('is-failed');
    stateEl.innerHTML = `
      <span class="pending-fail-label">Send failed</span>
      <button type="button" class="pending-retry-btn" aria-label="Retry sending">${ICONS.reset}<span>Retry</span></button>
    `;
    stateEl
      .querySelector('.pending-retry-btn')
      ?.addEventListener('click', onRetry);
  } else {
    row.classList.remove('is-failed');
    stateEl.innerHTML = `
      <span class="pending-spin" aria-hidden="true"></span>
      <span class="pending-send-label">Sending…</span>
    `;
  }
}

// ---------- internals ----------

function previewContentHtml(preview) {
  const kind = preview?.kind;
  const text =
    typeof preview?.text === 'string' ? preview.text : '';

  if (kind === 'voice') {
    return `<div class="chat-bubble pending-send-preview pending-send-voice">${ICONS.mic}<span>Voice message</span></div>`;
  }

  const files = Array.isArray(preview?.files)
    ? preview.files
    : [];

  const parts = [];

  if (text) {
    // Same content pipeline as the confirmed bubble (linkifyHtml, the
    // short-message branch of message-body.js) inside a dir=auto
    // bubble, so the optimistic preview does not morph into a
    // different-looking message when the server confirmation swaps the
    // row: a URL is a link from the first paint, RTL text carries its
    // direction immediately. Drafts over LONG_MESSAGE_THRESHOLD (600
    // chars) stay a plain preview here and become a text card on
    // confirmation, exactly like the composer's own preview does.
    parts.push(
      `<div class="chat-bubble pending-send-preview" dir="auto">${linkifyHtml(text)}</div>`
    );
  }

  for (const f of files) {
    const file = f?.file;
    if (!file) continue;
    const name = file.name || 'file';
    const size =
      typeof file.size === 'number'
        ? ` · ${formatBytes(file.size)}`
        : '';
    parts.push(
      `<div class="chat-bubble pending-send-preview pending-send-file">${escapeHtml(name)}${size}</div>`
    );
  }

  return parts.join('\n');
}