// public/js/chat/thread.js
//
// Shared message-thread logic extracted from chat.js and dm.js
// (plan_prompt.md Phase 3), verified line-by-line against both
// sources rather than assumed — see the per-function notes below for
// exactly what was identical, what diverged and became a config
// option, and what was deliberately NOT extracted.
//
// One thread instance = one paginated message list backed by one
// cache entry. A consumer with multiple simultaneous lists (dm.js's
// per-peer conversations; group.js's per-group threads) creates one
// instance per key and swaps which one is "active"/mounted itself —
// this module only knows about rendering whichever single cache it's
// given into whichever single container id it's given.
//
// NOT extracted (deliberately, not an oversight):
// - chat.js's reconcileChat(): a full gap/deletion/reaction-diff
//   reconciliation against a freshly-fetched window. dm.js's
//   syncDmMessagesSince() is a materially simpler "fetch anything
//   newer, append it" strategy — these are different algorithms, not
//   a cosmetic difference. This module implements only the simpler
//   (DM-style) one as `syncSince`; a thread that wants chat.js's
//   fuller reconciliation still needs its own logic for that, same
//   as chat.js has today.

import { t } from '../core/i18n.js';
import { getCurrentUser } from '../core/auth.js';
import {
    escapeHtml,
    emptyState,
    showToast,
    animateRemoval,
    formatDate,
} from '../core/utils.js';
import { messageBodyHtml } from './message-body.js';
import { ICONS } from '../icons.js';
// R3.3: the "Forwarded" marker convention (label + content strip).
// Import-free on purpose: renderers and their tests must not pull in
// the api/crypto/send stack (see forward-marker.js).
import { splitForwardedText } from './forward-marker.js';
import { splitPreviewMarker } from './link-preview.js';
import { splitPollMarker, parseVoteMarker, aggregatePolls, pollCardHtml, buildVoteContent, buildRetractContent } from './poll.js';
import { openPollVotes } from './poll-votes.js';
import { pollPreviewText } from './poll-preview.js';
import { announceIncoming } from './announce.js';
import { avatarHtml } from '../ui/avatar.js';
import { showConfirm } from '../ui/confirm.js';
// R6.3: countdown label for messages under a disappearing-message
// timer (the same label the DM rows carry; chat/timers.js refreshes
// every data-expiry-at element once a minute).
import { formatCountdown } from './timers.js';
import { renderReactionsRow, reactButtonHtml, updateMessageReactions } from './reactions.js';
import {
    formatTime,
    formatFullDateTime,
    joinsPrevious,
    messageTime,
    dayKey,
    buildDateSeparatorEl,
} from './dm-layout.js';
import { copyText } from '../files/links.js';
import { buildReplyQuoteHtml, buildReplyPreview } from './reply.js';
import { setMessageAccent } from './message-accent.js';
import {
    buildPendingSendRow,
    setPendingSendState,
} from './pending-send.js';
import {
    cleanupImageUrls,
    revokeAttachmentImage,
} from '../media/attachments.js';

// Group attachments render through chat/group-attachments.js (which sets
// __groupAttachmentHtml below) when the feature flag is on. This fallback
// covers rows reaching the thread without it (flag off, or a modified
// client that posted an attachment the encrypted path cannot render): an
// inert, non-interactive note, filename escaped as text. It never tries
// to fetch an encrypted group body as a plain file.
function unsupportedAttachmentHtml(msg) {
    const name = msg.attachment_name ? escapeHtml(String(msg.attachment_name)) : 'attachment';
    return `<div class="chat-attachment chat-attachment-unsupported">
        <span class="chat-attachment-name">${name}</span>
        <em>(attachments aren't available in groups yet)</em>
    </div>`;
}

// Local copy of Y's media/attachments.js helper. This X tree's
// attachments.js has no such export and is intentionally left untouched
// (DM attachment path stays exactly as X ships it). Same behaviour: revoke
// the blob: URL recorded on any <audio>/<video> under `root`.
function revokeMediaPlayerBlobUrls(root) {
    if (!root) {
        return;
    }

    const selector = 'audio[data-blob-url], video[data-blob-url]';

    const els = [
        ...(root.matches?.(selector) ? [root] : []),
        ...root.querySelectorAll(selector),
    ];

    for (const el of els) {
        const url = el.dataset.blobUrl;

        if (!url) {
            continue;
        }

        URL.revokeObjectURL(url);
        delete el.dataset.blobUrl;
    }
}

// scope -> thread instance, so the single set of window.thread*
// delegate handlers below can dispatch to whichever thread a click
// came from (replaces chat.js's window.replyToChatMessage/
// deleteChatMessage and dm.js's window.replyToDmMessage/
// deleteDmMessage with one shared pair instead of a third copy for
// group.js).
const registry = new Map();

/**
 * @param {object} config
 * @param {string} config.scope 'chat' | 'dm' | 'group' — passed
 *   straight through to reactions.js/reply.js/media/attachments.js,
 *   which already key their own container-id maps and (for
 *   attachments) URL construction by this same string. See
 *   reactions.js's setActiveGroupIdGetter for why 'group' needs one
 *   extra piece of wiring those other two scopes don't.
 * @param {string} config.containerId DOM id of the scrollable list
 * @param {{icon: string, title: string, subtitle: string}|() => object} config.emptyStateConfig
 * @param {(limit: number) => Promise<object[]>} config.fetchRecent
 * @param {(before: string, limit: number) => Promise<object[]>} config.fetchBefore
 * @param {(since: string, limit: number) => Promise<object[]>} [config.fetchSince]
 *   omit to skip reconciliation entirely (caller re-fetches instead)
 * @param {(raw: object[]) => Promise<object[]>} [config.decorate]
 *   identity by default. For DM/group this is where decryption
 *   happens; may reject (see onDecorateError for the live-arrival
 *   path — a batch-level failure here just toasts and returns []).
 * @param {(error: Error, raw: object) => {html: string}|null} [config.onDecorateError]
 *   called when decorating ONE live-arriving message fails (e.g. a
 *   group message whose Sender Key hasn't been received yet). Return
 *   {html} to render a placeholder bubble, or null/omit to silently
 *   drop the message — matches dm.js's current "never let ciphertext
 *   reach the DOM" behavior.
 * @param {(msg: object) => void} [config.onDecrypted] called once per
 *   live message AFTER it decrypted successfully and entered the
 *   cache, BEFORE any DOM drawing (R2.1: group.js uses it to run the
 *   notification decision for the open-group case). Never called for
 *   bulk/history loads, for undecryptable rows, or for arrivals
 *   marked silent (reconnect reconciliation).
 * @param {(msg: object) => number} [config.getSenderId] default: msg.sender_id
 * @param {(msg: object) => string} [config.getSenderName] default: msg.sender_username
 * @param {(msg: object, currentUser: object) => boolean} config.canDelete
 *   REQUIRED, not defaulted — chat.js and dm.js happen to agree
 *   (own || currentUser.is_admin) but a group's real rule also
 *   depends on group role, a dimension neither of those has, so
 *   there is no safe shared default to fall back to.
 * @param {(id: number) => Promise<void>} config.deleteMessage DELETE call
 * @param {(id: number) => void} [config.onMessageRemoved] called (best
 *   effort, exceptions swallowed) right after a message is dropped from
 *   the thread cache, BEFORE its DOM node is removed, when the message is
 *   deleted — locally or by the server. Gives the owning scope a hook to
 *   invalidate per-message caches of its own: group attachments keep their
 *   decrypted bytes keyed by message id (see group-attachments.js's
 *   forgetGroupAttachmentRow), which nothing else on the deletion path
 *   touches.
 * @param {() => object|null} [config.getComposer] returns the
 *   createComposer() instance, for setReplyTo wiring
 * @param {() => boolean} [config.isMounted] is THIS thread the one
 *   currently shown in `containerId`? Several threads share one
 *   container id (one per group), so anything that draws into the DOM
 *   must check it, or a message for group A gets painted into group
 *   B's visible list (audit F-E). Defaults to true (chat/dm style
 *   single-thread consumers). Cache updates happen either way.
 */
