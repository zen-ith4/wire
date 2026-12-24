import { newChatFabHtml, bindNewChatFab } from '../ui/new-chat-fab.js';
import { api } from '../core/api.js';
import {
  assertCanSendTo,
  resolveTrust,
  shouldHoldMessage,
  holdMessage,
  bindKeyTrustRelease,
  renderKeyTrustBanner,
  renderVerifyView,
  KEY_TRUST_IDS
} from './dm-key-trust.js';
import {
  DmRowNotEncryptedError,
  hiddenUnencryptedText,
  notEncryptedMarkHtml,
  parseDmPayload,
  isUnencryptedDmRow,
  firstSealedRowIndex,
  noteOpenedDmRow,
  mayShowUnencryptedRow,
  judgeQuotedRow,
  unencryptedPreview
} from './dm-unencrypted.js';
import { ICONS } from '../icons.js';
import { t } from '../core/i18n.js';
// R3.3: forwarding — picker + sender live in forward.js; the marker
// convention (label + content strip) is the import-free forward-marker.js.
import { openForwardPicker } from './forward.js';
import { splitForwardedText } from './forward-marker.js';
import { splitPreviewMarker, attachPreviewMarker } from './link-preview.js';
import { splitPollMarker, parseVoteMarker, aggregatePolls, pollCardHtml, buildVoteContent, buildRetractContent } from './poll.js';
import { openPollVotes } from './poll-votes.js';
import { pollPreviewText } from './poll-preview.js';
import { announceIncoming } from './announce.js';
// R4.2: report dialog (D4: reason + optional free text only, no
// message content — see the module header).
import { openReportUserDialog } from './report-user.js';
// R3.4: in-conversation search — the bar/matching/highlighting live in
// search.js; this file registers the open thread's decrypted cache and
// its loadOlderDm pager as the search provider.
import {
  registerThreadSearch,
  unregisterThreadSearch,
  openThreadSearch
} from './search.js';
import {
  showToast,
  emptyState,
  loadingState,
  escapeHtml,
  formatDate,
  insertAtCursor,
  animateRemoval
} from '../core/utils.js';
import {
  renderAttachment,
  loadChatImage,
  loadTextPreview,
  mountAttachmentMedia,
  cleanupImageUrls,
  revokeAttachmentImage,
  revokeMediaPlayerBlobUrls,
  imageDownloadButtonHtml
} from '../media/attachments.js';
import { isTextPreviewable } from '../media/text-preview.js';
import { messageBodyHtml } from './message-body.js';
import {
  applyAttachmentMeta,
  applyReplyAttachmentMeta,
  forgetAttachmentSecret,
  prepareDmAttachmentUpload,
  rememberAttachmentBlob
} from '../media/attachment-e2ee.js';
import {
  forgetVoiceWaveform,
  voiceWaveformKey
} from '../media/voice-waveform.js';
import { avatarHtml } from '../ui/avatar.js';
import { getCurrentUser } from '../core/auth.js';
import { isBlocked, loadBlocks } from '../core/blocks.js';
import { claimRender } from '../core/view-session.js';
import { showConfirm } from '../ui/confirm.js';
import { openEmojiPicker } from '../ui/emoji-picker.js';
import {
  buildPendingSendRow,
  setPendingSendState,
  classifySendFailure,
} from './pending-send.js';
import {
  ensurePeerKeyKnown,
  renderNoKeyBanner,
  clearNoKeyBanner,
} from './peer-key-status.js';
import { renderReactionsRow, reactButtonHtml, onReactionsUpdated } from './reactions.js';
import { isEmojiPickerOpen } from '../ui/emoji-picker.js';
import {
  buildReplyQuoteHtml,
  buildReplyPreview
} from './reply.js';
import { bindSwipeToReply } from './swipe-reply.js';
// R6.3: disappearing messages — expired rows are cached but never
// drawn, and the per-minute watch (public/js/chat/expiry.js) runs the
// same purge + removal the server delete event uses (minus the cache
// bookkeeping, which waits for that event).
import { isMessageExpired, registerExpirySweep } from './expiry.js';
import {
  createLayoutBuilder,
  repairSeam,
  findFirstUnreadId,
  formatTime,
  formatFullDateTime
} from './dm-layout.js';
// R3.2: the auto-load-older observer is shared with thread.js (group
// threads) — one implementation, both consumers.
import { createLoadMoreAutoLoader } from './thread.js';
import { copyText } from '../files/links.js';
import {
  TAP_IGNORE_SELECTOR,
  isTouchClick,
  placeActionBar,
  bindContextMenu
} from './tap-reveal.js';
import {
  getDmTapTimestampEnabled
} from '../settings/theme.js';
import {
  createTypingEmitter,
  createTypingIndicator,
  wireTypingInput
} from './typing.js';
import { getSocket } from '../core/socket.js';
import {
  isUserOnline,
  setUserOnline,
  onPresenceChange,
  getPresenceStatusText,
  setLastSeenAt,
  refreshPresenceDisplay
} from './presence.js';
import { createComposer } from './composer.js';
import { setMessageAccent } from './message-accent.js';
import {
  encryptDmText,
  decryptDmText
} from '../crypto/messages/message-crypto.js';

import {
  maxDmTextPlaintextBytes
} from '../crypto/messages/dm-v2-wire.js';
import { maybeNotifyDM } from '../notifications/notification-manager.js';
import { messageSoundManager } from '../notifications/message-sounds.js';
import { muteControlHtml, bindMuteControl, muteRowIconHtml, rowMutedClass } from './mute-menu.js';
import { isMuted } from './mute.js';
// R6.3: disappearing-message timers — header control, list-row clock
// glyph, and the setting store (server-authoritative).
import { timerControlHtml, bindTimerControl, timerRowIconHtml, refreshTimerControl } from './timer-menu.js';
import {
  getTimer,
  isTimerOn,
  noticeText,
  renderTimerNotice,
  formatCountdown,
} from './timers.js';
import {
  draftKey,
  flushDraft,
  watchDraft,
  captureSentDraft,
  clearDraft,
  restoreDraftText,
  restoreDraftReply,
} from './drafts.js';
import {
  pushEntry as pushNavEntry,
  peekEntry as peekNavEntry,
  pushOverlay,
  closeOverlay,
} from '../core/navigation.js';
import { registerActions } from '../ui/actions.js';

// ---------- Per-conversation message cache ----------
const dmCache = new Map();

// R6.8: poll state for the open conversation, recomputed from the
// entry's messages before every render / live insert.
let dmPollState = new Map();
function refreshDmPollState(entry, messages) {
  dmPollState = aggregatePolls(messages ?? entry?.messages ?? []);
}
let dmActivePeer = null;
let dmEntry = null;
// STEP 1B: reply_to_id of the row being edited, so the re-encrypted envelope
// keeps the same AAD replyToId as the stored row.
let dmEditingReplyToId = null;
// Roadmap 12.2: authenticated v3 envelope identity of the row being edited
// ({version, msgIdHex, revision}), captured when it was opened. null means the
// row's last-opened state is unknown (a v2 row, or a row without retained
// state): the edit then starts a NEW v3 msgId at revision 0 instead of
// guessing a revision for an existing chain.
let dmEditingEnvelopeState = null;
let dmComposer = null;
const dmConvMap = new Map();

// Optimistic-send placeholder rows ("sending…"), keyed by the
// composer's pending-send key. DOM-only — these rows never enter
// dmCache — and cleared whenever the conversation is torn down, so a
// stale key can never point at a row from another conversation. See
// chat/pending-send.js for the row itself.
const dmPendingSends = new Map();
let dmPendingSendSeq = 0;

// Last conversation list, previews already decrypted. A tab switch
// paints from this synchronously and refreshes in the background
// (see showDm / loadDmConversations). Memory only; cleared on logout.
let dmPreparedConvs = [];
let dmConvsLoaded = false;

// Auto-load-older observer: triggers loadOlderDm() when the
// "Load older messages" row scrolls near the top of #dm-messages —
// the shared factory in chat/thread.js (R3.2), the same code group
// threads use. attach() points it at the current container and
// disconnects the previous observer, so a rebuilt thread never leaves
// a stale root holding its detached subtree alive.
const dmAutoLoader = createLoadMoreAutoLoader(loadOlderDm);

// ---------- Drafts (roadmap R3.1) ----------
// Unsent text for the currently open conversation, parked in
// chat/drafts.js (memory only, cleared on logout) whenever the
// conversation is left — a switch to another peer, back to the
// conversation list, or a tab switch — and restored when it is
// reopened. The composer captures what is going out at send time and
// clears on success, so a failed send does not lose the words either.

function flushDmDraft() {
  if (!dmActivePeer) return;

  flushDraft({
    key: draftKey('dm', dmActivePeer.id),
    inputEl: document.getElementById('dm-input'),
    composer: dmComposer,
  });
}

window.addEventListener('wire:logout', () => {
  dmCache.clear();
  dmIncoming.clear();
  dmConvMap.clear();
  dmPreparedConvs = [];
  dmConvsLoaded = false;
  dmActivePeer = null;
  dmEntry = null;
  dmAutoLoader.disconnect();
  unregisterThreadSearch();
  dmTopObserver?.disconnect();
  dmTopObserver = null;
});

// R2.2: a mute changed (menu action, another tab) -- repaint the
// conversation list so the row markers and unread-badge dimming
// follow. Same filter the search box currently holds.
window.addEventListener('wire:mute-changed', () => {
  if (!document.getElementById('dm-conv-list') || !dmConvsLoaded) return;
  const filter = document.getElementById('dm-conv-search')?.value || '';
  void renderConvListRows(Array.from(dmConvMap.values()), filter);
});

// R6.3: a timer changed (menu action, another device, login
// hydration) — repaint the open thread's header control and the
// conversation list rows, and show the system notice when the change
// belongs to the conversation that is open. `all: true` is the login
// hydration: no notice, just repaints.
window.addEventListener('wire:timers-changed', (e) => {
  const detail = e?.detail || {};
  if (document.getElementById('dm-conv-list') && dmConvsLoaded) {
    const filter = document.getElementById('dm-conv-search')?.value || '';
    void renderConvListRows(Array.from(dmConvMap.values()), filter);
  }
  if (detail.kind !== 'dm' || !dmActivePeer) return;
  if (detail.id !== Number(dmActivePeer.id)) return;

  const btn = document.querySelector(
    `.timer-control[data-timer-kind="dm"][data-timer-id="${Number(dmActivePeer.id)}"]`
  );
  if (btn) refreshTimerControl(btn, 'dm', dmActivePeer.id);

  // The notice fires on real changes only — never on the login
  // hydration (`all: true` carries no kind/id).
  if (detail.all) return;
  const ttl = getTimer('dm', dmActivePeer.id);
  const container = document.getElementById('dm-messages');
  if (ttl && container) {
    renderTimerNotice(container, noticeText('dm', ttl));
  } else if (container) {
    // Turned OFF: retire any notice from a previous change.
    container.querySelectorAll('.chat-timer-notice').forEach((n) => n.remove());
  }
});

// R4.1: a block/unblock made elsewhere (profile card, settings,
// another device pulled at login) — keep the open thread's
// Block/Unblock button label in step with the block list.
window.addEventListener('wire:blocks-changed', () => {
  const btn = document.getElementById('dm-block-btn');
  const peer = dmActivePeer;
  if (!btn || !peer) return;
  const label = isBlocked(peer.id)
    ? t('chat.dm.unblock_aria', { name: peer.username })
    : t('chat.dm.block_aria', { name: peer.username });
  btn.title = label;
  btn.setAttribute('aria-label', label);
});

// Keep cached DM messages in step with reaction changes so reopening a
// conversation from the cache never shows stale reactions.
onReactionsUpdated((scope, messageId, reactions) => {
  if (scope !== 'dm') return;
  for (const entry of dmCache.values()) {
    const cached = entry.byId.get(messageId);
    if (cached) cached.reactions = reactions;
  }
});

// ---------- Helpers ----------
function canLoadMoreDm() {
  return !!(
    dmActivePeer &&
    dmEntry &&
    dmEntry.oldest &&
    dmEntry.hasMore &&
    !dmEntry.loadingOlder
  );
}

// R3.4: the rows the search provider may index — decrypted text only.
// Held rows never reach this cache (see decryptDmMessages), and
// undecryptable placeholders carry ciphertext that must never be
// matched; the forwarded marker is stripped so the search text is
// exactly what the bubble shows.
function searchableDmMessages() {
  return (dmEntry?.messages || [])
    .filter((m) => !m.undecryptable)
    .map((m) => ({
      id: m.id,
      // Vote messages carry no searchable text.
      text: pollPreviewText(splitPreviewMarker(splitForwardedText(m.content ?? '').text).text)
    }));
}

function getOrCreateDmCacheEntry(peerId, username) {
  let entry = dmCache.get(peerId);
  if (!entry) {
    entry = {
      username,
      messages: [],
      ids: new Set(),
      byId: new Map(),
      oldest: null,
      hasMore: true,
      initialized: false,
      loadingOlder: false,
      scrollTop: 0,
      atBottom: true,
      // First unread message of the peer (see settleUnread below) and
      // whether the "New messages" marker has been shown for it yet.
      unreadFromId: null,
      unreadShown: false
    };
    dmCache.set(peerId, entry);
  } else if (username) {
    entry.username = username;
  }
  return entry;
}

// ---------- Optimistic sends ----------
//
// A send shows an optimistic "sending…" row the moment it leaves (the
// composer's onSendStart hook), swapped for the real message when the
// server confirms it and flipped to a retry affordance when it fails.
// The rows are keyed by the composer's pending-send key and live only
// in the DOM — dmCache stays the single source of truth for real
// messages. See chat/pending-send.js for the row itself.

function findPendingDmRow(key) {
  return dmPendingSends.get(String(key)) || null;
}

function dropPendingDmRow(key) {
  const row = findPendingDmRow(key);
  dmPendingSends.delete(String(key));
  if (row) row.remove();
}

function markDmPendingSendFailed(key, error = null) {
  const row = findPendingDmRow(key);
  if (!row) return;

  // R0.2: a recipient without an identity key gets an explanation, not
  // a retry affordance that can only fail again. The error is carried
  // through so a retry that fails the SAME way keeps its explanation
  // instead of downgrading to the generic row.
  const reason = classifySendFailure(error);

  setPendingSendState(row, 'failed', {
    reason,
    onRetry: () => {
      if (!row.isConnected) return;
      setPendingSendState(row, 'sending');
      Promise.resolve(
        dmComposer?.retryPendingSend?.(String(key))
      ).then((started) => {
        if (!started && dmPendingSends.get(String(key)) === row) {
          markDmPendingSendFailed(key, error);
        }
      });
    },
  });
}

function renderPendingDmSend(preview) {
  const container = document.getElementById('dm-messages');
  if (!container) return null;

  const currentUser = getCurrentUser();
  if (!currentUser) return null;

  dmPendingSendSeq += 1;
  const key = `dm-pending-${dmPendingSendSeq}-${Date.now()}`;

  const row = buildPendingSendRow({
    key,
    preview,
    scope: 'dm',
    currentUser,
  });

  const emptyEl = container.querySelector('.empty-state');
  if (emptyEl) container.innerHTML = '';

  container.appendChild(row);
  container.scrollTop = container.scrollHeight;
  if (dmEntry) dmEntry.atBottom = true;
  refreshJumpToLatestButton();

  dmPendingSends.set(key, row);
  return key;
}

// The message row directly above `el`, skipping date dividers and
// optimistic placeholder rows — used to work out what a message being
// inserted mid-list groups with.
function previousMessageRow(el) {
  let n = el.previousElementSibling;
  while (n && n.dataset?.msgId == null) n = n.previousElementSibling;
  return n;
}

// ---------- Message identity ----------
// A DM's identity is its server row id. Optimistic "sending…" rows
// (see the pending-send helpers above) are DOM-only placeholders keyed
// by the composer's pending-send key — they never enter this cache —
// but the SAME server row still reaches it along independent paths:
//   - the composer's own HTTP response AND the socket echo of that send
//     (emitNewDirectMessage fans out to the sender's room as well);
//   - a live push that arrived before the thread was ever opened, and then
//     the first history page, which contains it again;
//   - a resync (syncDmMessagesSince) racing a live push.
// Appending blindly on each arrival is what duplicated the user's own
// messages: the live DOM had a guard, the cache did not, and the next render
// from the cache (returning to the conversation) drew every copy.
//
// Every insert therefore goes through putDmMessage(). It keeps `messages`,
// `ids` and `byId` in lockstep, and turns a second arrival of an id into an
// update of the row that is already there.
//
// Rows stay in ARRIVAL order (the order the thread draws them), never
// re-sorted by the id a row claims: a forged row can claim any id and must
// still land after the real rows (tests/dm-unencrypted-browser.test.mjs).
function dmIdOf(msg) {
  return Number(msg.id);
}

/** @returns {boolean} true when `msg` was new to the cache (appended). */
function putDmMessage(entry, msg) {
  const id = msg.id;

  if (entry.ids.has(id)) {
    entry.byId.set(id, msg);
    const idx = entry.messages.findIndex((m) => m.id === id);
    if (idx !== -1) entry.messages[idx] = msg;
    return false;
  }

  entry.ids.add(id);
  entry.byId.set(id, msg);
  entry.messages.push(msg);
  return true;
}

// addDmMessage() work in flight, keyed by `${peerId}:${messageId}`. The two
// deliveries of one send arrive milliseconds apart; without this the second
// passes the "already cached?" check while the first is still decrypting, and
// also plays the notification/sound a second time. A later arrival of an id
// that is still being processed simply joins that work.
const dmIncoming = new Map();

const DM_NEAR_BOTTOM_PX = 80;
function isNearBottom(container) {
  return (
    container.scrollHeight -
    container.scrollTop -
    container.clientHeight
  ) <= DM_NEAR_BOTTOM_PX;
}

function saveDmScrollState() {
  if (!dmEntry) return;

  const container = document.getElementById('dm-messages');
  if (!container) return;

  dmEntry.scrollTop = container.scrollTop;
  dmEntry.atBottom = isNearBottom(container);
}

// ---------- Floating "jump to latest" button ----------
function refreshJumpToLatestButton() {
  const btn = document.getElementById('dm-jump-latest');
  if (!btn || !dmEntry) return;

  btn.classList.toggle('visible', !dmEntry.atBottom);
  // Reaching the bottom clears any "new messages" indicator — there's
  // nothing unread left below the fold at that point.
  if (dmEntry.atBottom) btn.classList.remove('has-new');
}

window.dmJumpToLatest = function () {
  const container = document.getElementById('dm-messages');
  if (!container || !dmEntry) return;

  container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
  dmEntry.atBottom = true;
  refreshJumpToLatestButton();
};

// The unread marker belongs to one visit of a conversation: it is
// computed when the messages are fetched (or when a message arrives
// while the thread is closed), shown while the thread stays open, and
// dropped once the user leaves — the server has marked those messages
// read by then. A boundary that was never shown yet is kept.
function settleUnread(entry) {
  if (entry && entry.unreadShown) {
    entry.unreadFromId = null;
    entry.unreadShown = false;
  }
}

function currentUserId() {
  return Number(getCurrentUser()?.id);
}

