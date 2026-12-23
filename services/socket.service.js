let ioInstance = null;

const { sendDmPush, sendGroupPush } = require('./push.service');
const { isBlocked } = require('./block.service');

function setIo(io) {
  ioInstance = io;
}

function getIo() {
  if (!ioInstance) {
    throw new Error('Socket.IO has not been initialized.');
  }

  return ioInstance;
}

function emit(room, event, payload) {
  getIo()
    .to(room)
    .emit(event, payload);
}

// Disconnect every live socket belonging to the given user (the
// `user:${userId}` room). Called after a password change bumps
// users.token_version so that old sessions are forcefully revoked;
// the client must reconnect with the fresh token.
function disconnectUserSockets(userId) {
  const io = getIo();

  io.in(`user:${userId}`).disconnectSockets(true);
}

// Disconnect only the sockets of one session (the `session:<sid>` room
// joined at connect, see config/socket.js). Used when a single session
// is revoked so the user's other devices keep working.
function disconnectSessionSockets(sid) {
  if (!sid || typeof sid !== 'string') return;
  try {
    getIo().in(`session:${sid}`).disconnectSockets(true);
  } catch {
    // Socket.IO not initialised yet — nothing to disconnect.
  }
}

function emitNewDirectMessage(message) {
  // R4.1, defence in depth: the DM send paths already refuse sends
  // into a block (dm.controller.js answers with the generic 'User not
  // found' 404), so this guard should never fire on its own — it
  // covers any future delivery path that reaches a DM row. The
  // recipient's room gets nothing (and no push) when the recipient
  // has blocked the sender; the sender's own room still gets the echo
  // (blocking never hides a message the blocker themselves sent).
  const blockedRecipient = isBlocked(
    message.recipient_id,
    message.sender_id
  );

  emit(
    `user:${message.sender_id}`,
    'new-dm-message',
    message
  );

  if (!blockedRecipient) {
    emit(
      `user:${message.recipient_id}`,
      'new-dm-message',
      message
    );

    // Fire-and-forget: an FCM push (for the recipient's backgrounded/
    // killed Android devices — see services/push.service.js) is
    // additional delivery alongside the Socket.IO emit above, never a
    // replacement for it, and must never delay or break it. Whether a
    // sender should also get a push on their own other devices isn't
    // needed here — sendDmPush only ever looks up tokens for
    // message.recipient_id.
    //
    // Roadmap R6.7 (docs/SAVED_MESSAGES_DESIGN.md): a saved message is
    // sent to yourself, so recipient_id === sender_id — a lock-screen
    // notification about your own message is noise, and your other
    // devices pick the message up from the conversations list on the
    // next load. Suppress the push for self-conversations.
    if (
      Number(message.recipient_id) !== Number(message.sender_id)
    ) {
      sendDmPush(message).catch((e) => {
        console.error('[Push] sendDmPush threw:', e.message);
      });
    }
  }
}

// Read receipts ("seen" ticks) — told only to the original sender
// (the one whose messages just got read), never broadcast, and only
// ever called by dm.controller.js when markRead() actually found
// unread messages AND the reader currently has "Send Read Receipts"
// enabled. See services/dm.service.js's markRead for why this can
// never fire for a message read while the setting was off.
function emitDmMessagesSeen({ sender_id, reader_id, message_ids, seen_at }) {
  emit(
    `user:${sender_id}`,
    'dm-messages-seen',
    { reader_id, message_ids, seen_at }
  );
}

function emitDirectMessageDeleted(message) {
  emit(
    `user:${message.sender_id}`,
    'dm-message-deleted',
    message
  );

  emit(
    `user:${message.recipient_id}`,
    'dm-message-deleted',
    message
  );
}

// Same fan-out as emitDirectMessageDeleted above: both participants
// need the update (the sender to see their own edit reflected back,
// the recipient to get the new content in realtime), and the payload
// is a full findDmMessageWithUser() row, so the recipient has
// everything needed to decrypt it the same way any other incoming
// DM is decrypted — no separate "edit payload" shape.
function emitDirectMessageEdited(message) {
  emit(
    `user:${message.sender_id}`,
    'dm-message-edited',
    message
  );

  emit(
    `user:${message.recipient_id}`,
    'dm-message-edited',
    message
  );
}

function emitDirectReactionUpdate(message) {
  emit(
    `user:${message.sender_id}`,
    'dm-reaction-update',
    message
  );

  emit(
    `user:${message.recipient_id}`,
    'dm-reaction-update',
    message
  );
}

// Profile picture/banner changes need to reach *every* connected
// client, not just a DM pair or the chat participants - the changed
// user's avatar/banner can be visible anywhere in the UI (DM headers,
// profile cards, conversation lists, chat messages, etc.), for anyone
// currently online. 'chat' is the one room every authenticated socket
// already joins on connect (see config/socket.js), so it doubles as
// the app's general-broadcast room - the same room presence:online/
// presence:offline already use for the same reason.
function emitProfileAvatarUpdate(userId) {
  emit(
    'chat',
    'profile:avatar-updated',
    { user_id: userId }
  );
}

function emitProfileBannerUpdate(userId) {
  emit(
    'chat',
    'profile:banner-updated',
    { user_id: userId }
  );
}