// ---------- Auto-load older messages on scroll (R3.2) ----------
// Moved from dm.js so DMs and groups share one implementation. The
// observer watches the "Load older messages" row (#chat-load-more-row)
// with IntersectionObserver and invokes the same callback the manual
// button already uses — rather than a parallel scroll-position/
// pixel-threshold system. The loader's own reentrancy guard
// (loadingOlder / hasMore) is what actually prevents duplicate/
// concurrent requests; the observer may fire more than once while the
// row is in view.
//
// Without IntersectionObserver (old engines, some embedded WebViews)
// this degrades to the manual button, which stays rendered by the
// threads regardless — the roadmap keeps that as the explicit
// fallback.
export function createLoadMoreAutoLoader(onLoadMore, { rootMargin = '200px 0px 0px 0px' } = {}) {
    const supported = typeof IntersectionObserver !== 'undefined';
    let observer = null;
    // IntersectionObserver fires once on observe() — on initial paint
    // the load-more row can still be inside the viewport (content-visibility
    // intrinsic sizing makes scrollHeight unreliable for the first scroll
    // assignment), and that first callback is not a scroll. The first
    // scroll event arms the loader; the click on the button itself
    // still works.
    let armed = false;
    let lastIntersecting = false;
    const arm = () => {
        if (!armed) {
            armed = true;
            // The row may already be intersecting (the observer only
            // fires on change), so re-check now instead of waiting
            // for a scroll that moves it out and back in.
            if (lastIntersecting) void onLoadMore();
        }
    };

    const onIntersect = (entries) => {
        lastIntersecting = entries.some((entry) => entry.isIntersecting);
        if (!armed) return;
        for (const entry of entries) {
            if (entry.isIntersecting) void onLoadMore();
        }
    };

    return {
        /**
         * Point the observer at a container (root margin on top only:
         * fires a bit before the row is actually on-screen so the next
         * page is ready by the time the user gets there) and watch the
         * row inside it. Re-attaching disconnects the previous observer
         * first, so a rebuilt container never leaves a stale root
         * holding its detached subtree alive.
         */
        attach(container) {
            if (!supported || !container) return;
            observer?.disconnect();
            this._scrollEl?.removeEventListener('scroll', arm);
            this._scrollEl = container;
            armed = false;
            container.addEventListener('scroll', arm, { passive: true });
            observer = new IntersectionObserver(onIntersect, {
                root: container,
                rootMargin,
                threshold: 0,
            });
            this.observeRow(container);
        },

        /**
         * Re-watch the row after a paint: there is ever only one
         * load-more row at a time, so disconnecting before re-observing
         * is enough — no stale targets pile up.
         */
        observeRow(container) {
            if (!observer || !container) return;
            observer.disconnect();
            const row = container.querySelector('#chat-load-more-row');
            if (row) observer.observe(row);
        },

        disconnect() {
            observer?.disconnect();
            observer = null;
            this._scrollEl?.removeEventListener('scroll', arm);
            this._scrollEl = null;
            armed = false;
        },
    };
}

// Only ONE thread is mounted at a time (same container id, same
// reasoning as the shared #chat-load-more-row id). activate() must not
// leave the previously mounted thread's observer attached: its root is
// a detached container after the switch, and an observer holding a
// detached root keeps that whole subtree alive.
let mountedAutoLoader = null;

const NEAR_BOTTOM_PX = 80;

