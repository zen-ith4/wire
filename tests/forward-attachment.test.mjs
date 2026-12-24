// tests/forward-attachment.test.mjs
//
// Forwarding attachments (R3.3 extension): the descriptor gate decides
// what may forward — text messages, undecryptable and unreadable
// attachments, and unstaged group attachments are refused; the
// caption always carries the FORWARD_MARKER prefix.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;

const { describeForwardableAttachment } = await import('../public/js/chat/forward-attachment.js');
const { FORWARD_MARKER } = await import('../public/js/chat/forward-marker.js');

const dmAttachment = (over = {}) => ({
    id: 7,
    has_attachment: true,
    attachment_e2ee: true,
    attachment_name: 'photo.png',
    attachment_mime: 'image/png',
    attachment_width: 800,
    attachment_height: 600,
    is_voice_message: false,
    content: 'look!',
    ...over,
});

test('dm attachment descriptor preserves name, mime, dimensions and caption', () => {
    const d = describeForwardableAttachment(dmAttachment(), 'dm');
    assert.equal(d.kind, 'attachment');
    assert.equal(d.name, 'photo.png');
    assert.equal(d.mime, 'image/png');
    assert.equal(d.width, 800);
    assert.equal(d.height, 600);
    assert.equal(d.caption, 'look!');
});

test('dm voice descriptor carries the voice flag', () => {
    const d = describeForwardableAttachment(dmAttachment({ is_voice_message: true }), 'dm');
    assert.equal(d.voice, true);
});

test('unreadable and undecryptable attachments are not forwardable', () => {
    assert.equal(describeForwardableAttachment(dmAttachment({ attachment_unreadable: true }), 'dm'), null);
    assert.equal(describeForwardableAttachment(dmAttachment({ attachment_e2ee: false }), 'dm'), null);
    assert.equal(describeForwardableAttachment({ id: 1, content: 'text' }, 'dm'), null);
});

test('group attachment without staged metadata is not forwardable', () => {
    assert.equal(describeForwardableAttachment({ id: 42, content: 'cap' }, 'group'), null);
});
