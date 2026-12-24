// tests/icons-forward.test.mjs
//
// Task B: ICONS.forward is the reply icon mirrored horizontally —
// same size/stroke attributes, same wire-icon-mirror class, geometry
// flipped so the two stay opposites in both LTR and RTL.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { ICONS } = await import('../public/js/icons.js');

test('ICONS.forward exists and carries the mirror class', () => {
    assert.equal(typeof ICONS.forward, 'string');
    assert.ok(ICONS.forward.includes('class="wire-icon-mirror"'), 'mirror class present');
});

test('ICONS.forward is the reply geometry mirrored', () => {
    assert.ok(ICONS.forward.includes('points="15 17 20 12 15 7"'), 'polyline flipped');
    assert.ok(ICONS.forward.includes('d="M4 18v-2a4 4 0 0 1 4-4h12"'), 'path flipped');
    assert.ok(!ICONS.forward.includes('points="9 17 4 12 9 7"'), 'not the reply geometry');
    assert.ok(!ICONS.forward.includes('d="M20 18v-2a4 4 0 0 0-4-4H4"'), 'not the reply path');
});

test('ICONS.forward shares the reply size and stroke attributes', () => {
    for (const attr of ['width="14"', 'height="14"', 'viewBox="0 0 24 24"',
        'fill="none"', 'stroke="currentColor"', 'stroke-width="2"']) {
        assert.ok(ICONS.reply.includes(attr), `reply has ${attr}`);
        assert.ok(ICONS.forward.includes(attr), `forward has ${attr}`);
    }
});