// ------------------------------------------------------------
// Saved messages (roadmap R6.7, decision D5)
// ------------------------------------------------------------
//
// A saved message is a message sent to yourself: an ordinary DM row
// where sender == recipient, encrypted with your own identity key
// through the existing v3 pipeline. The self-conversation is keyed by
// your own user id, so every existing read path works unchanged.
//
// These helpers give that conversation its identity in the UI: the
// label (list row, header, composer placeholder) and the pinned list
// row, so the feature is discoverable before the first save creates a
// real server row.

function savedMessagesLabel() {
  return t('chat.saved.label');
}

function isSelfConversation(peerId) {
  return Number(peerId) === currentUserId();
}

// The pinned row when the server has no self-conversation yet. Prepending
// it to the list (and to dmConvMap via loadDmConversations) keeps Saved
// messages clickable and searchable from day one; the first save replaces
// the synthetic row with a real one on the next list load.
function withSavedRow(convs) {
  const me = currentUserId();
  if (!me || !Number.isInteger(me) || me <= 0) return convs;
  if (convs.some((c) => Number(c.peer_id) === me)) return convs;
  return [
    {
      peer_id: me,
      username: savedMessagesLabel(),
      last_message: null,
      last_message_id: null,
      last_message_reply_to_id: null,
      unread_count: 0,
      last_timestamp: null,
      saved_synthetic: true,
    },
    ...convs,
  ];
}

// Message data behind a rendered row (null for rows without any, e.g.
// the "Unable to decrypt" placeholder) — what dm-layout.js needs to
// re-derive grouping for rows below a changed seam.
function dmMsgOfRow(row) {
  return row && dmEntry
    ? dmEntry.byId.get(Number(row.dataset.msgId)) || null
    : null;
}

export function getDmActivePeer() {
  return dmActivePeer;
}

// ---------- E2EE ----------

function isEncryptedDmContent(content) {
  return !!parseDmPayload(content);
}

// What the conversation list says about a row it will not open because of a
// key change. Never the row's content.

// The banner is the only place a key change can be acted on, and a key can change
// while a thread is already open, so every path a key change stops paints it.
function showKeyTrustBanner(peerId) {
  if (dmActivePeer && Number(dmActivePeer.id) === Number(peerId)) {
    renderKeyTrustBanner(peerId, dmActivePeer.username);
  }
}

// Runs one send step. A refusal over a changed key is shown as a toast by the
// composer; this also gives the user somewhere to go from there.
async function withKeyChangeBanner(peerId, step) {
  try {
    return await step();
  } catch (e) {
    if (e?.code === 'PEER_KEY_CHANGED') {
      await resolveTrust(peerId);
      showKeyTrustBanner(peerId);
    }
    throw e;
  }
}

// A placeholder that carries ONLY the row's identity and a fixed string. It must
// NEVER carry the original `content`, the reply target's content, attachment or media
// data, or an error's text. buildDmMessageEl() renders it as a plain, non-interactive
// bubble (see the undecryptable gate there).
function dmRowPlaceholder(row, content) {
  return {
    id: row.id,
    sender_id: row.sender_id,
    recipient_id: row.recipient_id,
    sender_username: row.sender_username,
    created_at: row.created_at,
    timestamp: row.timestamp,
    reply_to_id: row.reply_to_id == null ? null : Number(row.reply_to_id),
    content,
    undecryptable: true
  };
}

// `arrivedNow`: see mayShowUnencryptedRow() in dm-unencrypted.js.
async function decryptDmMessage(msg, { arrivedNow = false } = {}) {
  if (!msg) {
    throw new Error('Invalid DM message');
  }

  const currentUser = getCurrentUser();

  if (!currentUser) {
    throw new Error('Current user is unavailable');
  }

  const currentUserId = Number(currentUser.id);

  if (
    !Number.isInteger(currentUserId) ||
    currentUserId <= 0
  ) {
    throw new Error(
      `Invalid current user ID for DM ${msg.id}`
    );
  }

  const senderId = Number(msg.sender_id);
  const recipientId = Number(msg.recipient_id);

  if (
    !Number.isInteger(senderId) ||
    senderId <= 0 ||
    !Number.isInteger(recipientId) ||
    recipientId <= 0
  ) {
    throw new Error(
      `Invalid DM IDs for message ${msg.id}`
    );
  }

  if (
    senderId !== currentUserId &&
    recipientId !== currentUserId
  ) {
    throw new Error(
      `DM ${msg.id} does not belong to current user`
    );
  }

  const peerId =
    senderId === currentUserId
      ? recipientId
      : senderId;

  if (
    !Number.isInteger(peerId) ||
    peerId <= 0
  ) {
    throw new Error(
      `Invalid peer ID for DM ${msg.id}`
    );
  }

  // ----------------------------------------------------------
  // Peer key trust (Phase 2)
  // ----------------------------------------------------------
  //
  // Resolve the trust state BEFORE the row reaches the crypto layer. While the
  // peer's key is unrecognised the raw row is held, not decrypted: a substituted
  // key must not be used to decrypt anything, not even quietly.
  await resolveTrust(peerId);

  if (shouldHoldMessage(peerId)) {
    holdMessage(peerId, msg);
    showKeyTrustBanner(peerId);
    return null;
  }

  // ----------------------------------------------------------
  // A row with nothing sealed in it
  // ----------------------------------------------------------
  //
  // It opens under no key, so nothing ties it to this peer. It goes no further unless
  // it can be history from before encryption, and then it is always marked.
  const notEncrypted = isUnencryptedDmRow(msg);

  if (
    notEncrypted &&
    !(await mayShowUnencryptedRow(peerId, msg.id, { arrivedNow }))
  ) {
    throw new DmRowNotEncryptedError(msg.id);
  }

  // ----------------------------------------------------------
  // Decrypt main message content
  // ----------------------------------------------------------

  let decryptedContent = msg.content;
  let captionEnvelopeInfo = null;
  let replyCaptionEnvelopeInfo = null;

  if (msg.content) {
    const payload = parseDmPayload(msg.content);

    // No payload here: history that passed the check above.
    if (payload) {
      // A non-v3 envelope is refused inside decryptDmText before any key is
      // derived; the row keeps its place as the fixed placeholder. There is no
      // v1/v2 fallback and no downgrade notice: neither is a message this
      // client can verify, and the server refuses to store one.
      if (payload.encryption.algorithm !== 'AES-GCM') {
        throw new Error(
          `Unsupported encryption format for DM ${msg.id}`
        );
      }

      decryptedContent = await decryptDmText(
        payload,
        peerId,
        {
          replyToId: msg.reply_to_id,
          rowId: msg.id,
          // Roadmap 12.1: remember the caption's envelope identity so the
          // attachment meta can be bound to it (v3 only; see below).
          onEnvelopeInfo: (info) => { captionEnvelopeInfo = info; }
        }
      );

      if (typeof decryptedContent !== 'string') {
        throw new Error(
          `Invalid plaintext returned for DM ${msg.id}`
        );
      }

      // Defense in depth.
      if (isEncryptedDmContent(decryptedContent)) {
        throw new Error(
          `Crypto layer returned encrypted data for DM ${msg.id}`
        );
      }

      await noteOpenedDmRow(peerId, msg);
    }
  }

  // ----------------------------------------------------------
  // Decrypt reply_to.content
  // ----------------------------------------------------------

  let decryptedReplyTo = msg.reply_to;

  if (
    msg.reply_to &&
    typeof msg.reply_to === 'object'
  ) {
    decryptedReplyTo = {
      ...(await judgeQuotedRow(peerId, msg)),
    };

    const replyContent = decryptedReplyTo.content;

    if (typeof replyContent === 'string' && replyContent.length > 0) {
      const replyPayload = parseDmPayload(replyContent);

      // Only decrypt content that is actually an encrypted
      // DM payload. A quote with nothing sealed was settled above.
      if (replyPayload) {
        if (replyPayload.encryption.algorithm !== 'AES-GCM') {
          throw new Error(
            `Unsupported encryption format for reply target of DM ${msg.id}`
          );
        }

        const replyPlaintext = await decryptDmText(
          replyPayload,
          peerId,
          {
            replyToId: msg.reply_to ? (msg.reply_to.reply_to_id == null ? 0 : Number(msg.reply_to.reply_to_id)) : 0,
            rowId: msg.reply_to ? msg.reply_to.id : null,
            onEnvelopeInfo: (info) => { replyCaptionEnvelopeInfo = info; }
          }
        );

        if (typeof replyPlaintext !== 'string') {
          throw new Error(
            `Invalid plaintext returned for reply target of DM ${msg.id}`
          );
        }

        // Defense in depth.
        if (isEncryptedDmContent(replyPlaintext)) {
          throw new Error(
            `Crypto layer returned encrypted reply data for DM ${msg.id}`
          );
        }

        decryptedReplyTo.content = replyPlaintext;
      }
    }
  }

  // E2EE attachment: decrypt the opaque envelope into the real
  // name/mime/size/dimensions/voice flag and register the per-file key
  // in memory. Never throws: an unreadable envelope becomes a safe
  // placeholder attachment instead of failing the whole message.
  if (decryptedReplyTo && decryptedReplyTo.attachment_meta) {
    decryptedReplyTo = await applyReplyAttachmentMeta(
      decryptedReplyTo,
      peerId,
      {
        captionVersion: replyCaptionEnvelopeInfo ? replyCaptionEnvelopeInfo.version : null,
        expectedMsgIdHex: replyCaptionEnvelopeInfo ? replyCaptionEnvelopeInfo.msgIdHex : null,
      }
    );
  }

  const decrypted = await applyAttachmentMeta(
    {
      ...msg,
      content: decryptedContent,
      reply_to: decryptedReplyTo,
      // Set here, whatever the row says: only this client decides these two.
      // applyAttachmentMeta() turns attachment_e2ee on when the metadata opens.
      not_encrypted: notEncrypted,
      attachment_e2ee: false,
      // Roadmap 12.2: authenticated envelope identity captured from the
      // content envelope this client just opened (v3 has revision; v2 does
      // not). Never trust a server-supplied dm_envelope.
      dm_envelope: captionEnvelopeInfo
        ? {
            version: captionEnvelopeInfo.version,
            msgIdHex: captionEnvelopeInfo.msgIdHex,
            revision: captionEnvelopeInfo.revision,
          }
        : null,
    },
    peerId,
    'dm',
    {
      captionVersion: captionEnvelopeInfo ? captionEnvelopeInfo.version : null,
      expectedMsgIdHex: captionEnvelopeInfo ? captionEnvelopeInfo.msgIdHex : null,
    }
  );

  if (decrypted.attachment_e2ee) {
    await noteOpenedDmRow(peerId, msg);
  }

  return decrypted;
}

// A row delivered live that is hidden for having nothing sealed keeps its place in the
// thread, the same as one in a loaded page. It is not a failure to report.
async function decryptLiveDmMessage(msg) {
  try {
    return await decryptDmMessage(msg, { arrivedNow: true });
  } catch (e) {
    if (e?.code !== 'DM_ROW_NOT_ENCRYPTED') {
      throw e;
    }
    console.warn(e.message);
    return dmRowPlaceholder(msg, hiddenUnencryptedText());
  }
}

async function decryptDmMessages(messages, { arrivedNow = false } = {}) {
  // Decrypt every row INDEPENDENTLY. Previously this was
  // Promise.all(messages.map(decryptDmMessage)): a single rejected row
  // rejected the whole batch, and the caller's single try/catch replaced the
  // entire thread with emptyState('Failed to load', e.message). One corrupt
  // row therefore blanked the good rows, the legacy rows and the reply
  // quotes, and the user was told nothing about which row was wrong.
  //
  // Per-row outcome (STEP 1J Part B):
  //   - resolved object  -> as before
  //   - resolved null    -> held (Phase 2): left out of the result
  //   - rejected         -> a placeholder message object, so the row keeps
  //                        its place and the good rows around it still render
  //
  // Rows with nothing sealed in them go second, because the rows that open are what
  // says whether these can be old history. Their place in the page counts as well as
  // their id: the server picks both, and history cannot come after a sealed row.
  const unsealed = messages.map((message) => isUnencryptedDmRow(message));
  const results = await Promise.allSettled(
    messages.map((message, i) => (unsealed[i] ? null : decryptDmMessage(message)))
  );

  const firstSealed = firstSealedRowIndex(messages);
  const unsealedResults = await Promise.allSettled(
    messages.map((message, i) =>
      unsealed[i]
        ? decryptDmMessage(message, {
            arrivedNow: arrivedNow || (firstSealed !== -1 && i > firstSealed)
          })
        : null
    )
  );

  for (let i = 0; i < messages.length; i++) {
    if (unsealed[i]) results[i] = unsealedResults[i];
  }

  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const row = messages[i];
    const res = results[i];

    if (res.status === 'fulfilled') {
      // Held (Phase 2): the raw row is kept in dm-key-trust.js and released
      // on accept. It must not be rendered here, and it must not be counted
      // as a rendered message.
      if (res.value === null) continue;
      out.push(res.value);
    } else {
      console.error(`Failed to process DM ${row.id}:`, res.reason);

      out.push(
        dmRowPlaceholder(
          row,
          res.reason?.code === 'DM_ROW_NOT_ENCRYPTED'
            ? hiddenUnencryptedText()
            : t('chat.dm.unable_to_decrypt')
        )
      );
    }
  }

  return out;
}

/**
 * Roadmap 12.2 edit state rule:
 *  - a row opened as v3 keeps the SAME msgId and uses revision+1;
 *  - a v2 row (or any row whose last-opened envelope state is unknown) starts
 *    a NEW v3 msgId at revision 0. Never reuse an unknown chain's msgId with a
 *    guessed revision: that could be stale on another device and get the edit
 *    rejected.
 * Returns the encryptDmText options for the edit.
 */
function dmEditSendOptions(editState) {
  if (
    editState &&
    editState.version === 3 &&
    typeof editState.msgIdHex === 'string' &&
    /^[0-9a-f]{32}$/.test(editState.msgIdHex) &&
    Number.isInteger(editState.revision) &&
    editState.revision >= 0 &&
    editState.revision < 0xffffffff
  ) {
    return {
      msgIdHex: editState.msgIdHex,
      revision: editState.revision + 1,
    };
  }
  return {};
}

// Shared by the composer's buildTextBody (new message) and
// buildEditBody (in-place edit) — both need the exact same
// current-user/active-peer validation and produce the exact same
// encrypted-payload shape for the `content` field, so there's one
// encryption path for outgoing DM text instead of two.
async function encryptForActivePeer(content, replyToId = 0, editState = null) {
  // Peer key trust (Phase 2): refuse to encrypt to a peer whose key this device
  // does not recognise. Throws PeerKeyChangedError; nothing leaves the browser.
  await assertCanSendTo(dmActivePeer.id);

  const currentUser = getCurrentUser();
  if (
    !currentUser ||
    !Number.isInteger(Number(currentUser.id)) ||
    Number(currentUser.id) <= 0
  ) {
    throw new Error('Current user is not available');
  }
  if (
    !dmActivePeer ||
    !Number.isInteger(Number(dmActivePeer.id)) ||
    Number(dmActivePeer.id) <= 0
  ) {
    throw new Error('Invalid DM recipient');
  }

  const senderId = Number(currentUser.id);
  const recipientId = Number(dmActivePeer.id);

  // v3 is the only envelope this client can produce (roadmap 12.2).
  const result = await encryptDmText(
    content,
    senderId,
    recipientId,
    replyToId,
    dmEditSendOptions(editState)
  );
  return result.content;
}

async function decryptConversationPreview(
  lastMessage,
  peerUserId,
  replyToId = 0,
  rowId = null
) {
  if (!lastMessage) {
    return '';
  }

  // The same rule as the thread: while this peer's key is unrecognised, no row is
  // opened for display. What this knows comes from the last time the trust state
  // was resolved. A row sealed to a key the pin does not hold fails below whatever
  // that state says, so the list cannot show what the thread would hold.
  if (shouldHoldMessage(peerUserId)) {
    return t('chat.dm.held_preview');
  }

  const payload = parseDmPayload(lastMessage);

  if (!payload) {
    return unencryptedPreview(peerUserId, lastMessage);
  }

  // Encrypted data must never fall through to the UI.
  if (payload.encryption.algorithm !== 'AES-GCM') {
    console.error(
      'Unsupported encryption format in conversation preview'
    );

    return t('chat.dm.unable_to_decrypt');
  }

  const peerId = Number(peerUserId);

  if (
    !Number.isInteger(peerId) ||
    peerId <= 0
  ) {
    console.error(
      'Invalid peer ID for conversation preview:',
      peerUserId
    );

    return t('chat.dm.unable_to_decrypt');
  }

  try {
    const plaintext = await decryptDmText(
      payload,
      peerId,
      {
        replyToId: replyToId == null ? 0 : Number(replyToId),
        rowId: rowId == null ? null : Number(rowId)
      }
    );

    if (typeof plaintext !== 'string') {
      throw new Error(
        'Invalid plaintext returned for conversation preview'
      );
    }

    if (isEncryptedDmContent(plaintext)) {
      throw new Error(
        'Encrypted data returned instead of plaintext preview'
      );
    }

    await noteOpenedDmRow(peerId, { id: rowId });

    // Polls preview as "📊 Poll: <question>"; votes never preview.
    const pollPreview = pollPreviewText(plaintext);
    if (pollPreview !== plaintext) return pollPreview;

    // An empty caption is the only way a message decrypts to '' —
    // attachment/voice sends always carry a (possibly empty) caption
    // envelope, and text sends require non-empty text. Show a generic
    // attachment label instead of "No messages yet" for those rows.
    if (!plaintext) return t('chat.messages.kind_attachment');

    return plaintext;
  } catch (error) {
    console.error(
      `Failed to decrypt conversation preview for ${peerId}:`,
      error
    );

    return error?.code === 'DM_V2_NO_SENDER_KEY'
      ? t('chat.dm.held_preview')
      : t('chat.dm.unable_to_decrypt');
  }
}

// ---------- Presence ----------
onPresenceChange((changedUserId) => {
  if (!dmActivePeer) return;
  if (changedUserId !== null && changedUserId !== dmActivePeer.id) return;

  const statusEl = document.getElementById('dm-thread-status');
  if (!statusEl) return;
  statusEl.textContent = getPresenceStatusText(dmActivePeer.id);
  statusEl.classList.toggle('online', isUserOnline(dmActivePeer.id));
});

// Same live-sync approach for the "New message" picker's status lines
// (this just keeps the "Online"/"Last seen…" text next to each row's
// avatar in sync too, without re-rendering the whole list).
onPresenceChange((changedUserId) => {
  const selector =
    changedUserId === null
      ? '.dm-picker-status[data-user-id]'
      : `.dm-picker-status[data-user-id="${changedUserId}"]`;

  document.querySelectorAll(selector).forEach((el) => {
    el.textContent = getPresenceStatusText(el.dataset.userId);
    el.classList.toggle('online', isUserOnline(el.dataset.userId));
  });
});

// Background fetch of a peer's presence for whichever surface (DM
// thread header, profile card) just rendered from local state alone.
// Local state (the presence.js Set/Map) only knows what live socket
// events have said since this session started, so a peer who was
// already offline before we connected has no last-seen time yet
// without this — see /api/me/:userId in me.controller.js, the same
// endpoint the profile card already uses.
async function refreshPeerPresence(peerId) {
  try {
    const profile = await api(`/api/me/${peerId}`);
    if (profile.online) {
      setUserOnline(peerId);
    } else {
      setLastSeenAt(peerId, profile.last_seen_at || null);
    }
    refreshPresenceDisplay(peerId);
  } catch (e) {
    // Best-effort only — the header/card already shows whatever local
    // state had, so a failed refresh just means it stays as-is.
  }
}

