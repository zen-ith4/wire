// public/js/chat/group.js
//
// E2EE group chat (plan_prompt.md Phase 3). Structurally mirrors
// dm.js's "one active thread among several, switchable" model far
// more than chat.js's "one single always-mounted room" model — a
// group behaves like a DM conversation (restricted membership, many
// simultaneous threads) not like the old open chat room — which is
// exactly why thread.js's syncSince (DM-style reconciliation) is
// what this uses, not chat.js's fuller reconcileChat.
//
// Deliberately simplified vs. dm.js in this pass, not silently
// missing: no mobile swipe-back gesture (dm.js's
// bindDmMobileSwipeBack), no live-filtered picker search animation —
// group creation/add-member reuse the same /api/share/users list
// dm.js's picker already fetches, just without the extra polish.
// Attachments are wired but OFF by default: the shipped client constant
// GROUP_ATTACHMENTS_UI_ENABLED (see chat/group-attachments-flag.js) is false
// and the operator's .env switch (GROUP_ATTACHMENTS_UI_ENABLED, reported by
// GET /api/me) is what turns it on, so an unconfigured composer renders no
// attach button and no file input and the page is exactly what it was
// before. With the flag on, chat/group-attachments.js encrypts the file,
// signs its bytes into the message envelope (the signed att_iv / att_ct_hash
// / att_len are the receiver's authority) and the thread renders the
// decrypted bytes. The server never sees the file name, mime or dimensions:
// they travel inside the encrypted plaintext (docs/archive/GROUP_ATTACHMENTS_E2EE.md,
// section "3C").

import { t } from '../core/i18n.js';
import { api } from '../core/api.js';
import { getCurrentUser } from '../core/auth.js';
import { isBlocked } from '../core/blocks.js';
import {
    escapeHtml,
    emptyState,
    loadingState,
    showToast,
    formatDate,
} from '../core/utils.js';
import { ICONS } from '../icons.js';
import { avatarHtml, invalidateGroupAvatar } from '../ui/avatar.js';
// R3.4: in-conversation search — the bar/matching/highlighting live in
// search.js; this file registers the open group thread's decrypted
// cache and its loadOlder pager as the search provider.
import {
    registerThreadSearch,
    unregisterThreadSearch,
    openThreadSearch,
} from './search.js';
// R3.3: the forwarded-copy marker convention (search must index the
// text the bubble shows, marker stripped).
import { splitForwardedText } from './forward-marker.js';
import { openPollDialog } from './poll-dialog.js';
import { splitPreviewMarker, attachPreviewMarker } from './link-preview.js';
import { parseVoteMarker, splitPollMarker } from './poll.js';
import { pollPreviewText } from './poll-preview.js';
import { openDialog } from '../files/dialog.js';
import {
    openGroupSettings as openGroupSettingsDialog,
    refreshOpenGroupSettings,
    closeOpenGroupSettings,
    hasOpenGroupSettings,
} from './group-settings.js';
import { groupAvatarHtml } from './group-avatar.js';
import { muteControlHtml, bindMuteControl, muteRowIconHtml, rowMutedClass } from './mute-menu.js';
import { isMuted } from './mute.js';
// R6.3: disappearing-message timers — header control (read-only for
// non-elevated members), list-row clock glyph, setting store.
import { timerControlHtml, bindTimerControl, timerRowIconHtml, refreshTimerControl } from './timer-menu.js';
import { getTimer, noticeText, renderTimerNotice } from './timers.js';
import {
    draftKey,
    flushDraft,
    watchDraft,
    captureSentDraft,
    clearDraft,
    restoreDraftText,
    restoreDraftReply,
} from './drafts.js';
import { newChatFabHtml, bindNewChatFab } from '../ui/new-chat-fab.js';
import { isUserOnline } from './presence.js';
import { createTypingEmitter, createTypingIndicator, wireTypingInput } from './typing.js';
import { getSocket } from '../core/socket.js';
import { createComposer } from './composer.js';
import { createMessageThread, wirePasteImage } from './thread.js';
// R6.3: disappearing messages — expired rows are hidden at render
// time and removed from the mounted thread by the per-minute watch
// (public/js/chat/expiry.js) through thread.removeMessage, which runs
// the same purge + removal the delete-event handler uses.
import { isMessageExpired, registerExpirySweep } from './expiry.js';
// R3.3: forwarding picker. The delegated thread-forward action lands
// here because only group.js knows the group thread cache.
import { openForwardPicker } from './forward.js';
import { bindTapReveal } from './tap-reveal.js';
import { bindSwipeToReply } from './swipe-reply.js';
import { isGroupAttachmentsUiEnabled } from '../core/group-attachments-flag.js';
import { persistAttachment } from '../media/attachment-cache.js';
import {
    prepareGroupAttachmentUpload,
    parseGroupAttachmentPlaintext,
    stageGroupAttachment,
    registerGroupAttachmentRow,
    groupAttachmentPlaceholderHtml,
    groupAttachmentUnavailableHtml,
    isGroupVoiceAttachment,
    downloadGroupAttachment,
    revokeAllGroupAttachments,
    abortDetachedGroupAttachments,
    forgetGroupAttachmentRow,
    resetGroupAttachmentAutoLoadBudget,
    sanitiseGroupFileName,
} from './group-attachments.js';
import {
    forgetVoiceWaveform,
    voiceWaveformKey,
} from '../media/voice-waveform.js';
import { setActiveGroupIdGetter } from './reactions.js';
import {
    renderGroupKeyTrustBanner,
    clearGroupKeyTrustBanner,
    acceptGroupPeerKey,
    renderGroupVerifyView,
    GROUP_VERIFY_IDS,
} from './group-key-trust.js';

import {
    encryptOutgoingGroupMessage,
    decryptIncomingGroupMessageDetailed,
    ensureSenderKeyForGroup,
    drainGroupKdms,
    forgetGroupKeys,
    MissingSenderKeyError,
    ReplayedMessageError,
    UnverifiedMessageError,
} from '../crypto/messages/group-message-crypto.js';
import { maybeNotifyGroup, mentionBypassesMute } from '../notifications/notification-manager.js';
import { messageSoundManager } from '../notifications/message-sounds.js';
import {
    buildMentionIndex,
    resolveMentions,
    initMentionAutocomplete,
} from './mentions.js';

// F7: the server answered 426 update_required (see core/api.js): this build is
// older than the group E2EE protocol the server requires. Say so once instead
// of leaving the user with endless "waiting for key" placeholders.
let updateRequiredShown = false;
if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('wire:update-required', () => {
        if (updateRequiredShown) return;
        updateRequiredShown = true;
        showToast(t('chat.group.too_old'), 'error');
    });

    // R2.2: another tab (or this one, after a menu action elsewhere)
    // changed a mute -- repaint the list so the row markers follow.
    window.addEventListener('wire:mute-changed', () => {
        if (document.getElementById('group-list')) paintGroupList();
    });

    // R6.3: a disappearing-message timer changed (menu action, another
    // device, login hydration) — repaint the list so the row glyphs
    // follow, refresh the open thread's header control, and show the
    // system notice when the change belongs to the open group.
    // `all: true` is the login hydration: no notice, just repaints.
    window.addEventListener('wire:timers-changed', (e) => {
        const detail = e?.detail || {};
        if (document.getElementById('group-list') && groupsLoaded) paintGroupList();
        if (detail.kind !== 'group' || !activeGroupId) return;
        if (detail.id !== Number(activeGroupId)) return;

        const btn = document.querySelector(
            `.timer-control[data-timer-kind="group"][data-timer-id="${Number(activeGroupId)}"]`
        );
        if (btn) refreshTimerControl(btn, 'group', activeGroupId);

        if (detail.all) return;
        const ttl = getTimer('group', activeGroupId);
        const container = document.getElementById('group-messages');
        if (ttl && container) {
            renderTimerNotice(container, noticeText('group', ttl));
        } else if (container) {
            container.querySelectorAll('.chat-timer-notice').forEach((n) => n.remove());
        }
    });

    // R4.1: a block/unblock made on this device (profile card, DM
    // header, settings) or pulled at login changes the hidden set.
    // Cached threads keep their full history, so repainting the ones
    // on screen is enough — every cached thread gets the call, the
    // thread.js repaint is a no-op for threads that are not mounted.
    window.addEventListener('wire:blocks-changed', () => {
        for (const thread of groupThreads.values()) {
            thread.repaint();
        }
    });
}

// ---------- Module state ----------

let groupsList = []; // [{id, name, avatar_path, role, key_epoch, ...}]
let groupsLoaded = false;
let activeGroupId = null;
let activeGroupMembers = []; // members of the currently-open group
let groupComposer = null;
let mentionAutocomplete = null;

// ---------- Drafts (roadmap R3.1) ----------
// Unsent text for the currently open group, parked in chat/drafts.js
// (memory only, cleared on logout) whenever the group is left — a
// switch to another group, a re-open that rebuilds the composer, or
// losing membership — and restored when it is reopened. The composer
// captures what is going out at send time and clears on success.

function flushGroupDraft(groupId) {
    if (!groupId) return;

    flushDraft({
        key: draftKey('group', groupId),
        inputEl: document.getElementById('group-input'),
        composer: groupComposer,
    });
}

// One thread.js instance per group, created lazily and kept for the
// session so switching back to a group already visited this session
// repaints from cache instantly (same reasoning as dm.js's dmCache).
const groupThreads = new Map();

// role/membership per group, refreshed whenever that group's member
// list is fetched — canDelete and the member-management UI both
// need "what's MY role in THIS group", not just "am I a member".
const membershipByGroupId = new Map();

// R6.2: full member roster per group, refreshed on every loadMembers —
// the render-time @mention index comes from here, not from
// activeGroupMembers (which only tracks the OPEN group).
const membersByGroupId = new Map();

window.addEventListener('wire:logout', () => {
    groupsList = [];
    groupsLoaded = false;
    activeGroupId = null;
    activeGroupMembers = [];
    groupThreads.clear();
    unregisterThreadSearch();
    // STEP 3D item 2: every blob URL of a loaded attachment is revoked when
    // the threads go away.
    revokeAllGroupAttachments();
    membershipByGroupId.clear();
    groupTypingIndicator.clearAll();
    clearGroupKeyTrustBanner();
});

