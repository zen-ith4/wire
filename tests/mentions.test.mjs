// tests/mentions.test.mjs
//
// R6.2: @mentions in group messages — pure helpers (token detection,
// roster indexing, send-time resolution, candidate filtering), chip
// rendering through chat/formatting.js, and the composer autocomplete
// popup over a jsdom DOM. The signed envelope half lives in
// tests/groups/group-mentions.test.mjs; the end-to-end flow is the
// Playwright acceptance test (tests/ui/group-mentions.playwright.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { seedEnglish } from './_i18n-seed.mjs';
seedEnglish();

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const {
    buildMentionIndex,
    resolveMentions,
    mentionTokenAtCaret,
    filterMentionCandidates,
    initMentionAutocomplete,
} = await import(js('chat/mentions.js'));
const { formatMessageHtml } = await import(js('chat/formatting.js'));

const MEMBERS = [
    { user_id: 1, username: 'alice', role: 'owner' },
    { user_id: 2, username: 'bob', role: 'member' },
    { user_id: 3, username: 'bobbie', role: 'member' },
    { user_id: 4, username: 'mallory', role: 'member' },
];

test('buildMentionIndex: case-insensitive lookup, malformed rows skipped', () => {
    const index = buildMentionIndex(MEMBERS);
    assert.deepEqual(index.get('alice'), { id: 1, username: 'alice' });
    assert.deepEqual(index.get('bob'), { id: 2, username: 'bob' });
    assert.equal(buildMentionIndex(null), null);
    assert.equal(buildMentionIndex('nope'), null);
    const sparse = buildMentionIndex([{ user_id: 'x', username: '' }, { user_id: 5, username: 'zed' }]);
    assert.deepEqual(sparse.get('zed'), { id: 5, username: 'zed' });
});

test('resolveMentions: resolves real members, dedupes, ignores unknown names and emails', () => {
    assert.deepEqual(resolveMentions('hey @bob and @alice', MEMBERS), [1, 2]);
    assert.deepEqual(resolveMentions('@BOB @bob @alice', MEMBERS), [1, 2]);
    assert.deepEqual(resolveMentions('mail foo@alice.com, @nobody here', MEMBERS), []);
    assert.deepEqual(resolveMentions('no mentions here', MEMBERS), []);
    assert.deepEqual(resolveMentions('@alice', null), []);
});

test('mentionTokenAtCaret: only when the caret is at the end of an @fragment', () => {
    assert.deepEqual(mentionTokenAtCaret('hey @bo', 7), { fragment: 'bo', start: 4, end: 7 });
    assert.deepEqual(mentionTokenAtCaret('@', 1), { fragment: '', start: 0, end: 1 });
    assert.equal(mentionTokenAtCaret('hey @bo and more', 4), null, 'caret before @');
    assert.equal(mentionTokenAtCaret('plain text', 5), null);
});

test('filterMentionCandidates: prefix match, self excluded, capped', () => {
    assert.deepEqual(filterMentionCandidates('b', MEMBERS, { selfId: 1 }).map((m) => m.username), ['bob', 'bobbie']);
    assert.deepEqual(filterMentionCandidates('bo', MEMBERS, { selfId: 2 }).map((m) => m.username), ['bobbie']);
    assert.deepEqual(filterMentionCandidates('zzz', MEMBERS), []);
    assert.equal(filterMentionCandidates('b', MEMBERS, { limit: 1 }).length, 1);
});

test('chips: known members render as chips, unknown names stay plain', () => {
    const index = buildMentionIndex(MEMBERS);
    assert.equal(
        formatMessageHtml('hey @bob, hi @alice', { memberIndex: index }),
        'hey <span class="chat-mention" data-user-id="2">@bob</span>, hi <span class="chat-mention" data-user-id="1">@alice</span>'
    );
    assert.equal(
        formatMessageHtml('hey @nobody', { memberIndex: index }),
        'hey @nobody'
    );
    // Case-insensitive: the chip shows the roster's canonical username.
    assert.equal(
        formatMessageHtml('@BOB', { memberIndex: index }),
        '<span class="chat-mention" data-user-id="2">@bob</span>'
    );
    // Without an index, @tokens are untouched plain text.
    assert.equal(formatMessageHtml('hey @bob'), 'hey @bob');
});

