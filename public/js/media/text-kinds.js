// ============================================================
// Text classification + decoding helpers shared by the two
// text-preview implementations:
//
//   - media/text-preview.js  (DM attachment previews, loadTextPreview)
//   - chat/group-attachments.js (group text-preview cards)
//
// This module deliberately has NO imports beyond a pure utility
// (files/kinds.js): text-preview.js pulls in the attachment E2EE
// fetch chain, which node-level tests of the group loader must not
// have to mock, so the pure classification/decoding helpers live
// here and text-preview.js re-exports them (its public API is
// unchanged).
// ============================================================

import { extensionOf } from '../files/kinds.js';

/**
 * Over this, an attachment keeps the plain download card no matter how
 * text-ish its mime/extension look.
 */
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