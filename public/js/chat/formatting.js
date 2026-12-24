// ============================================================
// Receive-side message formatting (roadmap R6.1, F-018)
// ------------------------------------------------------------
// `**bold**`, `_italic_`, `` `code` `` and ``` fenced code blocks
// inside decrypted message bodies — rendered WITHOUT any composer
// change, so old clients simply see the raw markers.
//
// Security model (same invariant as media/syntax-highlight.js):
// every character that can become text goes through escapeHtml (or
// linkifyHtml, which escapes internally); tags and attributes are
// only ever fixed strings from this module. Hostile markup can
// therefore never become markup — the worst a message can do to the
// renderer is make itself look bold.
//
// Pipeline per message:
//   1. fenced code blocks (line-start ```) are pulled out first and
//      highlighted through media/syntax-highlight.js — reuse, not a
//      second highlighter;
//   2. the prose between fences is tokenized by one master regex
//      (inline code, bold+italic, bold, URL, italic) — leftmost
//      match wins, alternatives listed in priority order;
//   3. emphasis spans recurse into the same tokenizer with a depth
//      cap, so `**see https://x.com**` links inside bold;
//   4. plain spans go through core/utils linkifyHtml unchanged, so
//      link behaviour is byte-identical for marker-free text.
//
// Deliberate simplifications — documented so nobody "fixes" them
// into something unsafer:
//   - emphasis never matches inside code spans or fenced blocks, and
//     never opens/closes across them;
//   - `_` respects word boundaries, so snake_case names stay literal;
//   - only `***` runs are special-cased (bold+italic); `__`/`___`
//     runs are not;
//   - unclosed markers stay literal text;
//   - above MAX_HIGHLIGHT_CHARS characters the whole message is
//     escaped + linkified only, so a pathological paste cannot
//     stall the render.
// ============================================================

import { escapeHtml, linkifyHtml } from '../core/utils.js';
import { highlightSource, fenceLanguage, MAX_HIGHLIGHT_CHARS } from '../media/syntax-highlight.js';
import { classifyHostname } from './link-safety.js';

// R6.5: every link this module renders gets a hostname chip, and
// suspicious hosts (punycode / near-misses of known domains) get a
// delegated confirmation instead of click-to-navigate. linkifyHtml
// itself stays generic — the policy lives here.
const LINK_OPTS = {
  hostChip: true,
  suspiciousHosts: (hostname) => classifyHostname(hostname) !== null,
};

// Nesting cap: emphasis recursion stops here instead of walking an
// adversarial pile of markers to the bottom of the call stack.
const MAX_EMPHASIS_DEPTH = 3;

// One tokenizer for prose. Named groups; the order below is the
// priority order for matches starting at the same position:
//   code  — a backtick pair wins over anything it contains;
//   bold3 — must be tried before bold, or `***x***` is eaten by the
//           `**` rule and leaves a stray `*`;
//   bold  — `**` pairs, content must start and end non-space;
//   url   — the exact URL shape core/utils uses, so a URL is never
//           chopped in half by an emphasis rule (the span is handed
//           back to linkifyHtml, which trims trailing punctuation);
//   italic — `_x_` with word-boundary context. No lookbehind: Safari
//           before 16.4 lacks it, and the app targets browsers.
//
// Each alternative is a regex literal joined via .source: patterns
// containing quotes/backticks need no string escaping, which is the
// bug class that is easiest to reintroduce here.
const RE_CODE = /(?<code>`[^`\n]+`)/;
const RE_BOLD3 = /(?<bold3>\*\*\*(?=\S)(?<bold3Text>[\s\S]*?\S)\*\*\*(?!\*))/;
const RE_BOLD = /(?<bold>\*\*(?=\S)(?<boldText>[\s\S]*?\S)\*\*(?!\*))/;
const RE_URL = /(?<url>\b(?:https?:\/\/|www\.)[^\s<>"']+)/;
const RE_ITALIC = /(?<italic>(?:^|[^\w])_(?<italicText>[^_\n]+)_(?:$|[^\w]))/;
// R6.2: @username tokens (left context char captured, re-emitted escaped —
// same no-lookbehind style as italic). Only present in the regex when a
// member index is supplied; the name must resolve to a member to become a
// chip, otherwise the token stays plain escaped text.
const RE_MENTION = /(?<mention>(?:^|[^\w])@(?<mentionName>[a-zA-Z0-9_]+))/;

const MASTER_RE = new RegExp(
  [RE_CODE.source, RE_BOLD3.source, RE_BOLD.source, RE_URL.source, RE_ITALIC.source].join('|'),
  'g'
);

/**
 * The mention-aware variant of MASTER_RE, built per render when a member
 * index is present. Mention sits after url (a URL swallows any @ inside it)
 * and before italic. The index is not part of the regex itself — it only
 * decides whether a matched token becomes a chip.
 */
function mentionRegex() {
  return new RegExp(
    [RE_CODE.source, RE_BOLD3.source, RE_BOLD.source, RE_URL.source, RE_MENTION.source, RE_ITALIC.source].join('|'),
    'g'
  );
}

/**
 * The next ``` that starts a line, or -1.
 */