setActiveGroupIdGetter(() => activeGroupId);

// R6.3: the per-minute expiry watch (public/js/chat/expiry.js) calls
// this. Expired rows in the MOUNTED group's cache go through
// thread.removeMessage — the same path the server's delete event
// takes, so the attachment-row/waveform purge (onMessageRemoved above)
// and the removal animation come with it. Inert when no group thread
// is mounted (getActiveGroupId() is null between threads).
registerExpirySweep(() => {
    const groupId = getActiveGroupId();
    if (!groupId) return;
    const thread = groupThreads.get(groupId);
    if (!thread) return;
    for (const msg of [...thread.cache.messages]) {
        // keepInCache: derived data + rendered row go now; the cache
        // row waits for the server's delete event to retire it.
        if (isMessageExpired(msg)) thread.removeMessage(msg.id, { keepInCache: true });
    }
});

// ---------- Typing indicator ----------

function renderGroupTyping(usernames) {
    const el = document.getElementById('group-typing-indicator');
    if (!el) return;
    if (usernames.length === 0) {
        el.textContent = '';
        el.classList.remove('active');
        return;
    }
    const text = usernames.length === 1
        ? t('chat.typing_one', { name: usernames[0] })
        : usernames.length === 2
            ? t('chat.typing_two', { a: usernames[0], b: usernames[1] })
            : t('chat.typing_many', { count: usernames.length });
    el.textContent = text;
    el.classList.add('active');
}

const groupTypingIndicator = createTypingIndicator(renderGroupTyping);
const groupTypingEmitter = createTypingEmitter(
    getSocket,
    'group:typing',
    'group:stop-typing',
    () => (activeGroupId ? { group_id: activeGroupId } : null)
);

export function showGroupTyping(groupId, userId, username) {
    if (groupId !== activeGroupId) return;
    groupTypingIndicator.set(userId, username);
}

export function hideGroupTyping(groupId, userId) {
    if (groupId !== activeGroupId) return;
    groupTypingIndicator.clear(userId);
}

export function clearAllGroupTyping() {
    groupTypingIndicator.clearAll();
}

export function destroyGroupComposer() {
    if (groupComposer) groupComposer.destroy();
}

export function getActiveGroupId() {
    return activeGroupId;
}

// ---------- Membership / role helpers ----------

function myMembership(groupId) {
    return membershipByGroupId.get(groupId) || null;
}

function isElevated(role) {
    return role === 'owner' || role === 'admin';
}

function canDeleteGroupMessage(msg, currentUser) {
    if (!currentUser) return false;
    if (Number(msg.sender_id) === Number(currentUser.id)) return true;
    if (currentUser.is_admin) return true;
    const membership = myMembership(activeGroupId);
    return !!membership && isElevated(membership.role);
}

// ---------- Crypto glue (thread.js's decorate/onDecorateError hooks) ----------

// Exported (rather than module-private) so tests can drive the REAL
// decorate callback directly. Attaches `senderKeyId` (string) to every
// successfully decrypted message: the Sender Key that encrypted the
// message envelope, which is also the key any attachment on that same
// message was encrypted under. Later media code reads `msg.senderKeyId`
// and passes it to decryptAttachmentForGroup(). Placeholder / dropped
// messages (see onGroupDecorateError) never carry it.
// The server only ever stores ciphertext, so the quoted message a reply
// points at (reply_to.content) is an envelope too. It must be decrypted
// like any other message or the quote renders raw JSON. A quote that cannot
// be decrypted (keyless, corrupt, older epoch) degrades to a neutral label
// and never affects the reply itself; the envelope is never shown.
//
// Phase C3: the quote is verified exactly like a message (its own signature, and the
// verified owner must be the user the server names as its author). A quote that does not
// verify shows a static "unverified" label and nothing from the envelope.
function unverifiedHtml() {
    return `<span class="text-muted">${t('chat.group.unverified_html')}</span>`;
}

function unverifiedQuoteText() {
    return t('chat.group.unverified_quote');
}

async function decryptReplyPreview(groupId, replyTo) {
    if (!replyTo || typeof replyTo.content !== 'string' || replyTo.content === '') {
        return replyTo;
    }
    try {
        const expect = replyTo.user_id != null ? { expectedSenderId: replyTo.user_id } : {};
        const { plaintext, attachmentBinding } = await decryptIncomingGroupMessageDetailed(groupId, replyTo.content, replyTo.id, expect);
        // A parent that carries a file: its plaintext is the META JSON. The
        // quote shows the caption, or - for a caption-less file - the
        // sanitised file name.
        let text = plaintext;
        if (attachmentBinding) {
            const meta = parseGroupAttachmentPlaintext(plaintext);
            text = meta
                ? (meta.text || (meta.file ? sanitiseGroupFileName(meta.file.name) : ''))
                : '';
            // Mirror the DM applyReplyAttachmentMeta behaviour: the server
            // column is_voice_message is always 0 for group files, so the
            // voice flag is taken from the decrypted meta (never from the
            // server row).
            if (meta?.file) {
                replyTo = { ...replyTo, is_voice_message: isGroupVoiceAttachment({ voice: meta.file.voice, mime: meta.file.mime }) };
            }
        }
        return { ...replyTo, content: text };
    } catch (e) {
        return {
            ...replyTo,
            content: e instanceof UnverifiedMessageError ? unverifiedQuoteText() : t('chat.group.encrypted_message'),
        };
    }
}

// A message that must not be rendered: static text only, nothing interpolated, built
// from the SAME shape thread.js already renders for "waiting for key" placeholders.
// __permanent: it is never retried (only "key not arrived" is).
function unverifiedPlaceholder(raw) {
    return {
        ...raw,
        content: '',
        reply_to: null,
        __placeholder: true,
        __placeholderHtml: unverifiedHtml(),
        __permanent: true,
        __raw: raw,
    };
}

export async function decorateGroupMessages(groupId, rawMessages, { live = false, members } = {}) {
    // R6.2: chip rendering resolves @tokens against this group's roster.
    // Built once per batch; null when the roster has not loaded yet.
    const mentionIndex = Array.isArray(members) ? buildMentionIndex(members) : null;
    const out = [];
    const unverified = new Map();
    for (const raw of rawMessages) {
        try {
            // senderKeyId comes back from the SAME lookup that selected the
            // key which authenticated this envelope (not a second parse).
            // The server's claims (author, reply target) are checked against the
            // VERIFIED envelope before anything is decrypted or rendered.
            const { plaintext, senderKeyId, ownerUserId, replyToId, attachmentBinding, mentions } = await decryptIncomingGroupMessageDetailed(
                groupId, raw.content, raw.id,
                { expectedSenderId: raw.sender_id, serverReplyToId: raw.reply_to_id ?? null }
            );

            // The SIGNED reply target is authoritative: the quote is built from it, and
            // only from a server row that really is that message (otherwise "deleted").
            const quoted = replyToId !== null && raw.reply_to && Number(raw.reply_to.id) === replyToId
                ? await decryptReplyPreview(groupId, raw.reply_to)
                : null;

            // STEP 3C: with a verified attachment binding the plaintext is the
            // META JSON (the discriminator is the SIGNED att_* fields), not
            // the caption. The caption is meta.text; the file name, mime and
            // dimensions travel inside the encrypted plaintext and never
            // reach the server.
            let content = plaintext;
            let attachmentHtml = null;
            let meta = null;
            if (attachmentBinding) {
                meta = parseGroupAttachmentPlaintext(plaintext);
                if (!meta || !meta.file) {
                    // A malformed meta object: a per-row placeholder, never a
                    // thrown error out of the thread.
                    out.push({
                        ...raw,
                        sender_id: ownerUserId,
                        content: '',
                        senderKeyId,
                        reply_to_id: replyToId,
                        reply_to: quoted,
                        __groupAttachmentHtml: groupAttachmentUnavailableHtml(),
                    });
                    continue;
                }
                content = meta.text;
                // STEP 3D item 2: the decorate NEVER downloads the file. It
                // renders a placeholder from the SIGNED meta - the size is
                // the signed att_len (the file's plaintext length), the type
                // is the DECLARED one and only a hint - and stages the row
                // for the lazy loader (public/js/chat/group-attachments.js).
                const size = Number(attachmentBinding.len) || 0;
                stageGroupAttachment({
                    id: raw.id,
                    groupId,
                    raw,
                    binding: attachmentBinding,
                    senderKeyId,
                    meta,
                    size,
                });
                attachmentHtml = groupAttachmentPlaceholderHtml(raw, {
                    name: meta.file.name,
                    size,
                    mime: meta.file.mime,
                });
            }

            out.push({
                ...raw,
                sender_id: ownerUserId,
                content,
                senderKeyId,
                reply_to_id: replyToId,
                reply_to: quoted,
                // R6.2: the verified mention list (or null) gates the mute
                // bypass in notification-manager; __mentionIndex renders chips.
                mentions,
                __mentionIndex: mentionIndex,
                ...(attachmentHtml ? { __groupAttachmentHtml: attachmentHtml } : {}),
                // Group voice: the flag lives only in the encrypted plaintext meta
                // (file.voice). The server column is always 0 for group files, so
                // the preview/reply path takes it from the verified meta -
                // mirroring DM's applyAttachmentMeta (attachment-e2ee.js:177).
                is_voice_message: isGroupVoiceAttachment({ voice: meta?.file?.voice, mime: meta?.file?.mime }),
            });
        } catch (e) {
            // Live arrival: let thread.js see the error so it can show a
            // "waiting for key" placeholder (MissingSenderKeyError) or drop
            // the message (anything else). Swallowing it here — as this
            // function used to — made the placeholder path dead code and
            // lost the message entirely.
            if (live) throw e;

            // Unverified messages are shown as a static placeholder (never dropped,
            // never retried). One aggregated console line per batch, not per message.
            if (e instanceof UnverifiedMessageError) {
                unverified.set(e.reason, (unverified.get(e.reason) || 0) + 1);
                out.push(unverifiedPlaceholder(raw));
                continue;
            }

            // Bulk history fetch: isolate failures PER MESSAGE. Any member
            // can POST arbitrary text as "ciphertext" (the server cannot
            // check it), and a rotation this device hasn't caught up on
            // leaves some messages keyless. Rethrowing here used to make
            // one bad row discard the whole 50-message batch for everyone
            // (audit F-C).
            const why = e instanceof MissingSenderKeyError ? 'no Sender Key yet' : e.message;
            console.warn(`[group] skipping undecryptable message ${raw.id} (${why})`);
        }
    }

    if (unverified.size > 0) {
        console.warn(`[group] ${[...unverified].reduce((n, [, c]) => n + c, 0)} unverified message(s): ${[...unverified].map(([r, c]) => `${r}: ${c}`).join(', ')}`);
    }

    return out;
}