// ---------- Typing indicator ----------
function renderDmTyping(usernames) {
  const el = document.getElementById('dm-typing-indicator');
  if (!el) return;
  if (usernames.length === 0) {
    el.textContent = '';
    el.classList.remove('active');
    return;
  }
  el.textContent = t('chat.typing_one', { name: usernames[0] });
  el.classList.add('active');
}

const dmTypingIndicator = createTypingIndicator(renderDmTyping);
const dmTypingEmitter = createTypingEmitter(
  getSocket,
  'dm:typing',
  'dm:stop-typing',
  () => (dmActivePeer ? { recipient_id: dmActivePeer.id } : null)
);

export function showDmTyping(senderId, username) {
  if (!dmActivePeer || senderId !== dmActivePeer.id) return;
  dmTypingIndicator.set(senderId, username);
}

export function hideDmTyping(senderId) {
  dmTypingIndicator.clear(senderId);
}

export function clearAllDmTyping() {
  dmTypingIndicator.clearAll();
}

export function destroyDmComposer() {
  if (dmComposer) {
    dmComposer.destroy();
    dmComposer = null;
  }

  // Pending "sending…" rows belong to the conversation being torn
  // down: drop them from the map (a retry click can no longer resolve
  // against a destroyed composer) and from the DOM. Sends still in
  // flight complete on their own and land in the cache — the next
  // visit to this conversation shows the real messages.
  dmPendingSends.clear();
  document
    .querySelectorAll('#dm-messages .chat-msg[data-pending-key]')
    .forEach((el) => el.remove());

  // Navigating away: audio/video/voice players own decrypted blob URLs.
  revokeMediaPlayerBlobUrls(document.getElementById('dm-messages'));
}

// ---------- Render ----------
// Tab-switch entry point. With no target conversation and a list we
// already have, paint it locally and refresh in the background; anything
// else (first visit, "message this person" with a target) is a normal render.
export async function showDm(params) {
  const hasTarget = params !== undefined && params !== null;
  return renderDm(params, { fromCache: dmConvsLoaded && !hasTarget });
}

export async function renderDm(openPeerId, opts) {
  const fromCache = !!(opts && opts.fromCache);
  const isCurrent = claimRender('messages');
  const main = document.getElementById('content-area');

  bindDmMobileSwipeBack(main);

  saveDmScrollState();
  // R3.1: a tab switch away from an open thread parks its unsent text
  // before this render nulls the active peer and rebuilds the view.
  flushDmDraft();
  dmActivePeer = null;
  dmEntry = null;
  unregisterThreadSearch();
  dmTopObserver?.disconnect();
  dmTopObserver = null;

  cleanupImageUrls(document.getElementById('dm-messages'), 'dm');
  revokeMediaPlayerBlobUrls(document.getElementById('dm-messages'));

  main.innerHTML = `
    <div class="dm-layout">
      <div class="dm-sidebar">
        <div class="conv-header">
          <div class="conv-header-row">
            <span class="conv-header-label">${t('chat.dm.conversations')}</span>
          </div>
          <div class="conv-search-wrap">
            <span class="conv-search-icon">${ICONS.search}</span>
            <input type="text" class="conv-search-input" id="dm-conv-search" placeholder="${t('chat.dm.search_conversations')}" autocomplete="off">
          </div>
        </div>
        <div id="dm-conv-list" class="dm-conv-list">${fromCache ? '' : loadingState()}</div>
        ${newChatFabHtml()}
      </div>
      <div class="dm-thread" id="dm-thread">
        ${emptyState(ICONS.mail, t('chat.dm.empty_title'), t('chat.dm.empty_sub'))}
      </div>
    </div>
  `;

  bindDmThreadBackground();

  bindNewChatFab(main, {
    onMessage: () => window.openNewDmPicker(),
    onGroup: async () => {
      const { navigate } = await import('../core/router.js');
      await navigate('groups');
      window.openCreateGroupDialog?.();
    },
  });

  const list = document.getElementById('dm-conv-list');
  list.addEventListener('click', (e) => {
    const item = e.target.closest('.dm-conv');
    if (!item) return;
    const peerId = Number(item.dataset.peer);
    const conv = dmConvMap.get(peerId);
    openDmConversation(peerId, conv?.username || t('chat.dm.user_fallback', { id: peerId }));
  });

  // Keyboard equivalent of the click handler above: rows are focusable
  // (tabindex="0", role="option" from paintConvRows) and open on Enter or
  // Space, matching the group list (chat/group.js).
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const item = e.target.closest('.dm-conv');
    if (!item) return;
    e.preventDefault();
    const peerId = Number(item.dataset.peer);
    const conv = dmConvMap.get(peerId);
    openDmConversation(peerId, conv?.username || t('chat.dm.user_fallback', { id: peerId }));
  });

  const searchInput = document.getElementById('dm-conv-search');
  searchInput.addEventListener('input', () => {
    void renderConvListRows(Array.from(dmConvMap.values()), searchInput.value);
  });

  if (fromCache) {
    paintConvRows(dmPreparedConvs, '');
    void loadDmConversations();
    void refreshUnreadBadge();
    return;
  }

  const convs = await loadDmConversations();

  // The user may have left Messages while the list was loading; opening a
  // conversation now would target a thread pane that no longer exists.
  if (!isCurrent()) return;

  if (openPeerId !== undefined && openPeerId !== null) {
    const isObjectParam = typeof openPeerId === 'object';
    const peerId = Number(isObjectParam ? openPeerId.id : openPeerId);
    const knownUsername = isObjectParam ? openPeerId.username : null;
    const conv = convs.find((c) => c.peer_id == peerId);
    const username = conv ? conv.username : knownUsername || t('chat.dm.user_fallback', { id: peerId });
    openDmConversation(peerId, username);
  }
}

// ---------- Conversation list ----------
async function renderConvListRows(convs, filter = '') {
  const list = document.getElementById('dm-conv-list');
  if (!list) return;

  const preparedConvs = await Promise.all(
    convs.map(async (c) => ({
      ...c,
      decrypted_last_message: await decryptConversationPreview(
        c.last_message,
        c.peer_id,
        c.last_message_reply_to_id,
        c.last_message_id
      ),
    }))
  );

  dmPreparedConvs = preparedConvs;
  dmConvsLoaded = true;

  paintConvRows(preparedConvs, filter);
}

// Synchronous: turns already-prepared conversations into rows.
function paintConvRows(preparedConvs, filter = '') {
  const list = document.getElementById('dm-conv-list');
  if (!list) return;

  const q = filter.trim().toLowerCase();
  const filtered = q
    ? preparedConvs.filter(
        (c) =>
          String(c.username || '').toLowerCase().includes(q) ||
          String(c.decrypted_last_message || '').toLowerCase().includes(q)
      )
    : preparedConvs;

  // role="listbox" + aria-label are only valid while option rows are
  // rendered; the empty / no-match states hold text, not options. Same
  // pattern as paintGroupList() in chat/group.js.
  if (filtered.length === 0) {
    list.removeAttribute('role');
    list.removeAttribute('aria-label');
  } else {
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', t('chat.dm.conversations'));
  }

  let html;

  if (filtered.length === 0) {
    html = q
      ? `<div class="text-muted u-dm-empty-pad">${t('chat.dm.no_conversations_found')}</div>`
      : `<div class="text-muted u-dm-status-pad">${t('chat.dm.no_conversations_yet')}</div>`;
  } else {
    html = filtered
      .map((c) => {
        const isActive = !!(
          dmActivePeer && dmActivePeer.id == c.peer_id
        );
        // R6.7: the self-conversation is Saved messages — bookmark
        // glyph instead of an avatar, fixed label instead of a peer
        // name, and no mute/timer markers (both are meaningless on a
        // conversation with yourself).
        const isSelf = isSelfConversation(c.peer_id);
        return `
        <div class="dm-conv ${isActive ? 'active' : ''}${isSelf ? '' : rowMutedClass('dm', c.peer_id)}" data-peer="${c.peer_id}" role="option" tabindex="0" aria-selected="${isActive}"${isSelf ? ' data-saved="1"' : ''}>
          ${isSelf
            ? `<div class="conv-avatar conv-avatar--saved" aria-hidden="true">${ICONS.bookmark}</div>`
            : avatarHtml(c.peer_id, c.username, 'conv-avatar', true, true)}
          <div class="conv-info">
            <div class="dm-conv-name">${isSelf ? escapeHtml(savedMessagesLabel()) : escapeHtml(c.username)}</div>
            <div class="dm-conv-preview" dir="auto">${escapeHtml(
              c.decrypted_last_message || t('chat.messages.no_messages')
            )}</div>
          </div>
          <div class="conv-meta">
            ${isSelf ? '' : muteRowIconHtml('dm', c.peer_id)}
            ${isSelf ? '' : timerRowIconHtml('dm', c.peer_id, c.last_message_expires_at)}
            ${
              c.last_timestamp
                ? `<span class="conv-time">${formatDate(c.last_timestamp)}</span>`
                : ''
            }
            ${
              // R6.7: Saved messages are your own messages — an unread
              // count on them is meaningless (you are the sender).
              !isSelf && c.unread_count > 0
                ? `<span class="dm-unread-badge">${
                    c.unread_count > 99 ? '99+' : c.unread_count
                  }</span>`
                : ''
            }
          </div>
        </div>
      `;
      })
      .join('');
  }

  // A background refresh that produced identical rows must not touch the
  // DOM (no flicker, no lost hover/scroll state).
  if (list._wireHtml === html) return;
  list._wireHtml = html;
  list.innerHTML = html;
}

export async function loadDmConversations() {
  const list = document.getElementById('dm-conv-list');
  try {
    // R6.7: the pinned "Saved messages" row is part of every list load —
    // synthetic until the first save creates a real self-conversation.
    const convs = withSavedRow(await api('/api/dm/conversations'));

    dmConvMap.clear();
    for (const c of convs) {
      dmConvMap.set(c.peer_id, c);
    }

    const searchInput = document.getElementById('dm-conv-search');
    await renderConvListRows(convs, searchInput ? searchInput.value : '');

    return convs;
  } catch (e) {
    if (list && !dmConvsLoaded) {
      list._wireHtml = null;
      // The error state holds text, not options: drop the listbox
      // semantics (same pattern as paintConvRows' empty states).
      list.removeAttribute('role');
      list.removeAttribute('aria-label');
      list.innerHTML = emptyState(ICONS.empty, t('chat.messages.failed_to_load'), escapeHtml(e.message));
    }
    return [];
  }
}

// ---------- Unread badge ----------
export async function refreshUnreadBadge() {
  try {
    const { count } = await api('/api/dm/unread-count');
    // Sidebar + phone bottom bar each render a badge (see navBadgeHtml
    // in ui/mobile-shell.js) — update every one of them.
    document.querySelectorAll('[data-badge="dm"]').forEach((badge) => {
      if (count > 0) {
        badge.textContent = count > 99 ? '99+' : count;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    });
  } catch {
    /* ignore */
  }
}

// ---------- New DM picker ----------
// Full, unfiltered set of selectable people for the picker session
// currently on screen — fetched once per open, then filtered
// client-side as the user types (the app already has this whole list
// in hand via /api/share/users, so there's no need for a server-side
// search round-trip for what is, in practice, a short contact list).
let dmPickerUsers = null;

window.openNewDmPicker = async function () {
  pushOverlay('dm-new-picker', window.closeNewDmPicker);

  document.querySelector('.dm-layout')?.classList.add('showing-thread');
  playDmThreadEnter();
  document.querySelectorAll('.dm-conv').forEach((el) => el.classList.remove('active'));

  const thread = document.getElementById('dm-thread');
  thread.innerHTML = `
    <div class="dm-thread-header">
      <button class="icon-btn dm-back-btn" title="${t('chat.dm.back')}" data-action="dm-close-new-picker">${ICONS.arrowLeft}</button>
      <div class="card-title u-m0">${ICONS.plus} ${t('ui.fab.new_message')}</div>
      <button class="icon-btn dm-picker-close" title="${t('files.close')}" data-action="dm-close-new-picker">${ICONS.close}</button>
    </div>
    <div class="dm-picker-body">
      <div class="conv-search-wrap dm-picker-search-wrap">
        <span class="conv-search-icon">${ICONS.search}</span>
        <input
          type="text"
          class="conv-search-input dm-picker-search-input"
          id="dm-picker-search"
          placeholder="${t('chat.list.search_people')}"
          autocomplete="off"
          aria-label="${t('chat.list.search_people_aria')}">
        <button type="button" class="icon-btn dm-picker-clear hidden" id="dm-picker-clear" title="${t('chat.list.clear_search')}">${ICONS.close}</button>
      </div>
      <div class="dm-picker-list" id="dm-picker-list" role="listbox" aria-label="${t('chat.list.people_aria')}"></div>
    </div>
  `;

  const list = document.getElementById('dm-picker-list');
  list.innerHTML = loadingState();

  const searchInput = document.getElementById('dm-picker-search');
  const clearBtn = document.getElementById('dm-picker-clear');

  searchInput.addEventListener('input', () => {
    clearBtn.classList.toggle('hidden', searchInput.value.length === 0);
    renderDmPickerRows(searchInput.value);
  });
  searchInput.addEventListener('keydown', handleDmPickerSearchKeydown);

  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearBtn.classList.add('hidden');
    renderDmPickerRows('');
    searchInput.focus();
  });

  list.addEventListener('click', (e) => {
    const row = e.target.closest('.dm-picker-row');
    if (row) startDmFromPickerRow(row);
  });
  list.addEventListener('keydown', handleDmPickerListKeydown);

  // Focusing immediately lets typing start the search with no extra
  // click, same as the conversation search box above it.
  requestAnimationFrame(() => searchInput.focus());

  try {
    // R4.1: the server already excludes both directions of a block
    // (services/user.service.js's listUsersExcept backs this
    // endpoint); this filter is defence in depth, so a stale
    // client-side block list can never make a blocked person
    // selectable.
    dmPickerUsers = (await api('/api/share/users')).filter(
      (u) => !isBlocked(u.id)
    );
  } catch (e) {
    dmPickerUsers = null;
    list.innerHTML = emptyState(ICONS.empty, t('chat.dm.peers_failed'), e.message);
    return;
  }

  if (dmPickerUsers.length === 0) {
    list.innerHTML = emptyState(
      ICONS.users,
      t('chat.dm.nobody_yet'),
      t('chat.dm.nobody_hint')
    );
    return;
  }

  renderDmPickerRows('');
};

function renderDmPickerRows(filter = '') {
  const list = document.getElementById('dm-picker-list');
  if (!list || !dmPickerUsers) return;

  const q = filter.trim().toLowerCase();
  const filtered = q
    ? dmPickerUsers.filter((u) => String(u.username || '').toLowerCase().includes(q))
    : dmPickerUsers;

  if (filtered.length === 0) {
    list.innerHTML = q
      ? emptyState(ICONS.search, t('chat.dm.no_matches'), t('chat.dm.no_one_found', { query: filter.trim() }))
      : emptyState(
          ICONS.users,
          t('chat.dm.nobody_yet'),
          t('chat.dm.nobody_hint')
        );
    return;
  }

  list.innerHTML = filtered
    .map((u) => {
      const online = isUserOnline(u.id);
      return `
        <div
          class="dm-picker-row"
          role="option"
          tabindex="0"
          data-user-id="${u.id}"
          data-username="${escapeHtml(u.username)}"
          aria-selected="false">
          ${avatarHtml(u.id, u.username, 'conv-avatar dm-picker-avatar', false, true)}
          <div class="dm-picker-info">
            <div class="dm-picker-name">${escapeHtml(u.username)}</div>
            <div class="dm-picker-status${online ? ' online' : ''}" data-user-id="${u.id}">${
              getPresenceStatusText(u.id)
            }</div>
          </div>
        </div>
      `;
    })
    .join('');
}

function startDmFromPickerRow(row) {
  const id = Number(row.dataset.userId);
  const username = row.dataset.username;
  if (!Number.isInteger(id) || id <= 0) return;

  // Selecting a person closes the picker (it's about to be replaced
  // by the conversation thread) — remove its overlay entry directly
  // rather than via window.closeNewDmPicker(), which would instead
  // reopen whatever conversation was active before the picker opened.
  closeOverlay('dm-new-picker');

  openDmConversation(id, username);
}

function handleDmPickerSearchKeydown(e) {
  const list = document.getElementById('dm-picker-list');
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    list?.querySelector('.dm-picker-row')?.focus();
  } else if (e.key === 'Enter') {
    const rows = list ? list.querySelectorAll('.dm-picker-row') : [];
    if (rows.length === 1) {
      e.preventDefault();
      startDmFromPickerRow(rows[0]);
    }
  } else if (e.key === 'Escape') {
    window.closeNewDmPicker();
  }
}

function handleDmPickerListKeydown(e) {
  const row = e.target.closest('.dm-picker-row');
  if (!row) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    (row.nextElementSibling || row).focus();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (row.previousElementSibling) row.previousElementSibling.focus();
    else document.getElementById('dm-picker-search')?.focus();
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    startDmFromPickerRow(row);
  } else if (e.key === 'Escape') {
    window.closeNewDmPicker();
  }
}

// ---------- Close new-message picker ----------
// Returns to whichever conversation was open before "New message" was
// clicked, or to the empty placeholder if none was.
window.closeNewDmPicker = function () {
  closeOverlay('dm-new-picker');

  document.querySelector('.dm-layout')?.classList.remove('showing-thread');
  dmPickerUsers = null;

  if (dmActivePeer) {
    // Re-showing the conversation the picker was opened from, not a
    // new navigation state — it's already represented in history.
    openDmConversation(dmActivePeer.id, dmActivePeer.username, {
      fromNav: true,
    });
    return;
  }

  const thread = document.getElementById('dm-thread');
  if (thread) {
    thread.innerHTML = emptyState(
      ICONS.mail,
      t('chat.dm.select_conversation'),
      t('chat.dm.select_hint')
    );
  }
};

// ---------- Mobile DM thread background ----------
// On phones .dm-thread is an opaque layer that paints its own copy of
// the site background (responsive.css: .dm-thread::before, fed by the
// --ambient-bg variable theme.js publishes). To look exactly like the
// real background, that copy must be the same size as the fixed
// #ambient-underlay and sit at the same screen position — otherwise its
// gradients would be laid out against the thread's own smaller box and
// visibly break against the topbar/bottom bar. So: measure where the
// (never transformed) .dm-layout sits relative to the underlay and
// expose that as CSS variables. Layout only; nothing here touches
// messages.
let dmBgObserver = null;
let dmBgWindowBound = false;

function syncDmThreadBackground() {
  const layout = document.querySelector('.dm-layout');
  const underlay = document.getElementById('ambient-underlay');
  if (!layout || !underlay) return;

  const l = layout.getBoundingClientRect();
  const u = underlay.getBoundingClientRect();

  layout.style.setProperty('--dm-bg-x', `${l.left - u.left}px`);
  layout.style.setProperty('--dm-bg-y', `${l.top - u.top}px`);
  layout.style.setProperty('--dm-bg-w', `${u.width}px`);
  layout.style.setProperty('--dm-bg-h', `${u.height}px`);
}