function findFenceStart(text, from) {
  let pos = from;
  while (pos < text.length) {
    const idx = text.indexOf('```', pos);
    if (idx === -1) return -1;
    if (idx === 0 || text[idx - 1] === '\n') return idx;
    pos = idx + 3;
  }
  return -1;
}

/**
 * Render one fenced code block starting at `fenceStart` (a line-start
 * ```). The fences themselves are not emitted — like Markdown, they
 * are markers, not text. The info string picks the language through
 * fenceLanguage(); unknown or missing languages fall back to plain
 * escaped text. An unclosed fence swallows the rest of the message.
 *
 * @returns {{ html: string, end: number }} highlighted HTML and the
 *   index to resume scanning at (just past the closing fence line).
 */
function renderFence(text, fenceStart) {
  const openEnd = text.indexOf('\n', fenceStart);
  const openEndSafe = openEnd === -1 ? text.length : openEnd;
  const info = text.slice(fenceStart + 3, openEndSafe).trim().split(/\s+/)[0].toLowerCase();
  const lang = fenceLanguage(info);

  const contentStart = openEndSafe === text.length ? text.length : openEndSafe + 1;

  // Closing fence: the next line that starts with ```.
  let closeStart = -1;
  let pos = contentStart;
  while (pos <= text.length) {
    if (text.startsWith('```', pos) && (pos === 0 || text[pos - 1] === '\n')) {
      closeStart = pos;
      break;
    }
    if (pos >= text.length) break;
    const nl = text.indexOf('\n', pos);
    pos = nl === -1 ? text.length : nl + 1;
  }

  const inner = text.slice(contentStart, closeStart === -1 ? text.length : closeStart);
  const innerHtml = lang ? highlightSource(inner, lang) : escapeHtml(inner);

  // Resume just past the closing fence line (or at the end of the
  // message when the fence never closes).
  let end = text.length;
  if (closeStart !== -1) {
    const closeEnd = text.indexOf('\n', closeStart);
    end = closeEnd === -1 ? text.length : closeEnd;
  }

  return { html: `<pre class="chat-code-block"><code>${innerHtml}</code></pre>`, end };
}

/**
 * Tokenize one fence-free chunk of prose (depth 0 at the top level).
 * Plain spans keep the exact historical pipeline (linkifyHtml). `re` is
 * MASTER_RE or its mention-aware variant; `memberIndex` (Map of lowercase
 * username -> {id, username}) decides whether a matched @token is a chip.
 */