// ---------------------------------------------------------------
// Groups
// ---------------------------------------------------------------
//
// Unlike chat's single shared 'chat' room, a group has no room every
// member is guaranteed to already be in — group.socket.js joins a
// per-group room (`group:<id>`) only once a client explicitly says
// it's viewing that group. Emitting to `user:<id>` for every current
// member instead means these events reach every one of that user's
// tabs/devices regardless of whether they currently have the group
// thread open — membership changes and KDM delivery in particular
// need to reach a device even when the group isn't the active view.
function emitToUsers(userIds, event, payload) {
  const io = getIo();
  for (const userId of userIds) {
    io.to(`user:${userId}`).emit(event, payload);
  }
}

// A removed member's sockets must leave the group's Socket.IO room, or they
// keep receiving room broadcasts (typing events) for a group they no longer
// belong to. Membership is re-checked on join/emit, but an already-joined
// socket stays in the room until told otherwise.
function removeUserFromGroupRoom(userId, groupId) {
  getIo().in(`user:${userId}`).socketsLeave(`group:${groupId}`);
}

function emitNewGroupMessage(groupId, message, memberUserIds) {
  emitToUsers(memberUserIds, 'new-group-message', message);

  // Fire-and-forget group FCM push (roadmap R2.3): additional
  // delivery alongside the Socket.IO emits above, never a replacement
  // for it, never delaying or breaking it. The member list includes
  // the sender; sendGroupPush excludes them and skips members who
  // muted this group (server-side, since a backgrounded/killed app
  // has no client around to decide). Inert without Firebase Admin
  // credentials, exactly like sendDmPush above.
  sendGroupPush({ groupId, message, memberUserIds }).catch((e) => {
    console.error('[Push] sendGroupPush threw:', e.message);
  });
}

function emitGroupMessageDeleted(groupId, payload, memberUserIds) {
  emitToUsers(memberUserIds, 'group-message-deleted', payload);
}

function emitGroupReactionUpdate(groupId, payload, memberUserIds) {
  emitToUsers(memberUserIds, 'group-reaction-update', payload);
}

// notifyUserIds intentionally includes anyone who just left/was
// removed, in addition to remaining members — a departing member's
// other devices still need to know they no longer belong (e.g. to
// stop trying to decrypt/rotate for a group they've left), even
// though they won't receive anything sent to the group afterward.
function emitGroupMembershipChanged(groupId, payload, notifyUserIds) {
  emitToUsers(notifyUserIds, 'group:membership-changed', {
    group_id: groupId,
    ...payload,
  });
}

// Carries no key material — just tells the named recipients' other
// devices "you have undelivered KDMs, go drain your mailbox" (see
// controllers/groups.controller.js's drainKdmsHandler). Delivering
// the actual wrapped_key only ever happens over the authenticated
// REST drain endpoint, never over the socket itself.
function emitGroupKdmDelivered(groupId, recipientUserIds) {
  emitToUsers(recipientUserIds, 'group:kdm-delivered', { group_id: groupId });
}

function emitGroupUpdated(memberUserIds, payload) {
  emitToUsers(memberUserIds, 'group:updated', payload);
}

// Roadmap R6.9 (docs/GROUP_INVITES_DESIGN.md): a pending join request
// arrived for a group. Emitted to the group's ELEVATED members only —
// plain members have no approval surface, and telling them would leak
// who is trying to get in. Metadata only (D4-style): ids + requester
// username, never anything about the requester's account beyond what
// group membership rows already show.
function emitGroupJoinRequest(memberUserIds, payload) {
  emitToUsers(memberUserIds, 'group:join-request', payload);
}

// Roadmap R6.3: a conversation's disappearing-message timer changed.
// userIds is whoever should re-render the setting — both DM
// participants, or every current group member (same fan-out shape as
// emitGroupMessageDeleted). Payload: {kind, conversationId, ttlMs,
// changedBy, changedByName} — no message content.
function emitConversationTimerUpdated(payload, userIds) {
  emitToUsers(userIds, 'conversation-timer-updated', payload);
}

// After an account deletion handed owned groups on (see
// groups.service.js prepareOwnedGroupsForUserDeletion): tell each
// surviving group that the member is gone (clients rotate Sender Keys on
// 'removed') and who the new owner is (clients refresh roles). A group that
// was deleted outright has no one left to tell.
function emitGroupChangesAfterUserDeletion(groupChanges, deletedUserId, byUserId) {
  for (const change of groupChanges) {
    if (change.groupDeleted) continue;

    emitGroupMembershipChanged(change.groupId, {
      type: 'removed',
      user_id: deletedUserId,
      by_user_id: byUserId,
      self_initiated: false,
    }, change.remaining);

    if (change.successorId) {
      emitGroupMembershipChanged(change.groupId, {
        type: 'ownership_transferred',
        old_owner_id: deletedUserId,
        new_owner_id: change.successorId,
        by_user_id: byUserId,
        automatic: true,
      }, change.remaining);
    }
  }
}

module.exports = {
  setIo,
  getIo,
  emit,
  emitNewDirectMessage,
  emitDirectMessageDeleted,
  emitDirectMessageEdited,
  emitDmMessagesSeen,
  emitDirectReactionUpdate,
  emitProfileAvatarUpdate,
  emitProfileBannerUpdate,
  emitNewGroupMessage,
  emitGroupMessageDeleted,
  emitGroupReactionUpdate,
  emitGroupMembershipChanged,
  removeUserFromGroupRoom,
  emitGroupKdmDelivered,
  emitGroupUpdated,
  emitGroupJoinRequest,
  emitConversationTimerUpdated,
  emitGroupChangesAfterUserDeletion,
  disconnectUserSockets,
  disconnectSessionSockets,
};