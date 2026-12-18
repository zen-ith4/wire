#!/usr/bin/env node
// scripts/i18n-remaining.mjs
//
// Roadmap R5.3 progress meter. Strings are hardcoded in template
// literals across ~135 files, so extraction happens by surface in
// waves; this script makes the progress measurable: per file it
// counts the string literals that still look like hardcoded
// user-facing English sentences (i.e. what wave extraction has
// left), and prints a total.
//
// The heuristic is deliberately approximate — a literal counts when
// it contains a space and looks like prose (starts with a capital or
// has a capital mid-string), is longer than 3 chars, contains no
// HTML tags, is not a selector/class/URL/id, and is not a
// console/log string. Placeholders (${...}) inside the literal do
// not exclude it: a parametrized sentence is still user-facing.
//
// Usage:
//   node scripts/i18n-remaining.mjs            # all of public/js
//   node scripts/i18n-remaining.mjs public/js/core/auth.js

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const JS_ROOT = path.join(ROOT, 'public', 'js');

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (ent.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const SENTENCE = /\b[A-Z][a-z]+(?:'|\b)/;
const NOISE = /^(https?:|\/|\.\.|#|\.[a-z-]+$|\[[a-z-]+\][a-z-]*$|\.?[a-z][a-z0-9_-]*$)/i;

// ---- JS scanner ----------------------------------------------------
// One pass over a source file: strips comments, collects string and
// template literals (the meter's unit of work) and skips regex
// literals, so quotes inside them never break string pairing. A
// regex-based approach cannot do this safely: string literals may
// contain "/*" or "//" (URL patterns, bidi control chars, regex
// source), and blindly stripping from the first "/*" to the next "*/"
// eats real code — and its literals — along with the comment.
// Regex-vs-division is decided from the last significant character,
// which is accurate enough for a progress heuristic.
function scanJs(src) {
  const n = src.length;
  const chunks = [];
  const literals = [];
  let len = 0;
  let prev = ''; // last significant (non-whitespace) character
  let i = 0;

  const add = (s) => { len += s.length; chunks.push(s); };
  const sig = (ch) => { if (!/\s/.test(ch)) prev = ch; };
  const regexOk = () => prev !== '' && '([!=:=+-*/%<>~^&|?{};,'.includes(prev);

  function skipLineComment() {
    while (i < n && src[i] !== '\n') i++;
  }

  function skipBlockComment() {
    i += 2;
    while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
    i += 2;
  }

  function skipRegex() {
    i++; // opening /
    let inClass = false;
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') { i += 2; continue; }
      if (inClass) {
        if (ch === ']') inClass = false;
      } else if (ch === '[') {
        inClass = true;
      } else if (ch === '/') {
        i++;
        break;
      }
      i++;
    }
    while (i < n && /[gimsuy]/.test(src[i])) i++; // flags
  }

  function scanString(quote) {
    const start = i;
    i++;
    while (i < n && src[i] !== quote) {
      if (src[i] === '\\') i++;
      i++;
    }
    i++; // closing quote (or EOF)
    return src.slice(start, i);
  }

  function scanTemplate() {
    const start = i;
    i++; // opening `
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { i++; break; }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        let depth = 1;
        while (i < n && depth > 0) {
          const c = src[i];
          if (c === '{') { depth++; i++; }
          else if (c === '}') { depth--; i++; }
          else if (c === '"' || c === "'") { scanString(c); sig(c); }
          else if (c === '`') { scanTemplate(); }
          else if (c === '/' && regexOk()) { skipRegex(); }
          else { sig(c); i++; }
        }
        // The interpolation advanced past its closing }, so do NOT run
        // the outer i++ below — otherwise the next character (often the
        // template's closing backtick) gets skipped and the scan runs
        // away to the next backtick in the file.
        continue;
      }
      sig(ch);
      i++;
    }
    return src.slice(start, i);
  }

  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      skipLineComment();
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      skipBlockComment();
      continue;
    }
    if (c === '/' && regexOk()) {
      skipRegex();
      add('/'); // placeholder: keeps indices aligned, cannot pair quotes
      sig(')');
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const raw = c === '`' ? scanTemplate() : scanString(c);
      literals.push({ raw, index: len });
      add(raw);
      continue;
    }
    sig(c);
    add(c);
    i++;
  }

  return { code: chunks.join(''), literals };
}