function bindDmThreadBackground() {
  const layout = document.querySelector('.dm-layout');
  if (!layout) return;

  syncDmThreadBackground();
  window.dispatchEvent(new Event('wire:dm-layout'));

  // Keyboard open/close (bottom bar hides), rotation, safe-area changes…
  // all resize the layout box.
  if (dmBgObserver) dmBgObserver.disconnect();
  if (typeof ResizeObserver === 'function') {
    dmBgObserver = new ResizeObserver(syncDmThreadBackground);
    dmBgObserver.observe(layout);
  }

  if (!dmBgWindowBound) {
    dmBgWindowBound = true;
    window.addEventListener('resize', syncDmThreadBackground);
    window.visualViewport?.addEventListener('resize', syncDmThreadBackground);
  }
}

// ---------- Floating header stack: message-list clearance ----------
// The liquid-glass header floats over the top of the thread so the message
// list can scroll underneath it. The key-change banner and the Verify panel
// belong to that header, so they live in the same floating stack
// (.dm-thread-top) and are laid out BELOW the participant info - before, they
// sat in the list's flow at the very top of the thread, underneath the header,
// and the participant's avatar/name covered them.
//
// The list needs a top clearance equal to wherever that stack ends. A constant
// cannot know it (a banner wraps, the panel opens, density and font size
// scale), so the stack's real bottom edge is measured and handed to CSS as
// --dm-top-clearance (CSSOM custom property: CSP-safe). Without
// ResizeObserver the CSS fallback is the header-only clearance used before.
let dmTopObserver = null;

function bindDmTopClearance(thread) {
  dmTopObserver?.disconnect();
  dmTopObserver = null;

  const top = thread?.querySelector('.dm-thread-top');
  if (!top || typeof ResizeObserver !== 'function') return;

  const apply = () => {
    if (!top.isConnected) return;
    const list = document.getElementById('dm-messages');
    // The stack's padding-bottom is the gap kept below it, so its offset box
    // ends exactly where the list's content may start.
    const clearance = top.offsetTop + top.offsetHeight;
    const pinned = list
      ? (dmEntry ? dmEntry.atBottom : isNearBottom(list))
      : false;
    thread.style.setProperty('--dm-top-clearance', `${clearance}px`);
    // A taller stack must not push the latest message out of view.
    if (list && pinned) list.scrollTop = list.scrollHeight;
  };

  dmTopObserver = new ResizeObserver(apply);
  dmTopObserver.observe(top);
  apply();
}

// ---------- Mobile header overflow ----------
// On the mobile breakpoint (<=760px, the DM single-pane breakpoint in
// responsive.css) the header's action controls move into a hamburger
// menu so the identity row keeps the full width. The nodes themselves
// are relocated (not cloned), so every existing listener — the
// delegated data-action handlers, the Verify button's own listener,
// and the mute/timer controls' lazily-built sub-menus — keeps
// working untouched. Desktop restores the original order.
let dmHeaderOverflowCleanup = null;

function setupDmHeaderOverflow(topBar) {
  dmHeaderOverflowCleanup?.();
  dmHeaderOverflowCleanup = null;
  if (!topBar) return;

  const button = topBar.querySelector('.dm-header-overflow-btn');
  const menu = topBar.querySelector('.dm-header-menu');
  if (!button || !menu) return;

  const mq = window.matchMedia('(max-width: 760px)');
  // Menu order: Verify first, then the rest. Desktop restores each
  // node to its recorded original spot, so this only affects the menu.
  const actions = [
    topBar.querySelector('#dm-key-verify-open'),
    topBar.querySelector('#dm-search-open'),
    topBar.querySelector('#dm-block-btn'),
    topBar.querySelector('#dm-report-btn'),
    topBar.querySelector('.mute-control-wrap'),
    topBar.querySelector('.timer-control-wrap'),
  ].filter(Boolean);
  // Record each node's original spot so desktop restores it exactly.
  const originals = actions.map((el) => ({
    el,
    parent: el.parentElement,
    next: el.nextSibling,
  }));

  const close = () => {
    menu.classList.remove('open');
    button.setAttribute('aria-expanded', 'false');
  };
  const sync = () => {
    if (mq.matches) {
      actions.forEach((el) => menu.appendChild(el));
    } else {
      close();
      originals.forEach(({ el, parent, next }) => {
        if (el.parentElement !== parent) parent.insertBefore(el, next);
      });
    }
  };
  const onToggle = () => {
    if (!mq.matches) return;
    const opening = !menu.classList.contains('open');
    menu.classList.toggle('open', opening);
    button.setAttribute('aria-expanded', String(opening));
  };
  // Close when an action is picked. Mute/timer open their own
  // sub-menus (anchored to the button), so a click on the control
  // itself must not close the parent menu — a selection inside
  // their sub-menu does.
  const onMenuClick = (e) => {
    if (e.target.closest('.mute-control, .timer-control')) return;
    if (e.target.closest('.mute-menu-item, .timer-menu-item')) {
      setTimeout(close, 0);
      return;
    }
    close();
  };
  const onOutside = (e) => {
    if (menu.contains(e.target) || button.contains(e.target)) return;
    close();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };

  button.addEventListener('click', onToggle);
  menu.addEventListener('click', onMenuClick);
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  mq.addEventListener?.('change', sync);
  sync();

  dmHeaderOverflowCleanup = () => {
    button.removeEventListener('click', onToggle);
    menu.removeEventListener('click', onMenuClick);
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    mq.removeEventListener?.('change', sync);
    close();
    originals.forEach(({ el, parent, next }) => {
      if (el.parentElement !== parent) parent.insertBefore(el, next);
    });
  };
}

// ---------- DM open / back-button motion ----------
// The conversation layer (never the messages) gets its own short sideways
// entrance — see motion-thread-in in core/motion.css; deliberately not the
// tab transition — through .dm-layout--opening. Only animation, no permanent
// transform. Plays nothing when the global Animations setting is off (and
// is 0ms under reduced motion).
let dmEnterTimer = 0;

function playDmThreadEnter() {
  if (!document.documentElement.hasAttribute('data-animations')) return;

  const layout = document.querySelector('.dm-layout');
  if (!layout) return;

  clearTimeout(dmEnterTimer);
  layout.classList.remove('dm-layout--opening');
  void layout.offsetWidth; // restart the animation on 2nd+ opens
  layout.classList.add('dm-layout--opening');

  // Not left on: otherwise a later display:none -> flex of the thread
  // (phone) would replay it without the list being held hidden.
  dmEnterTimer = setTimeout(() => {
    layout.classList.remove('dm-layout--opening');
  }, 400);
}

function motionMs(name) {
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(name);
  const ms = Number.parseFloat(raw);
  return Number.isFinite(ms) ? ms : 0;
}

// Back button on the phone: slide the thread away exactly like a committed
// swipe-back (inline transform over the untouched list underneath), then run
// the unchanged closeDmThreadMobile(). With animations off, or reduced
// motion, it is just closeDmThreadMobile() immediately.
window.backFromDmThread = function () {
  const thread = document.getElementById('dm-thread');
  const ms = motionMs('--motion-base');

  if (!thread || !ms || thread.dataset.dmClosing === '1') {
    window.closeDmThreadMobile();
    return;
  }

  thread.dataset.dmClosing = '1';
  thread.style.transition = `transform ${ms}ms var(--motion-ease)`;
  thread.style.transform = 'translate3d(100%, 0, 0)';

  window.setTimeout(() => {
    delete thread.dataset.dmClosing;
    window.closeDmThreadMobile();
  }, ms);
};

// ---------- Mobile DM swipe-back ----------
// Shared with the swipe-to-reply gesture below so the two can never
// disagree about where swipe-back owns the touch.
const DM_SWIPE_BACK_EDGE_PX = 230;
const DM_MOBILE_BREAKPOINT = 900;

function bindDmMobileSwipeBack(root) {
  if (!root || root.dataset.dmSwipeBackBound === '1') return;
  root.dataset.dmSwipeBackBound = '1';

  const EDGE_START_PX = DM_SWIPE_BACK_EDGE_PX;
  const ACTIVATION_DISTANCE_PX = 6;
  const COMMIT_DISTANCE_PX = 85;
  const MOBILE_BREAKPOINT = DM_MOBILE_BREAKPOINT;
  const ANIMATION_MS = 180;

  let pointerId = null;
  let startX = 0;
  let startY = 0;

  let tracking = false;
  let active = false;
  let committed = false;
  let thread = null;

  function reset() {
    pointerId = null;
    startX = 0;
    startY = 0;
    tracking = false;
    active = false;
    committed = false;
    thread = null;
  }

  function clearVisualState(animate = true) {
    if (!thread) return;

    const currentThread = thread;

    currentThread.style.transition = animate
      ? `transform ${ANIMATION_MS}ms ease`
      : 'none';

    currentThread.style.transform = '';

    if (animate) {
      window.setTimeout(() => {
        currentThread.style.transition = '';
      }, ANIMATION_MS);
    }
  }

  function isInteractiveTarget(target) {
    return !!target?.closest(
      'input, textarea, button, select, a, [contenteditable="true"], [role="button"]'
    );
  }

  function cancel(pointerEvent) {
    if (
      pointerEvent &&
      root.hasPointerCapture?.(pointerEvent.pointerId)
    ) {
      try {
        root.releasePointerCapture(pointerEvent.pointerId);
      } catch {}
    }

    clearVisualState(true);
    reset();
  }

  root.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    if (window.innerWidth > MOBILE_BREAKPOINT) return;
    if (!dmActivePeer) return;
    if (e.isPrimary === false) return;

    // Only start the gesture from the left edge.
    if (e.clientX > EDGE_START_PX) return;

    // Don't steal touches from buttons, inputs, etc.
    if (isInteractiveTarget(e.target)) return;

    thread = e.target.closest('.dm-thread');

    // The New Message picker can exist while dmActivePeer still
    // references the previous conversation. Only allow the gesture
    // when an actual DM thread is present.
    if (
      !thread ||
      !root.contains(thread) ||
      !thread.querySelector('#dm-messages')
    ) {
      thread = null;
      return;
    }

    pointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;

    tracking = true;
    active = false;
    committed = false;
  });

  root.addEventListener(
    'pointermove',
    (e) => {
      if (!tracking || e.pointerId !== pointerId) return;

      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      // Before activation, let clearly vertical gestures remain
      // normal message scrolling.
      if (!active) {
        if (
          Math.abs(dy) > 8 &&
          Math.abs(dy) > Math.abs(dx)
        ) {
          cancel(e);
          return;
        }

        // Only left-to-right.
        if (dx <= 0) return;

        if (dx < ACTIVATION_DISTANCE_PX) return;

        active = true;

        try {
          root.setPointerCapture(e.pointerId);
        } catch {}

        thread.style.transition = 'none';

        e.preventDefault();
      }

      if (!active || committed) return;

      // Once the swipe is active, follow the finger directly.
      // There is intentionally NO maximum distance.
      if (dx <= 0) return;

      thread.style.transform =
        `translate3d(${dx}px, 0, 0)`;

      e.preventDefault();
    },
    { passive: false }
  );

  root.addEventListener('pointerup', (e) => {
    if (!tracking || e.pointerId !== pointerId) return;

    const dx = e.clientX - startX;

    if (
      active &&
      dx >= COMMIT_DISTANCE_PX &&
      !committed &&
      dmActivePeer
    ) {
      committed = true;

      const currentThread = thread;

      currentThread.style.transition =
        `transform ${ANIMATION_MS}ms ease`;

      // Finish the animation across the entire remaining width.
      currentThread.style.transform =
        'translate3d(100%, 0, 0)';

      window.setTimeout(() => {
        if (dmActivePeer) {
          window.closeDmThreadMobile();
        }
      }, ANIMATION_MS);
    } else {
      clearVisualState(true);
    }

    try {
      if (root.hasPointerCapture?.(e.pointerId)) {
        root.releasePointerCapture(e.pointerId);
      }
    } catch {}

    reset();
  });

  // Do NOT treat pointercancel as a normal swipe failure.
  // touch-action below prevents the browser from stealing the
  // horizontal gesture in the first place.
  root.addEventListener('pointercancel', (e) => {
    if (!tracking || e.pointerId !== pointerId) return;

    clearVisualState(true);
    reset();
  });
}