export function createMessageThread(config) {
    const {
        scope,
        containerId,
        emptyStateConfig,
        fetchRecent,
        fetchBefore,
        fetchSince,
        decorate = async (raw) => raw,
        onDecorateError = null,
        onDecrypted = null,
        // Called with (msg, element) AFTER the element is in the DOM. The
        // group attachment loader uses it to watch a rendered row for
        // visibility (STEP 3D item 2). Absent = nothing happens.
        afterRender = null,
        // R3.2: called with (atBottom, scrollTop) after every scroll of
        // the thread's container — the group's jump-to-latest button
        // follows it. Absent = the position is still tracked in the
        // cache, nobody else is told.
        onScrollState = null,
        // R3.2: called when a RECEIVED message lands while the user is
        // reading scrollback (not at the bottom, not their own message)
        // — the group flags its jump-to-latest button from here, the
        // same indicator dm.js adds to #dm-jump-latest.
        onAwayArrival = null,
        // R4.1: a message this user should not SEE (its sender is
        // blocked — group threads only; DM blocking is enforced
        // server-side, so dm.js never uses this hook). Hidden
        // messages stay in the cache — pagination cursors, the seen
        // marker and unblock-restores-them all depend on the cache
        // staying complete — but are never DRAWN, so they appear
        // neither in the thread nor in in-conversation search, and
        // group.js gates their notification/sound from here too.
        // Default: nothing is hidden.
        isHiddenMessage = () => false,
        getSenderId = (m) => m.sender_id,
        getSenderName = (m) => m.sender_username,
        canDelete,
        deleteMessage: deleteMessageApi,
        onMessageRemoved = null,
        getComposer = () => null,
        isMounted = () => true,
    } = config;

    if (!scope || !containerId || !fetchRecent || !fetchBefore || !deleteMessageApi || !canDelete) {
        throw new Error('createMessageThread: missing required config');
    }

    // Same shape dm.js already keeps per peer in dmCache — lifted out
    // so chat's single global cache and group's per-group caches are
    // the same code path instead of hand-maintained copies. Includes
    // dm.js's loadingOlder reentrancy guard and atBottom/scrollTop
    // position memory, which chat.js's equivalent lacked — chat.js
    // degenerates to the same visible behavior either way (it's
    // always freshly loaded, so always "at bottom"), so adopting
    // DM's more careful version isn't a behavior change for chat.
    const cache = {
        messages: [],
        byId: new Map(),
        ids: new Set(),
        hasMore: true,
        oldest: null,
        // Newest server timestamp this thread has SEEN, whether or not the
        // message was decryptable/visible. It is the reconnect-sync cursor.
        // (Deriving it from visible messages meant an empty thread, or one
        // whose latest rows were undecryptable, never caught up: audit R-6.)
        newest: null,
        atBottom: true,
        scrollTop: 0,
        loadingOlder: false,
        initialized: false, // has this thread ever been loaded before
    };

    function container() {
        return document.getElementById(containerId);
    }

    // R6.8: poll state for this thread, recomputed from the cache
    // before every paint / live insert. Poll rows read it through
    // buildMessageEl; vote rows are cache-only (no DOM row).
    let pollState = new Map();
    function refreshPollState() {
        pollState = aggregatePolls(cache.messages);
    }

    /** Sends a vote for a poll (normal encrypted message, see poll.js). */
    function sendVote(pollId, optionIndex) {
        const composer = getComposer();
        if (!composer) return;
        composer.setInputText(buildVoteContent(pollId, optionIndex));
        composer.send();
    }

    function sendRetract(pollId) {
        const composer = getComposer();
        if (!composer) return;
        composer.setInputText(buildRetractContent(pollId));
        composer.send();
    }

    function showPollVotes(pollId) {
        const entry = pollState.get(Number(pollId));
        if (entry) openPollVotes(entry);
    }

    // R3.2: the shared auto-load observer (moved from dm.js) and the
    // scroll-position tracker both hang off this thread; see
    // createLoadMoreAutoLoader's doc above for the IntersectionObserver
    // fallback rule.
    const autoLoader = createLoadMoreAutoLoader(loadOlder);

    function isNearBottom(el) {
        return (
            el.scrollHeight - el.scrollTop - el.clientHeight
        ) <= NEAR_BOTTOM_PX;
    }

    // The scroll listener survives repaints (innerHTML='' keeps the
    // same element); a rebuilt container gets a fresh one on its first
    // paint, and the old listener dies with the old element.
    function wireScrollTracking(el) {
        if (!el || el.__threadScrollWired) return;
        el.__threadScrollWired = true;

        el.addEventListener('scroll', () => {
            cache.scrollTop = el.scrollTop;
            cache.atBottom = isNearBottom(el);
            if (onScrollState) onScrollState(cache.atBottom, cache.scrollTop);
        }, { passive: true });
    }

    const EPOCH_ISO = '1970-01-01T00:00:00.000Z';

    // Advance the reconnect-sync cursor. ISO-8601 timestamps of one format
    // order lexicographically, so string comparison is enough.
    function noteSeen(ts) {
        if (typeof ts === 'string' && ts && (!cache.newest || ts > cache.newest)) cache.newest = ts;
    }

    // ---------- Rendering ----------
    // Verified line-by-line against chat.js's buildChatMessageEl and
    // dm.js's buildDmMessageEl, which are identical apart from field
    // names (user_id/username vs sender_id/sender_username, handled
    // by getSenderId/getSenderName) and the canDelete rule (handled
    // by the required config.canDelete).

    function buildMessageEl(msg) {
        // A message we could not decrypt yet must NEVER fall through to
        // the normal path below: msg.content is still the raw ciphertext
        // envelope, and paintFromCache()/loadOlder() re-render cached
        // messages (audit F-D).
        if (msg.__placeholder) return placeholderEl(msg.id, msg.__placeholderHtml);

        // R6.8: a vote message is cache-only — it updates the poll card
        // (via refreshPollState) and never paints a row.
        if (typeof msg.content === 'string' && parseVoteMarker(msg.content)) {
            const voteEl = document.createElement('div');
            voteEl.className = 'chat-poll-vote';
            voteEl.dataset.msgId = msg.id;
            voteEl.hidden = true;
            return voteEl;
        }

        const currentUser = getCurrentUser();
        const senderId = getSenderId(msg);
        const senderName = getSenderName(msg);
        const own = currentUser && Number(senderId) === Number(currentUser.id);
        const allowDelete = canDelete(msg, currentUser);

        const div = document.createElement('div');
        div.className = `chat-msg${own ? ' own' : ''}`;
        div.dataset.msgId = msg.id;

        // Every bubble uses the CURRENT VIEWER's own accent color,
        // not the sender's — see message-accent.js's doc comment.
        setMessageAccent(div);

        // R3.3: a forwarded copy carries a marker inside the encrypted
        // content; strip it for the bubble and render the label instead.
        // R6.6: a preview marker (suffix) likewise — stripped for the
        // bubble and rendered as a card below it.
        const { forwarded: isForwarded, text: withPreview } = splitForwardedText(msg.content);
        const { text: messageText, preview: messagePreview } = splitPreviewMarker(withPreview);
        // R6.8: a poll marker (suffix) likewise — stripped for the bubble
        // and rendered as an interactive card below it.
        const { text: pollText, poll: messagePoll } = splitPollMarker(messageText);
        const sc = escapeHtml(scope);
        const id = Number(msg.id);
        const ts = escapeHtml(msg.timestamp || '');
        const fullTs = escapeHtml(formatFullDateTime(msg.timestamp));
        const timeText = formatTime(msg.timestamp);
        // Stable per-sender name colour (8 CSS classes in features/groups.css).
        const senderClass = own ? '' : ` chat-sender--c${Math.abs(Number(senderId) || 0) % 8}`;

        div.innerHTML = `
            ${avatarHtml(senderId, senderName, 'chat-avatar', false, true)}
            <div class="chat-msg-content">
                <div class="chat-meta">
                    ${
                        // R0.4: your own bubble does not repeat your name
                        // above it (the time stays). Other senders keep
                        // their name + colour class.
                        own
                            ? ''
                            : `<span class="chat-sender${senderClass}">${escapeHtml(senderName || '')}</span>`
                    }
                    <time class="chat-time" datetime="${ts}" title="${fullTs}">${timeText}</time>
                    ${
                        // R6.3: countdown for messages under a disappearing-
                        // message timer; refreshed once a minute by
                        // chat/timers.js (no per-message timers).
                        msg.expires_at
                            ? `<span class="chat-expiry" data-expiry-at="${Number(msg.expires_at)}" title="${escapeHtml(formatFullDateTime(msg.expires_at))}">${escapeHtml(formatCountdown(Number(msg.expires_at) - Date.now()))}</span>`
                            : ''
                    }
                </div>
                ${buildReplyQuoteHtml(msg, scope)}
                ${isForwarded ? `<div class="chat-msg-forwarded">${t('chat.messages.forwarded')}</div>` : ''}
                ${pollText ? messageBodyHtml(pollText, { memberIndex: msg.__mentionIndex, preview: messagePreview }) : ''}
                ${messagePoll ? pollCardHtml(
                    pollState.get(Number(msg.id)) ?? { question: pollText, options: messagePoll.options, anonymous: messagePoll.anonymous, locked: messagePoll.locked, quiz: messagePoll.quiz, correct: messagePoll.correct, votes: new Map() },
                    { pollId: Number(msg.id), myId: currentUser?.id ?? null, scope, isCreator: Number(msg.sender_id) === Number(currentUser?.id) }
                ) : ''}
                ${msg.has_attachment ? (msg.__groupAttachmentHtml || unsupportedAttachmentHtml(msg)) : ''}
                <div class="chat-msg-actions" role="toolbar" aria-label="${t('chat.messages.actions_aria')}">
                    <div class="chat-msg-actions-bar">
                        ${getComposer() ? `<button type="button" class="chat-msg-reply" title="${t('chat.messages.reply')}" aria-label="${t('chat.messages.reply')}" data-action="thread-reply" data-scope="${sc}" data-msg-id="${id}">${ICONS.reply}</button>` : ''}
                        ${
                            // Forward: text, attachments and polls (R3.3
                            // extension); never undecryptable rows. Polls
                            // forward with their marker intact.
                            (messageText || msg.has_attachment) && !msg.undecryptable
                                ? `<button type="button" class="chat-msg-forward" title="${t('chat.messages.forward')}" aria-label="${t('chat.messages.forward')}" data-action="thread-forward" data-scope="${sc}" data-msg-id="${id}">${ICONS.forward}</button>`
                                : ''
                        }
                        ${reactButtonHtml(msg, scope)}
                        ${messageText ? `<button type="button" class="chat-msg-copy" title="${t('chat.messages.copy_text')}" aria-label="${t('chat.messages.copy_text')}" data-action="thread-copy" data-scope="${sc}" data-msg-id="${id}">${ICONS.copy}</button>` : ''}
                        ${allowDelete ? `<button type="button" class="chat-msg-delete" title="${t('chat.messages.delete')}" aria-label="${t('chat.messages.delete')}" data-action="thread-delete" data-scope="${sc}" data-msg-id="${id}">${ICONS.trash}</button>` : ''}
                    </div>
                </div>
                ${renderReactionsRow(msg, scope)}
            </div>
            <time class="chat-time chat-time-side" datetime="${ts}" title="${fullTs}" aria-hidden="true">${timeText}</time>
            ${
                msg.expires_at
                    ? `<span class="chat-expiry" aria-hidden="true" data-expiry-at="${Number(msg.expires_at)}" title="${escapeHtml(formatFullDateTime(msg.expires_at))}">${escapeHtml(formatCountdown(Number(msg.expires_at) - Date.now()))}</span>`
                    : ''
            }
        `;

        return div;
    }

    // Sender grouping + date separators, same rules and classes as the DM
    // list (dm-layout.js): consecutive messages from one sender join into a
    // run (hidden avatar/name, tighter corners) and a divider introduces
    // each new calendar day. Pure presentation, derived from the cache, so
    // it is safe to re-run after any DOM change.
    function relayout() {
        const el = container();
        if (!el || !isMounted()) return;
        const myId = getCurrentUser()?.id ?? null;

        el.querySelectorAll(':scope > .dm-divider--date').forEach((n) => n.remove());

        let prev = null;
        let prevEl = null;
        let prevStart = NaN;

        for (const row of el.querySelectorAll(':scope > .chat-msg[data-msg-id]')) {
            row.classList.remove('chat-msg--joined-prev', 'chat-msg--joined-next');
            const msg = cache.byId.get(Number(row.dataset.msgId));
            if (!msg || !msg.timestamp) {
                prev = null;
                prevEl = null;
                continue;
            }

            if (!prev || dayKey(prev.timestamp) !== dayKey(msg.timestamp)) {
                el.insertBefore(buildDateSeparatorEl(msg.timestamp), row);
            }

            const join = joinsPrevious(prev, prevStart, msg, { myId });
            if (join) {
                row.classList.add('chat-msg--joined-prev');
                prevEl.classList.add('chat-msg--joined-next');
            } else {
                prevStart = messageTime(msg);
            }
            prev = msg;
            prevEl = row;
        }
    }

    function buildLoadMoreEl(onClick) {
        const row = document.createElement('div');
        row.className = 'load-more-row';
        row.id = 'chat-load-more-row'; // literal, shared id — only one thread is ever mounted at a time, same as chat.js/dm.js today
        const btn = document.createElement('button');
        btn.className = 'load-more-btn';
        btn.textContent = t('chat.messages.load_older');
        btn.onclick = onClick;
        row.appendChild(btn);
        return row;
    }

    function renderEmptyState() {
        const el = container();
        if (!el) return;
        const cfg = typeof emptyStateConfig === 'function' ? emptyStateConfig() : emptyStateConfig;
        const { icon = ICONS.chat, title = t('chat.messages.no_messages'), subtitle = '' } = cfg || {};
        el.innerHTML = emptyState(icon, title, subtitle);
    }

    function notifyRendered(pairs) {
        if (!afterRender) return;
        for (const [msg, node] of pairs) {
            try {
                afterRender(msg, node);
            } catch (e) {
                console.error(`[thread:${scope}] afterRender failed:`, e);
            }
        }
    }

    function paintFromCache() {
        const el = container();
        if (!el || !isMounted()) return;

        cleanupImageUrls(el, scope);

        // R3.2: scroll tracking + the shared auto-load observer follow
        // every paint. attach() is idempotent per container (it only
        // re-points the observer), and the element survives repaints,
        // so this runs once per mount in practice.
        wireScrollTracking(el);
        autoLoader.attach(el);

        if (cache.messages.length === 0) {
            renderEmptyState();
            // A full page may still have had nothing we could decrypt;
            // keep offering older history instead of dead-ending.
            if (cache.hasMore && cache.oldest) el.insertBefore(buildLoadMoreEl(loadOlder), el.firstChild);
            else cache.hasMore = false;
            autoLoader.observeRow(el);
            return;
        }

        refreshPollState();
        const frag = document.createDocumentFragment();
        const built = [];

        if (cache.hasMore) {
            frag.appendChild(buildLoadMoreEl(loadOlder));
        }

        for (const msg of cache.messages) {
            // R4.1: blocked senders' rows are cached but never drawn.
            if (isHiddenMessage(msg)) continue;
            const node = buildMessageEl(msg);
            frag.appendChild(node);
            built.push([msg, node]);
        }

        if (built.length === 0) {
            // Every cached row is hidden (a block made since the last
            // paint). Keep the empty state honest, and "load older"
            // still pages through history when there is more.
            renderEmptyState();
            if (cache.hasMore && cache.oldest) el.insertBefore(buildLoadMoreEl(loadOlder), el.firstChild);
            autoLoader.observeRow(el);
            return;
        }

        el.innerHTML = '';
        el.appendChild(frag);
        relayout();

        // The elements are in the DOM now, so a row can be observed.
        notifyRendered(built);

        autoLoader.observeRow(el);

        if (cache.atBottom) {
            // Scroll to the bottom after layout: content-visibility
            // rows are not laid out at append time, so an immediate
            // assignment can land mid-list. Retry across frames until
            // it sticks.
            const scrollToBottom = (attempt) => {
                el.scrollTop = el.scrollHeight;
                const maxTop = el.scrollHeight - el.clientHeight;
                if ((maxTop <= 0 || el.scrollTop < maxTop - 1) && attempt < 30) {
                    requestAnimationFrame(() => scrollToBottom(attempt + 1));
                }
            };
            requestAnimationFrame(() => scrollToBottom(0));
        } else {
            el.scrollTop = cache.scrollTop;
        }
    }

    // ---------- Fetch / decorate ----------

    async function safeDecorate(raw) {
        try {
            return await decorate(raw);
        } catch (e) {
            console.error(`[thread:${scope}] failed to decorate message batch:`, e);
            showToast(t('chat.messages.some_undecryptable'), 'error');
            return [];
        }
    }

    async function loadRecent() {
        const el = container();

        try {
            const raw = await fetchRecent(50);
            const decorated = await safeDecorate(raw);

            cache.messages = [];
            cache.byId.clear();
            cache.ids.clear();
            cache.initialized = true;

            for (const msg of decorated) {
                cache.ids.add(msg.id);
                cache.byId.set(msg.id, msg);
                cache.messages.push(msg);
            }

            // Pagination is about what the SERVER returned, not what we
            // managed to decrypt: messages dropped as undecryptable must
            // not shrink the page count (that silently disabled "load
            // older") or move the cursor past history (audit F-C).
            if (raw.length > 0) {
                cache.oldest = raw[0].timestamp;
                cache.hasMore = raw.length >= 50;
                noteSeen(raw[raw.length - 1].timestamp);
            } else {
                cache.hasMore = false;
                // Loaded empty: everything that exists from now on is new.
                noteSeen(EPOCH_ISO);
            }

            cache.atBottom = true;
            paintFromCache();

            // Live messages that arrived while this first load was in
            // flight were parked (see addLiveMessage); replay them now.
            for (const m of earlyLive.splice(0)) await addLiveMessage(m);
        } catch (e) {
            if (el && isMounted()) el.innerHTML = emptyState(ICONS.empty, t('chat.messages.failed_to_load'), e.message);
        }
    }

    async function loadOlder() {
        if (cache.loadingOlder || !cache.hasMore || !cache.oldest) return;

        const el = container();
        const btnRow = document.getElementById('chat-load-more-row');
        if (btnRow) btnRow.querySelector('.load-more-btn').textContent = 'Loading…';

        cache.loadingOlder = true;

        try {
            const raw = await fetchBefore(cache.oldest, 50);
            cache.loadingOlder = false;

            // The load-more row has ONE shared literal id (only one thread is
            // mounted at a time), so it belongs to whichever thread is on
            // screen NOW. If the user switched threads while this request was
            // in flight, that row is someone else's: leave it alone and just
            // keep the fetched page in THIS thread's cache (audit R-2).
            const mountedNow = isMounted();
            const btnRow2 = mountedNow ? document.getElementById('chat-load-more-row') : null;
            if (mountedNow && !btnRow2) return; // stale: thread was repainted meanwhile
            btnRow2?.remove();

            if (raw.length === 0) {
                cache.hasMore = false;
                return;
            }

            const decorated = await safeDecorate(raw);
            const fresh = decorated.filter((m) => !cache.ids.has(m.id));

            cache.oldest = raw[0].timestamp;
            cache.hasMore = raw.length >= 50;

            const oldTop = el ? el.scrollTop : 0;
            const prevHeight = el ? el.scrollHeight : 0;

            const frag = document.createDocumentFragment();
            if (cache.hasMore) frag.appendChild(buildLoadMoreEl(loadOlder));
            const built = [];

            for (const msg of fresh) {
                // R4.1: the cache stays complete (hidden rows keep the
                // cursors and come back on unblock) — only the DOM
                // skips blocked senders' rows.
                cache.ids.add(msg.id);
                cache.byId.set(msg.id, msg);
                if (isHiddenMessage(msg)) continue;
                const node = buildMessageEl(msg);
                frag.appendChild(node);
                built.push([msg, node]);
            }

            cache.messages = [...fresh, ...cache.messages];
            refreshPollState();

            if (el && isMounted()) {
                if (built.length > 0) el.querySelector('.empty-state')?.remove();
                el.insertBefore(frag, el.firstChild);
                relayout();
                notifyRendered(built);
                // R3.2: the row above was just rebuilt — re-point the
                // auto-load observer at it (or drop it if history is
                // now exhausted).
                autoLoader.observeRow(el);
                el.scrollTop = oldTop + (el.scrollHeight - prevHeight);
            }
        } catch (e) {
            cache.loadingOlder = false;
            const btnRow3 = isMounted() ? document.getElementById('chat-load-more-row') : null;
            if (btnRow3) btnRow3.querySelector('.load-more-btn').textContent = t('chat.messages.load_older');
            // Same as dm.js's loadOlderDm: stop auto-triggering on this
            // row after a failure — it is still in the viewport (that is
            // what triggered this call), so the observer would otherwise
            // refire immediately in a retry loop. The manual button is
            // the fallback and calls loadOlder() directly.
            autoLoader.disconnect();
            showToast(e.message, 'error');
        }
    }

    /**
     * Reconciliation for reconnect/re-open — pulls anything newer
     * than the latest cached message and appends it. This is dm.js's
     * syncDmMessagesSince() strategy specifically (see this file's
     * top-of-file note on why chat.js's fuller reconcileChat() isn't
     * extracted here).
     */
    async function syncSince() {
        // Not loaded yet -> nothing to catch up on (the first load fetches it all).
        if (!fetchSince || !cache.initialized) return;

        const lastVisible = cache.messages.length
            ? cache.messages[cache.messages.length - 1].timestamp
            : null;
        const latest = [lastVisible, cache.newest, EPOCH_ISO]
            .filter(Boolean)
            .reduce((a, b) => (a > b ? a : b));

        try {
            const raw = await fetchSince(latest, 100);
            if (raw.length === 0) return;

            for (const rawMsg of raw) {
                // Reconciliation catch-up is not a live arrival: the
                // user was away, the messages waited -- no notification
                // decision for them (R2.1).
                await addLiveMessage(rawMsg, { silent: true });
            }
        } catch (e) {
            console.error(`[thread:${scope}] sync failed:`, e);
        }
    }

    // ---------- Live message arrival (socket) ----------

    function placeholderEl(id, html) {
        const div = document.createElement('div');
        div.className = 'chat-msg';
        div.dataset.msgId = id;
        div.innerHTML = `<div class="chat-msg-content"><div class="chat-bubble">${html}</div></div>`;
        return div;
    }

    // Ids currently being decrypted, so the same message arriving twice
    // at once (socket event + syncSince after a reconnect) is rendered
    // once. cache.ids is only updated AFTER the async decrypt, so it
    // alone cannot guard that window. A Map of the in-flight promise so
    // a second arrival can AWAIT the first instead of silently
    // dropping out — optimistic sends rely on that await.
    const inflight = new Map();
    // Live messages that arrive before the first loadRecent() finished.
    const earlyLive = [];

    // Optimistic "sending…" placeholder rows, keyed by the composer's
    // pending-send key (see chat/pending-send.js). DOM-only — these
    // never enter `cache` — replaced in place when the server confirms
    // the send, or flipped to a retry affordance when it fails.
    const pendingSends = new Map();
    let pendingSendSeq = 0;

    function renderPendingSend(preview) {
        const el = container();
        if (!el || !isMounted()) return null;

        pendingSendSeq += 1;
        const key = `group-pending-${scope}-${pendingSendSeq}-${Date.now()}`;

        const row = buildPendingSendRow({
            key,
            preview,
            scope,
            currentUser: getCurrentUser(),
        });

        el.querySelector('.empty-state')?.remove();
        el.appendChild(row);
        el.scrollTop = el.scrollHeight;
        cache.atBottom = true;
        pendingSends.set(key, row);
        return key;
    }

    function markPendingSendFailed(key) {
        const row = pendingSends.get(key);
        if (!row) return;

        // Group sends keep the generic failure surface: the
        // peer-no-key explanation is a DM concept (R0.2), group
        // recipients receive their sender keys through the KDM path.
        setPendingSendState(row, 'failed', {
            onRetry: () => {
                if (!row.isConnected) return;
                setPendingSendState(row, 'sending');
                Promise.resolve(
                    getComposer()?.retryPendingSend?.(key)
                ).then((started) => {
                    if (!started && pendingSends.get(key) === row) {
                        markPendingSendFailed(key);
                    }
                });
            },
        });
    }

    /**
     * Swap a pending "sending…" row for the confirmed message, rendering
     * it AT the placeholder's position so a batch of sends whose
     * server confirmations land out of order still comes back in the
     * order they were sent. Called from the composer's onMessage hook
     * with the pending key it handed out.
     */
    async function resolvePendingSend(key, rawMsg) {
        const row = pendingSends.get(key);
        pendingSends.delete(key);
        if (!row) return;

        const el = container();
        if (!el || !isMounted() || !row.isConnected) {
            // This thread is not on screen (or was rebuilt while the
            // send was in flight): take the ordinary arrival path.
            row.remove();
            await addLiveMessage(rawMsg);
            return;
        }

        if (cache.ids.has(rawMsg.id)) {
            // The socket echo beat the HTTP response to rendering the
            // real row — the placeholder is now redundant.
            row.remove();
            return;
        }

        try {
            await addLiveMessage(rawMsg, { anchorEl: row });
        } catch (e) {
            console.error(
                `[thread:${scope}] optimistic swap failed for message ${rawMsg.id}:`,
                e
            );
        } finally {
            // Whatever happened (a concurrent delivery rendered the
            // row elsewhere, decrypt failed with no placeholder…), the
            // placeholder must not stay stuck on "Sending…".
            if (row.isConnected) row.remove();
        }
    }

    async function addLiveMessage(rawMsg, opts = {}) {
        const id = rawMsg.id;
        if (cache.ids.has(id)) return;
        noteSeen(rawMsg.timestamp);

        if (!cache.initialized) {
            earlyLive.push(rawMsg);
            return;
        }

        let running = inflight.get(id);
        if (!running) {
            running = addLiveMessageInner(
                rawMsg,
                opts.anchorEl ?? null,
                opts
            ).finally(() => {
                inflight.delete(id);
            });
            inflight.set(id, running);
        }
        await running;
    }

    async function addLiveMessageInner(rawMsg, anchorEl, opts = {}) {
        let decorated = null;
        let placeholder = null;

        try {
            // {live:true}: a decrypt failure must REJECT here so
            // onDecorateError can turn it into a placeholder. The bulk
            // path swallows per-message failures instead (see group.js).
            [decorated] = await decorate([rawMsg], { live: true });
            if (!decorated) return;
        } catch (e) {
            if (onDecorateError) placeholder = onDecorateError(e, rawMsg);

            if (!placeholder) {
                console.error(`[thread:${scope}] dropped undecodable message ${rawMsg.id}:`, e);
                return;
            }
        }

        const finalMsg = decorated || {
            ...rawMsg,
            __placeholder: true,
            __placeholderHtml: placeholder.html,
            __permanent: placeholder.permanent === true,
            __raw: rawMsg,
        };

        cache.ids.add(rawMsg.id);
        cache.byId.set(rawMsg.id, finalMsg);
        cache.messages.push(finalMsg);

        // R4.1: cached (above) but never drawn AND never announced —
        // a blocked sender's message must not reach the notification
        // hook (group.js gates sound/notification from here, and
        // skipping the hook means a blocked sender cannot make this
        // device ring even if a future consumer forgets its own
        // gate). Unblocking repaints the thread from the cache.
        if (isHiddenMessage(finalMsg)) return;

        // R2.1: the owning scope gets one callback per successfully
        // decrypted live message -- group.js runs the notification
        // decision from here, exactly once, after the cache update and
        // before any drawing. Silent arrivals (reconnect
        // reconciliation) and undecryptable rows never reach this line,
        // so history sync and catch-up never ring the device.
        if (!opts.silent && onDecrypted) {
            onDecrypted(finalMsg);
        }

        // R7.3: announce incoming messages to assistive tech (never own).
        announceIncoming({
            senderName: getSenderName(finalMsg),
            text: typeof finalMsg.content === 'string' ? finalMsg.content : '',
            own: Number(getSenderId(finalMsg)) === Number(getCurrentUser()?.id),
        });

        // Only draw if this thread is the one on screen; otherwise it is
        // repainted from cache when the user opens it (audit F-E).
        if (!isMounted()) return;

        const el = container();
        if (!el) return;

        const emptyEl = el.querySelector('.empty-state');
        if (emptyEl) el.innerHTML = '';

        refreshPollState();
        const node = buildMessageEl(finalMsg);
        node.classList.add('msg-enter');
        if (
            anchorEl &&
            anchorEl.isConnected &&
            anchorEl.parentElement === el
        ) {
            // Optimistic-send swap: land the confirmed message exactly
            // where its "sending…" placeholder was, so confirmations
            // arriving out of order keep send order.
            el.insertBefore(node, anchorEl);
            anchorEl.remove();
        } else {
            el.appendChild(node);
        }
        relayout();
        notifyRendered([[finalMsg, node]]);

        // R6.8: a vote updates its poll card in place — re-render the
        // poll row with the refreshed state.
        const liveVote = typeof finalMsg.content === 'string' ? parseVoteMarker(finalMsg.content) : null;
        if (liveVote) {
            const pollMsg = cache.byId.get(liveVote.pollId);
            const old = el.querySelector(`:scope > .chat-msg[data-msg-id="${liveVote.pollId}"]`);
            if (pollMsg && old) { old.replaceWith(buildMessageEl(pollMsg)); relayout(); }
        }

        const currentUser = getCurrentUser();
        const isOwn = decorated && Number(getSenderId(decorated)) === Number(currentUser?.id);

        // One's own message always lands at the bottom — but a send's
        // composer clears its staged chips/input after onMessage()
        // resolves, so the container grows a beat after this append.
        // Re-measure on the second frame so the scroll lands on the
        // true bottom instead of short of the fold by the composer's
        // post-send shrink. Received messages keep the synchronous
        // scroll: wasAtBottom is the reader's own position and must
        // not be overridden.
        const pinToBottom = (attempt = 0) => {
          if (!isMounted()) return;
          const live = container();
          if (!live || !live.querySelector(`.chat-msg[data-msg-id="${finalMsg.id}"]`)) return;
          live.scrollTop = live.scrollHeight;
          cache.atBottom = true;
          // content-visibility rows are not laid out at swap time, so
          // the assignment can land mid-list; retry until it sticks.
          const maxTop = live.scrollHeight - live.clientHeight;
          if ((maxTop <= 0 || live.scrollTop < maxTop - 1) && attempt < 30) {
            requestAnimationFrame(() => pinToBottom(attempt + 1));
          }
        };

        if (cache.atBottom || isOwn) {
            if (isOwn) {
                // Pin synchronously AND re-measure on the second frame.
                // The swap replaces a 5-line-clamped pending preview with
                // the full confirmed bubble, which is usually taller:
                // waiting two frames to pin left ~75px of the new message
                // below the fold for a frame before snapping — an
                // un-pinned intermediate frame on every optimistic swap.
                // The second-frame pass still catches the composer's
                // post-send shrink (see the note above pinToBottom).
                pinToBottom();
                requestAnimationFrame(() => {
                    requestAnimationFrame(pinToBottom);
                });
            } else {
                el.scrollTop = el.scrollHeight;
                cache.atBottom = true;
            }
        } else if (onAwayArrival) {
            // R3.2: a received message landed while the user is reading
            // scrollback — leave their position alone, but let the
            // consumer flag the jump-to-latest button.
            onAwayArrival(finalMsg);
        }
    }

    /**
     * Re-attempts decryption of messages that were shown as "waiting
     * for key" placeholders — call after a key delivery lands. Before
     * this existed a placeholder was permanent (its id was already in
     * cache.ids, so syncSince/reconnect skipped it). Replaces the
     * cached entry and, if drawn, the DOM node in place.
     */
    async function retryPlaceholders() {
        // A PERMANENT placeholder (e.g. "could not be verified") is never retried: only
        // "key not arrived" is.
        const pending = cache.messages.filter((m) => m.__placeholder && !m.__permanent);
        let resolved = 0;

        for (const ph of pending) {
            let decorated = null;
            try {
                [decorated] = await decorate([ph.__raw], { live: true });
            } catch (e) {
                // The key arrived but turned out to be unusable for verification: the
                // message becomes a permanent unverified placeholder instead of waiting
                // for a key forever.
                if (e?.permanent === true && onDecorateError) {
                    const permanent = onDecorateError(e, ph.__raw);
                    if (permanent?.permanent) {
                        const idx = cache.messages.findIndex((m) => m.id === ph.id);
                        if (idx !== -1) {
                            const next = { ...ph, __placeholderHtml: permanent.html, __permanent: true };
                            cache.messages[idx] = next;
                            cache.byId.set(ph.id, next);
                            const el = container();
                            if (el && isMounted()) {
                                const old = el.querySelector(`.chat-msg[data-msg-id="${Number(ph.id)}"]`);
                                if (old) { old.replaceWith(buildMessageEl(next)); relayout(); }
                            }
                        }
                    }
                }
                continue; // still no key (or unreadable) — keep the placeholder
            }
            if (!decorated) continue;

            const idx = cache.messages.findIndex((m) => m.id === ph.id);
            if (idx === -1) continue;

            cache.messages[idx] = decorated;
            cache.byId.set(ph.id, decorated);
            resolved++;

            const el = container();
            if (el && isMounted()) {
                const old = el.querySelector(`.chat-msg[data-msg-id="${Number(ph.id)}"]`);
                if (old) { old.replaceWith(buildMessageEl(decorated)); relayout(); }
            }
        }

        return resolved;
    }

    function removeMessage(id, opts = {}) {
        // R6.3 keepInCache: the disappearing-messages minute watch
        // calls this when a cached row crosses expiry locally. Derived
        // data, the onMessageRemoved hook and the DOM removal still run;
        // the cache bookkeeping is skipped — the row stays in the cache
        // until the server's delete event retires it via a plain call.
        const keepInCache = Boolean(opts && opts.keepInCache);
        if (!keepInCache) {
            cache.ids.delete(id);
            cache.byId.delete(id);
            cache.messages = cache.messages.filter((m) => m.id !== id);
        }

        // Scope-specific per-message cleanup, BEFORE any DOM work: the
        // scope may keep decrypted per-message state outside this module
        // (group attachments keep their decrypted bytes in group-
        // attachments.js's rows map, and voice messages a waveform entry
        // in media/voice-waveform.js), which nothing else on the deletion
        // path touches. Best effort: a throwing hook must never block the
        // removal itself.
        if (typeof onMessageRemoved === 'function') {
            try {
                onMessageRemoved(id);
            } catch (e) {
                console.error(`[thread:${scope}] onMessageRemoved failed:`, e);
            }
        }

        const el = container();
        if (!el) {
            revokeAttachmentImage(id, scope);
            return;
        }

        const node = el.querySelector(`.chat-msg[data-msg-id="${id}"]`);
        if (!node) return;

        cleanupImageUrls(node, scope);
        revokeAttachmentImage(id, scope);
        revokeMediaPlayerBlobUrls(node);
        animateRemoval(node, () => {
            if (!el.querySelector('.chat-msg')) renderEmptyState();
            else relayout();
        });
    }

    // ---------- Public instance ----------

    const instance = {
        scope,
        cache,
        loadRecent,
        loadOlder,
        syncSince,
        paintFromCache,
        addLiveMessage,
        retryPlaceholders,
        removeMessage,
        getMessageById: (id) => cache.byId.get(id),

        // Called by the socket handler for 'chat-reaction-update' /
        // 'dm-reaction-update' / 'group-reaction-update' —
        // updateMessageReactions() already knows how to find and
        // patch the right DOM node for `scope`, so this just keeps
        // the cached copy in sync too.
        applyReactionUpdate(messageId, reactions) {
            const msg = cache.byId.get(messageId);
            if (msg) msg.reactions = reactions;
            updateMessageReactions(scope, messageId, reactions);
        },

        setScrollState(atBottom, scrollTop) {
            cache.atBottom = atBottom;
            cache.scrollTop = scrollTop;
        },

        // ---------- Optimistic sends ----------
        // Driven by the composer's onSendStart/onSendFailed hooks and
        // its onMessage hook (see chat/pending-send.js for the row
        // itself). These live on the instance so the group composer
        // (created per open group) can reach them through getComposer.
        renderPendingSend,
        markPendingSendFailed,
        resolvePendingSend,

        replyTo(id) {
            const msg = cache.byId.get(id);
            const composer = getComposer();
            if (!msg || !composer) return;
            composer.setReplyTo(buildReplyPreview(msg));
        },

        // R6.8: send a vote for a poll (normal encrypted message).
        sendVote(pollId, optionIndex) {
            sendVote(pollId, optionIndex);
        },
        sendRetract(pollId) { sendRetract(pollId); },
        showPollVotes(pollId) { showPollVotes(pollId); },

        // Copies the decrypted plain text of one message (never ids, names
        // or timestamps), same behaviour as the DM copy button.
        async copyMessageText(id, btn = null) {
            const msg = cache.byId.get(id);
            // A forwarded copy's marker is stripped: the clipboard gets
            // exactly what the bubble shows (see forward-marker.js); the
            // preview marker (R6.6) goes too.
            const text = msg && msg.content != null
                ? pollPreviewText(splitPreviewMarker(splitForwardedText(msg.content).text).text)
                : '';
            if (!text) {
                showToast(t('chat.messages.nothing_to_copy'), 'info');
                return;
            }
            const field = document.createElement('textarea');
            field.value = text;
            field.setAttribute('readonly', '');
            field.setAttribute('aria-hidden', 'true');
            field.className = 'u-offscreen-copy';
            document.body.appendChild(field);
            let result;
            try {
                result = await copyText(text, field);
            } finally {
                field.remove();
            }
            if (result === 'copied') {
                showToast(t('chat.messages.copied'), 'success');
                if (btn) {
                    btn.innerHTML = ICONS.check;
                    setTimeout(() => { if (btn.isConnected) btn.innerHTML = ICONS.copy; }, 1200);
                }
            } else {
                showToast(t('chat.messages.copy_failed'), 'error');
            }
        },

        async deleteMessage(id) {
            const confirmed = await showConfirm(
                t('chat.messages.delete_confirm'),
                { title: t('chat.messages.delete') }
            );
            if (!confirmed) return;

            try {
                await deleteMessageApi(id);
                removeMessage(id);
            } catch (e) {
                showToast(e.message, 'error');
            }
        },

        /**
         * R4.1: re-draw the thread from cache after the hidden set
         * changed — a block/unblock made on this device or pulled at
         * login. paintFromCache is a no-op when this thread is not
         * the one on screen (its cache is already complete and the
         * next open repaints it), so callers may fire this for every
         * cached thread.
         */
        repaint() {
            paintFromCache();
        },

        // The registry has ONE slot per scope, but group.js keeps one
        // thread per group for the whole session. Creating a second
        // group's thread overwrites the first's slot, so without this
        // a cached, previously-visited group would have its Reply /
        // Delete buttons dispatched to whichever thread was created
        // LAST (Delete would hit the wrong group's endpoint). Call this
        // whenever this thread becomes the visible one.
        activate() {
            registry.set(scope, instance);

            // R3.2: only one thread is mounted at a time — the previously
            // mounted one's auto-load observer must not keep its now-
            // detached container (and its whole subtree) alive.
            if (mountedAutoLoader && mountedAutoLoader !== autoLoader) {
                mountedAutoLoader.disconnect();
            }
            mountedAutoLoader = autoLoader;
        },

        destroy() {
            // Audio/video/voice players have no cross-render cache
            // (unlike images — see revokeMediaPlayerBlobUrls's doc
            // comment in media/attachments.js), so anything still
            // mounted right now needs its blob: URL revoked before
            // this thread's DOM goes away for good.
            revokeMediaPlayerBlobUrls(container());
            // Optimistic rows belong to this thread's DOM, which goes
            // away with the container; sends still in flight complete
            // server-side and land in the cache when the thread is
            // reopened.
            pendingSends.clear();
            if (registry.get(scope) === instance) registry.delete(scope);
        },
    };

    registry.set(scope, instance);
    return instance;
}