// Drain the KDM mailbox and, if that delivered anything, re-attempt the
// messages that were waiting for it (they would otherwise stay
// placeholders until a page reload).
async function drainAndRetry(groupId) {
    const consumed = await drainGroupKdms(groupId);
    if (consumed > 0) await groupThreads.get(groupId)?.retryPlaceholders();
    if (groupId === activeGroupId) refreshGroupKeyTrustBanner(groupId);
    return consumed;
}

function onGroupDecorateError(error, rawMsg) {
    // Phase C3: permanent. No drain, no retry, static text only.
    if (error instanceof UnverifiedMessageError) {
        return { html: unverifiedHtml(), permanent: true };
    }

    if (error instanceof ReplayedMessageError) {
        // F4: a stored ciphertext re-posted under a new message id. Drop it.
        console.warn(`[group] dropped replayed message ${rawMsg?.id}`);
        return null;
    }

    if (!(error instanceof MissingSenderKeyError)) return null;

    // Self-heal (plan_prompt.md's acceptance checklist: "losing one
    // member's KDM doesn't corrupt the group for everyone else").
    // Fire a drain in the background; if it lands the key, the next
    // syncSince()/reconnect naturally picks the message up for real.
    // We don't retry-render THIS placeholder in place — keeping that
    // simple is worth a "reload to see it" edge case for a message
    // that arrives faster than its KDM, which should be rare in
    // practice (KDMs are submitted before/alongside the message).
    drainAndRetry(rawMsg.group_id).catch((e) => {
        console.error('[group] background KDM drain failed:', e);
    });

    return { html: '<span class="text-muted">🔒 Waiting for encryption key…</span>' };
}

// ---------- Thread instances ----------

// R2.1: one notification decision per decrypted message, whichever
// path produced it -- the open-group thread's onDecrypted hook, or
// group.js's own decrypt-verify step for messages that arrived while
// no thread was open. Own messages (the composer's echo) never notify;
// isActive tells the manager whether the group is the active view, so
// an open group on a focused tab stays silent. The received sound
// follows the message-sounds setting, not the notification toggle --
// exactly like dm.js's arrival path.
function onGroupMessageArrived(msg, groupId) {
    const me = Number(getCurrentUser()?.id);
    if (Number(msg.sender_id) === me) return;

    maybeNotifyGroup(msg, groupId, activeGroupId === Number(groupId));
    // R2.2: a muted group is silent, sound included — except a verified
    // mention of the current user (R6.2, web/Electron only).
    if (!isMuted('group', groupId) || mentionBypassesMute(msg)) {
        messageSoundManager.playReceived(msg.id);
    }
}

// R3.4: the rows the search provider may index — decrypted text only.
// Undecryptable/placeholder rows carry ciphertext that must never be
// matched, the forwarded marker is stripped so the search text is
// exactly what the bubble shows, blocked senders' rows never appear
// here either — a block hides their messages, search results included
// (the cache itself keeps them, so unblocking restores everything) —
// and R6.3 expired rows are excluded too: a disappearing message the
// server sweep is about to delete must not linger in the index.
function searchableGroupMessages(groupId) {
    const msgs = groupThreads.get(Number(groupId))?.cache?.messages || [];
    return msgs
        .filter((m) => !m.__placeholder && !m.undecryptable && !isBlocked(m.sender_id) && !isMessageExpired(m))
        .map((m) => ({
            id: m.id,
            // Vote messages carry no searchable text.
            text: pollPreviewText(splitPreviewMarker(splitForwardedText(m.content ?? '').text).text),
        }));
}

function getOrCreateThread(groupId) {
    let thread = groupThreads.get(groupId);
    if (thread) return thread;

    thread = createMessageThread({
        scope: 'group',
        containerId: 'group-messages',
        emptyStateConfig: () => ({
            icon: ICONS.chat,
            title: t('chat.messages.no_messages'),
            subtitle: t('chat.group.hello'),
        }),
        fetchRecent: (limit) => api(`/api/groups/${groupId}/messages/recent?limit=${limit}`),
        fetchBefore: (before, limit) =>
            api(`/api/groups/${groupId}/messages/before?before=${encodeURIComponent(before)}&limit=${limit}`),
        fetchSince: (since, limit) =>
            api(`/api/groups/${groupId}/messages/since?since=${encodeURIComponent(since)}&limit=${limit}`),
        decorate: (raw, opts) => decorateGroupMessages(groupId, raw, { ...opts, members: membersByGroupId.get(groupId) }),
        // STEP 3D item 2: the row is rendered, so the lazy loader can watch
        // it for visibility. The hook runs AFTER the element is in the DOM.
        afterRender: (msg, node) => registerGroupAttachmentRow(msg, node),
        isMounted: () => activeGroupId === groupId,
        onDecorateError: onGroupDecorateError,
        // R4.1: blocked senders' messages are cached but never drawn —
        // and never notified or sounded about either (the gate below).
        // DMs are NOT filtered this way: server-side blocking refuses
        // those sends outright, so dm.js has no hidden rows to hide.
        // R6.3: expired rows join the same seam — cached (pagination
        // cursors stay intact) but never drawn; the minute watch and
        // the server's delete event remove them for real.
        isHiddenMessage: (m) => isBlocked(m.sender_id) || isMessageExpired(m),
        // R2.1: the thread decrypts once per live message; the hook runs
        // with the decrypted row after the cache update (never for bulk
        // loads or silent reconnect catch-up -- see thread.js).
        onDecrypted: (msg) => {
            // R4.1: a blocked sender's group message must not make this
            // device notify or sound — hiding the row is half of that.
            if (isBlocked(msg.sender_id)) return;
            onGroupMessageArrived(msg, groupId);
        },
        canDelete: canDeleteGroupMessage,
        deleteMessage: (id) => api(`/api/groups/${groupId}/messages/${id}`, { method: 'DELETE' }),
        // A deleted group message must not leave its decrypted attachment
        // bytes in the rows cache (or its voice waveform entry): the
        // message is gone from the DOM and the cache, so nothing can render
        // or fetch them again.
        onMessageRemoved: (id) => {
            forgetGroupAttachmentRow(id);
            forgetVoiceWaveform(voiceWaveformKey('group', id));
        },
        getComposer: () => groupComposer,

        // R3.2: the shared scroll tracker reports the user's position
        // after every scroll of the thread — the jump-to-latest button
        // follows it (same visibility rule as the DM's).
        onScrollState: () => refreshGroupJumpButton(),

        // R3.2: a received message landed while the user is reading
        // scrollback — flag the button the same way dm.js flags
        // #dm-jump-latest, without disturbing their position.
        onAwayArrival: () => {
            document.getElementById('group-jump-latest')?.classList.add('has-new');
        },
    });

    groupThreads.set(groupId, thread);
    return thread;
}

// ---------- Group list ----------

let groupsLoadError = null;

export async function loadGroupsList() {
    groupsLoadError = null;
    try {
        groupsList = await api('/api/groups');
        groupsLoaded = true;
    } catch (e) {
        console.error('[group] failed to load group list:', e);
        groupsLoadError = e.message || t('files.something_went_wrong');
    }
    paintGroupList();
}

// Last readable message of a group, from the thread cache of this session only
// (messages are end-to-end encrypted, so the server can't supply a preview).
function groupLastMessage(groupId) {
    const msgs = groupThreads.get(groupId)?.cache?.messages;
    if (!msgs || !msgs.length) return null;
    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m.__placeholder) continue;
        // Polls preview as "📊 Poll: <question>"; votes/retractions
        // preview as nothing, so fall through to the previous message.
        const text = pollPreviewText(m.content == null ? '' : String(m.content))
            .replace(/\s+/g, ' ').trim();
        if (!text && !m.has_attachment) continue;
        const own = Number(m.sender_id) === Number(getCurrentUser()?.id);
        const who = own ? t('files.you') : (m.sender_username || '');
        return {
            text: text || t('chat.messages.kind_attachment'),
            who,
            ts: m.timestamp,
            // Expiry of the last message, when the cache knows it, so
            // the row badge can show remaining time (timer-menu.js).
            expiresAt: m.expires_at == null ? null : Number(m.expires_at),
        };
    }
    return null;
}

function groupRolePreview(g) {
    if (g.role === 'owner') return t('chat.group.role_owner');
    if (g.role === 'admin') return t('chat.group.role_admin');
    return t('chat.group.role_member');
}

