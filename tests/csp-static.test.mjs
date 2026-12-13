// tests/csp-static.test.mjs
//
// Static CSP regression checks. These do NOT prove a browser enforces
// the policy (nothing in Node can) -- they pin the two things a test
// CAN pin:
//   1. the header the server actually sends is strict, and
//   2. the front-end source contains no construct that a strict CSP
//      would block (inline handlers, inline style attributes, eval,
//      string timers, javascript: URLs, inline <script>/<style>).
//
// The front-end is CSP-clean: every count below must be zero. There is
// no legacy allowlist.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const require = createRequire(import.meta.url);


// Files with any match. There is no allowlist: every count must be zero.
function overCap(list, re) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    return list
        .map((f) => ({ rel: f.rel, n: (f.src.match(g) || []).length }))
        .filter(({ n }) => n > 0)
        .map(({ rel, n }) => `${rel}: ${n} occurrence(s), must be 0`);
}

function walk(dir, out = []) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            if (ent.name === 'vendor') continue; // bundled third-party
            walk(p, out);
        } else if (ent.name.endsWith('.js')) out.push(p);
    }
    return out;
}

// Removes // line comments and /* */ blocks so prose that merely
// *mentions* onclick="" doesn't count. Deliberately conservative:
// a `//` only starts a comment at line start or after whitespace, so
// the `//` in https:// inside strings is left alone.
function stripComments(src) {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        // Split on \r?\n: several front-end files are CRLF, and `.` in a
        // JS regex does not match \r, so a plain split('\n') would leave
        // every comment line in those files un-stripped.
        .split(/\r?\n/)
        .map((l) => l.replace(/(^|\s)\/\/.*$/, '$1'))
        .join('\n');
}

const files = walk(path.join(PUBLIC, 'js')).map((abs) => ({
    rel: path.relative(PUBLIC, abs).split(path.sep).join('/'),
    src: stripComments(fs.readFileSync(abs, 'utf8')),
}));

