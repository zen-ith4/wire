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

import { escapeHtml, escapeHtmlAttr, formatBytes } from '../core/utils.js';
import { ICONS } from '../icons.js';
import { extensionOf } from '../files/kinds.js';
import {
  getAttachmentSecret,
  fetchDecryptedAttachment,
} from './attachment-e2ee.js';
import { textCardHtml } from '../chat/message-body.js';

// Over this, the attachment stays a plain download card no matter how
// text-ish its mime/extension look.
export const TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

// `text/*` covers text/plain, text/markdown, text/csv, text/html, ...
// The explicit application/* list adds the common text-ish types the
// server stores by extension sniffing (JSON, YAML, TOML, source code).
const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/csv',
  'application/php',
  'application/x-httpd-php',
  'application/javascript',
  'application/ecmascript',
  'application/x-sh',
  'application/x-python',
  'application/x-python3',
  'application/sql',
  'application/ld+json',
]);

// Extensions that mean "this is meant to be read", even when the mime
// says something generic (encrypted DM attachments are stored with
// their real mime, but legacy rows and mislabelled uploads are not).
const TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'md', 'markdown', 'mdx', 'log',
  'json', 'jsonc', 'csv', 'tsv',
  'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'config', 'env',
  'xml', 'html', 'htm', 'xhtml',
  'css', 'scss', 'less', 'sass',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte',
  'py', 'pyi', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'hpp',
  'cc', 'cpp', 'cxx', 'cs', 'php',
  'sh', 'bash', 'zsh', 'ksh', 'fish', 'ps1', 'psm1', 'bat', 'cmd',
  'sql', 'graphql', 'gql', 'proto', 'hcl', 'tf', 'tfvars',
  'srt', 'vtt', 'rst', 'adoc', 'asciidoc', 'plist', 'properties',
]);

/**
 * Whether an attachment's mime/extension says "meant to be read as
 * text". Image mimes (including image/svg+xml) are never text here —
 * they render through the image path instead.
 */
export function isTextAttachment(msg) {
  if (!msg || !msg.has_attachment) return false;

  const mime = String(msg.attachment_mime || '').toLowerCase();
  if (mime.startsWith('text/')) return true;
  if (TEXT_MIMES.has(mime)) return true;

  return TEXT_EXTENSIONS.has(extensionOf(String(msg.attachment_name || '')));
}

/**
 * Whether an attachment gets an inline text preview: text-ish, not
 * flagged unreadable (the E2EE meta decrypt failed — see
 * attachment-e2ee.js), and within the size cap. Files over the cap
 * (or with no size at all — the blob is re-checked after fetch) keep
 * the plain download card.
 */
export function isTextPreviewable(msg) {
  if (!msg || !msg.has_attachment || msg.attachment_unreadable) return false;

  const size = Number(msg.attachment_size);
  if (Number.isFinite(size) && size > TEXT_PREVIEW_MAX_BYTES) return false;

  return isTextAttachment(msg);
}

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

/**
 * Decode a fetched attachment blob as text. Returns { ok:true, text }
 * or { ok:false } when the bytes are not readable text (binary
 * contents wearing a text label, undecodable bytes). Empty content is
 * valid text and renders as an empty-file note.
 */
export async function readTextPreview(blob) {
  let text;
  try {
    text = await blob.text();
  } catch {
    return { ok: false };
  }

  if (text.length === 0) return { ok: true, text: '' };

  // UTF-8 decoding replaces undecodable byte sequences with U+FFFD. A
  // "text" file that is mostly replacement characters is binary in
  // disguise — fall back to the plain card instead of showing garbage.
  const sample = text.length > 8192 ? text.slice(0, 8192) : text;
  let bad = 0;
  for (const ch of sample) {
    if (ch === '\uFFFD') bad++;
  }
  if (bad / sample.length > 0.02) return { ok: false };

  return { ok: true, text };
}