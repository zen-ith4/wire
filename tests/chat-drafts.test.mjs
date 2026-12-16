// tests/chat-drafts.test.mjs
//
// Roadmap R3.1: session-memory drafts in chat/drafts.js. Same harness
// style as tests/chat-mute.test.mjs — the real module over a jsdom
// window — plus stub composers standing in for chat/composer.js.
//
// Covered: conversation-key scoping, save/get/clear semantics
// (whitespace-only text deletes, reply carried forward by the
// watcher), the wire:logout wipe, the input debounce (saves after the
// quiet period, resets on further typing), flush-on-switch cancelling
// a pending debounce and capturing value + reply target, send-time
// capture, and the restore guards (text always, reply only when the
// quoted message is still loaded).

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;

const drafts = await import(js('chat/drafts.js'));

// A composer stub with the exact read/write surface R3.1 uses:
// setInputText / getReplyPreview / setReplyTo. The recorders live in
// _rec so tests can assert what the consumer called.
function composerStub2(opts = {}) {
    const rec = { inputText: null, replySet: null };
    return {
        ...rec,
        setInputText: (t) => { rec.inputText = t; },
        getReplyPreview: () => (opts.reply !== undefined ? opts.reply : null),
        setReplyTo: (r) => { rec.replySet = r; },
        _rec: rec,
    };
}

beforeEach(() => {
    drafts.clearAllDrafts();
});

