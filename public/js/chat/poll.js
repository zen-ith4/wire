// ============================================================
// Polls (roadmap R6.8, docs/POLLS_DESIGN.md)
// ------------------------------------------------------------
// A poll is a plaintext marker inside the encrypted content — no
// envelope change. The creation message's text is the question,
// plus a suffix marker `⟦poll⟧{options}`; a vote is a message whose
// entire content is `⟦vote⟧{poll, option}`. Votes are normal
// encrypted messages; aggregation is client-side: per sender, the
// latest vote (highest message id) wins. The marker is presentation
// data, not provenance — anyone can type it, and it asserts nothing
// about authenticity (the same honesty note the forward marker
// carries). Malformed markers are stripped silently, never shown.
// ============================================================

import { escapeHtml } from '../core/utils.js';
import { t } from '../core/i18n.js';

export const POLL_MARKER = '\u27E6poll\u27E7';
export const VOTE_MARKER = '\u27E6vote\u27E7';

export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = 10;
export const POLL_MAX_QUESTION = 200;
export const POLL_MAX_OPTION = 120;

function isValidPollShape(parsed) {
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.options)) return false;
    if (parsed.options.length < POLL_MIN_OPTIONS || parsed.options.length > POLL_MAX_OPTIONS) return false;
    if (!parsed.options.every(
        (o) => typeof o === 'string' && o.length >= 1 && o.length <= POLL_MAX_OPTION
    )) return false;
    for (const flag of ['anonymous', 'locked', 'quiz']) {
        if (parsed[flag] !== undefined && typeof parsed[flag] !== 'boolean') return false;
    }
    if (parsed.quiz === true) {
        if (!Number.isInteger(parsed.correct) || parsed.correct < 0 || parsed.correct >= parsed.options.length) return false;
    } else if (parsed.correct !== undefined) return false;
    return true;
}

/**
 * Splits a poll marker off decrypted text. Returns
 * `{ text, poll }` where poll is `{ options }` or null. The question
 * is the remaining text, capped at POLL_MAX_QUESTION.
 */
export function splitPollMarker(text) {
    const raw = text == null ? '' : String(text);
    const idx = raw.lastIndexOf(POLL_MARKER);
    if (idx === -1) return { text: raw, poll: null };
    const body = raw.slice(0, idx);
    try {
        const parsed = JSON.parse(raw.slice(idx + POLL_MARKER.length));
        if (isValidPollShape(parsed) && body.length >= 1 && body.length <= POLL_MAX_QUESTION) {
            return {
                text: body,
                poll: {
                    options: parsed.options,
                    anonymous: parsed.anonymous === true,
                    // Quiz always locks.
                    locked: parsed.quiz === true || parsed.locked === true,
                    quiz: parsed.quiz === true,
                    correct: parsed.quiz === true ? parsed.correct : null,
                },
            };
        }
    } catch { /* malformed marker: stripped, no card */ }
    return { text: body, poll: null };
}

/** Parses a vote message. Returns `{ pollId, option, retract }` or null. */
export function parseVoteMarker(text) {
    const raw = text == null ? '' : String(text);
    if (!raw.startsWith(VOTE_MARKER)) return null;
    try {
        const parsed = JSON.parse(raw.slice(VOTE_MARKER.length));
        if (!parsed || typeof parsed !== 'object') return null;
        if (!Number.isInteger(parsed.poll) || parsed.poll < 1) return null;
        if (parsed.retract === true) return { pollId: parsed.poll, option: null, retract: true };
        if (!Number.isInteger(parsed.option) || parsed.option < 0) return null;
        return { pollId: parsed.poll, option: parsed.option, retract: false };
    } catch {
        return null;
    }
}

/** Builds the content of a poll creation message. */
export function buildPollContent(question, options, modes = {}) {
    const payload = { options };
    if (modes.anonymous) payload.anonymous = true;
    if (modes.quiz) { payload.quiz = true; payload.correct = modes.correct; payload.locked = true; }
    else if (modes.locked) payload.locked = true;
    return `${question}${POLL_MARKER}${JSON.stringify(payload)}`;
}

/** Builds the content of a vote message. */
export function buildVoteContent(pollId, optionIndex) {
    return `${VOTE_MARKER}${JSON.stringify({ poll: pollId, option: optionIndex })}`;
}

/** Builds the content of a vote retraction message. */
export function buildRetractContent(pollId) {
    return `${VOTE_MARKER}${JSON.stringify({ poll: pollId, retract: true })}`;
}

/**
 * Aggregates poll state from decrypted messages. Returns a Map
 * keyed by the poll creation message id:
 * `{ question, options, anonymous, locked, quiz, correct,
 *    votes: Map<senderId, optionIndex> }`.
 * Locked (and quiz) polls: the FIRST valid vote per sender wins —
 * later votes and retractions are ignored. Unlocked polls: the
 * latest vote wins and a retraction removes the vote. Votes for
 * unknown polls or out-of-range options are dropped.
 */