function paintGroupList() {
    const list = document.getElementById('group-list');
    if (!list) return;

    // role="listbox" is only valid while option rows are rendered. The empty,
    // no-match and load-error states contain text/buttons, not options.
    const setListbox = (on) => {
        if (on) {
            list.setAttribute('role', 'listbox');
            list.setAttribute('aria-label', t('nav.groups'));
        } else {
            list.removeAttribute('role');
            list.removeAttribute('aria-label');
        }
    };

    if (!groupsLoaded && groupsLoadError) {
        setListbox(false);
        list.innerHTML = `
            ${emptyState(ICONS.empty, t('chat.group.load_error'), escapeHtml(groupsLoadError))}
            <div class="grp-empty-actions"><button type="button" class="btn btn-primary btn-sm" data-action="group-reload">${t('files.try_again')}</button></div>
        `;
        list._wireHtml = null;
        return;
    }

    if (groupsList.length === 0) {
        setListbox(false);
        list.innerHTML = `
            ${emptyState(
                ICONS.users || ICONS.chat,
                t('chat.group.no_groups'),
                t('chat.group.no_groups_sub')
            )}
            <div class="grp-empty-actions"><button type="button" class="btn btn-primary btn-sm" data-action="group-new">${t('chat.group.new_group')}</button></div>
        `;
        list._wireHtml = null;
        return;
    }

    const q = (document.getElementById('group-conv-search')?.value || '').trim().toLowerCase();
    const shown = q ? groupsList.filter((g) => String(g.name || '').toLowerCase().includes(q)) : groupsList;

    if (shown.length === 0) {
        setListbox(false);
        list.innerHTML = emptyState(ICONS.search, t('chat.group.no_matches'), t('chat.group.no_group_found', { query: escapeHtml(q) }));
        list._wireHtml = null;
        return;
    }

    setListbox(true);
    const html = shown
        .map((g) => {
            const last = groupLastMessage(g.id);
            const preview = last
                ? `${last.who ? `${escapeHtml(last.who)}: ` : ''}${escapeHtml(last.text)}`
                : groupRolePreview(g);
            return `
            <div class="dm-conv group-row${g.id === activeGroupId ? ' active' : ''}${rowMutedClass('group', g.id)}" data-group-id="${Number(g.id)}" role="option" tabindex="0" aria-selected="${g.id === activeGroupId}">
                ${groupAvatarHtml(g, 'conv-avatar')}
                <div class="conv-info">
                    <div class="dm-conv-name">${escapeHtml(g.name)}</div>
                    ${g.description ? `<div class="dm-conv-desc" dir="auto">${escapeHtml(g.description)}</div>` : ''}
                    <div class="dm-conv-preview" dir="auto">${preview}</div>
                </div>
                <div class="conv-meta">${muteRowIconHtml('group', g.id)}${timerRowIconHtml('group', g.id, last?.expiresAt)}${last?.ts ? `<span class="conv-time">${formatDate(last.ts)}</span>` : ''}</div>
            </div>
        `;
        })
        .join('');

    // A refresh that produced identical rows must not touch the DOM
    // (no flicker, no lost hover/scroll/focus state) — the list repaints
    // on every confirmed send and every socket echo, so most of these
    // calls change nothing. Same guard as dm.js's renderConvListRows.
    if (list._wireHtml === html) return;
    list._wireHtml = html;
    list.innerHTML = html;

    list.querySelectorAll('.group-row').forEach((row) => {
        row.addEventListener('click', () => openGroup(Number(row.dataset.groupId)));
        row.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openGroup(Number(row.dataset.groupId));
            }
        });
    });
}

// ---------- Opening a group ----------

async function loadMembers(groupId) {
    const members = await api(`/api/groups/${groupId}/members`);
    membersByGroupId.set(groupId, members);
    // Only the OPEN group's list feeds the member bar / key fan-out. A
    // membership event for some other group must not overwrite it.
    //
    // This guard is load-bearing, not defensive tidiness. buildTextBody()
    // awaits ensureSenderKeyReady(group.id), which defaults `members` to this
    // global, so the roster here IS the KDM fan-out list. handleGroupSocket
    // Connected() calls loadMembers() for every group the user has a thread for,
    // active or not, so without the guard a reconnect that ends on a
    // non-active group leaves this pointing at that group's roster and the next
    // send wraps the key for people who are not in the group. The server rejects
    // that ("Recipient N is not a current member"), no Sender Key is kept, and
    // the send dies with "No Sender Key to send with yet" - a reconnect would
    // silently break the next message.
    // tests/groups/group-kdm-recipient-scope.test.mjs drives that exact path and
    // fails if this guard is removed.
    if (groupId === activeGroupId) activeGroupMembers = members;

    const currentUser = getCurrentUser();
    const mine = members.find((m) => Number(m.user_id) === Number(currentUser?.id));
    if (mine) membershipByGroupId.set(groupId, mine);

    return members;
}

// One rotation at a time per group IN THIS TAB: two concurrent "no key yet"
// checks would each mint and distribute a key. Since v2 the two keys have
// DIFFERENT senderKeyIds (the id is a PRF of the key), so nothing is
// overwritten; the cost is a wasted key and an extra KDM fan-out. Across
// tabs the same exclusion is provided by the Web Lock in
// ensureSenderKeyForGroup() (messages/group-message-crypto.js).
const keyEnsureInflight = new Map();

function ensureSenderKeyReady(groupId, members = activeGroupMembers, { quiet = false, force = false } = {}) {
    const existing = keyEnsureInflight.get(groupId);
    if (existing && !force) return existing;

    const run = (async () => {
        // A forced re-wrap (after accepting a changed peer key) must wait for
        // any rotation already in flight, then run its own. Otherwise the
        // forced call would silently reuse the old run and never re-wrap.
        if (existing) {
            try {
                await existing;
            } catch {
                // The forced run below is independent of that failure.
            }
        }

        // The epoch lives on MY membership row, so without it there is
        // nothing to compare `mine.epoch` against and nothing to rotate
        // to. Returning silently here used to be the worst possible
        // outcome: the caller believed the group was ready, the ensure
        // never ran, and the FIRST SEND failed with
        // "No Sender Key to send with yet" — which reads like a bug to
        // the user and only went away after a page reload (a reload runs
        // loadMembers, which repopulates this map). Fetch the member list
        // instead; loadMembers() also fills membershipByGroupId, so the
        // retry below sees the row we just created.
        let membership = myMembership(groupId);

        if (!membership) {
            try {
                members = await loadMembers(groupId);
                membership = myMembership(groupId);
            } catch (e) {
                console.error('[group] could not resolve my membership while ensuring the Sender Key:', e);
                return;
            }
        }

        if (!membership) {
            console.error(`[group] no membership row for group ${groupId}; not a member, cannot set up encryption`);
            return;
        }

        const memberUserIds = members.map((m) => m.user_id);

        try {
            await ensureSenderKeyForGroup(groupId, memberUserIds, membership.key_epoch, { force });
        } catch (e) {
            console.error('[group] failed to ensure Sender Key:', e);
            if (!quiet) showToast(t('chat.group.encryption_setup_failed'), 'error');
        }
    })().finally(() => {
        // Only the run that currently owns the slot may clear it. A forced run
        // installed while an older one was still pending must not be removed
        // by that older run's finally block.
        if (keyEnsureInflight.get(groupId) === run) {
            keyEnsureInflight.delete(groupId);
        }
    });

    keyEnsureInflight.set(groupId, run);
    return run;
}

/**
 * Repaint the group key-change banner for the open group.
 *
 * The accept action itself is in the delegated [data-action] handler below.
 * After a key is accepted it forces one new rotation: the previous distribution
 * necessarily skipped the changed member, so a fresh Sender Key is the only way
 * to include them again without exporting raw key material.
 */
function refreshGroupKeyTrustBanner(groupId = activeGroupId) {
    if (!groupId || groupId !== activeGroupId) return;

    renderGroupKeyTrustBanner(activeGroupMembers);
}

export async function openGroup(groupId) {
    if (!Number.isInteger(groupId) || groupId <= 0) return;

    // R3.1: park the group being left — a different group, or a
    // re-open whose renderActiveGroupShell below is about to destroy
    // its composer — before anything replaces its DOM.
    flushGroupDraft(activeGroupId);

    // Typing indicators are broadcast to the socket room
    // `group:<id>` (see sockets/group.socket.js) — join the new
    // group's room and leave the previous one, mirroring how DM
    // switches which peer's live events are relevant. The other
    // group events (new message, membership change, KDM, etc.) are
    // delivered to this user's `user:<id>` room regardless of which
    // group is open, so they don't need this.
    const socket = getSocket();
    if (socket) {
        if (activeGroupId && activeGroupId !== groupId) {
            socket.emit('group:leave-room', { group_id: activeGroupId });
        }
        socket.emit('group:join', { group_id: groupId });
    }

    activeGroupId = groupId;
    groupTypingIndicator.clearAll();
    paintGroupList(); // update the "active" highlight
    document.querySelector('.dm-layout')?.classList.add('showing-thread');

    const panel = document.getElementById('group-active-panel');
    if (!panel) return;

    const group = groupsList.find((g) => g.id === groupId);

    renderActiveGroupShell(group);

    // Touch tap-to-reveal action bar, desktop right-click menu and swipe-to-reply on
    // the fresh #group-messages element (listeners go away with it on the next rebuild).
    const msgsEl = document.getElementById('group-messages');
    if (msgsEl) {
        bindTapReveal(msgsEl);
        bindSwipeToReply(msgsEl, { onReply: (id) => window.threadReply('group', id) });
    }

    // Make THIS group's thread the target of the delegated Reply/Delete
    // buttons (see thread.js activate()); must happen before any await
    // so a click during load can't reach a previously-opened group.
    getOrCreateThread(groupId).activate();

    let members;
    try {
        members = await loadMembers(groupId);
    } catch (e) {
        console.error('[group] failed to load members:', e);
        showToast(t('chat.group.members_load_failed'), 'error');
        return;
    }

    // The user may have switched groups while we awaited; every step
    // below paints into the shared #group-* containers, so bail out
    // rather than draw group A over group B.
    if (activeGroupId !== groupId) return;

    renderMemberBar();

    await ensureSenderKeyReady(groupId, members);
    if (activeGroupId !== groupId) return;

    // Drain first so any messages this thread is about to render can
    // actually be decrypted, rather than racing the fetch below.
    try {
        await drainGroupKdms(groupId);
    } catch (e) {
        console.error('[group] KDM drain failed:', e);
    }
    if (activeGroupId !== groupId) return;

    refreshGroupKeyTrustBanner(groupId);

    const thread = getOrCreateThread(groupId);

    try {
        if (thread.cache.initialized) {
            await thread.retryPlaceholders();
            if (activeGroupId !== groupId) return;
            thread.paintFromCache();
            void thread.syncSince();
        } else {
            await thread.loadRecent();
        }
    } finally {
        // After the paint: only the rows that did not come back (the group
        // we left, a deleted message) are still detached.
        if (activeGroupId === groupId) abortDetachedGroupAttachments();
        // The thread cache now holds this group's latest messages: refresh its list preview.
        if (document.getElementById('group-list')) paintGroupList();
        // R3.1: reply target back once this group's thread is painted and
        // the target can be checked against loaded messages. The text was
        // restored earlier (renderActiveGroupShell), before any of these
        // awaits; a reply to a message that is no longer loaded stays out.
        if (activeGroupId === groupId) {
            restoreDraftReply(draftKey('group', groupId), groupComposer, (reply) =>
                (thread.cache.messages || []).some((m) => m.id === reply.id)
            );
        }
    }
}