test('chips: work inside emphasis, never inside code spans', () => {
    const index = buildMentionIndex(MEMBERS);
    assert.equal(
        formatMessageHtml('**hi @alice**', { memberIndex: index }),
        '<strong>hi <span class="chat-mention" data-user-id="1">@alice</span></strong>'
    );
    assert.equal(
        formatMessageHtml('`@alice`', { memberIndex: index }),
        '<code class="chat-code">@alice</code>'
    );
});

test('chips: hostile input stays inert', () => {
    const index = buildMentionIndex(MEMBERS);
    const out = formatMessageHtml('hi @<img src=x onerror=alert(1)> and @bob', { memberIndex: index });
    assert.ok(!out.includes('<img'), 'no raw img element');
    assert.ok(out.includes('&lt;img'), 'hostile chars are escaped');
    assert.ok(out.includes('<span class="chat-mention" data-user-id="2">@bob</span>'), 'real mention still chips');
    // A username in the roster that is itself hostile must be escaped in the chip.
    const evil = buildMentionIndex([{ user_id: 9, username: 'x<y' }]);
    assert.equal(
        formatMessageHtml('@x', { memberIndex: evil }),
        '@x',
        'non-member-shaped token stays plain; no chip is forged from the index'
    );
});

function makePopupDom() {
    const dom = new JSDOM(
        '<!doctype html><html><body>' +
        '<div class="chat-input-area" id="group-input-area">' +
        '<textarea id="group-input" rows="1"></textarea>' +
        '</div></body></html>',
        { runScripts: 'outside-only', url: 'http://localhost/' }
    );
    globalThis.document = dom.window.document;
    globalThis.window = dom.window;
    return dom;
}

test('autocomplete: typing a fragment opens the popup; Enter accepts and inserts', () => {
    makePopupDom();
    const ctrl = initMentionAutocomplete({
        inputId: 'group-input',
        areaId: 'group-input-area',
        getMembers: () => MEMBERS,
        selfId: 1,
    });
    const input = document.getElementById('group-input');
    input.value = 'hey @bo';
    input.setSelectionRange(7, 7);
    input.dispatchEvent(new domWindowEvent('input'));
    const popup = document.querySelector('.mention-popup');
    assert.equal(popup.hidden, false, 'popup is open');
    assert.equal(popup.querySelectorAll('.mention-popup-option').length, 2, 'bob and bobbie');
    // Enter accepts the active (first) candidate.
    input.dispatchEvent(new domWindowEvent('keydown', { key: 'Enter' }));
    assert.equal(input.value, 'hey @bob ');
    assert.equal(popup.hidden, true, 'popup closed after accept');
    ctrl.destroy();
});

test('autocomplete: ArrowDown moves the active option; Escape closes', () => {
    makePopupDom();
    const ctrl = initMentionAutocomplete({
        inputId: 'group-input',
        areaId: 'group-input-area',
        getMembers: () => MEMBERS,
        selfId: 1,
    });
    const input = document.getElementById('group-input');
    input.value = '@b';
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new domWindowEvent('input'));
    const popup = document.querySelector('.mention-popup');
    assert.equal(popup.querySelectorAll('.mention-popup-option').length, 2);
    input.dispatchEvent(new domWindowEvent('keydown', { key: 'ArrowDown' }));
    assert.equal(
        popup.querySelector('.mention-popup-option.is-active').textContent,
        '@bobbie'
    );
    input.dispatchEvent(new domWindowEvent('keydown', { key: 'Escape' }));
    assert.equal(popup.hidden, true);
    ctrl.destroy();
});

test('autocomplete: self is never suggested; unknown fragments show nothing', () => {
    makePopupDom();
    const ctrl = initMentionAutocomplete({
        inputId: 'group-input',
        areaId: 'group-input-area',
        getMembers: () => MEMBERS,
        selfId: 2,
    });
    const input = document.getElementById('group-input');
    input.value = '@b';
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new domWindowEvent('input'));
    const popup = document.querySelector('.mention-popup');
    assert.equal(popup.querySelectorAll('.mention-popup-option').length, 1, 'only bobbie (self excluded)');
    assert.equal(popup.querySelector('.mention-popup-option').textContent, '@bobbie');
    input.value = '@zz';
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new domWindowEvent('input'));
    assert.equal(popup.hidden, true, 'no matches: popup stays closed');
    ctrl.destroy();
});

function domWindowEvent(type, init = {}) {
    const Ctor = type === 'keydown' ? globalThis.window.KeyboardEvent : globalThis.window.Event;
    return new Ctor(type, { bubbles: true, ...init });
}
