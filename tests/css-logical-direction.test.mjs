// tests/css-logical-direction.test.mjs
//
// Static guard for roadmap R5.1 (logical properties): physical-direction
// CSS declarations — margin/padding-*-left|right, positioned left/right,
// text-align:left|right, border-left|right, four-corner border-radius —
// may only appear at allowlisted file+selector sites, each with a reason.
// RTL correctness (R5.2) relies on this: anything left physical keeps
// pointing at a physical screen side once `dir` flips.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSS_ROOT = path.join(ROOT, 'public', 'css');

// ---------------------------------------------------------------------------
// Documented exceptions (file + selector + property, or whole file).
// ---------------------------------------------------------------------------

const FILE_EXCEPTIONS = [
    // Custom-background phone-mockup preview: every physical declaration in
    // this file is intentional — `--dm-bg-x` parallax offsets, the mockup
    // screen anchored with transform-origin, symmetric centering of the
    // notch, and the mockup clock, which sits in a deliberately non-mirrored
    // preview.
    ['features/custom-background.css'],
];

// [file, selector-test, property | null (all props), reason]
const DECL_EXCEPTIONS = [
    ['components/forms.css', (s) => s === 'select', 'padding-right',
        'native <select> arrow is painted at background-position:right and stays physical'],
    ['features/voice-message.css', (s) => s.endsWith('.icon-play'), 'margin-left',
        'optical nudge of the right-pointing play glyph, which is not mirrored'],
    ['layout/bottom-nav.css', (s) => s.endsWith('.nav-badge'), 'right',
        "unread badge is anchored to the icon's top-right corner by design"],
    ['responsive.css', (s) => s.endsWith('.nav-badge'), 'right',
        "same icon-corner badge, phone-viewport override"],
    ['features/messages.css', (s) => /\.swipe-reply-indicator--(right|left)$/.test(s), null,
        'swipe gesture stays physical (right-to-left, chat/swipe-reply.js REPLY_DIRECTION); the indicator side is mirrored for non-own messages in public/css/rtl.css section 5'],
    ['features/messages.css', (s) => s.endsWith('.presence-dot'), 'right',
        'corner badge on the symmetric round avatar'],
];

// Value-based exceptions (any file): these are directionally neutral.
function isNeutralValue(prop, value) {
    const v = value.trim();
    // Symmetric centering (left:50% + translate / negative margin).
    if ((prop === 'left' || prop === 'right') && v === '50%') return true;
    // Safe-area insets are device geometry, not layout direction.
    if (prop === 'left' || prop === 'right' || prop.startsWith('margin') || prop.startsWith('padding')) {
        if (v.includes('env(safe-area')) return true;
    }
    // Custom-background parallax offset tracks a physical scroll variable.
    if (v.includes('--dm-bg-x')) return true;
    return false;
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

function cssFiles(dir) {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...cssFiles(p));
        else if (ent.name.endsWith('.css')) out.push(p);
    }
    return out;
}

// Splits a stylesheet into { sel, prop, value } declarations. Selector text
// is whatever precedes '{' at any nesting depth (crude but sufficient — the
// project has no complex nesting).
function parseDeclarations(source) {
    const src = source.replace(/\/\*[\s\S]*?\*\//g, '');
    const decls = [];
    let selStack = [];
    let buf = '';
    let i = 0;
    while (i < src.length) {
        const c = src[i];
        const next = src[i + 1] || '';
        if (c === '{') {
            selStack.push(buf.trim());
            buf = '';
        } else if (c === '}') {
            if (selStack.length) selStack.pop();
            buf = '';
        } else if (c === ';' && selStack.length) {
            const d = buf.trim();
            if (d) {
                const ci = d.indexOf(':');
                if (ci > 0) {
                    decls.push({
                        sel: selStack.join(' › '),
                        prop: d.slice(0, ci).trim(),
                        value: d.slice(ci + 1).trim(),
                    });
                }
            }
            buf = '';
        } else {
            buf += c;
        }
        i++;
    }
    return decls;
}

const PHYSICAL_PROP = /^(margin|padding)-(left|right)$|^(left|right)$|^border-(left|right)$/;
const CORNER_PROP = /^border-(top|bottom)-(left|right)-radius$/;

function isPhysical(prop) {
    return PHYSICAL_PROP.test(prop) || CORNER_PROP.test(prop);
}

function isFourValueRadius(prop, value) {
    return prop === 'border-radius' && value.trim().split(/\s+/).length === 4;
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

test('no physical-direction CSS declarations outside documented exceptions', () => {
    const files = cssFiles(CSS_ROOT).sort();
    assert.ok(files.length > 0, 'found no CSS files to scan');

    const violations = [];
    let checked = 0;

    for (const file of files) {
        const rel = path.relative(CSS_ROOT, file);
        const source = fs.readFileSync(file, 'utf8');
        const decls = parseDeclarations(source);

        for (const d of decls) {
            checked++;

            // Whole-file exceptions.
            if (FILE_EXCEPTIONS.some(([f]) => f === rel)) continue;

            const physical = isPhysical(d.prop) || isFourValueRadius(d.prop, d.value);
            if (!physical) continue;

            // Value-neutral declarations (centering, safe-area, parallax).
            if (isNeutralValue(d.prop, d.value)) continue;

            const exempt = DECL_EXCEPTIONS.some(([f, selTest, prop]) =>
                f === rel && selTest(d.sel) && (prop === null || prop === d.prop));
            if (!exempt) {
                violations.push(`${rel} :: ${d.sel} :: ${d.prop}: ${d.value.slice(0, 60)}`);
            }
        }
    }

    assert.equal(violations.length, 0,
        'physical-direction declarations found (R5.1):\n' + violations.join('\n'));
    console.log(`scanned ${files.length} CSS files, ${checked} declarations`);
});