export function aggregatePolls(messages) {
    const polls = new Map();
    const votes = [];
    for (const m of messages || []) {
        if (!m || typeof m.content !== 'string') continue;
        const vote = parseVoteMarker(m.content);
        if (vote) {
            votes.push({ ...vote, senderId: m.sender_id, id: m.id, username: m.sender_username || m.username || null });
            continue;
        }
        const { text, poll } = splitPollMarker(m.content);
        if (poll && Number.isInteger(m.id)) {
            polls.set(m.id, {
                question: text, options: poll.options,
                anonymous: poll.anonymous, locked: poll.locked,
                quiz: poll.quiz, correct: poll.correct,
                votes: new Map(),
                voterNames: new Map(),
            });
        }
    }
    votes.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
    for (const v of votes) {
        const poll = polls.get(v.pollId);
        if (!poll) continue;
        if (v.retract) {
            if (!poll.locked) poll.votes.delete(v.senderId);
            continue;
        }
        if (v.option >= poll.options.length) continue;
        if (poll.locked && poll.votes.has(v.senderId)) continue;
        poll.votes.set(v.senderId, v.option);
        if (v.username) poll.voterNames.set(v.senderId, v.username);
    }
    return polls;
}

/** Counts per option for one poll entry. */
export function pollCounts(entry) {
    const counts = entry.options.map(() => 0);
    for (const option of entry.votes.values()) counts[option] += 1;
    return counts;
}

/**
 * The poll card below a bubble. Results stay hidden until the viewer
 * has voted (or is the creator); locked/quiz polls disable further
 * voting once voted. All text is escaped.
 */
export function pollCardHtml(entry, { pollId, myId = null, scope = '', isCreator = false } = {}) {
    if (!entry || !Array.isArray(entry.options)) return '';
    const counts = pollCounts(entry);
    const total = counts.reduce((a, b) => a + b, 0);
    const mine = myId != null ? entry.votes.get(myId) : undefined;
    const showResults = isCreator || mine !== undefined;
    const typeLabel = entry.quiz ? t('chat.poll.type_quiz')
        : entry.anonymous ? t('chat.poll.type_anonymous')
        : entry.locked ? t('chat.poll.type_locked')
        : t('chat.poll.type_open');
    const optionsHtml = entry.options.map((opt, i) => {
        const pct = total ? Math.round((counts[i] / total) * 100) : 0;
        const quizMark = entry.quiz && showResults && i === entry.correct
            ? ` <span class="chat-poll-correct" aria-label="${escapeHtml(t('chat.poll.correct'))}">✓</span>` : '';
        const quizWrong = entry.quiz && showResults && mine === i && i !== entry.correct
            ? ` <span class="chat-poll-wrong" aria-label="${escapeHtml(t('chat.poll.wrong'))}">✗</span>` : '';
        const disabled = entry.locked && mine !== undefined && mine !== i;
        return `
        <button type="button" class="chat-poll-option${mine === i ? ' is-mine' : ''}${disabled ? ' is-disabled' : ''}"
          role="radio" aria-checked="${mine === i ? 'true' : 'false'}"${disabled ? ' aria-disabled="true"' : ''}
          data-action="poll-vote" data-scope="${escapeHtml(scope)}"
          data-poll-id="${pollId}" data-option-index="${i}">
          <span class="chat-poll-option-text">${escapeHtml(opt)}${quizMark}${quizWrong}</span>
          ${showResults ? `<span class="chat-poll-option-bar" style="--pct:${pct}%"></span>
          <span class="chat-poll-option-count">${counts[i]} · ${pct}%</span>` : ''}
        </button>`; }).join('');
    const actions = [];
    if (!entry.anonymous) actions.push(`<button type="button" class="btn btn-ghost chat-poll-view-votes" data-action="poll-view-votes" data-poll-id="${pollId}" data-scope="${escapeHtml(scope)}">${escapeHtml(t('chat.poll.view_votes'))}</button>`);
    if (mine !== undefined && !entry.locked) actions.push(`<button type="button" class="btn btn-ghost chat-poll-retract" data-action="poll-retract" data-poll-id="${pollId}" data-scope="${escapeHtml(scope)}">${escapeHtml(t('chat.poll.retract'))}</button>`);
    return `<div class="chat-poll-card">
      <div class="chat-poll-type">${escapeHtml(typeLabel)}</div>
      <div class="chat-poll-question">${escapeHtml(entry.question)}</div>
      <div class="chat-poll-options" role="radiogroup" aria-label="${escapeHtml(entry.question)}">${optionsHtml}</div>
      ${showResults ? `<div class="chat-poll-total">${total} ${total === 1 ? 'vote' : 'votes'}</div>` : ''}
      ${entry.quiz && showResults && mine !== undefined ? `<div class="chat-poll-quiz-result">${mine === entry.correct ? escapeHtml(t('chat.poll.quiz_correct')) : escapeHtml(t('chat.poll.quiz_wrong'))}</div>` : ''}
      ${actions.length ? `<div class="chat-poll-actions">${actions.join('')}</div>` : ''}
    </div>`;
}