function looksUserFacing(entry, stripped) {
  const v = entry.raw.slice(1, -1);
  if (v.length <= 3) return false;
  if (!v.includes(' ')) return false;
  if (/<[a-z>]/.test(v) || /<!/.test(v)) return false;
  if (NOISE.test(v)) return false;
  // Developer-facing logs, thrown errors and internal error plumbing
  // (Error-subclass constructors, reject(new Error(...)) in helpers
  // with no UI consumer) are not user-facing. The window is wide
  // enough to cover multi-line super() calls with concatenated
  // templates; the regex still requires the literal to sit directly
  // after super(/new Error(, so widening cannot hide real prose.
  const pre = stripped.slice(Math.max(0, entry.index - 400), entry.index);
  if (/console\.|debug|throw new Error\(|throw Error\(/.test(pre)) return false;
  // Error-subclass constructors: super(`msg`) or super(`a` + 'b').
  const STR = '(?:`[^`]*`|\'[^\']*\'|"[^"]*")';
  if (new RegExp(`super\\(\\s*(?:${STR}(?:\\s*\\+\\s*)?)*\\s*$`).test(pre)) return false;
  if (/reject\((?:[A-Za-z_$][\w$?.]*\s*\|\|\s*)?new Error\(\s*$/.test(pre)) return false;
  // Server-protocol strings compared with !==/=== are not rendered.
  if (/(!==|===)\s*$/.test(pre)) return false;
  // Log-only strings: when a console.* call consumes the value within
  // two lines, the literal is diagnostic, not UI.
  const afterWindow = stripped.slice(entry.index + entry.raw.length, entry.index + entry.raw.length + 160);
  const at = afterWindow.search(/console\./);
  if (at !== -1 && afterWindow.slice(0, at).split('\n').length <= 2) return false;
  // Wire-format / auth-header fragments are not prose.
  if (/^Bearer /.test(v)) return false;
  // Prose never starts with a code delimiter — such fragments are
  // comment-stripping artifacts (apostrophes pairing across lines).
  if (/^[,}\])]/.test(v)) return false;
  // Computed display values are not prose: interpolations carrying
  // only units/punctuation ("${n} KB", "${n}%", "${h}:${m}"), CSS
  // transform fragments ("scale(${...})"), or fragments that are
  // pure expression soup (comment-stripping artifacts).
  const wordsAfter = v.replace(/\$\{[^}]*\}/g, '');
  if (/^\$\{/.test(v) && !/[A-Za-z]{3,}/.test(wordsAfter)) return false;
  if (/^[a-z-]+\(\$\{[^}]*\}\)$/.test(v)) return false;
  // CSS class templates (" chat-sender--c${n}"): BEM-style names
  // (a-z with -- blocks) are class lists, not prose.
  if (/^\s*[a-z][a-z0-9_-]*(--[a-z0-9_-]+)+\s*$/.test(wordsAfter)) return false;
  if (!/[A-Za-z]/.test(wordsAfter)) return false;
  // Prose test on the skeleton with interpolations removed: an
  // interpolation like `width="${Number(received.w)}"` contains code
  // identifiers ("Number"), not English words, and must not make the
  // literal look like a sentence.
  if (!SENTENCE.test(wordsAfter)) return false;
  return true;
}

const targets = process.argv[2]
  ? (fs.statSync(path.resolve(ROOT, process.argv[2])).isDirectory()
      ? walk(path.resolve(ROOT, process.argv[2]))
      : [path.resolve(ROOT, process.argv[2])])
  : walk(JS_ROOT);

// Files whose remaining "prose-like" literals are deliberately NOT
// translated — listed here so the meter keeps measuring real work.
const INTENTIONAL = new Set([
  // Theme/accent/background preset names are product names
  // ("Deep Space", "Accent Flow", "Glass"…); the font stacks are CSS
  // values. Localizing them would rename the product's presets.
  'public/js/settings/theme.js',
  // dm-unencrypted.js: '🎤 Voice message' and '📎 Attachment' are
  // fixed strings the server writes for voice/file rows without a
  // caption. They pass through unmarked so translating them would
  // put "Not encrypted" logic on every encrypted file (see
  // tests/dm-unencrypted-row.test.mjs, "list preview: the labels the
  // server writes…").
  'public/js/chat/dm-unencrypted.js'
]);

const skip = (p) =>
  p.includes(`${path.sep}vendor${path.sep}`) ||
  p.includes(`${path.sep}js${path.sep}i18n${path.sep}`) ||
  p.endsWith(path.join('core', 'i18n.js')) ||
  INTENTIONAL.has(p.replace(ROOT + path.sep, ''));

let total = 0;
const rows = [];
for (const file of targets.sort()) {
  if (!file.endsWith('.js') || skip(file)) continue;
  const src = fs.readFileSync(file, 'utf8');
  const { code: stripped, literals } = scanJs(src);
  const hits = literals.filter((e) => looksUserFacing(e, stripped));
  if (hits.length) {
    rows.push([path.relative(ROOT, file), hits]);
    total += hits.length;
  }
}

for (const [file, hits] of rows.sort((a, b) => b[1].length - a[1].length)) {
  console.log(String(hits.length).padStart(5) + '  ' + file);
}
console.log('\nTOTAL remaining user-facing literals: ' + total +
  ' across ' + rows.length + ' files');