function renderActiveGroupShell(group) {
    const panel = document.getElementById('group-active-panel');
    if (!panel) return;

    // STEP 3C: with the flag off (the shipped value) the composer shows NO
    // attach button and NO file input, so the group page is exactly what it
    // was before this step.
    const groupAttachmentsEnabled = isGroupAttachmentsUiEnabled();

    panel.innerHTML = `
        <div class="chat-top-bar">
            <button type="button" class="icon-btn dm-back-btn" title="${t('chat.dm.back')}" aria-label="${t('chat.dm.back')}" data-action="group-back">${ICONS.arrowLeft}</button>
            ${groupAvatarHtml(group, 'chat-top-avatar')}
            <div class="grp-top-main" data-action="group-settings" data-group-id="${Number(group?.id)}" title="${t('chat.chrome.group_info')}">
                <div class="chat-top-name">${escapeHtml(group?.name || t('chat.group.fallback_name'))}</div>
                <div class="chat-top-status" id="group-member-bar"></div>
            </div>
            <button type="button" class="btn btn-ghost btn-icon" title="${t('chat.chrome.manage_group')}" data-action="group-settings" data-group-id="${Number(group?.id)}">${ICONS.settings || '⚙'}</button>
            <button type="button" class="icon-btn group-search-btn" title="${t('chat.search.placeholder')}" aria-label="${t('chat.search.placeholder')}" data-action="group-search">${ICONS.search}</button>
            ${muteControlHtml('group', group?.id)}
            ${timerControlHtml('group', group?.id)}
        </div>
        <div class="dm-key-trust-host" id="group-key-trust-host">
            <div class="dm-key-trust group-key-trust" id="group-key-trust-banner" role="alert"></div>
        </div>
        <section class="dm-key-verify" id="group-key-verify" hidden>
            <div class="dm-key-verify-head">${t('chat.verify.safety_number')}</div>
            <p class="dm-key-verify-help">
                ${t('chat.group.safety_help', { who: '<span id="group-key-verify-who" dir="auto"></span>' })}
            </p>
            <div class="dm-key-verify-number" id="group-key-verify-number"></div>
            <div class="dm-key-verify-state" id="group-key-verify-marked"></div>
            <div class="dm-key-verify-warn" id="group-key-verify-firstcontact-warn" role="alert" hidden></div>
            <div class="dm-key-verify-confirm" id="group-key-verify-firstcontact-confirm" hidden>
                <button type="button" class="btn btn-warn" data-action="mark-verified-anyway">${t('chat.verify.verify_anyway')}</button>
                <button type="button" class="btn btn-ghost" data-action="mark-verified-cancel">${t('chat.verify.not_yet')}</button>
            </div>
            <button type="button" class="btn btn-ghost" data-action="mark-verified">${t('chat.verify.mark_verified')}</button>
        </section>
        <div class="chat-messages-wrap">
            <div class="chat-messages" id="group-messages">${loadingState()}</div>
            <button type="button" class="jump-to-latest-btn" id="group-jump-latest" title="${t('chat.chrome.jump_latest')}" aria-label="${t('chat.chrome.jump_latest_aria')}" data-action="group-jump-to-latest">
                ${ICONS.arrowDown}
                <span class="unread-dot" aria-hidden="true"></span>
            </button>
        </div>
        <div class="typing-indicator" id="group-typing-indicator"></div>
        <div class="composer-wrapper">
            <div class="reply-preview-bar" id="group-reply-preview"></div>
            ${groupAttachmentsEnabled ? '<div class="attach-staging" id="group-staging-area"></div>' : ''}
            ${groupAttachmentsEnabled ? `<div class="composer-recording-bar" id="group-recording-bar">
                <button type="button" class="composer-recording-cancel" id="group-recording-cancel" aria-label="${t('chat.composer.cancel_recording')}">${t('settings.cancel')}</button>
                <div class="composer-recording-indicator">
                    <span class="composer-recording-dot" aria-hidden="true"></span>
                    <span id="group-recording-time">0:00</span>
                </div>
                <button type="button" class="composer-recording-stop" id="group-recording-stop" aria-label="${t('chat.composer.stop_recording')}">${ICONS.stop}</button>
            </div>` : ''}
            <div class="chat-input-area" id="group-input-area">
                ${groupAttachmentsEnabled ? `<input type="file" id="group-file-input" class="hidden" multiple>
                <button class="btn btn-ghost btn-icon" title="${t('chat.composer.attach')}" data-action="group-attach">${ICONS.paperclip}</button>` : ''}
                <button class="btn btn-ghost btn-icon emoji-trigger" title="${t('chat.composer.emoji')}" data-action="group-emoji">${ICONS.emoji}</button>
                <button class="btn btn-ghost btn-icon" title="${t('chat.composer.poll')}" aria-label="${t('chat.composer.poll')}" data-action="group-poll">${ICONS.barChart}</button>
                <textarea id="group-input" rows="1" placeholder="${t('chat.composer.message_placeholder', { target: escapeHtml(group?.name || t('chat.group.fallback_name')) })}"></textarea>
                ${groupAttachmentsEnabled ? `<button class="composer-mic-btn" id="group-mic-btn" aria-label="${t('chat.composer.record_voice_aria')}">${ICONS.mic}</button>` : ''}
                <button type="button" data-action="group-send" class="btn-send" title="${t('chat.composer.send_title')}">${ICONS.send}</button>
            </div>
        </div>
    `;

    // STEP 3D item 2: the rows that left the DOM are aborted - but NOT here.
    // The shell has just replaced the message list, so EVERY row is detached
    // at this point, including the rows of this very group that the thread
    // paint is about to re-register. The callers abort after the paint
    // (STEP 3F follow-up 3.A: a download clicked just before a repaint was
    // silently reset to idle).
    // STEP 3E item 2: a new thread view gets a fresh auto-load budget, so a
    // flooding group member cannot spend the budget of the next view.
    resetGroupAttachmentAutoLoadBudget();

    if (mentionAutocomplete) mentionAutocomplete.destroy();
    if (groupComposer) groupComposer.destroy();

    groupComposer = createComposer({
        inputId: 'group-input',
        // fileInputId/stagingId point at ids that only exist in the
        // rendered markup when GROUP_ATTACHMENTS_UI_ENABLED is on (the
        // shipped value is off, so they do not resolve). composer.js's
        // file-staging code all gracefully no-ops when these ids
        // don't resolve to any element; passing concrete strings
        // here (rather than leaving them undefined) just avoids the
        // literal string "undefined" ending up in the global
        // function names composer.js builds from stagingId.
        fileInputId: 'group-file-input',
        stagingId: 'group-staging-area',
        replyPreviewId: 'group-reply-preview',
        sendTextUrl: `/api/groups/${group?.id}/messages`,
        // STEP 3C: with the flag on, the composer can upload a file. The file
        // is encrypted and signed into the message envelope by
        // group-attachments.js, so the server only ever sees ciphertext. The
        // composer appends reply_to_id itself.
        ...(groupAttachmentsEnabled ? {
            uploadUrl: `/api/groups/${group?.id}/upload`,
            // The group routes are behind the group protocol gate, so the
            // upload must carry the same header core/api.js sends.
            uploadHeaders: { 'X-Wire-Group-Proto': '2' },
            prepareUpload: async ({ file, caption, isVoice, replyToId }) => {
                // The Sender Key first, before anything is encrypted.
                await ensureSenderKeyReady(group.id);
                return prepareGroupAttachmentUpload({
                    file,
                    caption,
                    replyToId,
                    groupId: group.id,
                    isVoice: !!isVoice,
                });
            },
            // Cache the sent file on THIS device keyed by the new
            // message id: runDownload serves it from the persistent
            // cache instead of re-downloading it from the server, both
            // for the sender's echo and for any later reopen.
            onUploaded: (item, message) => {
                if (item && item.file && message && message.id) {
                    persistAttachment('group', message.id, item.file);
                }
            },
        } : {}),
        // The reply target is part of the SIGNED envelope (the composer sends the same id
        // in the request body); it is normalised here so the signed and the sent value agree.
        buildTextBody: async (content, replyToId) => {
            const replyTo = replyToId == null ? null : Number(replyToId);

            // Self-heal before encrypting. The send path used to assume
            // openGroup() had already minted a Sender Key, but the composer
            // is rendered and enabled BEFORE that await chain runs, and the
            // ensure can legitimately be skipped (see ensureSenderKeyReady).
            // Either way the result was the same: the first send threw
            // "No Sender Key to send with yet" and only a page reload fixed
            // it. keyEnsureInflight + the Web Lock inside
            // ensureSenderKeyForGroup() collapse concurrent callers into a
            // single rotation, so calling this on every send costs nothing
            // once a usable key exists.
            await ensureSenderKeyReady(group.id);
            refreshGroupKeyTrustBanner(group.id);

            // R6.2: resolve @tokens against the live roster and sign the
            // mention list into the envelope (empty roster => plain send).
            const mentions = resolveMentions(content, membersByGroupId.get(group.id));

            // R6.6: opt-in link previews — a marker inside the plaintext,
            // never blocks the send.
            const withPreview = await attachPreviewMarker(content);

            return {
                content: await encryptOutgoingGroupMessage(group.id, withPreview, { replyToId: replyTo, mentions }),
            };
        },
        // ---------- Optimistic sending ----------
        // A "sending…" row goes up before the request leaves; the
        // socket echo and the HTTP response deliver the real message
        // (whichever lands first), and resolvePendingSend swaps the
        // placeholder for it in place. onMessage used to be a no-op
        // here because the socket always delivers the message — the
        // dedupe in addLiveMessage (cache.ids / inflight) makes the
        // double-delivery harmless, and the HTTP response gives us the
        // confirmation to reconcile the placeholder with.
        onSendStart: (preview) => {
            // R3.1: snapshot the outgoing text + reply target into the
            // session draft store BEFORE the composer clears the input,
            // so a send that fails later leaves the words recoverable.
            captureSentDraft(draftKey('group', group.id), preview);
            const thread = groupThreads.get(group.id);
            // null => composer falls back to a plain (non-optimistic) send
            return thread ? thread.renderPendingSend(preview) : null;
        },
        onMessage: (message, pendingKey) => {
            // R3.1: the send landed — the snapshot above is no longer a draft.
            clearDraft(draftKey('group', group.id));
            const thread =
                pendingKey != null
                    ? groupThreads.get(group.id)
                    : null;
            if (thread) {
                // The list preview must show the sender's own message the
                // moment it lands, not only when the socket echo arrives
                // later: resolvePendingSend puts the confirmed message in
                // the thread cache, and paintGroupList reads that cache
                // (groupLastMessage). Without this the sidebar can stay
                // stale on the previous message for however long the echo
                // takes.
                void thread.resolvePendingSend(pendingKey, message).then(() => {
                    if (document.getElementById('group-list')) paintGroupList();
                });
            } else {
                // No placeholder for this send (the thread was closed
                // while it was in flight): the socket echo takes over
                // (and refreshes the preview via addGroupMessage).
                addGroupMessage(message);
            }
        },
        onSendFailed: (key) => {
            groupThreads.get(group.id)?.markPendingSendFailed(key);
        },
        typingEmitter: groupTypingEmitter,
        inputAreaId: 'group-input-area',
        micButtonId: 'group-mic-btn',
        recordingBarId: 'group-recording-bar',
        recordingTimeId: 'group-recording-time',
        recordingCancelId: 'group-recording-cancel',
        recordingStopId: 'group-recording-stop',
    });

    wirePasteImage('group-input', () => {}); // no-op: pasted images aren't supported without an upload path yet
    wireTypingInput('group-input', groupTypingEmitter);

    // R6.2: @mention autocomplete from the live member roster. Resolution
    // happens at send time in buildTextBody below, so this only edits text.
    mentionAutocomplete = initMentionAutocomplete({
        inputId: 'group-input',
        areaId: 'group-input-area',
        getMembers: () => membersByGroupId.get(group?.id) || [],
        selfId: Number(getCurrentUser()?.id) || null,
    });

    // R3.1: restore this group's session draft. Text goes back
    // immediately (setInputText dispatches no 'input' event, so the
    // typing emitter stays quiet); the reply target waits until
    // openGroup's thread is painted, so it can be checked against
    // real messages before being re-attached.
    restoreDraftText(draftKey('group', group?.id), groupComposer);
    watchDraft(draftKey('group', group?.id), document.getElementById('group-input'));

    // R2.2: the mute control lives in the header, next to Manage group.
    bindMuteControl('group', group?.id, panel);

    // R6.3: the disappearing-message control sits next to it. Only
    // owner/admin may change it (the server refuses everyone else's
    // PUT with a 403), so the menu is read-only for them — and the
    // role is read when the menu OPENS, because membership loads
    // asynchronously after this shell renders.
    bindTimerControl('group', group?.id, panel, {
        canManage: () => isElevated(myMembership(group?.id)?.role),
    });

    // R3.4: register this group's thread as the search provider. The
    // thread instance is created by openGroup AFTER this shell renders,
    // so every callback reads groupThreads at call time.
    registerThreadSearch({
        scope: `group:${Number(group?.id)}`,
        title: group?.name || t('chat.group.fallback_name'),
        barMountEl: panel,
        containerEl: document.getElementById('group-messages'),
        keyScopeEl: panel,
        getMessages: () => searchableGroupMessages(group?.id),
        hasMore: () => {
            const cache = groupThreads.get(Number(group?.id))?.cache;
            return !!(cache?.hasMore && !cache?.loadingOlder);
        },
        loadMore: async () => {
            await groupThreads.get(Number(group?.id))?.loadOlder();
        },
    });

    window.sendGroupMessage = () => groupComposer?.send();

    // R3.3: thread.js's delegated thread-forward action calls this; it
    // owns the group thread cache, so the lookup happens here and the
    // picker itself is forward.js's. groupThreads is keyed by GROUP ID
    // (not the thread's scope string), and the button only ever exists
    // in the open group's thread, so the active group is the right key.
    window.threadForward = function (scope, id) {
        const msg = groupThreads.get(activeGroupId)?.cache?.byId?.get(Number(id)) ?? null;
        if (!msg) return;
        void openForwardPicker(msg, scope);
    };

    window.openGroupEmojiPicker = (triggerEl) => {
        import('../ui/emoji-picker.js').then(({ openEmojiPicker }) => {
            openEmojiPicker({
                anchorEl: triggerEl,
                onSelect: (char) => {
                    const input = document.getElementById('group-input');
                    if (input) {
                        input.value += char;
                        input.dispatchEvent(new Event('input'));
                        input.focus();
                    }
                },
            });
        });
    };
}