// ---------- Shared window-level delegates ----------
// One pair of globals regardless of how many scopes are registered,
// dispatching by the scope baked into the onclick string — replaces
// chat.js's window.replyToChatMessage/deleteChatMessage and dm.js's
// window.replyToDmMessage/deleteDmMessage, so group.js doesn't need
// a third pair.

window.threadReply = function (scope, id) {
    registry.get(scope)?.replyTo(id);
};

window.threadDelete = function (scope, id) {
    registry.get(scope)?.deleteMessage(id);
};

// The app's CSP has no 'unsafe-inline' in script-src, which silently
// drops inline onclick="" attributes — the reply/delete buttons used to
// be inert in a real browser (audit CSP finding). Delegated instead,
// like dm.js/reactions.js/reply.js.
if (typeof document !== 'undefined') document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="thread-reply"], [data-action="thread-delete"], [data-action="thread-copy"], [data-action="thread-forward"], [data-action="poll-vote"], [data-action="poll-retract"], [data-action="poll-view-votes"]');
    if (!btn) return;
    const { action, scope, msgId } = btn.dataset;
    if (action === 'poll-vote') {
        registry.get(scope)?.sendVote(Number(btn.dataset.pollId), Number(btn.dataset.optionIndex));
    } else if (action === 'poll-retract') {
        registry.get(scope)?.sendRetract(Number(btn.dataset.pollId));
    } else if (action === 'poll-view-votes') {
        registry.get(scope)?.showPollVotes(Number(btn.dataset.pollId));
    } else if (action === 'thread-reply') window.threadReply(scope, Number(msgId));
    else if (action === 'thread-copy') void registry.get(scope)?.copyMessageText(Number(msgId), btn);
    else if (action === 'thread-forward') window.threadForward?.(scope, Number(msgId));
    else window.threadDelete(scope, Number(msgId));
});

/**
 * Byte-identical in chat.js and dm.js today — lifted out so group.js
 * doesn't need a third copy. Attaches a paste listener to a text
 * input; hands any pasted image file to `addFn` (a composer's
 * addFiles-style callback).
 */
export function wirePasteImage(inputId, addFn) {
    const input = document.getElementById(inputId);
    if (!input) return;

    input.addEventListener('paste', (e) => {
        const items = e.clipboardData?.items;
        if (!items) return;

        for (const item of items) {
            if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
                e.preventDefault();
                const blob = item.getAsFile();
                if (!blob) continue;
                const ext = (item.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
                const file = new File([blob], `pasted-${Date.now()}.${ext}`, { type: item.type });
                addFn(file);
                return;
            }
        }
    });
}
