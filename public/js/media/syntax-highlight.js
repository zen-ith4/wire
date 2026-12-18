// ============================================================
// Lightweight syntax highlighting for text-file previews
// ------------------------------------------------------------
// Used by the text-file preview cards (media/text-preview.js via
// media/attachments.js) and the group text-preview card
// (chat/group-attachments.js). Every character of the source is
// escaped before it is wrapped in a span, so the output is inert
// HTML: highlighting can never execute or inject anything.
//
// Design constraints:
//  - the language is detected from the file EXTENSION, with the MIME
//    type as a secondary hint (detectLanguage);
//  - over MAX_HIGHLIGHT_CHARS characters the text is returned plain
//    (escaped) instead of highlighted — a pathological file must not
//    stall the UI;
//  - an unknown language falls back to plain escaped text;
//  - Markdown fenced code blocks recurse into the fenced language;
//  - no DOM, no dependencies: every helper is pure, so the module is
//    unit-testable under node:test.
//
// The scanner walks the text once with a single combined regex built
// from per-language rule sets (first matching rule wins, in rule
// order). Markdown fenced code blocks are handled separately by a
// small line scanner that recurses into the fenced language.
// ============================================================

import { extensionOf } from '../files/kinds.js';

/**
 * Above this many characters the text is emitted plain (escaped) instead
 * of highlighted. Keeps a pathological 5 MB log from stalling the render.
 */
export const MAX_HIGHLIGHT_CHARS = 250000;

