// tests/polls.test.mjs
//
// R6.8: poll markers, aggregation, and card rendering. Pure logic —
// the send/render wiring lives in thread.js / dm.js and is covered
// by tests/ui/polls.playwright.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;
const {
    POLL_MARKER, VOTE_MARKER, splitPollMarker, parseVoteMarker,
    buildPollContent, buildVoteContent, buildRetractContent, aggregatePolls, pollCounts,
    pollCardHtml,
} = await import(js('chat/poll.js'));

test('splitPollMarker: round-trip with a valid marker', () => {
    const { text, poll } = splitPollMarker(buildPollContent('Lunch?', ['Pizza', 'Salad']));
    assert.equal(text, 'Lunch?');
    assert.deepEqual(poll, { options: ['Pizza', 'Salad'], anonymous: false, locked: false, quiz: false, correct: null });
});

test('splitPollMarker: too few or too many options are stripped', () => {
    assert.equal(splitPollMarker(buildPollContent('Q?', ['Only one'])).poll, null);
    assert.equal(splitPollMarker(buildPollContent('Q?', Array.from({ length: 11 }, (_, i) => `O${i}`))).poll, null);
    assert.equal(splitPollMarker('plain text').poll, null);
});

test('splitPollMarker: malformed markers are stripped silently', () => {
    assert.deepEqual(splitPollMarker('Q?' + POLL_MARKER + '{nope'), { text: 'Q?', poll: null });
    assert.deepEqual(splitPollMarker('Q?' + POLL_MARKER + JSON.stringify({ options: ['x'.repeat(121), 'y'] })), { text: 'Q?', poll: null });
});

test('parseVoteMarker: valid vote and rejected shapes', () => {
    assert.deepEqual(parseVoteMarker(buildVoteContent(42, 1)), { pollId: 42, option: 1, retract: false });
    assert.equal(parseVoteMarker(buildVoteContent(0, 0)), null);
    assert.equal(parseVoteMarker(buildVoteContent(5, -1)), null);
    assert.equal(parseVoteMarker('not a vote'), null);
    assert.equal(parseVoteMarker(VOTE_MARKER + '{bad'), null);
});

test('aggregatePolls: latest vote per sender wins, unknown polls dropped', () => {
    const messages = [
        { id: 10, sender_id: 1, content: buildPollContent('Pick?', ['A', 'B']) },
        { id: 11, sender_id: 2, content: buildVoteContent(10, 0) },
        { id: 12, sender_id: 2, content: buildVoteContent(10, 1) },
        { id: 13, sender_id: 3, content: buildVoteContent(10, 1) },
        { id: 14, sender_id: 4, content: buildVoteContent(99, 0) },
        { id: 15, sender_id: 5, content: buildVoteContent(10, 7) },
    ];
    const polls = aggregatePolls(messages);
    assert.equal(polls.size, 1);
    const entry = polls.get(10);
    assert.deepEqual(pollCounts(entry), [0, 2]);
    assert.equal(entry.votes.get(2), 1, 'sender 2 changed their vote');
});

test('modes: quiz forces lock, invalid quiz payloads rejected', () => {
    const { poll } = splitPollMarker(buildPollContent('Q?', ['A', 'B'], { quiz: true, correct: 1 }));
    assert.equal(poll.quiz, true);
    assert.equal(poll.locked, true, 'quiz forces locked');
    assert.equal(poll.correct, 1);
    assert.equal(splitPollMarker('Q?' + POLL_MARKER + JSON.stringify({ options: ['A', 'B'], quiz: true })).poll, null);
    assert.equal(splitPollMarker('Q?' + POLL_MARKER + JSON.stringify({ options: ['A', 'B'], quiz: true, correct: 5 })).poll, null);
});

test('aggregatePolls: locked polls keep first vote, retractions ignored', () => {
    const messages = [
        { id: 10, sender_id: 1, content: buildPollContent('Pick?', ['A', 'B'], { locked: true }) },
        { id: 11, sender_id: 2, content: buildVoteContent(10, 0) },
        { id: 12, sender_id: 2, content: buildVoteContent(10, 1) },
        { id: 13, sender_id: 2, content: buildRetractContent(10) },
    ];
    const entry = aggregatePolls(messages).get(10);
    assert.equal(entry.votes.get(2), 0);
});

test('aggregatePolls: unlocked retract removes the vote', () => {
    const messages = [
        { id: 10, sender_id: 1, content: buildPollContent('Pick?', ['A', 'B']) },
        { id: 11, sender_id: 2, content: buildVoteContent(10, 1) },
        { id: 12, sender_id: 2, content: buildRetractContent(10) },
    ];
    const entry = aggregatePolls(messages).get(10);
    assert.deepEqual(pollCounts(entry), [0, 0]);
});

test('pollCardHtml: escapes hostile options and marks the current vote', () => {
    const entry = { question: 'Pick <b>?', options: ['<script>x</script>', 'Safe'], votes: new Map([[7, 1]]) };
    const html = pollCardHtml(entry, { pollId: 10, myId: 7 });
    assert.ok(!html.includes('<script>'), 'no raw script');
    assert.ok(!html.includes('<b>?'), 'question escaped');
    assert.equal((html.match(/aria-checked="true"/g) || []).length, 1, 'exactly one selected option');
    assert.ok(html.includes('data-poll-id="10"'));
});