// ---------- Open conversation ----------
// `opts.fromNav` is set by navigation.js when it calls this back as a
// DM history entry's restore() — i.e. Back is switching to a
// conversation that's already represented in the navigation stack, so
// this must not push another entry for it (that would duplicate the
// entry Back is in the middle of revealing).
window.openDmConversation = async function (peerId, username, opts = {}) {
  const { fromNav = false } = opts;

  peerId = Number(peerId);
  if (!Number.isInteger(peerId) || peerId <= 0) {
    showToast(t('chat.dm.invalid_recipient'), 'error');
    return;
  }

  if (
    dmActivePeer &&
    dmActivePeer.id === peerId &&
    document.getElementById('dm-messages')
  ) {
    return;
  }

  // R3.1: park the conversation being left (a switch to another peer,
  // or a back-to-list that is re-entering) in the session draft store
  // BEFORE its DOM is replaced below.
  flushDmDraft();

  dmTypingEmitter.stop();
  dmTypingIndicator.clearAll();
  saveDmScrollState();
  settleUnread(dmEntry);

  dmActivePeer = { id: peerId, username };
  dmEntry = getOrCreateDmCacheEntry(peerId, username);

  // R6.7: Saved messages are conversations with yourself. Block/Report/
  // Verify are meaningless there (the server refuses all three anyway,
  // so offering them would only offer failures), presence is meaningless
  // ("your own last seen" is not a thing), and the header says what the
  // conversation IS instead of naming a peer that is you.
  const isSelfConv = isSelfConversation(peerId);
  const displayName = isSelfConv ? savedMessagesLabel() : username;

  // Record this conversation in navigation history so Android Back
  // steps through DM Alice -> DM Bob -> ... one conversation at a
  // time, same as any other navigation context. Skipped when this
  // call is itself a restore() coming from navigation.js (fromNav),
  // and when the conversation now on top of the stack is already
  // this same peer (reselecting the active conversation, e.g. from
  // the "New message" picker, isn't a new navigation state).
  if (!fromNav) {
    const topEntry = peekNavEntry();
    const alreadyTop =
      topEntry &&
      topEntry.type === 'dm' &&
      Number(topEntry.params?.id) === peerId;

    if (!alreadyTop) {
      pushNavEntry({
        type: 'dm',
        key: 'messages',
        params: { id: peerId, username },
        restore: (params) =>
          window.openDmConversation(params.id, params.username, {
            fromNav: true,
          }),
        deactivate: () => window.closeDmThreadMobile(),
      });
    }
  }

  document.querySelector('.dm-layout')?.classList.add('showing-thread');
  cleanupImageUrls(document.getElementById('dm-messages'), 'dm');
  revokeMediaPlayerBlobUrls(document.getElementById('dm-messages'));

  const list = document.getElementById('dm-conv-list');
  if (list) {
    list.querySelectorAll('.dm-conv').forEach((el) => el.classList.remove('active'));
    const activeEl = list.querySelector(`.dm-conv[data-peer="${peerId}"]`);
    if (activeEl) activeEl.classList.add('active');
  }

  const thread = document.getElementById('dm-thread');
      // Defensive reset in case the thread was previously closed
    // through a swipe animation or another animated transition.
    thread.style.transition = 'none';
    thread.style.transform = '';

  // R4.1: Block/Unblock for this peer. The label is computed at paint
  // time from core/blocks.js (loaded at app start); the
  // wire:blocks-changed listener above keeps it in step afterwards.
  // (Self-conversations get no Block button at all — see isSelfConv.)
  const peerBlockLabel = isBlocked(peerId)
    ? t('chat.dm.unblock_aria', { name: displayName })
    : t('chat.dm.block_aria', { name: displayName });

playDmThreadEnter();

thread.innerHTML = `
    <div class="dm-thread-top" id="dm-thread-top">
      <div class="chat-top-bar chat-header-glass">
        <button class="icon-btn dm-back-btn" title="${t('chat.dm.back')}" data-action="dm-back-from-thread">${ICONS.arrowLeft}</button>
        ${
          isSelfConv
            ? `<div class="dm-peer-profile saved-peer">
              <div class="chat-top-avatar conv-avatar--saved" aria-hidden="true">${ICONS.bookmark}</div>
              <div class="dm-peer-meta">
                <div class="chat-top-name">${escapeHtml(displayName)}</div>
              </div>
            </div>`
            : `<div class="dm-peer-profile" title="${t('chat.dm.view_profile', { name: escapeHtml(displayName) })}" data-action="dm-open-profile-card" data-peer-id="${peerId}">
              ${avatarHtml(peerId, displayName, 'chat-top-avatar', false, true)}
              <div class="dm-peer-meta">
                <div class="chat-top-name">${escapeHtml(displayName)}</div>
                <div class="chat-top-status${
                  isUserOnline(peerId) ? ' online' : ''
                }" id="dm-thread-status">${
                  getPresenceStatusText(peerId)
                }</div>
              </div>
            </div>`
        }
        <button type="button" class="icon-btn dm-search-btn" id="dm-search-open" title="${t('chat.dm.search_messages')}" aria-label="${t('chat.dm.search_messages')}" data-action="dm-search">${ICONS.search}</button>
        ${
          isSelfConv
            ? ''
            : `<button type="button" class="icon-btn dm-block-btn" id="dm-block-btn" title="${escapeHtml(peerBlockLabel)}" aria-label="${escapeHtml(peerBlockLabel)}" data-action="dm-toggle-block">${ICONS.shield}</button>
        <button type="button" class="icon-btn dm-report-btn" id="dm-report-btn" title="${t('chat.dm.report', { name: escapeHtml(displayName) })}" aria-label="${t('chat.dm.report', { name: escapeHtml(displayName) })}" data-action="dm-report">${ICONS.alert}</button>
        <button type="button" class="dm-verify-btn" id="dm-key-verify-open" data-peer-id="${peerId}" data-verified="false" aria-controls="dm-key-verify" aria-expanded="false" title="${t('chat.dm_key_trust.title_verify')}">${t('chat.dm_key_trust.btn_verify')}</button>`
        }
        ${isSelfConv ? '' : muteControlHtml('dm', peerId)}
        ${isSelfConv ? '' : timerControlHtml('dm', peerId)}
        <button type="button" class="icon-btn dm-header-overflow-btn" id="dm-header-overflow-btn" aria-label="${t('chat.dm.more_actions')}" title="${t('chat.dm.more_actions')}" aria-haspopup="true" aria-expanded="false" aria-controls="dm-header-menu">${ICONS.more}</button>
        <div class="dm-header-menu" id="dm-header-menu" role="menu" aria-label="${t('chat.dm.more_actions')}"></div>
      </div>
      ${
        isSelfConv
          ? ''
          : `<div class="dm-key-trust-host" id="dm-key-trust-banner-host">
          <div class="dm-key-trust" id="dm-key-trust-banner" role="alert"></div>
        </div>
        ${
          // R0.2: "this peer hasn't signed in yet" explanation, shown
          // when the identity-key lookup says the peer has no key.
          // Hidden by default; painted by the lookup below.
          `<div class="dm-no-key-banner" id="dm-no-key-banner" role="alert" hidden></div>`
        }
        <section class="dm-key-verify" id="dm-key-verify" aria-label="${t('chat.dm.safety_number')}" hidden>
          <div class="dm-key-verify-head">${t('chat.dm.safety_number')}</div>
          <p class="dm-key-verify-help">
            ${t('chat.dm.safety_help', { who: '<span id="dm-key-verify-who" dir="auto"></span>' })}
          </p>
          <div class="dm-key-verify-number" id="dm-key-verify-number"></div>
          <div class="dm-key-verify-state" id="dm-key-verify-marked"></div>
          <div class="dm-key-verify-warn" id="dm-key-verify-firstcontact-warn" role="alert" hidden></div>
          <div class="dm-key-verify-confirm" id="dm-key-verify-firstcontact-confirm" hidden>
            <button type="button" class="btn btn-warn" data-action="mark-verified-anyway">${t('chat.verify.verify_anyway')}</button>
            <button type="button" class="btn btn-ghost" data-action="mark-verified-cancel">${t('chat.verify.not_yet')}</button>
          </div>
          <button type="button" class="btn btn-ghost" data-action="mark-verified">${t('chat.verify.mark_verified')}</button>
        </section>`
      }
    </div>
    <div class="chat-messages-wrap">
      <div class="chat-messages" id="dm-messages">${loadingState()}</div>
      <button type="button" class="jump-to-latest-btn" id="dm-jump-latest" title="${t('chat.chrome.jump_latest')}" aria-label="${t('chat.chrome.jump_latest_aria')}" data-action="dm-jump-to-latest">
        ${ICONS.arrowDown}
        <span class="unread-dot" aria-hidden="true"></span>
      </button>
    </div>
    <div class="typing-indicator" id="dm-typing-indicator"></div>
    <div class="composer-wrapper">
      <div class="reply-preview-bar" id="dm-reply-preview"></div>
      <div class="reply-preview-bar" id="dm-edit-preview"></div>
      <div class="attach-staging" id="dm-attach-staging"></div>
      <div class="composer-recording-bar" id="dm-recording-bar">
        <button type="button" class="composer-recording-cancel" id="dm-recording-cancel" aria-label="${t('chat.composer.cancel_recording')}">${t('settings.cancel')}</button>
        <div class="composer-recording-indicator">
          <span class="composer-recording-dot" aria-hidden="true"></span>
          <span id="dm-recording-time">0:00</span>
        </div>
        <button type="button" class="composer-recording-stop" id="dm-recording-stop" aria-label="${t('chat.composer.stop_recording')}">${ICONS.stop}</button>
      </div>
      <div class="chat-input-area" id="dm-input-area">
        <input type="file" id="dm-file-input" class="hidden" multiple>
        <button class="btn btn-ghost btn-icon" title="${t('chat.composer.attach')}" data-action="dm-attach">${ICONS.paperclip}</button>
        <button class="btn btn-ghost btn-icon emoji-trigger" title="${t('chat.composer.emoji')}" data-action="dm-open-emoji-picker">${ICONS.emoji}</button>
        <textarea id="dm-input" rows="1" placeholder="${t('chat.composer.message_placeholder', { target: escapeHtml(isSelfConv ? savedMessagesLabel() : username) })}"></textarea>
        <button class="composer-mic-btn" id="dm-mic-btn" aria-label="${t('chat.composer.record_voice_aria')}">${ICONS.mic}</button>
        <button data-action="dm-send" class="btn-send" title="${t('chat.composer.send_title')}">${ICONS.send}</button>
      </div>
    </div>
  `;

  // Fire-and-forget: fills in "Last seen …" for a peer who was
  // already offline before this session's socket connected (nothing
  // live has told us their last-seen time yet). Header/dot already
  // rendered correctly from local state above either way.
  refreshPeerPresence(peerId);

  // R0.2: explain up front when this peer has never signed in on any
  // device — their key lookup 404s, so any send would fail. Session-
  // scoped cache in peer-key-status.js; a transient failure leaves the
  // lookup unresolved and the next open retries. Fire-and-forget, and
  // the banner only paints while THIS conversation is still open.
  ensurePeerKeyKnown(peerId).then((status) => {
    if (dmActivePeer && dmActivePeer.id !== peerId) return;
    const banner = document.getElementById('dm-no-key-banner');
    if (status === 'no-key') {
      renderNoKeyBanner(banner, username);
    } else {
      clearNoKeyBanner(banner);
    }
  });

  // R2.2: the mute control lives in the thread header, next to Verify.
  bindMuteControl('dm', peerId, document.getElementById('dm-thread-top'));
  // R6.3: the disappearing-message control sits next to the mute
  // control. Both DM participants may change it (the server allows
  // either side), so `canManage` is always true here.
  bindTimerControl('dm', peerId, document.getElementById('dm-thread-top'));
  // Mobile only: gather the header actions into the hamburger menu
  // (see setupDmHeaderOverflow). Must run after the mute/timer binds
  // so their wrappers exist.
  setupDmHeaderOverflow(document.getElementById('dm-thread')?.querySelector('.chat-top-bar'));

  if (dmComposer) dmComposer.destroy();

  // R3.1: the composer's send hooks close over THIS conversation's
  // draft key, not dmActivePeer — a send still in flight must not
  // capture into (or clear) a draft key a later switch has moved on
  // to.
  const composerPeerId = peerId;

  // A previous conversation's optimistic rows die with its container
  // (rebuilt below); clear their bookkeeping so a late-arriving
  // confirmation for them can't match a stale key.
  dmPendingSends.clear();
  document
    .querySelectorAll('#dm-messages .chat-msg[data-pending-key]')
    .forEach((el) => el.remove());

  dmComposer = createComposer({
    inputId: 'dm-input',
    fileInputId: 'dm-file-input',
    stagingId: 'dm-attach-staging',
    replyPreviewId: 'dm-reply-preview',
    sendTextUrl: '/api/dm/messages',
    uploadUrl: '/api/dm/upload',
    buildTextBody: async (content, replyToId) => {
      const recipientId = Number(dmActivePeer.id);
      // R6.6: opt-in link previews — a marker inside the plaintext,
      // never blocks the send.
      const withPreview = await attachPreviewMarker(content);
      return {
        recipient_id: recipientId,
        content: await withKeyChangeBanner(
          recipientId,
          () => encryptForActivePeer(withPreview, replyToId)
        ),
      };
    },
    buildFormExtra: (form) => form.append('recipient_id', dmActivePeer.id),
    // Encrypts the file (and caption) before upload. Needs the
    // composer's prepareUpload hook (composer.js hunk, pending approval).
    prepareUpload: ({ file, caption, isVoice, replyToId }) =>
      withKeyChangeBanner(dmActivePeer.id, () =>
        prepareDmAttachmentUpload({
          file,
          caption,
          isVoice,
          senderId: Number(getCurrentUser().id),
          recipientId: Number(dmActivePeer.id),
          // STEP 2A D4: the composer's reply target, bound into the AAD.
          replyToId: Number(replyToId) || 0,
        })
      ),
    // Long-text reroute: a message whose plaintext no longer fits the
    // server's DM_MAX_CONTENT_CHARS cap as an encrypted envelope is refused
    // by encryptDmText before the request - the sender would get a "too
    // long" error and lose their words. Hand the whole message to the
    // attachment pipeline instead: the same E2EE path a picked file takes,
    // rendered on arrival as the inline text-preview card. The budget is
    // exact for the v3 envelope the sender emits and conservative for v1
    // peers (whose envelope is strictly smaller). If the upload later
    // fails, the staged file stays in the composer with the text inside it -
    // retryable, like any failed attachment - so nothing is dropped silently.
    stageLongText: ({ content }) => {
      const senderId = Number(getCurrentUser()?.id);
      const peerId = dmActivePeer ? Number(dmActivePeer.id) : 0;

      if (
        !Number.isInteger(senderId) ||
        senderId <= 0 ||
        !Number.isInteger(peerId) ||
        peerId <= 0
      ) {
        // No recipient to encrypt to: leave the text path alone and let
        // it report the real problem.
        return false;
      }

      const budgetBytes =
        maxDmTextPlaintextBytes(senderId, peerId);

      if (
        new TextEncoder().encode(content).length <= budgetBytes
      ) {
        return false;
      }

      dmComposer.addFiles([
        new File(
          [content],
          'message.txt',
          { type: 'text/plain;charset=utf-8' }
        ),
      ]);

      return true;
    },
    // ---------- Optimistic sending ----------
    // A "sending…" row goes up before the request leaves (onSendStart);
    // onMessage swaps it for the real message in place, onSendFailed
    // flips it to a retry affordance, and retryPendingSend re-runs the
    // failed send with the exact payload that failed.
    //
    // R3.1: onSendStart also snapshots the outgoing text + reply target
    // into the session draft store BEFORE the composer clears the
    // input, so a send that fails later leaves the words recoverable
    // instead of gone with a cleared box.
    onSendStart: (preview) => {
      captureSentDraft(draftKey('dm', composerPeerId), preview);
      return renderPendingDmSend(preview);
    },
    onSendFailed: (key, error) => {
      markDmPendingSendFailed(key, error);
    },
    onMessage: (message, pendingKey) => {
      // R3.1: the send landed — the snapshot above is no longer a draft.
      clearDraft(draftKey('dm', composerPeerId));
      addDmMessage(
        message,
        pendingKey != null
          ? { replacePendingKey: pendingKey }
          : {}
      );
      // The composer only calls onMessage after the send succeeded
      // (text, file and voice paths alike), so a failed send never
      // reaches this line.
      messageSoundManager.playSent(message?.id);
    },
    // Cache the sent file on THIS device (in memory + IndexedDB) keyed
    // by the new message id: the echo render that follows must not
    // re-download it from the server, and neither must any later
    // reopen — the persistent tier is served by fetchDecryptedAttachment.
    onUploaded: (item, message) => {
      if (item && item.file && message && message.id) {
        rememberAttachmentBlob('dm', message.id, item.file);
      }
    },
    typingEmitter: dmTypingEmitter,
    canSend: () => !!dmActivePeer,
    inputAreaId: 'dm-input-area',
    micButtonId: 'dm-mic-btn',
    recordingBarId: 'dm-recording-bar',
    recordingTimeId: 'dm-recording-time',
    recordingCancelId: 'dm-recording-cancel',
    recordingStopId: 'dm-recording-stop',
    // ---------- Edit mode ----------
    editPreviewId: 'dm-edit-preview',
    buildEditBody: async (content) => ({
      content: await withKeyChangeBanner(
        dmActivePeer.id,
        () => encryptForActivePeer(content, dmEditingReplyToId, dmEditingEnvelopeState)
      ),
    }),
    editUrlFor: (id) => `/api/dm/messages/${id}`,
    onEdit: (message) => {
      dmEditingReplyToId = null;
      dmEditingEnvelopeState = null;
      void updateDmMessage(message);
    },
    // ArrowUp in an empty input: edit my most recent editable message.
    onEditLast: () => {
      const currentUser = getCurrentUser();
      const messages = dmEntry?.messages;
      if (!currentUser || !messages) return;

      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (
          Number(m.sender_id) === Number(currentUser.id) &&
          m.content &&
          !m.has_attachment
        ) {
          window.editDmMessage(m.id);
          return;
        }
      }
    },
  });

  wirePasteImage('dm-input', (file) => dmComposer.addFiles([file]));
  wireTypingInput('dm-input', dmTypingEmitter);

  // R3.1: restore this conversation's session draft. Text goes back
  // immediately (no 'input' event is dispatched, so the typing
  // emitter stays quiet); the reply target waits until the thread's
  // messages are loaded below, so it can be checked against real
  // messages before being re-attached.
  restoreDraftText(draftKey('dm', composerPeerId), dmComposer);
  watchDraft(draftKey('dm', composerPeerId), document.getElementById('dm-input'));

  // ---------- Peer key trust (Phase 2) ----------
  //
  // The Verify button toggles the safety-number panel. Its listener is attached
  // right away, to the element this very function just built (so it cannot
  // accumulate across conversations), instead of after trust has resolved: a
  // slow or failed resolution must not leave the button dead.
  // renderVerifyView() resolves trust itself.
  const verifyOpenBtn = document.getElementById(KEY_TRUST_IDS.verifyOpen);
  verifyOpenBtn?.addEventListener('click', async () => {
    const panel = document.getElementById(KEY_TRUST_IDS.verify);
    if (!panel) return;
    const opening = panel.hasAttribute('hidden');
    if (opening) {
      await renderVerifyView(peerId, username);
    }
    panel.toggleAttribute('hidden', !opening);
    verifyOpenBtn.setAttribute('aria-expanded', String(opening));
  });

  // The floating header stack (header + banner + Verify panel) changes height
  // when a panel opens or the banner appears; the message list's top clearance
  // follows it so nothing ever sits underneath the header.
  bindDmTopClearance(thread);

  // Resolve the peer's key trust once the thread exists, then paint the banner
  // if the key is unrecognised. resolveTrust() also paints the Verify button
  // from the stored verification state ("Verified" for a contact verified on
  // this device, earlier or in another visit).
  //
  // R6.7: skipped for the self-conversation — verifying yourself against
  // yourself is noise, and the panel is not rendered there anyway.
  if (!isSelfConv) {
    (async () => {
      try {
        await resolveTrust(peerId);
        renderKeyTrustBanner(peerId, username);
      } catch (e) {
        console.error('DM key trust init failed:', e);
      }
    })();

    // Releasing held messages once the user accepts the new key. Re-runs the
    // normal decrypt+render path over rows that were deliberately kept RAW, so
    // accepting a key can never lose a message. The conversation list still says
    // this peer's row is held until it is prepared again.
    bindKeyTrustRelease(
      peerId,
      (msg) => addDmMessage(msg),
      () => void loadDmConversations()
    );
  }

  const container = document.getElementById('dm-messages');

  // Touch swipe-to-reply on this fresh #dm-messages element (its
  // listeners go away with it the next time the thread is rebuilt). On
  // the phone layout a rightward swipe that starts in the left edge
  // strip belongs to swipe-back, so it is not started here.
  bindDmMessageActions(container);

  // Poll option clicks send a vote through the normal send path;
  // retract / view-votes use the same actions (old DM polls keep
  // rendering with the same card).
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="poll-vote"], [data-action="poll-retract"], [data-action="poll-view-votes"]');
    if (!btn || !dmComposer) return;
    if (btn.dataset.action === 'poll-vote') {
      dmComposer.setInputText(buildVoteContent(Number(btn.dataset.pollId), Number(btn.dataset.optionIndex)));
    } else if (btn.dataset.action === 'poll-retract') {
      dmComposer.setInputText(buildRetractContent(Number(btn.dataset.pollId)));
    } else {
      const entry = dmPollState.get(Number(btn.dataset.pollId));
      if (entry) openPollVotes(entry);
      return;
    }
    dmComposer.send();
  });

  // Send button: delegated, no inline onclick (CSP). The input area is
  // rebuilt for every conversation, so listeners never accumulate.
  document.getElementById('dm-input-area')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="dm-send"]')) window.sendDm();
  });

  bindSwipeToReply(container, {
    onReply: (id) => window.replyToDmMessage(id),
    shouldIgnoreStart: (e, dir) =>
      dir > 0 &&
      window.innerWidth <= DM_MOBILE_BREAKPOINT &&
      e.clientX <= DM_SWIPE_BACK_EDGE_PX,
  });

  container.addEventListener(
    'scroll',
    () => {
      if (dmEntry) dmEntry.atBottom = isNearBottom(container);
      refreshJumpToLatestButton();
    },
    { passive: true }
  );

  dmAutoLoader.attach(container);

  // R3.4: register this thread as the search provider. getMessages
  // reads dmEntry at call time, so registering before the messages
  // load is fine — the cache fills underneath the provider.
  registerThreadSearch({
    scope: `dm:${peerId}`,
    title: username,
    barMountEl: document.getElementById('dm-thread-top'),
    containerEl: container,
    keyScopeEl: thread,
    getMessages: searchableDmMessages,
    hasMore: canLoadMoreDm,
    loadMore: () => loadOlderDm()
  });

  if (dmEntry.initialized) {
    renderDmMessagesFromCache();
    void syncDmMessagesSince();
  } else {
    await loadRecentDm();
  }

  // R3.1: reply target back once the thread's messages are loaded and
  // the target can be checked against them. If the user switched
  // conversations while the load was running, this composer belongs
  // to the peer that was open at creation time — check the draft
  // key, not dmActivePeer, and bail if the thread has moved on.
  if (dmActivePeer && dmActivePeer.id === composerPeerId) {
    restoreDraftReply(draftKey('dm', composerPeerId), dmComposer, (reply) =>
      (dmEntry?.messages || []).some((m) => m.id === reply.id)
    );
  }

  void loadDmConversations();
  void refreshUnreadBadge();
};

// ---------- Close conversation ----------
window.closeDmThreadMobile = function () {
  saveDmScrollState();
  settleUnread(dmEntry);

  const thread = document.getElementById('dm-thread');

  // A swipe-back leaves the thread translated to 100%.
  // Reset the inline transform before this same DOM node is
  // reused for another conversation.
  if (thread) {
    thread.style.transition = 'none';
    thread.style.transform = '';
  }

  document.querySelector('.dm-layout')?.classList.remove('showing-thread');

  dmTypingEmitter.stop();
  dmTypingIndicator.clearAll();

  // R3.1: leaving the thread parks its unsent text (a later reopen of
  // this peer — or any other, since closeDmThreadMobile is also the
  // navigation deactivate hook — restores it).
  flushDmDraft();

  dmActivePeer = null;
  dmEntry = null;
  unregisterThreadSearch();

  document
    .querySelectorAll('.dm-conv')
    .forEach((el) => el.classList.remove('active'));
};

// ---------- Render cache ----------
function renderDmMessagesFromCache() {
  const container = document.getElementById('dm-messages');
  if (!container || !dmEntry) return;

  if (dmEntry.messages.length === 0) {
    container.innerHTML = emptyState(
      ICONS.mail,
      t('chat.messages.no_messages'),
      t('chat.dm.say_hello', { name: dmActivePeer.username })
    );
    return;
  }

  refreshDmPollState(dmEntry);
  const currentUser = getCurrentUser();
  const frag = document.createDocumentFragment();

  if (dmEntry.hasMore) {
    frag.appendChild(buildLoadMoreEl(loadOlderDm));
  }

  const layout = createLayoutBuilder(frag, {
    boundaryId: dmEntry.unreadFromId,
    myId: currentUserId()
  });
  // R6.3: expired rows are cached (cursors stay intact) but never drawn.
  for (const msg of dmEntry.messages) {
    if (isMessageExpired(msg)) continue;
    layout.add(msg, buildDmMessageEl(msg, currentUser));
  }
  if (layout.unreadInserted) dmEntry.unreadShown = true;

  container.innerHTML = '';
  container.appendChild(frag);

  container.scrollTop = dmEntry.atBottom ? container.scrollHeight : dmEntry.scrollTop;
  dmAutoLoader.observeRow(container);
  refreshJumpToLatestButton();
}

