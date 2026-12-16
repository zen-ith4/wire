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

function stripComments(src) {
  // Comments are not user-facing: strip block comments first, then
  // line comments (apostrophes in prose would otherwise pair up
  // across lines and swallow comment text as "literals").
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

function literalsOf(stripped) {
  const out = [];
  const re = /`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
  let m;
  while ((m = re.exec(stripped))) out.push({ raw: m[0], index: m.index });
  return out;
}

function looksUserFacing(entry, stripped) {
  const v = entry.raw.slice(1, -1);
  if (v.length <= 3) return false;
  if (!v.includes(' ')) return false;
  if (/<[a-z>]/.test(v) || /<!/.test(v)) return false;
  if (NOISE.test(v)) return false;
  // Developer-facing logs and thrown errors are not user-facing.
  const pre = stripped.slice(Math.max(0, entry.index - 120), entry.index);
  if (/console\.|debug|throw new Error\(|throw Error\(/.test(pre)) return false;
  // Server-protocol strings compared with !==/=== are not rendered.
  if (/(!==|===)\s*$/.test(pre)) return false;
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
  if (!/[A-Za-z]/.test(wordsAfter)) return false;
  if (!SENTENCE.test(v)) return false;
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
  'public/js/settings/theme.js'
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
  const stripped = stripComments(src);
  const hits = literalsOf(stripped).filter((e) => looksUserFacing(e, stripped));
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