// ---------- Floating "jump to latest" button (R3.2) ----------
// DM parity: the button appears while the user is not at the bottom of
// the thread and snaps them down with the unread indicator cleared.
// thread.js's scroll tracker (onScrollState) drives the visibility;
// addLiveMessageInner's onAwayArrival hook adds the "new below" dot.

function refreshGroupJumpButton() {
    const btn = document.getElementById('group-jump-latest');
    const cache = groupThreads.get(activeGroupId)?.cache;
    if (!btn || !cache) return;

    btn.classList.toggle('visible', !cache.atBottom);

    // Reaching the bottom clears any "new messages" indicator — there
    // is nothing unread left below the fold at that point.
    if (cache.atBottom) btn.classList.remove('has-new');
}

window.groupJumpToLatest = function () {
    const el = document.getElementById('group-messages');
    const cache = groupThreads.get(activeGroupId)?.cache;
    if (!el || !cache) return;

    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    cache.atBottom = true;
    refreshGroupJumpButton();
};

function renderMemberBar() {
    const bar = document.getElementById('group-member-bar');
    if (!bar) return;

    const onlineCount = activeGroupMembers.filter((m) => isUserOnline(m.user_id)).length;
    bar.textContent = `${activeGroupMembers.length} member${activeGroupMembers.length === 1 ? '' : 's'} · ${onlineCount} online`;
}

// ---------- Top-level view entry ----------

export async function showGroups(params = {}) {
    const main = document.getElementById('content-area');
    if (!main) return;

    main.innerHTML = `
        <div class="dm-layout">
            <div class="dm-sidebar">
                <div class="conv-header">
                    <div class="conv-header-row">
                        <span class="conv-header-label">${t('nav.groups')}</span>
                    </div>
                    <div class="conv-search-wrap">
                        <span class="conv-search-icon">${ICONS.search}</span>
                        <input type="text" class="conv-search-input" id="group-conv-search" placeholder="${t('chat.list.search_groups')}" autocomplete="off">
                    </div>
                </div>
                <div class="dm-conv-list" id="group-list">${groupsLoaded ? '' : loadingState()}</div>
                ${newChatFabHtml()}
            </div>
            <div class="dm-thread" id="group-active-panel">
                ${emptyState(ICONS.users, t('chat.group.empty_title'), t('chat.group.empty_sub'))}
            </div>
        </div>
    `;

    bindNewChatFab(main, {
        onMessage: async () => {
            const { navigate } = await import('../core/router.js');
            await navigate('messages');
            window.openNewDmPicker?.();
        },
        onGroup: () => window.openCreateGroupDialog(),
    });

    document.getElementById('group-conv-search').addEventListener('input', paintGroupList);

    if (groupsLoaded) {
        paintGroupList();
    } else {
        await loadGroupsList();
    }

    // On phones the list is the landing screen; only auto-open the last
    // group on wide layouts where the thread sits beside the list.
    const wide = window.matchMedia ? window.matchMedia('(min-width: 761px)').matches : true;

    // R2.1: a notification click deep-links here with the group id --
    // open it regardless of layout (a phone user tapping the
    // notification should land in the conversation, not on the list).
    const deepLink = Number(params?.groupId);
    if (Number.isInteger(deepLink) && deepLink > 0
        && groupsList.some((g) => Number(g.id) === deepLink)) {
        await openGroup(deepLink);
        return;
    }

    if (wide && activeGroupId && groupsList.some((g) => g.id === activeGroupId)) {
        await openGroup(activeGroupId);
    }
}

// ---------- Shared people picker (create group + add member) ----------
// Search box + removable chips of the current selection + a list of rows.
// Rows are .grp-picker-row (same markup the DM "new chat" picker uses). Only
// classes and data-* attributes: the app CSP drops inline styles/handlers.

function pickerHtml(prefix) {
    return `
        <div class="grp-chips" id="${prefix}-chips" hidden></div>
        <div class="conv-search-wrap grp-picker-search">
            <span class="conv-search-icon">${ICONS.search}</span>
            <input type="text" class="conv-search-input" id="${prefix}-search" placeholder="${t('chat.list.search_people')}" autocomplete="off" aria-label="${t('chat.list.search_people_aria')}">
        </div>
        <div class="grp-picker-list" id="${prefix}-list" role="listbox" aria-multiselectable="true">${loadingState()}</div>
    `;
}