// ---------- Sync cached conversation ----------
// ---------- Live read receipts for an already-open conversation ----------
//
// Root cause this exists to fix: marking a peer's messages read (and
// telling them via a seen receipt) only ever happened in
// getRecentMessagesHandler/getMessagesSinceHandler on the server —
// i.e. only when a REST call fetches messages, which on the client
// only happens from loadRecentDm()/syncDmMessagesSince() when a
// conversation is opened or reopened. A message pushed live over the
// socket while that same conversation was already open landed in
// addDmMessage() above, which only ever touched the local cache/DOM —
// it never told the server anything, so read_at/seen_at (and the
// unread counts derived from them) stayed stale until the thread was
// closed and reopened. This calls the exact same server path
// (markRead() + the conditional dm-messages-seen emit — see
// controllers/dm.controller.js's getMessagesSinceHandler) for that
// live case, instead of waiting for the next reopen.
//
// One in-flight request per peer, not one per message: the server's
// markRead() marks every currently-unread message from that peer in
// one go, not just whichever one triggered the call, so a single
// request already covers an entire burst — this just avoids firing
// five near-simultaneous, redundant requests for a 5-message burst.
// No timer involved: a call that arrives mid-flight is simply
// remembered and re-run once, immediately after the current one
// settles, which still covers anything that arrived in between.
const liveReadMark = {
  peerId: null,
  inFlight: false,
  pending: false
};

async function markActiveConversationReadLive(peerId) {
  if (liveReadMark.peerId !== peerId) {
    // Switched conversations mid-flight — a pending re-run for the
    // previous peer is no longer relevant.
    liveReadMark.peerId = peerId;
    liveReadMark.pending = false;
  }

  if (liveReadMark.inFlight) {
    liveReadMark.pending = true;
    return;
  }

  liveReadMark.inFlight = true;

  try {
    // `since` = right now always yields zero rows here — the message
    // that triggered this call already arrived (and was rendered) via
    // the socket push, so this call's only effect is the server-side
    // read-marking side effect, not a resync/refetch of the thread.
    // Privacy (send_read_receipts) is enforced entirely server-side
    // in markRead() — nothing here needs to know or check it.
    await api(
      `/api/dm/messages/${peerId}/since?since=${encodeURIComponent(new Date().toISOString())}&limit=1`
    );

    // The sidebar/badge were already refreshed once, with the
    // pre-mark-read (stale) count, by handleDirectMessage right when
    // the message arrived (see core/socket.js) — refresh them again
    // now that the server-side unread count has actually changed.
    void loadDmConversations();
    void refreshUnreadBadge();
  } catch (e) {
    console.error('Failed to mark live DM messages as read:', e);
  } finally {
    liveReadMark.inFlight = false;

    if (liveReadMark.pending) {
      liveReadMark.pending = false;
      // liveReadMark.peerId, not the closure's `peerId` — if the
      // active conversation changed while this call was in flight,
      // the pending re-run must follow it, not re-target the peer
      // this particular call started out for.
      void markActiveConversationReadLive(liveReadMark.peerId);
    }
  }
}

async function syncDmMessagesSince() {
  if (!dmActivePeer || !dmEntry || dmEntry.messages.length === 0) return;

  const peerId = dmActivePeer.id;
  const since = dmEntry.messages[dmEntry.messages.length - 1].timestamp;

  try {
    const messages = await api(
      `/api/dm/messages/${peerId}/since?since=${encodeURIComponent(since)}&limit=100`
    );

    if (!dmActivePeer || dmActivePeer.id !== peerId) return;
    if (messages.length === 0) return;

    // Newer than everything in the thread, so none of it can be old history.
    const decryptedMessages = await decryptDmMessages(messages, { arrivedNow: true });
    if (!dmActivePeer || dmActivePeer.id !== peerId) return;

    const container = document.getElementById('dm-messages');
    const wasAtBottom = container ? isNearBottom(container) : dmEntry.atBottom;
    const currentUser = getCurrentUser();
    const frag = document.createDocumentFragment();

    // Rows a live push already put into the cache while this request was in
    // flight are the same rows (by id): only the others are new.
    const fresh = decryptedMessages.filter((m) => !dmEntry.ids.has(m.id));
    if (fresh.length === 0) return;

    if (dmEntry.unreadFromId == null) {
      dmEntry.unreadFromId = findFirstUnreadId(fresh, currentUserId());
    }

    const prevMsg = dmEntry.messages[dmEntry.messages.length - 1] || null;
    for (const msg of fresh) putDmMessage(dmEntry, msg);

    const lastEl = container ? container.lastElementChild : null;
    const layout = createLayoutBuilder(frag, {
      prevMsg,
      prevEl:
        lastEl && prevMsg && lastEl.dataset?.msgId === String(prevMsg.id)
          ? lastEl
          : null,
      boundaryId: dmEntry.unreadFromId,
      myId: currentUserId()
    });

    for (const msg of fresh) {
      // R6.3: never draw expired rows (they are cached for cursor
      // continuity; the minute watch and the server delete event remove them).
      if (isMessageExpired(msg)) continue;
      if (container) layout.add(msg, buildDmMessageEl(msg, currentUser));
    }
    if (layout.unreadInserted) dmEntry.unreadShown = true;

    if (container && frag.childNodes.length > 0) {
      container.appendChild(frag);
      if (wasAtBottom) {
        container.scrollTop = container.scrollHeight;
        dmEntry.atBottom = true;
      }
    }
  } catch (e) {
    console.error('Failed to sync DM messages:', e);
  }
}

// ---------- Load recent messages ----------
async function loadRecentDm() {
  if (!dmActivePeer || !dmEntry) return;

  const entry = dmEntry;
  const container = document.getElementById('dm-messages');
  if (!container) return;

  try {
    const messages = await api(
      `/api/dm/messages/${dmActivePeer.id}/recent?limit=50`
    );

    if (dmEntry !== entry) return;

    const decryptedMessages = await decryptDmMessages(messages);
    if (dmEntry !== entry || !container.isConnected) return;

    cleanupImageUrls(container, 'dm');
    revokeMediaPlayerBlobUrls(container);
    container.innerHTML = '';
    entry.initialized = true;

    // This page is the server's latest history, and it becomes the cache.
    // Rows the cache already holds arrived LIVE - before this thread was ever
    // opened (addDmMessage caches every conversation, open or not), or while
    // this page was in flight. The page's copy of a row it contains replaces
    // the live one (same id, same message); live rows NEWER than the page are
    // kept after it; older live rows are history this page does not reach,
    // and loadOlderDm() brings them back in their proper place.
    const pageIds = new Set(decryptedMessages.map((m) => m.id));
    const newestPageId = decryptedMessages.length
      ? Math.max(...decryptedMessages.map(dmIdOf))
      : -Infinity;
    const liveNewer = entry.messages.filter(
      (m) => !pageIds.has(m.id) && dmIdOf(m) > newestPageId
    );

    entry.messages = [];
    entry.ids.clear();
    entry.byId.clear();
    for (const msg of decryptedMessages) putDmMessage(entry, msg);
    for (const msg of liveNewer) putDmMessage(entry, msg);

    if (entry.messages.length === 0) {
      container.innerHTML = emptyState(
        ICONS.mail,
        t('chat.messages.no_messages'),
        t('chat.dm.say_hello', { name: dmActivePeer.username })
      );
      entry.hasMore = false;
      entry.atBottom = true;
      return;
    }

    // A page with only held or undecryptable rows still has rows: hasMore must
    // count the ROWS returned, not the rendered messages, or pagination ends
    // early. entry.oldest is only meaningful when at least one row rendered;
    // an empty decrypted set means the page was all held/undecryptable and the
    // previous oldest stays correct.
    if (entry.messages.length > 0) {
      entry.oldest = entry.messages[0].timestamp;
    }
    entry.hasMore = messages.length >= 50;

    const frag = document.createDocumentFragment();
    if (entry.hasMore) {
      frag.appendChild(buildLoadMoreEl(loadOlderDm));
    }

    const currentUser = getCurrentUser();
    const unreadId = findFirstUnreadId(entry.messages, currentUserId());
    if (unreadId != null) entry.unreadFromId = unreadId;

    const layout = createLayoutBuilder(frag, {
      boundaryId: entry.unreadFromId,
      myId: currentUserId()
    });
    for (const msg of entry.messages) {
      // R6.3: expired rows stay cached but are never drawn.
      if (isMessageExpired(msg)) continue;
      layout.add(msg, buildDmMessageEl(msg, currentUser));
    }
    if (layout.unreadInserted) entry.unreadShown = true;

    container.appendChild(frag);
    entry.atBottom = true;
    // Scroll to the bottom after layout: at append time scrollHeight
    // can still equal clientHeight (content-visibility rows not yet
    // laid out), which makes an immediate assignment a no-op and
    // leaves the thread at the top with the load-more row in view.
    // Retry across frames until the assignment sticks.
    const scrollToBottom = (attempt) => {
      if (dmEntry !== entry || !container.isConnected) return;
      container.scrollTop = container.scrollHeight;
      const maxTop = container.scrollHeight - container.clientHeight;
      // maxTop <= 0 means the rows have not laid out yet (the
      // assignment was a no-op); keep retrying until the content
      // has real height and the assignment sticks.
      if ((maxTop <= 0 || container.scrollTop < maxTop - 1) && attempt < 30) {
        requestAnimationFrame(() => scrollToBottom(attempt + 1));
        return;
      }
      dmAutoLoader.observeRow(container);
      refreshJumpToLatestButton();
    };
    requestAnimationFrame(() => scrollToBottom(0));
  } catch (e) {
    if (dmEntry !== entry || !container.isConnected) return;
    container.innerHTML = emptyState(ICONS.empty, t('chat.messages.failed_to_load'), e.message);
  }
}

// ---------- Load older messages ----------
async function loadOlderDm() {
  if (!canLoadMoreDm()) return;

  const entry = dmEntry;
  const peerId = dmActivePeer.id;
  const container = document.getElementById('dm-messages');
  // The thread isn't mounted (e.g. Settings is open): nothing to prepend to.
  if (!container) return;
  const btnRow = document.getElementById('chat-load-more-row');
  if (btnRow) btnRow.querySelector('.load-more-btn').textContent = 'Loading…';

  entry.loadingOlder = true;

  try {
    const messages = await api(
      `/api/dm/messages/${peerId}/before?before=${encodeURIComponent(
        entry.oldest
      )}&limit=50`
    );

    entry.loadingOlder = false;
    if (dmEntry !== entry) return;
    if (btnRow) btnRow.remove();

    if (messages.length === 0) {
      entry.hasMore = false;
      dmAutoLoader.observeRow(container);
      return;
    }

    const decryptedMessages = await decryptDmMessages(messages);
    if (dmEntry !== entry) return;
    // Thread was torn down/rebuilt while we were fetching: drop this page,
    // it will be fetched again from the fresh thread.
    if (!container.isConnected) return;

    // A page with only held or undecryptable rows still has rows: hasMore must
    // count the ROWS returned, not the rendered messages, or pagination ends
    // early. entry.oldest is only meaningful when at least one row rendered;
    // an empty decrypted set means the page was all held/undecryptable and the
    // previous oldest stays correct.
    if (decryptedMessages.length > 0) {
      entry.oldest = decryptedMessages[0].timestamp;
    }
    entry.hasMore = messages.length >= 50;

    const oldTop = container.scrollTop;
    const prevHeight = container.scrollHeight;

    const frag = document.createDocumentFragment();
    if (entry.hasMore) {
      frag.appendChild(buildLoadMoreEl(loadOlderDm));
    }

    const currentUser = getCurrentUser();
    const newMessages = [];
    const layout = createLayoutBuilder(frag, {
      boundaryId: entry.unreadFromId,
      myId: currentUserId()
    });
    // Rows are built before entry.messages is updated below, so the
    // poll state is computed over the union.
    refreshDmPollState(entry, [...decryptedMessages, ...entry.messages]);
    let lastNewEl = null;
    let lastRenderedMsg = null;
    for (const msg of decryptedMessages) {
      // R6.3: expired rows enter the cache (cursor continuity) but are
      // never drawn — the minute watch and the server delete event remove
      // them for real.
      if (!entry.ids.has(msg.id)) {
        entry.ids.add(msg.id);
        entry.byId.set(msg.id, msg);
        newMessages.push(msg);
        if (isMessageExpired(msg)) continue;
        lastRenderedMsg = msg;
        lastNewEl = buildDmMessageEl(msg, currentUser);
        layout.add(msg, lastNewEl);
      }
    }
    if (layout.unreadInserted) entry.unreadShown = true;

    const firstOldMsg = entry.messages[0] || null;
    const firstOldEl = firstOldMsg
      ? container.querySelector(':scope > .chat-msg')
      : null;

    entry.messages.unshift(...newMessages);
    container.insertBefore(frag, container.firstChild);

    // The page above joins the old top of the list: its date separator
    // (it used to be first) and its group may need to change. If every
    // row of the page turned out to be expired, nothing was drawn and
    // there is no seam to repair.
    if (firstOldEl && lastNewEl && lastRenderedMsg) {
      repairSeam({
        prevMsg: lastRenderedMsg,
        prevEl: lastNewEl,
        nextMsg: firstOldMsg,
        nextEl: firstOldEl,
        boundaryId: entry.unreadFromId,
        myId: currentUserId(),
        // The older page can move where the group at the seam starts,
        // which changes how far its outgoing window reaches below.
        msgOf: dmMsgOfRow
      });
    }
    container.scrollTop = oldTop + (container.scrollHeight - prevHeight);
    dmAutoLoader.observeRow(container);
  } catch (e) {
    entry.loadingOlder = false;
    if (dmEntry !== entry) return;
    if (btnRow) btnRow.querySelector('.load-more-btn').textContent = t('chat.messages.load_older');
    // Stop auto-triggering on this row after a failure — it's still
    // sitting at the top of the viewport (that's what triggered this
    // call), so the observer would otherwise refire immediately in a
    // retry loop. The visible button is the fallback: a manual click
    // calls loadOlderDm() directly, bypassing the observer entirely.
    dmAutoLoader.disconnect();
    showToast(e.message, 'error');
  }
}

// ---------- UI Components ----------
function buildLoadMoreEl(onClick) {
  const row = document.createElement('div');
  row.className = 'load-more-row';
  row.id = 'chat-load-more-row';
  const btn = document.createElement('button');
  btn.className = 'load-more-btn';
  btn.textContent = t('chat.messages.load_older');
  btn.onclick = onClick;
  row.appendChild(btn);
  return row;
}

// Read-receipt ticks — own messages only. Single check = sent
// (the message exists), double check = seen_at is set (the recipient
// actually read it while they had "Send Read Receipts" enabled — see
// services/dm.service.js's markRead). There is deliberately no
// separate "delivered" state: this architecture has no reliable ack
// that a specific device received the socket emit, and a live
// message-list overhaul is not the place to invent one, so showing
// only sent/seen avoids faking a delivery status we can't verify.
function dmTicksHtml(msg, own, variant = '') {
  if (!own) return '';
  const seen = !!msg.seen_at;
  const cls = ['dm-ticks', variant, seen ? 'seen' : ''].filter(Boolean).join(' ');
  return `<span class="${cls}" title="${seen ? 'Read' : 'Sent'}" aria-label="${seen ? 'Read' : 'Sent'}">${seen ? ICONS.checkDouble : ICONS.check}</span>`;
}

// Roadmap 12.2/12.3: "Edited" comes ONLY from the authenticated revision
// inside the v3 AEAD payload (retained locally on the opened row as
// `dm_envelope`). The server-controlled `edited_at` column is never read
// for display: a v2 row (which no longer opens at all) or any row without
// retained authenticated state shows no marker.
function dmIsEdited(msg) {
  return !!(
    msg &&
    msg.dm_envelope &&
    msg.dm_envelope.version === 3 &&
    Number.isInteger(msg.dm_envelope.revision) &&
    msg.dm_envelope.revision > 0
  );
}

// Side status for grouped (compacted) messages: the small "Edited"
// text and, for own messages, the read-receipt ticks, kept together in
// one container so "Edited" always sits right beside the seen icon.
// "Edited" is shown to BOTH sides of the conversation (the recipient
// needs to know a message was changed too); the ticks are own-only.
function dmEditedSideHtml(msg) {
  if (!dmIsEdited(msg)) return '';
  return `<span class="chat-edited-flag chat-edited-flag-side">${t('chat.messages.edited')}</span>`;
}

function dmSideStatusHtml(msg, own) {
  return `<span class="dm-side-status" aria-hidden="true">${dmEditedSideHtml(msg)}${dmTicksHtml(msg, own, 'dm-ticks-side')}</span>`;
}