// HTML attribute form only (`onclick="..."`): preceded by whitespace/quote,
// immediately followed by =" or =' . JS property assignment
// (`btn.onclick = fn`) has a dot before it and spaces around `=`, so it
// does not match -- and it is CSP-safe anyway (not an attribute).
const INLINE_HANDLER = /[\s"'`]on[a-z]{3,}=["'`\\]/;
// `style="..."` attribute, but not data-style="..." (preceded by `-`).
const INLINE_STYLE = /[\s"'`]style=["'\\]/;
const CODE_FROM_STRING =
    /\beval\s*\(|\bnew\s+Function\s*\(|\bsetTimeout\s*\(\s*["'`]|\bsetInterval\s*\(\s*["'`]|["'`]\s*javascript:|\bdocument\.write\s*\(/;

test('CSP header: strict script-src, no unsafe-inline / unsafe-eval anywhere', () => {
    const { csp } = require(path.join(ROOT, 'middleware/csp.js'));
    let header = null;
    const res = { locals: {}, setHeader: (k, v) => { if (k === 'Content-Security-Policy') header = v; } };
    let nexted = false;
    csp({}, res, () => { nexted = true; });

    assert.ok(nexted, 'middleware must call next()');
    assert.ok(header, 'Content-Security-Policy header must be set');
    assert.ok(!/unsafe-inline/i.test(header), 'unsafe-inline must not appear');
    assert.ok(!/unsafe-eval/i.test(header), 'unsafe-eval must not appear');
    assert.ok(!/'nonce-/i.test(header), 'no nonce is emitted (nothing consumes it)');

    const dirs = Object.fromEntries(
        header.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
            const [name, ...vals] = d.split(/\s+/);
            return [name, vals];
        })
    );
    assert.deepEqual(dirs['script-src'], ["'self'"]);
    assert.deepEqual(dirs['object-src'], ["'none'"]);
    assert.deepEqual(dirs['base-uri'], ["'self'"]);
    assert.deepEqual(dirs['default-src'], ["'self'"]);
    // Inline style="" attributes are governed by style-src too (via the
    // style-src-attr fallback) -- this is why they are audited below.
    assert.ok(!dirs['style-src'].some((v) => /unsafe-inline/.test(v)));
});

test('CSP header: enforced by default, Report-Only only on CSP_ENFORCE=false', () => {
    const { csp } = require(path.join(ROOT, 'middleware/csp.js'));
    const saved = process.env.CSP_ENFORCE;

    function headersFor(value) {
        if (value === undefined) delete process.env.CSP_ENFORCE;
        else process.env.CSP_ENFORCE = value;

        let enforced = null;
        let reportOnly = null;
        const res = {
            locals: {},
            setHeader: (k, v) => {
                if (k === 'Content-Security-Policy') enforced = v;
                if (k === 'Content-Security-Policy-Report-Only') reportOnly = v;
            },
        };
        csp({}, res, () => {});
        return { enforced, reportOnly };
    }

    try {
        for (const value of [undefined, '', 'true', '1']) {
            const h = headersFor(value);
            assert.ok(h.enforced, `CSP_ENFORCE=${String(value)} must send the enforced header`);
            assert.equal(h.reportOnly, null, `CSP_ENFORCE=${String(value)} must not be Report-Only`);
        }
        const optOut = headersFor('false');
        assert.equal(optOut.enforced, null, 'CSP_ENFORCE=false must not send the enforced header');
        assert.ok(optOut.reportOnly, 'CSP_ENFORCE=false must send Report-Only');
    } finally {
        if (saved === undefined) delete process.env.CSP_ENFORCE;
        else process.env.CSP_ENFORCE = saved;
    }
});

test('CSP directives contain no external origin and no wildcard', () => {
    const { csp } = require(path.join(ROOT, 'middleware/csp.js'));
    const saved = process.env.CSP_ENFORCE;
    process.env.CSP_ENFORCE = 'true';

    try {
        let header = null;
        const res = {
            locals: {},
            setHeader: (k, v) => { if (k === 'Content-Security-Policy') header = v; },
        };
        csp({}, res, () => {});
        assert.ok(header, 'Content-Security-Policy header must be set');

        const offenders = header
            .split(';')
            .map((d) => d.trim())
            .filter(Boolean)
            .flatMap((directive) => {
                const [name, ...values] = directive.split(/\s+/);
                return values
                    .filter((v) => v.includes('*') || /^[a-z][a-z0-9+.-]*:\/\//i.test(v))
                    .map((v) => `${name} ${v}`);
            });

        assert.deepEqual(offenders, [], `external origin or wildcard in CSP: ${offenders.join(', ')}`);
    } finally {
        if (saved === undefined) delete process.env.CSP_ENFORCE;
        else process.env.CSP_ENFORCE = saved;
    }
});

test('index.html has no inline <script>, <style>, on*= handler, or style="" attribute', () => {
    const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
    const inlineScripts = [...html.matchAll(/<script\b([^>]*)>/gi)].filter((m) => !/\bsrc=/i.test(m[1])).length;
    assert.equal(inlineScripts, 0, `inline <script> found: ${inlineScripts}`);
    const styleBlocks = (html.match(/<style\b/gi) || []).length;
    assert.equal(styleBlocks, 0, `inline <style> block found: ${styleBlocks}`);
    const handlerAttrs = (html.match(/\son[a-z]{3,}\s*=/gi) || []).length;
    assert.equal(handlerAttrs, 0, `inline event-handler attribute found: ${handlerAttrs}`);
    const styleAttrs = (html.match(/\sstyle\s*=/gi) || []).length;
    assert.equal(styleAttrs, 0, `inline style attribute found: ${styleAttrs}`);
});

test('no eval / new Function / string timers / javascript: / document.write in front-end code', () => {
    const offenders = files.filter((f) => CODE_FROM_STRING.test(f.src)).map((f) => f.rel);
    assert.deepEqual(offenders, []);
});

test('chat/group.js and chat/thread.js contain NO inline handlers or inline styles', () => {
    for (const rel of ['js/chat/group.js', 'js/chat/thread.js']) {
        const f = files.find((x) => x.rel === rel);
        assert.ok(f, `${rel} not found`);
        assert.ok(!INLINE_HANDLER.test(f.src), `${rel}: inline on*= attribute in markup`);
        assert.ok(!INLINE_STYLE.test(f.src), `${rel}: inline style="" attribute in markup`);
    }
});

test('no inline on*= handler attributes ', () => {
    assert.deepEqual(overCap(files, INLINE_HANDLER), []);
});

test('no inline style="" attributes ', () => {
    assert.deepEqual(overCap(files, INLINE_STYLE), []);
});

test('no setAttribute("style"|"on*") and no .cssText writes ', () => {
    const re = /setAttribute\(\s*["'](?:style|on[a-z]+)["']|\.cssText\s*=/;
    assert.deepEqual(overCap(files, re), []);
});

// ---------------------------------------------------------------------
// Unified escaper guard (roadmap 09). There is exactly ONE HTML escaper
// in the web client: escapeHtml() in public/js/core/utils.js, which
// escapes & < > " ' and backtick and is safe in text and in quoted
// attributes. The former escapeHtmlAttr(), escapeAttr(), files/html.js
// esc() and the local copies in auth.js / group-attachments.js are gone;
// the Electron connect renderer (a classic script) carries a pinned
// byte-identical copy. Nothing may (re)introduce a second escaper or
// call a removed name.
// ---------------------------------------------------------------------

test('no removed escaper names remain in app code (unified escapeHtml only) ', () => {
    const scoped = files.filter((f) => !/electron-client/.test(f.rel));
    const re = /\bescapeHtmlAttr\b|\bescapeAttr\b/;
    assert.deepEqual(overCap(scoped, re), []);
});

test('every file that calls escapeHtml() imports or defines it', () => {
    const offenders = files
        .filter((f) => /\bescapeHtml\s*\(/.test(f.src))
        .filter((f) => !/\bimport\s*\{[^}]*\bescapeHtml\b[^}]*\}/.test(f.src)
                    && !/\bfunction\s+escapeHtml\b/.test(f.src)
                    && !/\bescapeHtml\s*=/.test(f.src))
        .map((f) => f.rel);
    assert.deepEqual(offenders, []);
});

// ---------------------------------------------------------------------
// registerActions() conflict guard: no action name may be registered
// twice across files, and no name registered via actions.js may also
// be handled by another module's own data-action click listener
// (reactions, thread, group, confirm). Duplicate or overlapping names
// would mean one handler silently swallows the other.
// ---------------------------------------------------------------------

test('registerActions() names are unique across files and do not overlap with other modules\' own data-action listeners', () => {
    // 1) Names registered via actions.js registerActions({ 'name': ... })
    const registered = [];
    for (const f of files) {
        const re = /\bregisterActions\s*\(\s*\{/;
        if (!re.test(f.src)) continue;
        const nameRe = /registerActions\s*\(\s*\{\s*(['"])((?:[^'"]|\\.)+)\1\s*:/g;
        let m;
        while ((m = nameRe.exec(f.src))) {
            registered.push({ name: m[2], file: f.rel, line: f.src.slice(0, m.index).split('\n').length });
        }
    }

    // 2) Names handled by another module's own click listener:
    //    e.target.closest('[data-action="a"], [data-action="b"]')
    const ownListeners = new Set();
    const listenerRe = /\.closest\(\s*'\[data-action="([^"]+)"(?:\s*,\s*\[data-action="([^"]+)")?\]'\s*\)/g;
    for (const f of files) {
        let m;
        while ((m = listenerRe.exec(f.src))) {
            ownListeners.add(m[1]);
            if (m[2]) ownListeners.add(m[2]);
        }
    }

    // 3) Duplicates across registerActions files.
    const counts = new Map();
    for (const r of registered) counts.set(r.name, (counts.get(r.name) || []).concat(r));
    const duplicates = [...counts.entries()].filter(([, list]) => list.length > 1)
        .map(([name, list]) => `${name}: registered in ${list.map((l) => `${l.file}:L${l.line}`).join(', ')}`);

    // 4) Overlap: registerActions name also handled by another module's own listener.
    const overlaps = registered
        .filter((r) => ownListeners.has(r.name))
        .map((r) => `${r.name}: actions.js registered but ${r.file} also has its own [data-action="${r.name}"] listener`);

    const problems = [...duplicates, ...overlaps];
    if (problems.length > 0) assert.fail(problems.join('\n'));
});