function wirePicker(panel, prefix, { emptyTitle, emptySubtitle = '', onChange = () => {} } = {}) {
    const listEl = panel.querySelector(`#${prefix}-list`);
    const searchEl = panel.querySelector(`#${prefix}-search`);
    const chipsEl = panel.querySelector(`#${prefix}-chips`);
    const countEl = panel.querySelector(`#${prefix}-count`);
    const selected = new Map(); // user id -> user
    let users = [];

    function paintChips() {
        chipsEl.hidden = selected.size === 0;
        chipsEl.innerHTML = [...selected.values()]
            .map((u) => `
                <button type="button" class="grp-chip" data-chip-user="${Number(u.id)}" aria-label="${t('chat.group.remove_user_aria', { name: escapeHtml(u.username) })}">
                    ${avatarHtml(u.id, u.username, 'conv-avatar grp-chip-avatar', false, true)}
                    <span class="grp-chip-name">${escapeHtml(u.username)}</span>
                    <span class="grp-chip-x" aria-hidden="true">×</span>
                </button>
            `)
            .join('');
        if (countEl) countEl.textContent = selected.size ? `· ${selected.size} selected` : '';
    }

    function paint() {
        paintChips();
        const q = searchEl.value.trim().toLowerCase();
        const rows = users.filter((u) => !q || String(u.username || '').toLowerCase().includes(q));
        if (rows.length === 0) {
            listEl.innerHTML = emptyState(ICONS.users, q ? t('chat.group.no_matches') : emptyTitle, q ? '' : emptySubtitle);
            return;
        }
        listEl.innerHTML = rows
            .map((u) => {
                const on = selected.has(Number(u.id));
                return `
                <div class="dm-picker-row grp-picker-row${on ? ' selected' : ''}" role="option" tabindex="0" aria-selected="${on}" data-user-id="${Number(u.id)}">
                    ${avatarHtml(u.id, u.username, 'conv-avatar dm-picker-avatar', false, true)}
                    <div class="dm-picker-info"><div class="dm-picker-name">${escapeHtml(u.username)}</div></div>
                    <span class="grp-picker-check">${ICONS.check || '✓'}</span>
                </div>`;
            })
            .join('');
    }

    function toggle(id) {
        if (selected.has(id)) selected.delete(id);
        else {
            const u = users.find((x) => Number(x.id) === id);
            if (u) selected.set(id, u);
        }
        paint();
        onChange(selected);
    }

    listEl.addEventListener('click', (e) => {
        const row = e.target.closest('.grp-picker-row');
        if (row) toggle(Number(row.dataset.userId));
    });
    listEl.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('.grp-picker-row');
        if (!row) return;
        e.preventDefault();
        toggle(Number(row.dataset.userId));
        listEl.querySelector(`[data-user-id="${row.dataset.userId}"]`)?.focus();
    });
    chipsEl.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-chip-user]');
        if (chip) toggle(Number(chip.dataset.chipUser));
    });
    searchEl.addEventListener('input', paint);

    return {
        selected,
        setUsers(list) { users = list; paint(); },
        fail(title, subtitle = '') { listEl.innerHTML = emptyState(ICONS.empty, title, subtitle); },
    };
}

// ---------- Create group ----------

window.openCreateGroupDialog = async function () {
    const { panel, close } = openDialog({ label: t('chat.group.create'), className: 'grp-dialog' });
    panel.classList.add('grp-dialog-panel');

    panel.innerHTML = `
        <h3 class="grp-dialog-title">${t('chat.group.new_group')}</h3>
        <div class="grp-field">
            <div class="grp-field-head">
                <label class="grp-picker-label" for="new-group-name">${t('chat.group.name_label')}</label>
                <span class="grp-char-count" id="new-group-name-count">0/100</span>
            </div>
            <input type="text" id="new-group-name" placeholder="${t('chat.group.name_placeholder')}" maxlength="100" class="input grp-name-input" autocomplete="off" aria-describedby="new-group-name-error">
            <div class="grp-field-error" id="new-group-name-error" role="alert" hidden>${t('chat.group.name_required')}</div>
        </div>
        <div class="grp-picker-label">${t('chat.group.add_people_label')} <span class="grp-picker-count" id="new-group-count"></span></div>
        ${pickerHtml('new-group')}
        <div class="grp-dialog-actions">
            <button type="button" class="btn btn-ghost" id="new-group-cancel">${t('settings.cancel')}</button>
            <button type="button" class="btn btn-primary" id="new-group-create">${t('files.create')}</button>
        </div>
    `;

    const meId = Number(getCurrentUser()?.id);
    const picker = wirePicker(panel, 'new-group', {
        emptyTitle: t('chat.group.nobody_to_add'),
        emptySubtitle: t('chat.group.add_later_hint'),
    });
    const selected = picker.selected;

    const nameEl = panel.querySelector('#new-group-name');
    const nameCountEl = panel.querySelector('#new-group-name-count');
    const nameErrEl = panel.querySelector('#new-group-name-error');
    const createBtn = panel.querySelector('#new-group-create');

    nameEl.addEventListener('input', () => {
        nameCountEl.textContent = `${nameEl.value.length}/100`;
        if (nameEl.value.trim()) {
            nameErrEl.hidden = true;
            nameEl.classList.remove('has-error');
        }
    });
    nameEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); createBtn.click(); }
    });

    panel.querySelector('#new-group-cancel').addEventListener('click', close);

    createBtn.addEventListener('click', async () => {
        const name = nameEl.value.trim();
        if (!name) {
            nameErrEl.hidden = false;
            nameEl.classList.add('has-error');
            nameEl.focus();
            return;
        }

        createBtn.disabled = true;
        createBtn.textContent = 'Creating…';
        try {
            const group = await api('/api/groups', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name }),
            });

            const failed = [];
            for (const userId of selected.keys()) {
                try {
                    await api(`/api/groups/${group.id}/members`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ user_id: userId }),
                    });
                } catch {
                    failed.push(userId);
                }
            }

            // Close first: showToast() parents the toast inside the topmost
            // open <dialog>, and close() removes the dialog (and the toast
            // with it). The toast belongs to the groups view, not the dialog.
            close();

            if (failed.length) showToast(t('chat.group.add_failed', { count: failed.length }), 'error');

            await loadGroupsList();
            await openGroup(group.id);
        } catch (e) {
            createBtn.disabled = false;
            createBtn.textContent = t('files.create');
            showToast(e.message, 'error');
        }
    });

    nameEl.focus();

    // The loaded people list is shorter/taller than the loading state, and the dialog
    // is vertically centred on desktop, so the Create button moves when the list
    // arrives. A click aimed at the old position then lands on the backdrop and closes
    // the dialog (files/dialog.js). Create stays disabled until the list is painted
    // (or failed), i.e. until the layout has settled.
    createBtn.disabled = true;

    try {
        const all = await api('/api/share/users');
        picker.setUsers(all.filter((u) => Number(u.id) !== meId));
    } catch (e) {
        picker.fail(t('chat.group.people_failed'), escapeHtml(e.message));
    }
    createBtn.disabled = false;
};

// The app's CSP has no 'unsafe-inline' in script-src, so inline
// onclick="" attributes are silently dropped by the browser: "+ New",
// Send, Emoji and Manage-group were all dead in a real browser (audit
// CSP finding). Delegated instead, same as dm.js.
if (typeof document !== 'undefined') document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action^="group-"]');
    if (!btn) return;

    switch (btn.dataset.action) {
        case 'group-reload':
            await loadGroupsList();
            break;
        case 'group-new':
            window.openCreateGroupDialog();
            break;
        case 'group-key-trust-verify': {
            const peerId = Number(btn.dataset.peerId);
            if (!Number.isInteger(peerId) || peerId <= 0) break;

            const member = activeGroupMembers.find((m) => Number(m.user_id) === peerId);
            const panel = document.getElementById(GROUP_VERIFY_IDS.verify);
            if (!panel) break;

            const opening = panel.hasAttribute('hidden');
            if (opening) {
                const rendered = await renderGroupVerifyView(
                    peerId,
                    member?.username || t('chat.group.user_fallback', { id: peerId })
                );
                if (!rendered) break;
            }
            panel.toggleAttribute('hidden', !opening);
            break;
        }
        case 'group-key-trust-accept': {
            const peerId = Number(btn.dataset.peerId);
            if (!Number.isInteger(peerId) || peerId <= 0) break;

            btn.disabled = true;

            try {
                await acceptGroupPeerKey(peerId);

                // A new Sender Key is the only way to include the member again
                // without exporting raw key material; re-wrap after accepting.
                if (activeGroupId) {
                    await ensureSenderKeyReady(activeGroupId, activeGroupMembers, { force: true });
                    refreshGroupKeyTrustBanner(activeGroupId);
                }

                // An open panel still shows the pre-accept state, with Mark disabled.
                if (document.getElementById(GROUP_VERIFY_IDS.verify)?.hasAttribute('hidden') === false) {
                    const member = activeGroupMembers.find((m) => Number(m.user_id) === peerId);
                    await renderGroupVerifyView(peerId, member?.username || t('chat.group.user_fallback', { id: peerId }));
                }
            } catch (err) {
                console.error('[group] could not accept the new peer key:', err);
                btn.disabled = false;
            }
            break;
        }
        case 'group-back':
            document.querySelector('.dm-layout')?.classList.remove('showing-thread');
            unregisterThreadSearch();
            break;
        case 'group-search':
            openThreadSearch();
            break;
        case 'group-jump-to-latest':
            window.groupJumpToLatest();
            break;
        case 'group-attach':
            document.getElementById('group-file-input')?.click();
            break;
        case 'group-attachment-download':
        case 'group-attachment-retry':
            // STEP 3D item 2: the explicit "Download (X MB)" click (and the
            // retry of a failed download) starts the fetch.
            downloadGroupAttachment(Number(btn.dataset.msgId));
            break;
        case 'group-send':
            window.sendGroupMessage();
            break;
        case 'group-emoji':
            window.openGroupEmojiPicker(btn);
            break;
        case 'group-poll':
            openPollDialog(groupComposer);
            break;
        case 'group-settings':
            window.openGroupSettings(Number(btn.dataset.groupId));
            break;
    }
});

// ---------- Group settings / members ----------

// The dialog itself lives in chat/group-settings.js (roadmap R1.0). Its
// remaining ties to this module's state are injected here.
const groupSettingsDeps = {
    pickerHtml,
    wirePicker,
    getGroup: (groupId) => groupsList.find((g) => g.id === groupId),
    groupAvatarHtml,
    getMembers: () => activeGroupMembers,
    getMembership: myMembership,
    isElevated,
    loadMembers,
    renderMemberBar,
    async afterLeave(groupId) {
        await forgetGroupKeys(groupId);
        groupThreads.delete(groupId);
        membershipByGroupId.delete(groupId);
        if (activeGroupId === groupId) activeGroupId = null;
        await loadGroupsList();
        await showGroups();
    },
};

window.openGroupSettings = (groupId) => openGroupSettingsDialog(groupId, groupSettingsDeps);

// ---------- Socket-driven handlers (wired from core/socket.js) ----------

export function addGroupMessage(msg) {
    const thread = groupThreads.get(msg.group_id);
    if (!thread) {
        // No thread for this group this session: nothing to render into,
        // but a message for a group we still belong to may deserve a
        // notification (R2.1). Decrypt-verify first -- see
        // maybeNotifyForClosedGroup.
        void maybeNotifyForClosedGroup(msg);
        return;
    }
    void thread.addLiveMessage(msg).then(() => {
        if (document.getElementById('group-list')) paintGroupList();
    });
}