function buildDmMessageEl(msg, currentUser) {
  // R6.8: a vote message is cache-only — it updates the poll card and
  // never paints a row.
  if (typeof msg.content === 'string' && parseVoteMarker(msg.content)) {
    const voteEl = document.createElement('div');
    voteEl.className = 'chat-poll-vote';
    voteEl.dataset.msgId = msg.id;
    voteEl.hidden = true;
    return voteEl;
  }

  const own =
    currentUser && Number(msg.sender_id) === Number(currentUser.id);
  const canDelete = own || (currentUser && currentUser.is_admin);

  const div = document.createElement('div');
  div.className = `chat-msg${own ? ' own' : ''}`;
  div.dataset.msgId = msg.id;
  setMessageAccent(div);

  // R3.3: a forwarded copy carries a marker inside the encrypted
  // content. Strip it for the bubble and render the label instead;
  // copy uses the same split so the clipboard holds what is shown.
  // R6.6: a preview marker (suffix) is stripped the same way and
  // renders as a card below the bubble.
  const { forwarded: isForwarded, text: withPreview } = splitForwardedText(msg.content);
  const { text: messageText, preview: messagePreview } = splitPreviewMarker(withPreview);
  // R6.8: a poll marker (suffix) likewise — stripped for the bubble
  // and rendered as an interactive card below it.
  const { text: pollText, poll: messagePoll } = splitPollMarker(messageText);

  // Edit is only ever offered for the sender's own plain-text
  // messages — never for something received, and never for an
  // attachment (see dm.controller.js's editMessage for the matching
  // server-side check; this is UI affordance only, not the real
  // enforcement).
  // An undecryptable row is a plain, non-interactive bubble: no edit, no
  // reply, no react, no copy, no quote, no link/media handling. The same
  // fixed text as the live-path placeholder (addDmMessage, ~2528).
  const undecryptable = !!msg.undecryptable;
  const canEdit =
    own && !!messageText && !msg.has_attachment && !undecryptable;

  div.innerHTML = `
    ${avatarHtml(msg.sender_id, msg.sender_username, 'chat-avatar', false, true)}
    <div class="chat-msg-content">
      <div class="chat-meta">
        <span class="chat-sender">${escapeHtml(msg.sender_username)}</span>
        <time class="chat-time" datetime="${escapeHtml(msg.timestamp)}" title="${escapeHtml(formatFullDateTime(msg.timestamp))}">${formatTime(msg.timestamp)}</time>
        ${
          // R6.3: countdown for messages under a disappearing-message
          // timer. The text is refreshed once a minute by
          // chat/timers.js's single interval (no per-message timers);
          // rows that cross expiry are removed by chat/expiry.js's
          // watch, so this label never shows a negative value.
          msg.expires_at
            ? `<span class="chat-expiry" data-expiry-at="${Number(msg.expires_at)}" title="${escapeHtml(formatFullDateTime(msg.expires_at))}">${escapeHtml(formatCountdown(Number(msg.expires_at) - Date.now()))}</span>`
            : ''
        }
        ${
          dmIsEdited(msg)
            ? `<span class="chat-edited-flag">${t('chat.messages.edited')}</span>`
            : ''
        }
        ${dmTicksHtml(msg, own)}
      </div>
      ${undecryptable ? '' : buildReplyQuoteHtml(msg, 'dm')}
      ${isForwarded ? `<div class="chat-msg-forwarded">${t('chat.messages.forwarded')}</div>` : ''}
      ${
        pollText
          ? messageBodyHtml(pollText, { undecryptable, preview: messagePreview })
          : ''
      }
      ${messagePoll ? pollCardHtml(
        dmPollState.get(Number(msg.id)) ?? { question: pollText, options: messagePoll.options, anonymous: messagePoll.anonymous, locked: messagePoll.locked, quiz: messagePoll.quiz, correct: messagePoll.correct, votes: new Map(), voterNames: new Map() },
        { pollId: Number(msg.id), myId: currentUser?.id ?? null, scope: 'dm', isCreator: Number(msg.sender_id) === Number(currentUser?.id) }
      ) : ''}
      ${msg.has_attachment ? renderAttachment(msg, 'dm') : ''}
      ${msg.not_encrypted ? notEncryptedMarkHtml() : ''}
      <div class="chat-msg-actions" role="toolbar" aria-label="${t('chat.messages.actions_aria')}">
        <div class="chat-msg-actions-bar">
        ${undecryptable ? '' : `<button type="button" class="chat-msg-reply" title="${t('chat.messages.reply')}" aria-label="${t('chat.messages.reply')}" data-action="dm-reply-to" data-msg-id="${msg.id}">${ICONS.reply}</button>`}
        ${
          // Forward: text, attachments and polls (R3.3 extension); never
          // undecryptable or unreadable-attachment rows. Polls forward
          // with their marker intact — the receiver re-parses it.
          (messageText || msg.has_attachment) && !undecryptable && !msg.attachment_unreadable
            ? `<button type="button" class="chat-msg-forward" title="${t('chat.messages.forward')}" aria-label="${t('chat.messages.forward')}" data-action="dm-forward" data-msg-id="${msg.id}">${ICONS.forward}</button>`
            : ''
        }
        ${
          canEdit
            ? `<button type="button" class="chat-msg-edit" title="${t('chat.messages.edit')}" aria-label="${t('chat.messages.edit')}" data-action="dm-edit" data-msg-id="${msg.id}">${ICONS.edit}</button>`
            : ''
        }
        ${undecryptable ? '' : reactButtonHtml(msg, 'dm')}
        ${
          messageText && !undecryptable
            ? `<button type="button" class="chat-msg-copy" title="${t('chat.messages.copy_text')}" aria-label="${t('chat.messages.copy_text')}">${ICONS.copy}</button>`
            : ''
        }
        ${imageDownloadButtonHtml(msg, 'dm')}
        ${
          canDelete
            ? `<button type="button" class="chat-msg-delete" title="${t('chat.messages.delete')}" aria-label="${t('chat.messages.delete')}" data-action="dm-delete" data-msg-id="${msg.id}">${ICONS.trash}</button>`
            : ''
        }
        </div>
      </div>
      ${undecryptable ? '' : renderReactionsRow(msg, 'dm')}
    </div>
    <time class="chat-time chat-time-side" datetime="${escapeHtml(msg.timestamp)}" title="${escapeHtml(formatFullDateTime(msg.timestamp))}" aria-hidden="true">${formatTime(msg.timestamp)}</time>
    ${
      msg.expires_at
        ? `<span class="chat-expiry" aria-hidden="true" data-expiry-at="${Number(msg.expires_at)}" title="${escapeHtml(formatFullDateTime(msg.expires_at))}">${escapeHtml(formatCountdown(Number(msg.expires_at) - Date.now()))}</span>`
        : ''
    }
    ${dmSideStatusHtml(msg, own)}
  `;

  if (
    msg.has_attachment &&
    msg.attachment_mime &&
    msg.attachment_mime.startsWith('image/')
  ) {
    queueMicrotask(() => loadChatImage(msg.id, 'dm'));
  }

  // Text-ish attachments render as an inline preview card (see
  // media/text-preview.js); kick the fetch off the same way images
  // are kicked off, once the card is in the DOM.
  if (msg.has_attachment && isTextPreviewable(msg)) {
    queueMicrotask(() => loadTextPreview(msg, 'dm'));
  }

  mountAttachmentMedia(msg, div, 'dm');
  return div;
}

// ---------- Message actions (copy, tap-to-reveal, double-tap react, right-click menu) ----------
// One delegated click listener per #dm-messages element (the element is
// rebuilt for every conversation, so nothing accumulates). No
// per-message handlers.

async function copyDmMessageText(btn) {
  const row = btn.closest('.chat-msg');
  const msg = row ? dmEntry?.byId.get(Number(row.dataset.msgId)) : null;
  // The decrypted plain text as sent — never the rendered HTML, ids,
  // names or timestamps. A forwarded copy's marker is stripped: the
  // clipboard gets exactly what the bubble shows (preview markers too).
  const text = msg && msg.content != null
    ? pollPreviewText(splitPreviewMarker(splitForwardedText(msg.content).text).text)
    : '';
  if (!text) {
    showToast(t('chat.messages.nothing_to_copy'), 'info');
    return;
  }

  // copyText() (files/links.js) only has a non-Clipboard-API fallback
  // when given an input to select; a throwaway one keeps this working
  // where navigator.clipboard is unavailable.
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
    btn.innerHTML = ICONS.check;
    setTimeout(() => {
      if (btn.isConnected) btn.innerHTML = ICONS.copy;
    }, 1200);
  } else {
    showToast(t('chat.messages.copy_failed'), 'error');
  }
}

// Double-tap = two touch clicks on the same message this close in
// time and space. Built on `click` (not touchstart/touchend or
// dblclick): the browser emits exactly one click per tap, so a tap can
// never be counted twice, a swipe/scroll produces no click at all (and
// swipe-reply swallows the click after its own gesture), and the
// picker opens from inside a click — which the picker's own
// outside-click listener (registered a tick later) cannot see.
// .chat-msg is touch-action:pan-y, so there is no double-tap-zoom and
// no click delay: the first tap acts immediately.
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 30;

function bindDmMessageActions(container) {
  // Desktop: right-click opens the same action bar (tap-reveal.js);
  // touch keeps the tap toggle below.
  bindContextMenu(container);

  let openRow = null;
  let armTimer = 0;
  let lastTap = null; // { row, t, x, y }

  // A row's extras open on the first tap but only become tappable once
  // the double-tap window has passed (.is-actions-armed): a floating
  // toolbar that opens over the message's edge would otherwise catch
  // the second tap of a double-tap (the browser snaps taps to nearby
  // buttons) and fire Reply/Delete instead of opening the reactions.
  const setRowActions = (row, on) => {
    clearTimeout(armTimer);
    row.classList.toggle('is-actions-open', on);
    row.classList.remove('is-actions-armed');

    // Same tap that opens the action bar also reveals a grouped row's
    // timestamp/seen indicator (CSS in features/messages.css, scoped to
    // touch via hover:none) — unless the user turned that off in
    // Settings > Appearance > "Show timestamp and seen on message
    // touch" (mobile-only; see getDmTapTimestampEnabled()/theme.js).
    row.classList.toggle(
      'is-timestamp-open',
      on && getDmTapTimestampEnabled()
    );

    if (on) {
      // Opposite side of the sender, kept inside the visible list.
      placeActionBar(row, container);
      armTimer = setTimeout(() => {
        if (row.classList.contains('is-actions-open')) {
          row.classList.add('is-actions-armed');
        }
      }, DOUBLE_TAP_MS + 20);
    }
    openRow = on ? row : null;
  };

  container.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.chat-msg-copy');
    if (copyBtn && container.contains(copyBtn)) {
      e.preventDefault();
      void copyDmMessageText(copyBtn);
      return;
    }

    const delBtn = e.target.closest('[data-action="dm-delete"]');
    if (delBtn && container.contains(delBtn)) {
      void window.deleteDmMessage(Number(delBtn.dataset.msgId));
      // deliberately no `return`: the old inline handler also let the click
      // reach the tap logic below (it resets lastTap for button clicks)
    }

    if (!isTouchClick(e)) return;

    // Taps on links, buttons, media, attachments, the reply quote or
    // reaction pills belong to those controls and never count.
    if (e.target.closest(TAP_IGNORE_SELECTOR)) {
      lastTap = null;
      return;
    }
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed) {
      lastTap = null;
      return;
    }

    const row = e.target.closest('.chat-msg');
    if (openRow && openRow !== row) setRowActions(openRow, false);
    if (!row || !container.contains(row)) {
      lastTap = null;
      return;
    }

    // Double-tap on the bubble (or the long-message text card, or —
    // for a message without either — its content area) opens the SAME
    // reaction picker the React button opens, via
    // window.openReactionPicker.
    const msgId = Number(row.dataset.msgId);
    const target =
      e.target.closest('.chat-bubble, .chat-text-card') ||
      (row.querySelector('.chat-bubble, .chat-text-card')
        ? null
        : e.target.closest('.chat-msg-content'));

    if (
      target &&
      lastTap &&
      lastTap.row === row &&
      e.timeStamp - lastTap.t <= DOUBLE_TAP_MS &&
      Math.abs(e.clientX - lastTap.x) <= DOUBLE_TAP_SLOP_PX &&
      Math.abs(e.clientY - lastTap.y) <= DOUBLE_TAP_SLOP_PX
    ) {
      lastTap = null; // a third rapid tap starts a new gesture
      setRowActions(row, false);
      if (dmEntry?.byId.has(msgId) && !isEmojiPickerOpen()) {
        window.openReactionPicker('dm', msgId, target);
      }
      return;
    }

    lastTap = target
      ? { row, t: e.timeStamp, x: e.clientX, y: e.clientY }
      : null;

    // Single tap (acts immediately, no waiting for a possible second
    // tap): nothing is permanently drawn on the bubbles, so it toggles
    // the row's extra actions (React/Copy, and a grouped row's toolbar,
    // which would otherwise sit on top of the message above).
    setRowActions(row, !row.classList.contains('is-actions-open'));
  });
}

// ---------- Incoming / outgoing messages ----------
// Reached for every live row: the Socket.IO 'new-dm-message' event, the
// composer's own successful send, and held rows released after a key accept.
// One row id is processed once at a time (see dmIncoming above).
export async function addDmMessage(msg, opts = {}) {
  const currentUser = getCurrentUser();
  if (!currentUser || !msg) return;

  const peerId =
    Number(msg.sender_id) === Number(currentUser.id)
      ? Number(msg.recipient_id)
      : Number(msg.sender_id);

  if (!Number.isInteger(peerId) || peerId <= 0) {
    console.error('Invalid DM peer ID:', msg);
    return;
  }

  // R4.1, defence in depth: the server refuses DM sends into a block
  // and never delivers them (dm.controller.js's generic 404 and
  // socket.service.js's delivery guard), so this normally never
  // fires — it covers a stale client-side block list or any future
  // delivery path. Only INBOUND events from a blocked sender are
  // dropped: a message this user sent themselves must still land
  // (blocking never hides the blocker's own outgoing messages).
  if (
    Number(msg.sender_id) !== Number(currentUser.id) &&
    isBlocked(peerId)
  ) {
    return;
  }

  // Optimistic-send swap: when this message was the confirmation of an
  // optimistic "sending…" row, that row's key comes in here so the
  // placeholder can be replaced in place (send order preserved) instead
  // of the message landing at the bottom next to it.
  const replacePendingKey =
    opts.replacePendingKey != null
      ? String(opts.replacePendingKey)
      : null;

  // R6.3: a row that arrives already expired (clock skew, or a very
  // late delivery) is never cached, drawn or notified about — the
  // server sweeper deletes it and its delete event would be a no-op
  // here. Same early-return shape as the block check above; if an
  // optimistic send's confirmation ever arrives already expired, the
  // placeholder is dropped so it does not stay stuck on "Sending…".
  if (isMessageExpired(msg)) {
    if (replacePendingKey) dropPendingDmRow(replacePendingKey);
    return;
  }

  // The other delivery of this row is already being processed: wait for it
  // instead of decrypting and inserting the same message a second time.
  const incomingKey = `${peerId}:${msg.id}`;
  const running = dmIncoming.get(incomingKey);
  if (running) {
    await running;
    // The winning delivery may have been the socket echo (no pending
    // key of its own) — either way, the row this call represents is
    // on screen and the placeholder has to go.
    if (replacePendingKey) dropPendingDmRow(replacePendingKey);
    return;
  }

  // Registered synchronously, before the first await below, so a second
  // delivery arriving while this one decrypts always finds it.
  let finishIncoming;
  const incoming = new Promise((resolve) => { finishIncoming = resolve; });
  dmIncoming.set(incomingKey, incoming);

  try {
    const entry = getOrCreateDmCacheEntry(
      peerId,
      dmActivePeer?.id === peerId ? dmActivePeer.username : undefined
    );

    if (entry.ids.has(msg.id)) {
      // Duplicate arrival — typically the socket echo beating the HTTP
      // response. The real row is already on screen; the only thing left
      // to do is drop the optimistic row this message replaced.
      if (replacePendingKey) dropPendingDmRow(replacePendingKey);
      return;
    }

    let decrypted;
    try {
      decrypted = await decryptLiveDmMessage(msg);
    } catch (e) {
      console.error(`Failed to process DM ${msg.id}:`, e);

      /*
       * IMPORTANT:
       * Failed encrypted messages are NOT inserted into the normal
       * message cache and are NOT passed to buildDmMessageEl().
       *
       * This prevents ciphertext from ever reaching .chat-bubble.
       */
      const isActiveConversation =
        dmActivePeer && Number(dmActivePeer.id) === peerId;

      if (isActiveConversation) {
        const container = document.getElementById('dm-messages');

        if (container) {
          const errorEl = document.createElement('div');
          errorEl.className = 'chat-msg';
          errorEl.dataset.msgId = msg.id;

          errorEl.innerHTML = `
            <div class="chat-msg-content">
              <div class="chat-bubble">${t('chat.dm.unable_to_decrypt')}</div>
            </div>
          `;

          const emptyEl = container.querySelector('.empty-state');
          if (emptyEl) container.innerHTML = '';

          // This message failed to decrypt — the optimistic row for
          // it must not stay stuck on "Sending…".
          if (replacePendingKey) dropPendingDmRow(replacePendingKey);

          container.appendChild(errorEl);
        }
      } else if (replacePendingKey) {
        dropPendingDmRow(replacePendingKey);
      }

      return;
    }

    // Held by the key-change guard: the raw row is kept in dm-key-trust.js and
    // released once the user accepts the new key, so nothing is lost.
    if (decrypted === null) {
      if (replacePendingKey) dropPendingDmRow(replacePendingKey);
      return;
    }

    // The cache was reset (logout) while this row was being decrypted.
    if (dmCache.get(peerId) !== entry) return;

    // Re-checked AFTER the await: a history load or a resync may have put this
    // very row into the cache while it was being decrypted. It is the same
    // message, already accounted for (and already drawn, if the thread is open)
    // - inserting it again is exactly the duplicate this guards against.
    if (entry.ids.has(msg.id)) {
      if (replacePendingKey) dropPendingDmRow(replacePendingKey);
      return;
    }

    putDmMessage(entry, decrypted);

    const isActiveConversation =
      dmActivePeer && Number(dmActivePeer.id) === peerId;

    // A row hidden for having nothing sealed announces nothing: a server must not be
    // able to make the user's device ring for words it will never show them.
    if (!decrypted.undecryptable) {
      // Decision + platform dispatch for a system notification lives
      // entirely in notification-manager.js. It already knows how to
      // ignore the current user's own messages, so it's safe to call
      // unconditionally here rather than threading a "was this from
      // the socket" flag through — the composer's own optimistic-add
      // path lands here too, and is simply a no-op for that module.
      maybeNotifyDM(decrypted, isActiveConversation);

      // R7.3: announce incoming messages (never own).
      announceIncoming({
        senderName: decrypted.sender_username,
        text: typeof decrypted.content === 'string' ? decrypted.content : '',
        own: Number(decrypted.sender_id) === Number(currentUser.id),
      });

      // In-app "message received" sound. addDmMessage() is only reached
      // for live messages (the Socket.IO 'new-dm-message' event and the
      // composer's own send) — initial load, history sync and pagination
      // fill the cache directly and never come through here. Reaching this
      // point also means the message passed the entry.ids dedupe above and
      // decrypted successfully; the manager additionally dedupes by id to
      // cover two concurrent calls racing past that check.
      if (Number(decrypted.sender_id) !== Number(currentUser.id)
          && !isMuted('dm', peerId)) {
        messageSoundManager.playReceived(decrypted.id);
      }
    }

    if (!isActiveConversation) {
      // Arrived while this thread is closed: remember where the unread
      // run starts so the marker is drawn when the thread is opened.
      if (
        entry.unreadFromId == null &&
        Number(decrypted.sender_id) !== Number(currentUser.id)
      ) {
        entry.unreadFromId = decrypted.id;
      }
      return;
    }

    // This message just arrived while its conversation is the one the
    // user is actively viewing — the recipient has, in effect, already
    // read it. Tell the server now rather than waiting for the thread
    // to be closed and reopened (openDmConversation()'s call to
    // syncDmMessagesSince() below is the only other place that does
    // this, which is exactly why it previously only ever caught up on
    // reopen). Skipped for our own outgoing messages, which don't need
    // marking read against our own inbox.
    if (Number(decrypted.sender_id) !== Number(currentUser.id)) {
      void markActiveConversationReadLive(peerId);
    }

    const container = document.getElementById('dm-messages');
    if (!container) return;

    if (container.querySelector(`.chat-msg[data-msg-id="${msg.id}"]`)) {
      if (replacePendingKey) dropPendingDmRow(replacePendingKey);
      return;
    }

    refreshDmPollState(entry);
    const el = buildDmMessageEl(decrypted, currentUser);
    // New-message entrance — only for a message arriving/sent live
    // here, never the initial history load, so scrollback never
    // animates in all at once.
    el.classList.add('msg-enter');
    const emptyEl = container.querySelector('.empty-state');
    if (emptyEl) container.innerHTML = '';

    // `entry.messages` already ends with this message; the one before it
    // is what it may group with / get a date separator against.
    const prevMsg =
      entry.messages.length > 1
        ? entry.messages[entry.messages.length - 2]
        : null;
    const lastEl = container.lastElementChild;

    // Optimistic-send swap: the confirmed message replaces its
    // "sending…" placeholder IN PLACE, so a batch of sends whose server
    // confirmations land out of order still comes back in the order
    // they were sent. The row above the placeholder is what the new
    // message groups with / gets a date separator against — the
    // placeholder itself is not part of any group.
    const pendingRow = replacePendingKey
      ? findPendingDmRow(replacePendingKey)
      : null;

    if (pendingRow && pendingRow.parentElement === container) {
      dmPendingSends.delete(replacePendingKey);

      const prevRowEl = previousMessageRow(pendingRow);
      createLayoutBuilder(container, {
        prevMsg:
          prevRowEl && prevRowEl.dataset.msgId != null
            ? entry.byId.get(Number(prevRowEl.dataset.msgId)) ?? null
            : prevMsg,
        prevEl: prevRowEl,
        anchorEl: pendingRow,
        boundaryId: null,
        myId: currentUserId()
      }).add(decrypted, el);

      pendingRow.remove();
    } else {
      createLayoutBuilder(container, {
        prevMsg,
        prevEl:
          lastEl && prevMsg && lastEl.dataset?.msgId === String(prevMsg.id)
            ? lastEl
            : null,
        boundaryId: null,
        myId: currentUserId()
      }).add(decrypted, el);
    }

    // R6.8: a vote updates its poll card in place.
    const liveVote = typeof decrypted.content === 'string' ? parseVoteMarker(decrypted.content) : null;
    if (liveVote) {
      const pollMsg = entry.byId.get(liveVote.pollId);
      const old = container.querySelector(`:scope > .chat-msg[data-msg-id="${liveVote.pollId}"]`);
      if (pollMsg && old) old.replaceWith(buildDmMessageEl(pollMsg, currentUser));
    }

    const isOwnMessage = Number(msg.sender_id) === Number(currentUser.id);
    const wasAtBottom = dmEntry ? dmEntry.atBottom : true;

    if (isOwnMessage) {
      const pinDmToBottom = () => {
        if (
          dmEntry !== entry ||
          !container.isConnected ||
          !container.querySelector(
            `.chat-msg[data-msg-id="${msg.id}"]`
          )
        ) {
          return;
        }

        container.scrollTop = container.scrollHeight;
        dmEntry.atBottom = true;
        refreshJumpToLatestButton();
      };

      // One's own message always lands at the bottom — pin synchronously
      // so the optimistic swap (a clamped pending preview replaced by the
      // full-height confirmed bubble) never shows an un-pinned
      // intermediate frame, then re-measure on the second frame: for
      // attachments and voice the composer clears its staged chips and
      // input AFTER onMessage() resolves (composer.js sendOnce), so the
      // composer shrinks and this container grows a beat after the
      // message is appended. A scroll measured in this frame is stale by
      // exactly that much; by the second frame that settle has landed,
      // and the scroll handler has settled the atBottom flag for any
      // scrolling the user did meanwhile. An own message is still
      // scrolled to the bottom regardless (the user sent it).
      pinDmToBottom();
      requestAnimationFrame(() => {
        requestAnimationFrame(pinDmToBottom);
      });
    } else if (wasAtBottom) {
      container.scrollTop = container.scrollHeight;
      if (dmEntry) dmEntry.atBottom = true;
      refreshJumpToLatestButton();
    } else {
      // User is reading scrollback — leave their position alone (don't
      // forcibly scroll them down) but flag the jump-to-latest button so
      // they know something new arrived below.
      document.getElementById('dm-jump-latest')?.classList.add('has-new');
    }
  } finally {
    if (dmIncoming.get(incomingKey) === incoming) dmIncoming.delete(incomingKey);
    finishIncoming();
  }
}