/** Escape the three characters that must not appear raw in HTML text. */
function escapeHtmlText(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// Language detection
// ---------------------------------------------------------------------------

// Extension -> language key. Extension is the primary signal.
const LANG_BY_EXT = {
  js: 'js', mjs: 'js', cjs: 'js', mts: 'js', cts: 'js',
  ts: 'js', tsx: 'js', jsx: 'js',
  py: 'py', pyi: 'py', pyw: 'py',
  sh: 'sh', bash: 'sh', zsh: 'sh', ksh: 'sh',
  c: 'c', h: 'c', hpp: 'c', hxx: 'c', hh: 'c',
  cpp: 'c', cc: 'c', cxx: 'c', 'c++': 'c',
  rs: 'rust',
  go: 'go',
  java: 'java',
  json: 'json', jsonc: 'json',
  html: 'markup', htm: 'markup', xhtml: 'markup', xml: 'markup', svg: 'markup',
  css: 'css', scss: 'css', sass: 'css', less: 'css',
  yaml: 'yaml', yml: 'yaml',
  toml: 'toml',
  sql: 'sql',
  md: 'md', markdown: 'md', mdx: 'md',
};

// MIME type -> language key (secondary signal, used when the extension
// is unknown or missing).
const LANG_BY_MIME = {
  'application/javascript': 'js',
  'text/javascript': 'js',
  'application/ecmascript': 'js',
  'text/ecmascript': 'js',
  'application/typescript': 'js',
  'text/typescript': 'js',
  'application/x-typescript': 'js',
  'text/x-python': 'py',
  'application/x-python': 'py',
  'application/x-python3': 'py',
  'text/x-python3': 'py',
  'application/x-sh': 'sh',
  'text/x-sh': 'sh',
  'application/x-shellscript': 'sh',
  'text/x-shellscript': 'sh',
  'application/x-zsh': 'sh',
  'text/x-c': 'c',
  'text/x-csrc': 'c',
  'text/x-chdr': 'c',
  'text/x-c++': 'c',
  'text/x-c++src': 'c',
  'text/x-c++hdr': 'c',
  'application/x-source-c': 'c',
  'application/x-source-cpp': 'c',
  'text/x-rust': 'rust',
  'text/x-rustsrc': 'rust',
  'application/x-rust': 'rust',
  'text/x-go': 'go',
  'text/x-gosrc': 'go',
  'application/x-go': 'go',
  'text/x-java': 'java',
  'text/x-java-source': 'java',
  'application/x-java-source': 'java',
  'application/json': 'json',
  'application/ld+json': 'json',
  'text/json': 'json',
  'text/html': 'markup',
  'application/xhtml+xml': 'markup',
  'text/xml': 'markup',
  'application/xml': 'markup',
  'text/css': 'css',
  'text/x-scss': 'css',
  'text/x-sass': 'css',
  'text/x-less': 'css',
  'text/yaml': 'yaml',
  'application/yaml': 'yaml',
  'application/x-yaml': 'yaml',
  'application/toml': 'toml',
  'text/toml': 'toml',
  'application/sql': 'sql',
  'text/x-sql': 'sql',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'application/x-markdown': 'md',
};

// Fence info-string -> language key (for Markdown fenced code blocks).
const FENCE_LANGS = {
  js: 'js', javascript: 'js', node: 'js', nodejs: 'js', mjs: 'js', cjs: 'js',
  mts: 'js', cts: 'js', ts: 'js', typescript: 'js', tsx: 'js', jsx: 'jsx',
  py: 'py', python: 'py', python3: 'py', py3: 'py',
  sh: 'sh', bash: 'sh', zsh: 'sh', shell: 'sh', shellscript: 'sh',
  c: 'c', h: 'c', hpp: 'c', hxx: 'c', hh: 'c', cpp: 'c', 'c++': 'c', cc: 'c', cxx: 'c',
  rust: 'rust', rs: 'rust',
  go: 'go', golang: 'go',
  java: 'java',
  json: 'json', jsonc: 'json',
  yaml: 'yaml', yml: 'yaml',
  toml: 'toml',
  sql: 'sql',
  html: 'markup', xml: 'markup', htm: 'markup', xhtml: 'markup', svg: 'markup',
  css: 'css', scss: 'css', sass: 'css', less: 'css',
  md: 'md', markdown: 'md', mdx: 'md',
};

/**
 * Resolve a fenced-code-block info string to a language key (R6.1: chat
 * message formatting uses the same mapping the Markdown scanner uses).
 * Unknown info strings — and anything blank — return null; the caller
 * then falls back to plain escaped text.
 *
 * @param {string|null} info  the first word of the opening fence line
 * @returns {string|null} language key, or null
 */
export function fenceLanguage(info) {
  const key = String(info ?? '').trim().toLowerCase();
  return key && FENCE_LANGS[key] ? FENCE_LANGS[key] : null;
}

/**
 * Resolve a language key for a file from its extension (primary) and MIME
 * type (secondary). Returns null when neither yields a known language — the
 * caller then falls back to plain escaped text.
 *
 * @param {string|null} name  file name (extension is what matters)
 * @param {string|null} mime  MIME type (hint when the extension is unknown)
 * @returns {string|null} language key, or null
 */
export function detectLanguage(name, mime) {
  const ext = extensionOf(name);
  if (ext && LANG_BY_EXT[ext]) return LANG_BY_EXT[ext];

  if (mime) {
    const base = String(mime).split(';')[0].trim().toLowerCase();
    if (base && LANG_BY_MIME[base]) return LANG_BY_MIME[base];
    // Legacy comma-separated MIME values: try the first token.
    const first = base.split(',')[0].trim();
    if (first && LANG_BY_MIME[first]) return LANG_BY_MIME[first];
  }

  return null;
}

// ---------------------------------------------------------------------------
// Rule sets
// ---------------------------------------------------------------------------
//
// Each rule is { tag, re } where `re` is a regex SOURCE string (no outer
// group; the compiler wraps each in its own named group so the scan knows
// which token a match belongs to). Rules are tried in order and the first
// match at a position wins. Tags map to CSS classes (.hl-<tag>) defined in
// css/features/messages.css.

// Strings shared by several languages.
const RE_DQ_STRING = String.raw`"(?:\\[\s\S]|[^"\\])*"`;
const RE_SQ_STRING = String.raw`'(?:\\[\s\S]|[^'\\])*'`;
const RE_JS_TEMPLATE = String.raw`\x60(?:\\[\s\S]|[^\x60\\])*\x60`;
const RE_JS_COMMENT = String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`;
const RE_NUMBER = String.raw`\b(?:0[xX][\da-fA-F_]+|0[oO][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+\-]?\d+)?)\b`;
const RE_FUNC_CALL = String.raw`\b[A-Za-z_$][\w$]*(?=\s*\()`;
const RE_OPERATOR = String.raw`[-+*/%=<>!&|^~?:]+|\.{3}`;

const RULESETS = {
  // JavaScript / TypeScript / JSX (one family).
  js: [
    { tag: 'comment', re: RE_JS_COMMENT },
    { tag: 'string', re: `${RE_JS_TEMPLATE}|${RE_DQ_STRING}|${RE_SQ_STRING}` },
    { tag: 'keyword', re: String.raw`\b(?:abstract|and|as|asserts|async|await|break|case|catch|class|const|constructor|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|from|function|get|if|in|import|instanceof|interface|let|module|namespace|new|of|out|readonly|return|set|static|super|switch|this|throw|try|type|typeof|undefined|unique|unknown|var|void|while|with|yield|null|true|false)\b` },
    { tag: 'number', re: RE_NUMBER },
    { tag: 'function', re: RE_FUNC_CALL },
    { tag: 'operator', re: RE_OPERATOR },
  ],

  // Python.
  py: [
    { tag: 'comment', re: String.raw`#[^\n]*` },
    { tag: 'string', re: String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''|${RE_DQ_STRING}|${RE_SQ_STRING}` },
    { tag: 'keyword', re: String.raw`\b(?:and|as|assert|async|await|break|case|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|match|nonlocal|not|pass|raise|return|try|while|with|yield|None|True|False)\b|@\w+` },
    { tag: 'number', re: RE_NUMBER },
    { tag: 'function', re: String.raw`\b[A-Za-z_]\w*(?=\s*\()` },
    { tag: 'operator', re: RE_OPERATOR },
  ],

  // Shell (sh / bash / zsh / ksh). Shell variables ($VAR, ${VAR}, $1, $@)
  // get the function colour so they read as identifiers.
  sh: [
    { tag: 'comment', re: String.raw`#[^\n]*` },
    { tag: 'string', re: String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:[^'])*'` },
    { tag: 'keyword', re: String.raw`\b(?:if|then|else|elif|fi|for|do|done|while|until|case|esac|function|in|local|export|readonly|declare|return|break|continue|set|shift|source|exit|select|time)\b` },
    { tag: 'number', re: String.raw`\b\d+\b` },
    { tag: 'function', re: String.raw`\$(?:\{[^}\n]*\}|\w+|\d|[@#?*$!-])` },
    { tag: 'operator', re: RE_OPERATOR },
  ],

  // C / C++ / headers (one family).
  c: [
    { tag: 'comment', re: RE_JS_COMMENT },
    { tag: 'string', re: `R"[^"]*"|${RE_DQ_STRING}|${RE_SQ_STRING}` },
    { tag: 'keyword', re: String.raw`\b(?:auto|break|case|char|const|continue|default|do|double|else|enum|extern|float|for|goto|if|inline|int|long|register|restrict|return|short|signed|sizeof|static|struct|switch|typedef|union|unsigned|void|volatile|while|class|namespace|using|template|typename|public|private|protected|virtual|override|final|new|delete|operator|this|throw|try|catch|true|false|nullptr|and|or|not|xor|bitand|bitor|and_eq|or_eq|xor_eq)\b|#\s*(?:include|define|ifdef|ifndef|endif|if|else|elif|error|warning|pragma|line|undef)\b` },
    { tag: 'number', re: String.raw`\b(?:0[xX][\da-fA-F_]+|0[oO][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:[uUlL]{0,2}|[eE][+\-]?\d+)?)\b` },
    { tag: 'function', re: String.raw`\b[A-Za-z_]\w*(?=\s*\()` },
    { tag: 'operator', re: String.raw`[-+*/%=<>!&|^~?:]+|->|\.{3}` },
  ],

  // Rust.
  rust: [
    { tag: 'comment', re: RE_JS_COMMENT },
    { tag: 'string', re: String.raw`r#"[\s\S]*?"#|r"[^"]*"|${RE_DQ_STRING}|${RE_SQ_STRING}` },
    { tag: 'keyword', re: String.raw`\b(?:abstract|as|async|await|become|break|const|continue|crate|dyn|else|enum|fn|for|if|impl|in|let|loop|match|mod|move|mut|pub|ref|return|Self|self|struct|super|trait|type|unsafe|use|where|while|yield|true|false)\b` },
    { tag: 'number', re: String.raw`\b(?:0[xX][\da-fA-F_]+|0[oO][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+\-]?\d+)?)\b` },
    { tag: 'function', re: String.raw`\b[A-Za-z_]\w*(?=\s*\()` },
    { tag: 'operator', re: String.raw`[-+*/%=<>!&|^~?:]+|=>|::|&&|\|\||\.{2,3}` },
  ],

  // Go.
  go: [
    { tag: 'comment', re: RE_JS_COMMENT },
    { tag: 'string', re: String.raw`\x60[^\x60]*\x60|${RE_DQ_STRING}` },
    { tag: 'keyword', re: String.raw`\b(?:break|case|chan|const|continue|default|defer|else|fallthrough|for|func|go|goto|if|import|interface|map|package|range|return|select|struct|switch|type|var|true|false|nil|iota)\b` },
    { tag: 'number', re: String.raw`\b(?:0[xX][\da-fA-F_]+|0[oO][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+\-]?\d+)?)\b` },
    { tag: 'function', re: String.raw`\b[A-Za-z_]\w*(?=\s*\()` },
    { tag: 'operator', re: String.raw`[-+*/%=<>!&|^~?:]+|:=|<<|>>|&\^` },
  ],

  // Java.
  java: [
    { tag: 'comment', re: RE_JS_COMMENT },
    { tag: 'string', re: String.raw`"""[\s\S]*?"""|${RE_DQ_STRING}|${RE_SQ_STRING}` },
    { tag: 'keyword', re: String.raw`\b(?:abstract|assert|boolean|break|byte|case|catch|char|class|const|continue|default|do|double|else|enum|extends|final|for|if|implements|import|instanceof|int|interface|long|native|new|package|private|protected|public|record|return|sealed|short|static|strictfp|super|switch|synchronized|this|throw|throws|transient|try|void|volatile|while|true|false|null|var|yield)\b|@\w+` },
    { tag: 'number', re: String.raw`\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+\-]?\d+)?[fFdLl]?)\b` },
    { tag: 'function', re: String.raw`\b[A-Za-z_]\w*(?=\s*\()` },
    { tag: 'operator', re: String.raw`[-+*/%=<>!&|^~?:]+|->|\.{3}` },
  ],

  // JSON / JSONC (comments only matter for JSONC, harmless for strict JSON).
  json: [
    { tag: 'comment', re: String.raw`//[^\n]*|\/\*[\s\S]*?(?:\*\/|$)` },
    { tag: 'function', re: String.raw`"[^"\\]*(?:\\.[^"\\]*)*"(?=\s*:)` },
    { tag: 'string', re: RE_DQ_STRING },
    { tag: 'keyword', re: String.raw`\b(?:true|false|null)\b` },
    { tag: 'number', re: String.raw`(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+\-]?\d+)?)\b` },
  ],

  // HTML / XML / XHTML / SVG (case-insensitive).
  markup: [
    { tag: 'comment', re: String.raw`<!--[\s\S]*?-->` },
    { tag: 'keyword', re: String.raw`<!DOCTYPE[^>]*>|<\?[^>]*\?>` },
    { tag: 'tag', re: String.raw`</?[a-zA-Z][\w:-]*` },
    { tag: 'function', re: String.raw`[a-zA-Z_][\w:-]*(?=\s*=)` },
    { tag: 'string', re: String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'` },
  ],

  // CSS / SCSS / Less / Sass (case-insensitive).
  css: [
    { tag: 'comment', re: String.raw`\/\*[\s\S]*?\*\/|\/\/[^\n]*` },
    { tag: 'string', re: String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'` },
    { tag: 'keyword', re: String.raw`@[a-zA-Z-][\w-]*|\b(?:important|inherit|initial|unset|none|auto|block|inline|inline-block|flex|grid|inline-flex|solid|dashed|dotted|double|groove|ridge|inset|outset|absolute|relative|fixed|sticky|static|hidden|visible|transparent|currentColor|center|space-between|space-around|space-evenly|stretch|baseline|nowrap|wrap|row|column|border-box|content-box|scroll|cover|contain|no-repeat|repeat-x|repeat-y|round|invert|normal|both|forwards|backwards|alternate|reverse|infinite|ease|linear|ease-in|ease-out|ease-in-out|cubic-bezier|steps)\b` },
    { tag: 'number', re: String.raw`#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|vmin|vmax|ch|ex|s|ms|deg|fr|pt|pc|in|cm|mm|q|dpi|dppx|turn|rad|grad)?\b` },
    { tag: 'function', re: String.raw`--[\w-]+(?=\s*:)|[a-zA-Z-][\w-]*(?=\s*:)` },
    { tag: 'tag', re: String.raw`[.#][a-zA-Z][\w-]*` },
    { tag: 'operator', re: String.raw`[-+*/%=<>!&|^~?:]+` },
  ],

  // YAML.
  yaml: [
    { tag: 'comment', re: String.raw`#[^\n]*` },
    { tag: 'string', re: String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:''|[^'])*'` },
    { tag: 'keyword', re: String.raw`\b(?:true|false|null|yes|no|on|off|~|True|False|Null|Yes|No|On|Off)\b|^\s*%\w+` },
    { tag: 'number', re: String.raw`\b(?:0[xX][\da-fA-F_]+|0[oO][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+\-]?\d+)?)\b` },
    { tag: 'function', re: String.raw`[a-zA-Z_][\w.-]*(?=\s*:)` },
    { tag: 'operator', re: String.raw`[-+*/%=<>!&|^~?:]+|&&|\|\||<<|>>` },
  ],

  // TOML.
  toml: [
    { tag: 'comment', re: String.raw`#[^\n]*` },
    { tag: 'string', re: String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''|${RE_DQ_STRING}|'(?:[^'])*'` },
    { tag: 'keyword', re: String.raw`\b(?:true|false)\b|^\s*\[\[?[^\]\n]*\]\]` },
    { tag: 'number', re: String.raw`\b(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+\-]?\d+)?)\b` },
    { tag: 'function', re: String.raw`"[^"\\]*(?:\\.[^"\\]*)*"(?=\s*=\s*[^=])` },
    { tag: 'operator', re: RE_OPERATOR },
  ],

  // SQL (case-insensitive keywords).
  sql: [
    { tag: 'comment', re: String.raw`--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)` },
    { tag: 'string', re: String.raw`'(?:''|[^'])*'` },
    { tag: 'keyword', re: String.raw`\b(?:SELECT|FROM|WHERE|JOIN|INNER|LEFT|RIGHT|FULL|OUTER|ON|AS|AND|OR|NOT|NULL|IS|IN|LIKE|ILIKE|BETWEEN|EXISTS|ORDER|BY|GROUP|HAVING|LIMIT|OFFSET|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|IF|ALTER|ADD|DROP|INDEX|VIEW|DISTINCT|UNION|ALL|CASE|WHEN|THEN|ELSE|END|BEGIN|COMMIT|ROLLBACK|TRANSACTION|PRIMARY|KEY|FOREIGN|REFERENCES|DEFAULT|CONSTRAINT|UNIQUE|CHECK|COUNT|SUM|AVG|MIN|MAX|ASC|DESC|NULLS|FIRST|LAST|FETCH|WITH|RECURSIVE|USING)\b` },
    { tag: 'number', re: String.raw`\b\d[\d_]*(?:\.\d+)?\b` },
    { tag: 'function', re: String.raw`\b[A-Za-z_]\w*(?=\s*\()` },
    { tag: 'operator', re: String.raw`[-+*/%=<>!&|^~?:]+|\|\||::` },
  ],

  // Markdown (fenced code blocks recurse; see scanMarkdown).
  md: [
    { tag: 'keyword', re: String.raw`^#{1,6}[^\n]*` },
    { tag: 'string', re: String.raw`\x60[^\x60\n]+\x60` },
    { tag: 'function', re: String.raw`\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]*\]\([^)]*\)` },
    { tag: 'function', re: String.raw`\*[^*\n]+\*` },
  ],
};

// Per-language regex flags, INCLUDING the always-on global flag: 'g' is
// added per language so no language ends up with a duplicated 'g'. 'm' adds
// line anchors (Markdown headings, YAML/TOML directives); 'i' is for
// case-insensitive languages (SQL keywords, markup tags).
const RULE_FLAGS = {
  md: 'gm',
  sql: 'gi',
  markup: 'gi',
  yaml: 'gm',
  toml: 'gm',
};

// Compiled regexes are cached per language (scanning is synchronous and
// single-threaded, so sharing one regex object per language is safe).
const COMPILED = new Map();

function compileRuleSet(language) {
  let re = COMPILED.get(language);
  if (re) return re;

  const rules = RULESETS[language];
  const flags = RULE_FLAGS[language] || 'g';
  const source = rules
    .map((rule, index) => `(?<g${index}>${rule.re})`)
    .join('|');

  re = new RegExp(source, flags);
  COMPILED.set(language, re);
  return re;
}

/** Which rule matched, by inspecting which named group is defined. */
function matchedTag(match, rules) {
  const groups = match.groups;
  if (!groups) return 'string';
  for (let i = 0; i < rules.length; i++) {
    if (groups[`g${i}`] !== undefined) return rules[i].tag;
  }
  return 'string';
}

/** Whether `cursor` sits at the start of a line. */
function atLineStart(text, cursor) {
  return cursor === 0 || text[cursor - 1] === '\n';
}

/**
 * Scan `text` with the rule set for `language` (no fenced-code handling).
 */
function scanRules(text, language) {
  const rules = RULESETS[language];
  const re = compileRuleSet(language);

  let out = '';
  let cursor = 0;
  const n = text.length;

  while (cursor < n) {
    re.lastIndex = cursor;
    const match = re.exec(text);

    if (!match) {
      out += escapeHtmlText(text.slice(cursor));
      break;
    }

    if (match.index > cursor) {
      out += escapeHtmlText(text.slice(cursor, match.index));
    }

    const token = match[0];
    if (token) {
      out += `<span class="hl-${matchedTag(match, rules)}">${escapeHtmlText(token)}</span>`;
      cursor = match.index + token.length;
    } else {
      // Zero-length match guard (should not happen: every rule needs >=1 char).
      cursor = match.index + 1;
    }
  }

  return out;
}

/**
 * Scan a Markdown fenced code block starting at the opening fence (which
 * must sit at a line start). The fence language comes from the info string;
 * an unknown info string falls back to plain escaped text. Nested fences are
 * not supported (the first closing fence closes the block), which is the
 * common case.
 *
 * @returns {{ html: string, end: number }} highlighted HTML and the index to
 *   resume scanning at (just past the closing fence line).
 */
function scanFenced(text, cursor) {
  const openEnd = text.indexOf('\n', cursor);
  const openEndSafe = openEnd === -1 ? text.length : openEnd;
  const infoLine = text.slice(cursor, openEndSafe);
  const info = infoLine.replace(/^```/, '').trim().split(/\s+/)[0].toLowerCase();
  const lang = FENCE_LANGS[info] || null;

  // The opening fence line is highlighted as a comment; the newline that
  // ends it is emitted as plain text so it is not lost (code content
  // starts on the following line).
  let html = `<span class="hl-comment">${escapeHtmlText(infoLine)}</span>`;
  if (openEndSafe < text.length) html += '\n';

  const contentStart = openEndSafe === text.length ? text.length : openEndSafe + 1;

  // Find the closing fence: the next line that starts with ```.
  let closeStart = -1;
  let pos = contentStart;
  while (pos <= text.length) {
    if (text.startsWith('```', pos) && atLineStart(text, pos)) {
      closeStart = pos;
      break;
    }
    if (pos >= text.length) break;
    const nl = text.indexOf('\n', pos);
    pos = nl === -1 ? text.length : nl + 1;
  }

  const inner = text.slice(contentStart, closeStart === -1 ? text.length : closeStart);
  if (inner) {
    html += lang ? scanRules(inner, lang) : escapeHtmlText(inner);
  }

  if (closeStart !== -1) {
    const closeEnd = text.indexOf('\n', closeStart);
    const closeEndSafe = closeEnd === -1 ? text.length : closeEnd;
    html += `<span class="hl-comment">${escapeHtmlText(text.slice(closeStart, closeEndSafe))}</span>`;
    return { html, end: closeEndSafe };
  }

  // Unclosed fence: everything after the opening line is code.
  return { html, end: text.length };
}

/**
 * Scan a Markdown document: fenced code blocks recurse into their language,
 * everything between fences is highlighted with the inline Markdown rules.
 */
function scanMarkdown(text) {
  let out = '';
  let cursor = 0;
  const n = text.length;

  while (cursor < n) {
    // Find the next ``` that starts a line.
    let fenceStart = -1;
    let searchFrom = cursor;
    while (searchFrom < n) {
      const idx = text.indexOf('```', searchFrom);
      if (idx === -1) break;
      if (idx === 0 || text[idx - 1] === '\n') {
        fenceStart = idx;
        break;
      }
      searchFrom = idx + 3;
    }

    const segment = fenceStart === -1 ? n : fenceStart;
    if (segment > cursor) out += scanRules(text.slice(cursor, segment), 'md');
    if (fenceStart === -1) break;

    const fenced = scanFenced(text, fenceStart);
    out += fenced.html;
    cursor = fenced.end;
  }

  return out;
}

/**
 * Highlight `text` as the given language, returning escaped HTML with
 * .hl-* spans. Unknown languages (and anything over MAX_HIGHLIGHT_CHARS)
 * fall back to plain escaped text.
 *
 * @param {string} text       source text
 * @param {string|null} language  a language key from detectLanguage()
 * @returns {string} escaped, highlighted HTML
 */
export function highlightSource(text, language) {
  if (typeof text !== 'string' || text.length === 0) return '';
  if (text.length > MAX_HIGHLIGHT_CHARS) return escapeHtmlText(text);
  if (!language || !RULESETS[language]) return escapeHtmlText(text);

  return language === 'md' ? scanMarkdown(text) : scanRules(text, language);
}