// R2.1: the closed-group notification path. The socket delivered this
// message while no thread for the group exists (the user has not
// opened it this session), so nothing else on this device will ever
// decrypt it unless they open the group. Before it may ring, the
// envelope must authenticate: a server must not be able to make the
// device announce words it will never show (the same principle
// dm.js's notification call site documents), and the claimed sender
// must match the signature's key owner.
//
// Nonce-safe by construction: replay protection keys on the message
// id ("msg:<id>"), and re-decrypting the SAME message later -- when
// the group is opened and the message is re-fetched -- claims the
// same ref, which claimNonce treats as idempotent ('same'). Only a
// DIFFERENT message id reusing a nonce is a replay.
async function maybeNotifyForClosedGroup(raw) {
    const groupId = Number(raw?.group_id);
    const me = Number(getCurrentUser()?.id);
    if (!Number.isInteger(groupId) || groupId <= 0) return;
    // The composer's own echo of a send lands here when its thread was
    // closed mid-send; never notify about ourselves.
    if (Number(raw.sender_id) === me) return;

    try {
        const { plaintext, mentions } = await decryptIncomingGroupMessageDetailed(
            groupId,
            raw.content,
            raw.id,
            { expectedSenderId: raw.sender_id }
        );

        // Attachment and voice rows carry signed META (not the caption)
        // as plaintext, so their preview comes from the row's own flags
        // instead; text rows preview the decrypted content (truncated by
        // buildPreview inside the manager).
        const fileLike = raw.attachment_name || raw.is_voice_message;
        onGroupMessageArrived({
            id: raw.id,
            group_id: raw.group_id,
            sender_id: raw.sender_id,
            sender_username: raw.sender_username,
            has_attachment: !!raw.attachment_name,
            attachment_mime: raw.attachment_mime || '',
            is_voice_message: !!raw.is_voice_message,
            content: fileLike ? '' : plaintext,
            // R6.2: the verified mention list, so a muted closed group
            // still notifies about a mention (web/Electron only).
            mentions,
        }, groupId);
    } catch (e) {
        // No sender key yet, wrong key, tampered envelope: drop
        // silently -- no toast, no sound, no ring. Opening the group
        // later re-fetches and re-decrypts the message (idempotent per
        // the note above) once a key is available.
        console.debug('[group] closed-group message not notified:', e.message);
    }
}

export function removeGroupMessage(groupId, id) {
    const thread = groupThreads.get(groupId);
    if (!thread) return;
    thread.removeMessage(id);
}

export function applyGroupReactionUpdate(groupId, messageId, reactions) {
    const thread = groupThreads.get(groupId);
    if (!thread) return;
    thread.applyReactionUpdate(messageId, reactions);
}

/**
 * A membership change landed for a group (someone added/removed, or
 * this device itself was removed/left). See rotation.js and
 * group-message-crypto.js's ensureSenderKeyForGroup: the *server*
 * side of rotation (bumping key_epoch) already happened; this is
 * where the *client* side (generating+distributing a fresh Sender
 * Key, if I'm still a remaining member) actually runs.
 */
export async function handleGroupMembershipChanged(payload) {
    const { group_id, type, user_id, user_ids } = payload || {};
    if (!group_id) return;

    const currentUser = getCurrentUser();
    const iWasRemoved = type === 'removed' && Number(user_id) === Number(currentUser?.id);

    if (iWasRemoved) {
        // An open settings dialog for this group (including any hosted
        // Remove/Leave confirmation) must not survive the loss of
        // membership: close it before anything else, then run the usual
        // key-forgetting cleanup. R3.1: park any unsent text first — the
        // composer and its input die with the panel below.
        closeOpenGroupSettings(group_id);
        flushGroupDraft(group_id);
        await forgetGroupKeys(group_id);
        groupThreads.delete(group_id);
        membershipByGroupId.delete(group_id);
        if (activeGroupId === group_id) {
            activeGroupId = null;
            unregisterThreadSearch();
            // The owner's DELETE broadcast carries group_deleted: true --
            // tell the user the group is gone, not that they were removed.
            showToast(payload.group_deleted ? t('chat.group.deleted') : t('chat.group.left'), 'info');
        }
        await loadGroupsList();
        if (document.getElementById('group-list')) await showGroups();
        return;
    }

    // I was just added: the group is not in my list yet (it was fetched
    // before), so refresh it or the user has to reload the page to see it.
    const iWasAdded = type === 'added'
        && Array.isArray(user_ids)
        && user_ids.some((id) => Number(id) === Number(currentUser?.id));
    if (iWasAdded) await loadGroupsList();

    let members;
    try {
        members = await loadMembers(group_id);
    } catch (e) {
        console.error('[group] failed to refresh membership after change:', e);
        return;
    }

    if (group_id === activeGroupId) renderMemberBar();

    // Keep my cached list role in step when the event changed it (e.g. I
    // was promoted/demoted or someone transferred ownership to me), then
    // refresh an open settings dialog with the new roster/roles/controls.
    const mine = myMembership(group_id);
    const listed = groupsList.find((g) => g.id === group_id);
    if (mine && listed && listed.role !== mine.role) {
        listed.role = mine.role;
        if (document.getElementById('group-list')) paintGroupList();
    }
    refreshOpenGroupSettings(group_id);

    // Any membership change bumps the group's key epoch on the server
    // (add AND remove). Rotate + redistribute to the CURRENT member list
    // so a newcomer gets a key they can use and a removed member does
    // not. ensureSenderKeyForGroup is a no-op if we're already current.
    if (type === 'removed' || type === 'added') {
        await ensureSenderKeyReady(group_id, members, { quiet: true });
        if (group_id === activeGroupId) refreshGroupKeyTrustBanner(group_id);
    }
}

export async function handleGroupKdmDelivered(payload) {
    const groupId = payload?.group_id;
    if (!groupId) return;
    try {
        await drainAndRetry(groupId);
    } catch (e) {
        console.error('[group] KDM drain (on notify) failed:', e);
    }
}

/**
 * Socket (re)connected. Live events are not replayed after a gap longer
 * than the server's recovery window (or a server restart), so pull what
 * was missed: any undelivered KDMs, then messages newer than what the
 * open thread has. Before this, a dropped connection silently lost
 * messages until the user re-opened the group.
 */
export async function handleGroupSocketConnected() {
    if (!groupsLoaded) return;
    try {
        await drainGroupKdms();

        // Membership changes are only announced over the socket, so any that
        // happened while we were offline were missed. Each one bumped the
        // group's key epoch and every remaining member is expected to rotate
        // and redistribute; if this device never learns of it, the member who
        // joined while we were away can never read anything we send (they
        // just see "Waiting for encryption key"). Refresh my membership rows
        // (they carry key_epoch) and re-run the same check the live
        // membership handler does, for every group opened this session.
        try { await loadGroupsList(); } catch (e) { console.error('[group] refresh after reconnect failed:', e); }

        for (const [gid, thread] of groupThreads) {
            if (!myMembership(gid)) continue; // no longer a member
            try {
                const members = await loadMembers(gid);
                await ensureSenderKeyReady(gid, members, { quiet: true });
            } catch (e) {
                console.error('[group] key check after reconnect failed:', e);
            }
            await thread.retryPlaceholders();
            if (gid === activeGroupId) await thread.syncSince();
        }

        if (activeGroupId) refreshGroupKeyTrustBanner(activeGroupId);
    } catch (e) {
        console.error('[group] resync after (re)connect failed:', e);
    }
}

// R6.9: a pending join request arrived for a group. Metadata only
// (decision D4): requester id + username, never anything about the
// requester's account. If the settings dialog for that group is open,
// the requests section refresh is the notification; otherwise an
// elevated member gets a toast (only elevated members receive the
// event, so this can never ping a plain member).
export function handleGroupJoinRequest(payload) {
    const groupId = Number(payload?.group_id);
    if (!Number.isInteger(groupId) || groupId <= 0) return;

    if (hasOpenGroupSettings(groupId)) {
        refreshOpenGroupSettings(groupId);
        return;
    }

    // showToast() assigns textContent, so the name goes in as plain text —
    // no <bdi> wrapper (it would render as literal tags). Bidi isolation is
    // only meaningful in the HTML-rendered paths.
    const name = String(payload?.requester_username || '');
    showToast(
        name
            ? t('chat.group.request_pending_toast', { name })
            : t('chat.group.request_pending'),
        'info'
    );
}

export function handleGroupUpdated(payload) {
    const group = groupsList.find((g) => g.id === payload?.group_id);
    if (group) {
        const avatarChanged = !!payload.avatar_path && group.avatar_path !== payload.avatar_path;
        if (payload.name) group.name = payload.name;
        if (payload.avatar_path) group.avatar_path = payload.avatar_path;
        // R6.9: description rides the same event; an explicit null clears
        // the subtitle (the server sends null, not "field absent").
        if (payload.description !== undefined) group.description = payload.description;
        if (avatarChanged) invalidateGroupAvatar(payload.group_id, payload.avatar_path);
        paintGroupList();
    }
    // An already-open settings dialog owns a snapshot of the name/avatar
    // (its header, and the typed transfer confirmation, compare against it).
    // Feed the committed fields to it so a remote rename or avatar change
    // does not leave a stale prompt; renderPanel never overwrites an
    // unsaved rename draft.
    const settingsDetails = { name: payload?.name, avatar_path: payload?.avatar_path };
    // Only carry description when the event actually has it: a rename
    // event must not clear an open dialog's description field.
    if (payload && 'description' in payload) settingsDetails.description = payload.description;
    refreshOpenGroupSettings(payload?.group_id, settingsDetails);
    if (payload?.group_id === activeGroupId) {
        // Rebuilding the shell replaces the whole panel, including the
        // message list and composer; put the thread back afterwards.
        renderActiveGroupShell(group);
        renderMemberBar();
        refreshGroupKeyTrustBanner(activeGroupId);
        groupThreads.get(activeGroupId)?.paintFromCache();
        abortDetachedGroupAttachments();
    }
}