function formatProse(text, depth, memberIndex, re) {
  if (!text) return '';
  if (depth >= MAX_EMPHASIS_DEPTH) return linkifyHtml(text, LINK_OPTS);

  let out = '';
  let cursor = 0;
  let match;

  re.lastIndex = 0;
  while ((match = re.exec(text)) !== null) {
    if (match.index > cursor) out += linkifyHtml(text.slice(cursor, match.index), LINK_OPTS);

    const groups = match.groups;
    if (groups.code !== undefined) {
      // The backticks are markers, not content: emit the inside only.
      out += `<code class="chat-code">${escapeHtml(groups.code.slice(1, -1))}</code>`;
    } else if (groups.bold3 !== undefined) {
      out += `<strong><em>${formatProse(groups.bold3Text, depth + 1, memberIndex, re)}</em></strong>`;
    } else if (groups.bold !== undefined) {
      out += `<strong>${formatProse(groups.boldText, depth + 1, memberIndex, re)}</strong>`;
    } else if (groups.url !== undefined) {
      out += linkifyHtml(match[0], LINK_OPTS);
    } else if (groups.mention !== undefined) {
      // Mention: re-emit the captured left context char, then a chip when
      // the name resolves to a member, else plain escaped text.
      const span = groups.mention;
      const at = span.indexOf('@');
      out += escapeHtml(span.slice(0, at));
      const hit = memberIndex?.get(groups.mentionName.toLowerCase());
      out += hit
        ? `<span class="chat-mention" data-user-id="${hit.id}">@${escapeHtml(hit.username)}</span>`
        : escapeHtml(`@${groups.mentionName}`);
    } else {
      // Italic: the match carries one context character on each side
      // (captured, not lookbehind). Re-emit both around the emphasis.
      const span = groups.italic;
      const first = span.indexOf('_');
      const last = span.lastIndexOf('_');
      out += escapeHtml(span.slice(0, first));
      out += `<em>${formatProse(groups.italicText, depth + 1, memberIndex, re)}</em>`;
      out += escapeHtml(span.slice(last + 1));
    }

    // The regex is shared with the recursive calls (each nested call resets
    // lastIndex to 0), so never trust lastIndex here: re-arm it from THIS
    // match's own extent. Without that, the outer loop re-matched the
    // same span forever and grew `out` without bound.
    const next = match.index + match[0].length;
    re.lastIndex = match[0].length === 0 ? Math.max(next, cursor + 1) : next;
    cursor = re.lastIndex;
  }

  out += linkifyHtml(text.slice(cursor), LINK_OPTS);
  return out;
}

/**
 * Format decrypted message text for a bubble or text-card body.
 *
 * @param {string|null} raw  the decrypted plaintext (may contain markers)
 * @param {object} [opts]
 * @param {Map|null} [opts.memberIndex] lowercase-username -> {id, username};
 *   when present, @username tokens resolving to a member render as chips
 *   (R6.2). Absent: byte-identical behaviour to before mentions existed.
 * @returns {string} escaped HTML with fixed formatting tags; empty for
 *   empty input, and linkify-only for pathological lengths.
 */
export function formatMessageHtml(raw, { memberIndex = null } = {}) {
  const text = raw == null ? '' : String(raw);
  if (!text) return '';

  // Pathological input: escaping and linkifying only. Matches the
  // highlighter's own stall guard rather than inventing a second cap.
  if (text.length > MAX_HIGHLIGHT_CHARS) return linkifyHtml(text, LINK_OPTS);

  const re = memberIndex ? mentionRegex() : MASTER_RE;
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const fenceStart = findFenceStart(text, cursor);
    if (fenceStart === -1) {
      out += formatProse(text.slice(cursor), 0, memberIndex, re);
      break;
    }
    if (fenceStart > cursor) out += formatProse(text.slice(cursor, fenceStart), 0, memberIndex, re);
    const fence = renderFence(text, fenceStart);
    out += fence.html;
    // fence.end is always > cursor (the opening fence alone advances
    // at least 3 characters), so this loop always makes progress.
    cursor = fence.end;
  }

  return out;
}