// ---------- Read receipts ----------
// Received via the 'dm-messages-seen' socket event (core/socket.js) —
// only ever describes messages *we* sent to `reader_id`, so there is
// no sender/recipient ambiguity to resolve here.
export function markDmMessagesSeen({ reader_id, message_ids, seen_at }) {
  const peerId = Number(reader_id);
  const entry = dmCache.get(peerId);
  if (!entry) return;

  let changedIds = [];
  for (const id of message_ids) {
    const msg = entry.byId.get(Number(id));
    if (msg && !msg.seen_at) {
      msg.seen_at = seen_at || new Date().toISOString();
      changedIds.push(msg.id);
    }
  }
  if (changedIds.length === 0) return;

  const isActiveConversation = dmActivePeer && Number(dmActivePeer.id) === peerId;
  if (!isActiveConversation) return;

  const container = document.getElementById('dm-messages');
  if (!container) return;

  for (const id of changedIds) {
    const row = container.querySelector(`.chat-msg[data-msg-id="${id}"]`);
    if (!row) continue;
    row.querySelectorAll('.dm-ticks').forEach((ticksEl) => {
      ticksEl.classList.add('seen');
      ticksEl.innerHTML = ICONS.checkDouble;
      ticksEl.title = 'Read';
      ticksEl.setAttribute('aria-label', 'Read');
    });
  }
}

// ---------- Edit message ----------
// Received both from the composer's own successful PATCH (onEdit
// config above) and from the 'dm-message-edited' socket event (see
// core/socket.js) — same server row shape either way, so one
// function handles both: decrypt the new content, patch the cache
// entry in place (never remove-and-reinsert — this is the same
// message, not a new one) and, if its conversation is open, update
// the existing DOM row's bubble text and "edited" flag without
// moving or re-animating the row.
export async function updateDmMessage(msg) {
  const currentUser = getCurrentUser();
  if (!currentUser) return;

  const peerId =
    Number(msg.sender_id) === Number(currentUser.id)
      ? Number(msg.recipient_id)
      : Number(msg.sender_id);

  if (!Number.isInteger(peerId) || peerId <= 0) {
    console.error('Invalid DM peer ID:', msg);
    return;
  }

  const entry = dmCache.get(peerId);
  // Nothing to update if we never had this conversation/message
  // cached — can legitimately happen for a stale/out-of-order event.
  if (!entry || !entry.byId.has(msg.id)) return;

  // An edit is always new and the composer seals every one, so this is never history.
  // What is on screen stays as it is.
  if (isUnencryptedDmRow(msg)) {
    console.warn(`Ignoring an edit of DM ${msg.id} that is not encrypted`);
    return;
  }

  // R6.3: expired rows are never drawn, and the sweeper deletes them
  // moments later — an edit that lands after expiry is moot. Neither
  // the cache nor the DOM is touched.
  if (isMessageExpired(msg)) return;

  let decrypted;
  try {
    decrypted = await decryptDmMessage(msg);
  } catch (e) {
    console.error(`Failed to process edited DM ${msg.id}:`, e);
    return;
  }

  // Held by the key-change guard; see addDmMessage().
  if (decrypted === null) {
    return;
  }

  entry.byId.set(msg.id, decrypted);
  const idx = entry.messages.findIndex((m) => m.id === msg.id);
  if (idx !== -1) entry.messages[idx] = decrypted;

  const isActiveConversation = dmActivePeer && Number(dmActivePeer.id) === peerId;
  if (!isActiveConversation) return;

  const container = document.getElementById('dm-messages');
  if (!container) return;

  const row = container.querySelector(`.chat-msg[data-msg-id="${msg.id}"]`);
  if (!row) return;

  // An edit can move the message across the long-message threshold
  // (bubble <-> .chat-text-card), so swap the whole body element
  // instead of only rewriting a bubble's innerHTML.
  const body = row.querySelector('.chat-bubble, .chat-text-card');
  const text = decrypted.content == null ? '' : String(decrypted.content);
  if (body) {
    body.outerHTML = messageBodyHtml(text);
  }

  // Someone edited an old unencrypted row of theirs: it is sealed now.
  row.querySelector('.dm-not-encrypted')?.remove();

  const edited = dmIsEdited(decrypted);
  const meta = row.querySelector('.chat-meta');
  if (meta && edited && !meta.querySelector('.chat-edited-flag')) {
    const flag = document.createElement('span');
    flag.className = 'chat-edited-flag';
    flag.textContent = 'Edited';
    const timeEl = meta.querySelector('.chat-time');
    if (timeEl) {
      timeEl.insertAdjacentElement('afterend', flag);
    } else {
      meta.appendChild(flag);
    }
  }

  // Side metadata (hover/tap column) for grouped messages: put
  // "Edited" inside the side status container, right before the read
  // ticks, for whoever is looking (sender and recipient). This does
  // not depend on the row being grouped at this moment — the CSS only
  // reveals the container for grouped rows, so it is harmless otherwise.
  if (edited && !row.querySelector('.chat-edited-flag-side')) {
    let status = row.querySelector(':scope > .dm-side-status');
    if (!status) {
      status = document.createElement('span');
      status.className = 'dm-side-status';
      status.setAttribute('aria-hidden', 'true');
      row.appendChild(status);
    }
    const sideFlag = document.createElement('span');
    sideFlag.className = 'chat-edited-flag chat-edited-flag-side';
    sideFlag.textContent = 'Edited';
    status.insertBefore(sideFlag, status.firstChild);
  }

  // A v2 row edited after the switch starts a new v3 msgId at revision 0;
  // the old unauthenticated marker must not linger on now-v3 content.
  if (!edited) {
    row.querySelectorAll('.chat-edited-flag').forEach((el) => el.remove());
  }
}

// ---------- Delete message ----------
// Remove a message from cache, derived data and the DOM.
//
// `opts.keepInCache` is the disappearing-messages (R6.3) variant used
// by the minute watch when a row crosses expiry locally: derived data
// and the rendered row still go (same animation, same purges), but
// the cache bookkeeping is skipped — the row stays in ids/byId/
// messages until the server's delete event calls removeDmMessage()
// without the flag and retires it for good.
export function removeDmMessage(id, opts = {}) {
  const keepInCache = Boolean(opts.keepInCache);
  for (const entry of dmCache.values()) {
    const idx = entry.messages.findIndex((m) => m.id === id);
    if (idx === -1 && !entry.ids.has(id)) continue;

    if (!keepInCache) {
      entry.ids.delete(id);
      entry.byId.delete(id);
      if (idx !== -1) entry.messages.splice(idx, 1);
    }

    // The boundary message itself was deleted (or expired locally and
    // is waiting on the server event): it moves to the next unread
    // message from the peer (everything after it is unread too), or
    // disappears if there is none. Expired rows never hold the
    // boundary — they are hidden, so they cannot mark anything unread.
    if (entry.unreadFromId === id) {
      const me = currentUserId();
      const rest =
        idx === -1
          ? []
          : keepInCache
            ? entry.messages.slice(idx + 1)
            : entry.messages;
      const next = rest.find(
        (m) => Number(m.sender_id) !== me && !isMessageExpired(m)
      );
      entry.unreadFromId = next ? next.id : null;
    }
  }

  revokeAttachmentImage(id, 'dm');
  forgetAttachmentSecret('dm', id);
  // The voice envelope is derived from the decrypted audio: it goes with it.
  forgetVoiceWaveform(voiceWaveformKey('dm', id));

  const container = document.getElementById('dm-messages');
  if (!container) return;

  const el = container.querySelector(`.chat-msg[data-msg-id="${id}"]`);
  if (!el) return;

  cleanupImageUrls(el, 'dm');
  revokeMediaPlayerBlobUrls(el);

  // Rows around the one being removed, found before it leaves the DOM.
  const siblingRow = (start, dir) => {
    let n = start[dir];
    while (n && !n.classList.contains('chat-msg')) n = n[dir];
    return n;
  };
  const prevEl = siblingRow(el, 'previousElementSibling');
  const nextEl = siblingRow(el, 'nextElementSibling');

  animateRemoval(el, () => {
    if (dmEntry && (prevEl || nextEl)) {
      const lookup = dmMsgOfRow;
      const nextMsg = lookup(nextEl);
      if (nextEl && nextMsg) {
        repairSeam({
          prevMsg: lookup(prevEl),
          prevEl,
          nextMsg,
          nextEl,
          boundaryId: dmEntry.unreadFromId,
          myId: currentUserId(),
          msgOf: dmMsgOfRow
        });
      } else if (prevEl) {
        repairSeam({ prevEl, nextEl: null });
      }
    }
    if (!container.querySelector('.chat-msg')) {
      container.innerHTML = emptyState(
        ICONS.mail,
        t('chat.messages.no_messages'),
        dmActivePeer ? t('chat.dm.say_hello', { name: dmActivePeer.username }) : ''
      );
    }
  });
}

// R6.3: the minute watch (public/js/chat/expiry.js) calls this. Expired
// rows of the MOUNTED conversation go through removeDmMessage with
// keepInCache — derived data purged, rendered row removed with the
// same animation a deletion gets — while the cache row waits for the
// server's delete event. Inert between threads (dmEntry is null when no
// conversation is open, and wire:logout nulls it).
registerExpirySweep(() => {
  if (!dmActivePeer) return;
  const entry = dmEntry;
  if (!entry) return;
  for (const msg of [...entry.messages]) {
    if (isMessageExpired(msg)) removeDmMessage(msg.id, { keepInCache: true });
  }
});

// ---------- Emoji ----------
window.openDmEmojiPicker = function (triggerEl) {
  const input = document.getElementById('dm-input');
  if (!input) return;
  openEmojiPicker({
    anchorEl: triggerEl,
    onSelect: (char) => insertAtCursor(input, char),
  });
};

// ---------- Reply ----------
window.replyToDmMessage = function (id) {
  const msg = dmEntry?.byId.get(id);
  if (!msg || !dmComposer) return;
  dmComposer.setReplyTo(buildReplyPreview(msg));
};

// ---------- Edit ----------
window.editDmMessage = function (id) {
  const currentUser = getCurrentUser();
  const msg = dmEntry?.byId.get(id);
  if (!msg || !dmComposer || !currentUser) return;

  // Defense in depth — buildDmMessageEl already only renders this
  // button for own, non-attachment, non-empty messages, but the
  // handler doesn't trust the DOM/onclick argument alone.
  if (Number(msg.sender_id) !== Number(currentUser.id)) return;
  if (msg.has_attachment) return;
  if (!msg.content) return;

  dmEditingReplyToId = (msg.reply_to_id == null || msg.reply_to_id === '')
    ? 0
    : Number(msg.reply_to_id);
  // Only an opened v3 row supplies the msgId/revision chain to continue.
  // A row without retained state starts a new v3 msgId at revision 0
  // (dmEditSendOptions); refused v2 rows render no edit affordance at all.
  dmEditingEnvelopeState = msg.dm_envelope && msg.dm_envelope.version === 3
    ? {
        version: 3,
        msgIdHex: msg.dm_envelope.msgIdHex,
        revision: msg.dm_envelope.revision,
      }
    : null;
  dmComposer.setEditMessage(msg);
};

// ---------- Delete ----------
window.deleteDmMessage = async function (id) {
  if (!(await showConfirm(t('chat.messages.delete_confirm'), { title: t('chat.messages.delete') }))) {
    return;
  }
  try {
    await api(`/api/dm/messages/${id}`, { method: 'DELETE' });
    removeDmMessage(id);
  } catch (e) {
    showToast(e.message, 'error');
  }
};

// ---------- Block / unblock (R4.1) ----------
// Header toggle for the open thread. Blocking asks for confirmation
// (it is the action with consequences); unblocking does not — its end
// state, "not blocked", needs no confirmation, and a confirm dialog
// that could only be answered with "no" would be noise. Both paths
// refresh core/blocks.js, whose wire:blocks-changed event drives the
// button label, the picker filter and the group repaint.
window.toggleDmBlock = async function () {
  const peer = dmActivePeer;
  if (!peer || !Number.isInteger(Number(peer.id))) return;

  const peerId = Number(peer.id);
  const username = peer.username;

  try {
    if (isBlocked(peerId)) {
      await api(`/api/blocks/${peerId}`, {
        method: 'DELETE',
      });

      await loadBlocks();
      showToast(t('ui.blocked.unblocked', { name: username }), 'success');
      return;
    }

    const confirmed = await showConfirm(
      t('ui.blocked.confirm_body', { name: username }),
      {
        title: t('ui.blocked.confirm_title', { name: username }),
        confirmText: t('ui.blocked.block'),
        cancelText: t('ui.confirm.cancel'),
        danger: true,
      }
    );

    if (!confirmed) return;

    await api('/api/blocks', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ user_id: peerId }),
    });

    await loadBlocks();
    showToast(t('ui.blocked.blocked', { name: username }), 'success');
  } catch (e) {
    showToast(e.message || t('ui.action_failed'), 'error');
  }
};

// R4.2: open the report dialog for the peer currently open. The
// dialog is the confirmation step itself (D4): it shows exactly what
// will be sent — reason + the reporter's own optional text — and
// nothing is submitted until that form is explicitly submitted.
window.reportDmUser = function () {
  const peer = dmActivePeer;
  if (!peer || !Number.isInteger(Number(peer.id))) return;

  openReportUserDialog(peer.id, peer.username);
};

// ---------- Send message ----------
window.sendDm = function () {
  if (dmComposer) dmComposer.send();
};

// ---------- Drag and drop ----------
export function uploadDmFiles(fileList) {
  if (!dmActivePeer || !dmComposer) {
    showToast(t('chat.open_conversation_first'), 'error');
    return;
  }
  dmComposer.addFiles(fileList);
}

// ---------- Saved messages (R6.7) ----------

// Save an already-decrypted message to Saved messages (decision D5):
// re-encrypt its plaintext with the sender's own identity key and POST
// the normal v3 envelope to yourself. Text messages only — the button
// in the action bar carries the same attachment restriction forwarding
// has, and this function refuses anything without text as a backstop.
// Throws nothing: failures surface as the error toast, matching every
// other send path in this module.
export async function saveDmMessage(msg) {
  const text = String(msg?.content ?? '').trim();
  if (!text) return;

  const me = currentUserId();
  if (!me || me <= 0) return;

  try {
    // encryptDmText takes positional (senderId, recipientId) — sending to
    // yourself means both are your own id, which is exactly what the v3
    // pipeline expects for a self-conversation.
    const result = await encryptDmText(text, me, me);
    await api('/api/dm/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient_id: me,
        content: result.content,
      }),
    });

    // The echo lands in this very conversation through the sender-room
    // emit (emitNewDirectMessage), which re-runs loadDmConversations;
    // confirm it landed so the action feels immediate even if the
    // socket is down.
    showToast(t('chat.dm.saved_confirmation'), 'success');
  } catch (e) {
    showToast(t('chat.messages.failed_to_send'), 'error');
  }
}

// ---------- Paste image ----------
function wirePasteImage(inputId, addFn) {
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
        const file = new File([blob], `pasted-${Date.now()}.${ext}`, {
          type: item.type,
        });
        addFn(file);
        return;
      }
    }
  });
}

registerActions({
  'dm-close-new-picker': () => window.closeNewDmPicker(),
  'dm-back-from-thread': () => window.backFromDmThread(),
  'dm-search': () => openThreadSearch(),
  'dm-toggle-block': () => window.toggleDmBlock(),
  'dm-report': () => window.reportDmUser(),
  'dm-open-profile-card': (el) => {
    const id = Number(el.dataset.peerId);
    if (!Number.isFinite(id)) return;
    window.openProfileCard(id);
  },
  'dm-jump-to-latest': () => window.dmJumpToLatest(),
  'dm-attach': () => {
    document.getElementById('dm-file-input')?.click();
  },
  'dm-open-emoji-picker': (el) => {
    window.openDmEmojiPicker(el);
  },

  'dm-reply-to': (el) => {
    const id = Number(el.dataset.msgId);
    if (!Number.isFinite(id)) return;
    window.replyToDmMessage(id);
  },
  'dm-forward': (el) => {
    const id = Number(el.dataset.msgId);
    if (!Number.isFinite(id)) return;
    const msg = dmEntry?.byId.get(id);
    if (!msg) return;
    void openForwardPicker(msg, 'dm');
  },
  'dm-edit': (el) => {
    const id = Number(el.dataset.msgId);
    if (!Number.isFinite(id)) return;
    window.editDmMessage(id);
  },
});