after(() => {
    dom.window.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('conversation keys are kind-prefixed and validated', () => {
    assert.equal(drafts.draftKey('dm', 7), 'dm:7');
    assert.equal(drafts.draftKey('group', 7), 'group:7');
    // The same id in the two spaces is a different conversation.
    assert.notEqual(drafts.draftKey('dm', 7), drafts.draftKey('group', 7));
    // Numeric strings normalise (the UI passes DOM values around).
    assert.equal(drafts.draftKey('dm', '7'), 'dm:7');
    // Anything else is null: no entry may ever be keyed by junk.
    assert.equal(drafts.draftKey('dm', 0), null);
    assert.equal(drafts.draftKey('dm', -3), null);
    assert.equal(drafts.draftKey('dm', 1.5), null);
    assert.equal(drafts.draftKey('other', 7), null);
    assert.equal(drafts.draftKey(null, 7), null);
});

test('save/get round-trips text and reply; whitespace-only text deletes', () => {
    const reply = { id: 12, username: 'bob', content: 'quoted' };

    drafts.saveDraft('dm:7', { text: 'hello', reply });
    assert.deepEqual(drafts.getDraft('dm:7'), { text: 'hello', reply });

    // Trailing/leading whitespace is what the composer trims on send
    // anyway; a whitespace-only draft is no draft.
    drafts.saveDraft('dm:7', { text: '   \n  ', reply });
    assert.equal(drafts.getDraft('dm:7'), null);

    // A reply-less save stores an explicit null, not undefined.
    drafts.saveDraft('dm:8', { text: 'x' });
    assert.deepEqual(drafts.getDraft('dm:8'), { text: 'x', reply: null });

    // Unknown keys read as null, never throw.
    assert.equal(drafts.getDraft('dm:999'), null);
    assert.equal(drafts.getDraft(null), null);
});

test('clearDraft removes one, clearAllDrafts removes every', () => {
    drafts.saveDraft('dm:1', { text: 'a' });
    drafts.saveDraft('group:2', { text: 'b' });

    drafts.clearDraft('dm:1');
    assert.equal(drafts.getDraft('dm:1'), null);
    assert.notEqual(drafts.getDraft('group:2'), null);

    drafts.clearAllDrafts();
    assert.equal(drafts.getDraft('group:2'), null);
});

test('wire:logout wipes the store', () => {
    drafts.saveDraft('dm:1', { text: 'secret' });
    drafts.saveDraft('group:2', { text: 'more' });

    dom.window.dispatchEvent(new dom.window.Event('wire:logout'));

    assert.equal(drafts.getDraft('dm:1'), null);
    assert.equal(drafts.getDraft('group:2'), null);
});

test('watchDraft saves after the debounce quiet period, and re-quieting resets it', async () => {
    const input = dom.window.document.createElement('textarea');

    const detach = drafts.watchDraft('dm:5', input);

    input.value = 'first';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    // Not saved yet — the quiet period hasn't passed.
    assert.equal(drafts.getDraft('dm:5'), null);

    await sleep(450);
    assert.deepEqual(drafts.getDraft('dm:5'), { text: 'first', reply: null });

    // A second keystroke restarts the quiet period: a save at the old
    // deadline must NOT catch the half-typed value.
    drafts.saveDraft('dm:5', { text: 'first', reply: { id: 1, username: 'q', content: 'r' } });
    input.value = 'first2';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    await sleep(250);
    // Mid-quiet-period: still the value the explicit save set, with
    // its reply intact.
    assert.equal(drafts.getDraft('dm:5').text, 'first');
    assert.deepEqual(drafts.getDraft('dm:5').reply, { id: 1, username: 'q', content: 'r' });

    await sleep(300);
    // Quiet period elapsed since the LAST keystroke: latest value,
    // and the watcher carried the existing reply forward instead of
    // dropping it.
    assert.equal(drafts.getDraft('dm:5').text, 'first2');
    assert.deepEqual(drafts.getDraft('dm:5').reply, { id: 1, username: 'q', content: 'r' });

    detach();
    // Detached: typing no longer schedules a save.
    drafts.clearDraft('dm:5');
    input.value = 'after-detach';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await sleep(450);
    assert.equal(drafts.getDraft('dm:5'), null);
});

test('watchDraft ignores junk (no key, no element)', () => {
    assert.equal(typeof drafts.watchDraft(null, dom.window.document.createElement('input')), 'function');
    assert.equal(typeof drafts.watchDraft('dm:1', null), 'function');
});

test('flushDraft captures the live value and reply, cancelling any pending debounce', async () => {
    const input = dom.window.document.createElement('textarea');
    input.value = 'half-typed';

    const reply = { id: 3, username: 'z', content: 'q' };
    drafts.watchDraft('dm:6', input);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    // Flush BEFORE the debounce fires: the pending timer must be
    // cancelled (it would otherwise fire mid-switch and save over
    // this capture with whatever the half-rebuilt DOM holds).
    drafts.flushDraft({ key: 'dm:6', inputEl: input, composer: composerStub2({ reply }) });

    await sleep(450);

    // The flush's capture survived: value from the input, reply from
    // the composer.
    assert.equal(drafts.getDraft('dm:6').text, 'half-typed');
    assert.deepEqual(drafts.getDraft('dm:6').reply, reply);

    // A composer without a reply target stores an explicit null.
    drafts.flushDraft({ key: 'dm:6', inputEl: input, composer: composerStub2() });
    assert.equal(drafts.getDraft('dm:6').reply, null);
});

test('flushDraft with no live input only cancels the pending save — never deletes', async () => {
    const input = dom.window.document.createElement('textarea');
    input.value = 'typed';
    drafts.watchDraft('dm:7', input);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    // A deep link can reach openGroup/openDmConversation after the
    // conversation's DOM is already gone; flushing there must cancel
    // the debounce without writing an empty capture over anything.
    drafts.flushDraft({ key: 'dm:7', inputEl: null, composer: null });

    await sleep(450);
    assert.equal(drafts.getDraft('dm:7'), null); // timer cancelled: nothing saved

    // And with a draft already stored, a no-input flush leaves it
    // alone — the restore-on-reopen path depends on this.
    drafts.saveDraft('dm:7', { text: 'previous draft' });
    drafts.flushDraft({ key: 'dm:7', inputEl: null, composer: null });
    assert.equal(drafts.getDraft('dm:7').text, 'previous draft');
});

test('captureSentDraft snapshots the outgoing text and reply, cancelling the debounce', async () => {
    const input = dom.window.document.createElement('textarea');
    input.value = 'typed but not yet saved';
    drafts.watchDraft('dm:8', input);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    const preview = {
        kind: 'text',
        text: 'the trimmed send',
        reply: { id: 9, username: 'ann', content: 'quoted' },
    };
    drafts.captureSentDraft('dm:8', preview);

    await sleep(450);

    // The capture wins over the (now-cancelled) debounce: what went
    // out is what the draft holds, reply included.
    assert.equal(drafts.getDraft('dm:8').text, 'the trimmed send');
    assert.deepEqual(drafts.getDraft('dm:8').reply, preview.reply);

    // An empty send (whitespace-only text routed away, or a preview
    // without text) deletes rather than storing ''.
    drafts.captureSentDraft('dm:8', { kind: 'text', text: '   ' });
    assert.equal(drafts.getDraft('dm:8'), null);

    // Null preview is a no-op, not a crash.
    drafts.captureSentDraft('dm:8', null);
    assert.equal(drafts.getDraft('dm:8'), null);
});

test('restoreDraftText writes text into the composer only when a draft exists', () => {
    const withDraft = composerStub2();
    drafts.saveDraft('dm:9', { text: 'draft text', reply: null });
    drafts.restoreDraftText('dm:9', withDraft);
    assert.equal(withDraft._rec.inputText, 'draft text');

    // No draft: the composer is untouched (restore must not clear it
    // either — a fresh composer is already empty).
    const fresh = composerStub2();
    drafts.restoreDraftText('dm:10', fresh);
    assert.equal(fresh._rec.inputText, null);

    // Missing composer / bad key: no crash, no calls.
    drafts.restoreDraftText('dm:9', null);
    drafts.restoreDraftText(null, withDraft);
});

test('restoreDraftReply re-attaches only a reply whose message is still loaded', () => {
    const reply = { id: 11, username: 'kim', content: 'quote' };
    drafts.saveDraft('group:3', { text: 't', reply });

    const composer = composerStub2();
    drafts.restoreDraftReply('group:3', composer, (r) => r.id === 11);
    assert.equal(composer._rec.replySet, reply);

    // The quoted message is gone (deleted, or outside the loaded
    // window): the reply stays out, the draft itself untouched.
    const composer2 = composerStub2();
    drafts.restoreDraftReply('group:3', composer2, (r) => false);
    assert.equal(composer2._rec.replySet, null);

    // A draft without a reply, and a missing composer: no-ops.
    drafts.saveDraft('group:4', { text: 'no reply' });
    const composer3 = composerStub2();
    drafts.restoreDraftReply('group:4', composer3, () => true);
    assert.equal(composer3._rec.replySet, null);
    drafts.restoreDraftReply('group:3', null, () => true);
});