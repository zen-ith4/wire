// ============================================================
// Inline previews for text-file attachments
// ------------------------------------------------------------
// A text-ish attachment (.txt, .md, .json, .csv, source code, ...)
// renders as a compact readable card instead of the plain download
// card: file-style header, the file's content inline, clamped until
// the "Show all" toggle expands it. The card chrome is shared with
// the long-message card (chat/message-body.js, textCardHtml).
//
// Scope decisions:
//  - Only attachments whose DECLARED size is within
//    TEXT_PREVIEW_MAX_BYTES get a preview; larger files keep the
//    plain download card (a 5 MB log should not drag megabytes into
//    the chat on every open). The fetched blob is re-checked against
//    the same cap, so a mislabelled size can't drag a monster in.
//  - The fetch reuses the attachment E2EE path exactly like
//    loadChatImage() does (getAttachmentSecret -> fetchDecrypted-
//    Attachment, else plain fetchBlob), so tampered ciphertext fails
//    here too and falls back to the plain card.
//  - The decoded text is sniffed for U+FFFD: a "text" file that is
//    really binary falls back to the plain card instead of rendering
//    mojibake.
//  - Body text is escaped (data, never HTML) and deliberately NOT
//    linkified — a URL inside a log file is not something the reader
//    asked to click.
// ============================================================

import { escapeHtmlAttr, formatBytes } from '../core/utils.js';
import { ICONS } from '../icons.js';
import {
  getAttachmentSecret,
  fetchDecryptedAttachment,
} from './attachment-e2ee.js';
import { textCardHtml } from '../chat/message-body.js';
import {
  TEXT_PREVIEW_MAX_BYTES,
  isTextAttachment,
  isTextPreviewable,
  readTextPreview,
} from './text-kinds.js';

// The pure classification/decoding helpers live in media/text-kinds.js
// (no E2EE import chain) so the group text-preview card can use them
// without dragging the attachment E2EE chain into its module graph.
// Re-exported here so every existing consumer of this module keeps
// working unchanged.
export {
  TEXT_PREVIEW_MAX_BYTES,
  isTextAttachment,
  isTextPreviewable,
  readTextPreview,
};

/**
 * The card shell for a text attachment: file icon + real filename +
 * size, an expand toggle, and a download button (the plain card's
 * only action, kept available). The body starts as a loading hint;
 * loadTextPreview() replaces it once the bytes are in.
 */
export function textPreviewCardHtml(msg, scope) {
  const cardId = `${scope === 'dm' ? 'dm-txt' : 'att-txt'}-${msg.id}`;
  const name = String(msg.attachment_name || 'attachment');
  const size = Number(msg.attachment_size);
  const meta = Number.isFinite(size) && size > 0 ? formatBytes(size) : '';

  const downloadHtml = `
      <button
        type="button"
        class="chat-text-card-download"
        title="Download ${escapeHtmlAttr(name)}"
        aria-label="Download ${escapeHtmlAttr(name)}"
        data-action="attachment-download"
        data-msg-id="${escapeHtmlAttr(msg.id)}"
        data-filename="${escapeHtmlAttr(name)}"
        data-scope="${escapeHtmlAttr(scope)}"
        data-mime="${escapeHtmlAttr(msg.attachment_mime || '')}"
      >${ICONS.download}</button>`;

  return textCardHtml({
    cardAttrs: `id="${escapeHtmlAttr(cardId)}" data-msg-id="${escapeHtmlAttr(msg.id)}" data-scope="${escapeHtmlAttr(scope)}"`,
    name,
    metaHtml: meta,
    bodyId: `${cardId}-body`,
    bodyHtml: '<span class="chat-text-card-loading"><span class="spin" aria-hidden="true"></span>Loading preview…</span>',
    extraButtonHtml: downloadHtml,
  });
}