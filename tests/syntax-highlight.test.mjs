// tests/syntax-highlight.test.mjs
//
// Unit tests for public/js/media/syntax-highlight.js — the preview
// highlighter used by the text-preview card (DM attachments) and the
// group text-preview card.
//
//   - language detection: extension first, MIME as a secondary hint,
//     plain fallback for anything unknown;
//   - every required language highlights keywords / strings / comments /
//     numbers / operators, and the highlighted text is ALWAYS a byte-exact
//     round trip of the source (only <, > and & get escaped);
//   - Markdown fenced blocks recurse into their fenced language;
//   - the size cap falls back to plain escaped text;
//   - script/HTML content is escaped to inert text, never emitted as tags.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    detectLanguage,
    highlightSource,
    MAX_HIGHLIGHT_CHARS,
} from '../public/js/media/syntax-highlight.js';

/** Strip every tag from highlighted output, then unescape the three
 *  characters the highlighter escapes. The result must equal the source:
 *  highlighting may only add spans, never lose or alter a character. */
function roundTrip(text, language) {
    const html = highlightSource(text, language);
    const plain = html
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
    return { html, plain };
}

function assertPlain(text, language, label) {
    const { html, plain } = roundTrip(text, language);
    assert.equal(plain, text, `${label}: text must survive byte-for-byte`);
    assert.doesNotMatch(html, /class="hl-/, `${label}: no highlight spans expected`);
}

test('detectLanguage: the extension decides, case-insensitively', () => {
    const cases = [
        ['a.js', 'js'], ['a.mjs', 'js'], ['a.cjs', 'js'],
        ['a.ts', 'js'], ['a.tsx', 'js'], ['a.jsx', 'js'], ['a.mts', 'js'], ['a.cts', 'js'],
        ['a.py', 'py'], ['a.pyi', 'py'],
        ['a.sh', 'sh'], ['a.bash', 'sh'], ['a.zsh', 'sh'], ['a.ksh', 'sh'],
        ['a.c', 'c'], ['a.h', 'c'], ['a.hpp', 'c'], ['a.hppxx', null],
        ['a.cpp', 'c'], ['a.cc', 'c'], ['a.cxx', 'c'], ['a.c++', 'c'],
        ['a.rs', 'rust'],
        ['a.go', 'go'],
        ['a.java', 'java'],
        ['a.json', 'json'], ['a.jsonc', 'json'],
        ['a.html', 'markup'], ['a.htm', 'markup'], ['a.xhtml', 'markup'],
        ['a.xml', 'markup'], ['a.svg', 'markup'],
        ['a.css', 'css'], ['a.scss', 'css'], ['a.sass', 'css'], ['a.less', 'css'],
        ['a.yaml', 'yaml'], ['a.yml', 'yaml'],
        ['a.toml', 'toml'],
        ['a.sql', 'sql'],
        ['a.md', 'md'], ['a.markdown', 'md'], ['a.mdx', 'md'],
        ['A.JS', 'js'], ['A.PY', 'py'], ['UPPER.CPP', 'c'],
    ];
    for (const [name, expected] of cases) {
        assert.equal(detectLanguage(name), expected, `${name} -> ${expected}`);
    }
});

test('detectLanguage: MIME is the fallback, unknown -> null', () => {
    assert.equal(detectLanguage('a', 'application/json'), 'json');
    assert.equal(detectLanguage('a', 'text/x-python'), 'py');
    assert.equal(detectLanguage('a', 'application/x-sh'), 'sh');
    assert.equal(detectLanguage('a', 'text/html; charset=utf-8'), 'markup');
    assert.equal(detectLanguage('a', 'application/yaml'), 'yaml');
    assert.equal(detectLanguage('a', 'text/toml'), 'toml');
    assert.equal(detectLanguage('a', 'text/x-sql'), 'sql');
    // Extension wins over a conflicting MIME.
    assert.equal(detectLanguage('a.js', 'application/octet-stream'), 'js');
    // Unknown extension + unknown (or missing) MIME -> no language.
    assert.equal(detectLanguage('a', 'text/plain'), null);
    assert.equal(detectLanguage('a'), null);
    assert.equal(detectLanguage(null), null);
    assert.equal(detectLanguage('a.pyx', 'text/x-python'), 'py');
    assert.equal(detectLanguage('archive.zip'), null);
    assert.equal(detectLanguage('archive.zip', 'application/zip'), null);
});

const JS = `const x = 1; // comment
function foo(a) { return \`t\${a}b\` + "dq" + 'sq'; }
let y = 0x1f; const ok = true;`;

test('js: keywords, strings, comments, numbers, functions, operators', () => {
    const out = highlightSource(JS, 'js');
    assert.match(out, /<span class="hl-keyword">const<\/span>/);
    assert.match(out, /<span class="hl-keyword">function<\/span>/);
    assert.match(out, /<span class="hl-keyword">return<\/span>/);
    assert.match(out, /<span class="hl-keyword">let<\/span>/);
    assert.match(out, /<span class="hl-number">1<\/span>/);
    assert.match(out, /<span class="hl-number">0x1f<\/span>/);
    assert.match(out, /<span class="hl-keyword">true<\/span>/);
    assert.match(out, /<span class="hl-comment">\/\/ comment<\/span>/);
    assert.match(out, /<span class="hl-string">"dq"<\/span>/);
    assert.match(out, /<span class="hl-string">'sq'<\/span>/);
    assert.match(out, /<span class="hl-function">foo<\/span>/);
    assert.match(out, /<span class="hl-operator">=<\/span>/);
    assert.equal(roundTrip(JS, 'js').plain, JS);
});

const PY = `def greet(name):
    # a comment
    greeting = f"hello {name}"
    return greeting`;

test('py: keywords, strings, comments, function call', () => {
    const out = highlightSource(PY, 'py');
    assert.match(out, /<span class="hl-keyword">def<\/span>/);
    assert.match(out, /<span class="hl-keyword">return<\/span>/);
    assert.match(out, /<span class="hl-comment">#[^\n]*<\/span>/);
    assert.match(out, /<span class="hl-function">greet<\/span>/);
    // The f-string's contents land in a string span (the f prefix itself
    // is plain text — the highlighter does not know f-string prefixes).
    assert.match(out, /<span class="hl-string">[^<]*hello[^<]*<\/span>/);
    assert.equal(roundTrip(PY, 'py').plain, PY);
});

const SH = `#!/bin/bash
# comment line
if [ -f "$file" ]; then
  echo "done"
  echo $file
fi`;

test('sh: shebang/comment lines, strings, variables, keywords', () => {
    const out = highlightSource(SH, 'sh');
    assert.match(out, /<span class="hl-comment">#!\/bin\/bash<\/span>/);
    assert.match(out, /<span class="hl-comment">#[^\n]*<\/span>/);
    assert.match(out, /<span class="hl-keyword">if<\/span>/);
    assert.match(out, /<span class="hl-keyword">fi<\/span>/);
    // "$file" is one quoted string; the unquoted $file is a variable.
    assert.match(out, /<span class="hl-string">"\$file"<\/span>/);
    assert.match(out, /<span class="hl-function">\$file<\/span>/);
    assert.match(out, /<span class="hl-string">"done"<\/span>/);
    assert.equal(roundTrip(SH, 'sh').plain, SH);
});

const CPP = `#include <stdio.h>
int main(void) {
    // comment
    printf("hello %d\\n", 42);
    return 0;
}`;

test('cpp: preprocessor directives, keywords, strings, comments', () => {
    // 'c' is the highlighter's key for the whole C/C++ family
    // (detectLanguage maps .cpp/.cc/.cxx/.h/.hpp to it).
    const out = highlightSource(CPP, 'c');
    assert.match(out, /<span class="hl-keyword">#include<\/span>/);
    assert.match(out, /<span class="hl-keyword">int<\/span>/);
    assert.match(out, /<span class="hl-keyword">return<\/span>/);
    assert.match(out, /<span class="hl-comment">\/\/ comment<\/span>/);
    assert.match(out, /<span class="hl-string">"hello %d\\n"<\/span>/);
    assert.match(out, /<span class="hl-number">42<\/span>/);
    assert.equal(roundTrip(CPP, 'c').plain, CPP);
});

const JSON_SRC = '{"name": "demo", "count": 42, "ok": true, "items": [1, 2.5]}';

test('json: keys, strings, numbers, literals', () => {
    const out = highlightSource(JSON_SRC, 'json');
    assert.match(out, /<span class="hl-function">"name"<\/span>/);
    assert.match(out, /<span class="hl-string">"demo"<\/span>/);
    assert.match(out, /<span class="hl-number">42<\/span>/);
    assert.match(out, /<span class="hl-keyword">true<\/span>/);
    assert.equal(roundTrip(JSON_SRC, 'json').plain, JSON_SRC);
});

const MD = `# Title

Some **bold** text.

\`\`\`js
const x = 1; // comment
\`\`\`

\`\`\`
plain fenced block
\`\`\`
`;

test('md: headings, inline code, fenced blocks recurse into their language', () => {
    const out = highlightSource(MD, 'md');
    assert.match(out, /<span class="hl-keyword"># Title<\/span>/);
    assert.match(out, /<span class="hl-function">\*\*bold\*\*<\/span>/);
    // Inside the fence: JS highlighting.
    assert.match(out, /<span class="hl-keyword">const<\/span>/);
    assert.match(out, /<span class="hl-comment">\/\/ comment<\/span>/);
    // The fence markers themselves are comment-coloured.
    assert.match(out, /<span class="hl-comment">```js<\/span>/);
    assert.match(out, /<span class="hl-comment">```<\/span>/);
    // An UNKNOWN-fence block stays plain: none of its content lands in a
    // highlight span.
    const spans = [...out.matchAll(/<span class="hl-[a-z]+">([^<]*)<\/span>/g)].map((m) => m[1]);
    assert.ok(!spans.some((s) => s.includes('plain fenced block')), 'unknown-fence content stays unhighlighted');
    assert.equal(roundTrip(MD, 'md').plain, MD);
});

test('unknown language: plain escaped text, never spans', () => {
    const src = 'const x = "<b>hi</b>";';
    assertPlain(src, null, 'null language');
    assertPlain(src, 'brainfuck', 'unknown language');
});

test('html/script content is escaped to inert text', () => {
    const src = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const { html, plain } = roundTrip(src, null);
    assert.equal(plain, src, 'the escaped output decodes back to the source');
    // No raw tags survive: every "<" is escaped, so nothing can execute.
    assert.ok(!html.includes('<script'), 'no raw <script> in the output');
    assert.ok(!html.includes('<img'), 'no raw <img> in the output');
    assert.ok(html.includes('&lt;script&gt;'), 'the script tag is escaped');
    // And a .txt file never gets highlight spans at all.
    assert.doesNotMatch(html, /class="hl-/);
});

test('markup (html/xml): tags, attributes and strings are highlighted', () => {
    const src = '<div class="a">hi<!-- c --></div>';
    const out = highlightSource(src, 'markup');
    assert.match(out, /<span class="hl-tag">&lt;div<\/span>/);
    assert.match(out, /<span class="hl-function">class<\/span>/);
    assert.match(out, /<span class="hl-string">"a"<\/span>/);
    assert.match(out, /<span class="hl-comment">&lt;!-- c --&gt;<\/span>/);
    assert.equal(roundTrip(src, 'markup').plain, src);
});

test('yaml/toml/sql/css basics', () => {
    const yaml = highlightSource('key: value\nlist:\n  - a\nflag: true\n# comment', 'yaml');
    assert.match(yaml, /<span class="hl-function">key<\/span>/);
    assert.match(yaml, /<span class="hl-keyword">true<\/span>/);
    assert.match(yaml, /<span class="hl-comment">#[^\n]*<\/span>/);

    const toml = highlightSource('[section]\nkey = "v"\nnum = 1', 'toml');
    assert.match(toml, /<span class="hl-string">"v"<\/span>/);
    assert.match(toml, /<span class="hl-number">1<\/span>/);

    const sql = highlightSource('SELECT a FROM t WHERE x = 1;', 'sql');
    assert.match(sql, /<span class="hl-keyword">SELECT<\/span>/);
    assert.match(sql, /<span class="hl-keyword">FROM<\/span>/);
    assert.match(sql, /<span class="hl-number">1<\/span>/);

    const css = highlightSource('.a { color: red; background: #fff; }', 'css');
    assert.match(css, /<span class="hl-tag">\.a<\/span>/);
    assert.match(css, /<span class="hl-function">color<\/span>/);
    assert.match(css, /<span class="hl-number">#fff<\/span>/);

    const rust = highlightSource('fn main() { let x = "a"; }', 'rust');
    assert.match(rust, /<span class="hl-keyword">fn<\/span>/);
    assert.match(rust, /<span class="hl-keyword">let<\/span>/);
    assert.match(rust, /<span class="hl-string">"a"<\/span>/);

    const go = highlightSource('func main() {\n    fmt.Println("hi")\n}', 'go');
    assert.match(go, /<span class="hl-keyword">func<\/span>/);
    assert.match(go, /<span class="hl-string">"hi"<\/span>/);

    const java = highlightSource('int x = 1; String s = "a"; // c', 'java');
    assert.match(java, /<span class="hl-keyword">int<\/span>/);
    assert.match(java, /<span class="hl-string">"a"<\/span>/);
    assert.match(java, /<span class="hl-comment">\/\/ c<\/span>/);
});

test('over-cap text falls back to plain escaped text', () => {
    const big = 'const a = 1;\n'.repeat(Math.ceil(MAX_HIGHLIGHT_CHARS / 13) + 1);
    assert.ok(big.length > MAX_HIGHLIGHT_CHARS);
    const out = highlightSource(big, 'js');
    assert.doesNotMatch(out, /class="hl-/, 'over-cap text gets no highlight spans');
    assert.equal(out.length, big.length, 'the escaped text is the same length');
    // Exactly at the cap: still highlighted (no spans for plain letters,
    // but the scan ran).
    const exact = highlightSource('a'.repeat(MAX_HIGHLIGHT_CHARS), 'js');
    assert.doesNotMatch(exact, /class="hl-/);
    assert.equal(exact, 'a'.repeat(MAX_HIGHLIGHT_CHARS));
    // Just over the cap: plain too.
    const over = highlightSource('a'.repeat(MAX_HIGHLIGHT_CHARS + 1), 'js');
    assert.equal(over.length, MAX_HIGHLIGHT_CHARS + 1);
});

test('empty and degenerate inputs', () => {
    assert.equal(highlightSource('', 'js'), '');
    assert.equal(highlightSource('', null), '');
    assert.equal(highlightSource(null, 'js'), '');
    // Unterminated constructs must not hang or eat the rest of the file.
    const unterminated = highlightSource('const s = "open\n/* comment', 'js');
    assert.equal(
        unterminated.replace(/<[^>]*>/g, ''),
        'const s = "open\n/* comment',
        'unterminated string/comment still round-trips'
    );
    // Unterminated fence: everything after the opening fence is code.
    const fence = highlightSource('# t\n```js\nconst x = 1;\n', 'md');
    assert.match(fence, /<span class="hl-keyword">const<\/span>/);
    assert.equal(roundTrip('# t\n```js\nconst x = 1;\n', 'md').plain, '# t\n```js\nconst x = 1;\n');
});