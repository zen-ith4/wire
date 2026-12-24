// tests/shortcuts.test.mjs
//
// Roadmap R7.4: the in-chat shortcut set exists and stays internally
// consistent (unique ids, unique combos, no reserved combos).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;

const { DEFAULT_SHORTCUTS, isReservedCombo, comboEquals } = await import('../public/js/core/shortcuts.js');

test('R7.4 shortcuts exist', () => {
    const ids = DEFAULT_SHORTCUTS.map((s) => s.id);
    for (const id of ['focus-search', 'prev-conversation', 'next-conversation', 'close-reply', 'close-emoji', 'shortcuts-help']) {
        assert.ok(ids.includes(id), `missing shortcut ${id}`);
    }
});

test('shortcut ids and combos are unique', () => {
    const ids = DEFAULT_SHORTCUTS.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length, 'duplicate shortcut id');
    for (let i = 0; i < DEFAULT_SHORTCUTS.length; i++) {
        for (let j = i + 1; j < DEFAULT_SHORTCUTS.length; j++) {
            assert.ok(!comboEquals(DEFAULT_SHORTCUTS[i].combo, DEFAULT_SHORTCUTS[j].combo),
                `${DEFAULT_SHORTCUTS[i].id} and ${DEFAULT_SHORTCUTS[j].id} share a combo`);
        }
    }
});

test('no default shortcut uses a reserved browser/OS combo', () => {
    for (const s of DEFAULT_SHORTCUTS) {
        assert.equal(isReservedCombo(s.combo), false, `${s.id} uses a reserved combo`);
    }
});
