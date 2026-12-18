// ============================================================
// FCM push sending for backgrounded/killed Android devices.
// ------------------------------------------------------------
// This is entirely optional and entirely separate from Socket.IO
// delivery. If Firebase Admin isn't installed or configured, every
// function here silently no-ops — nothing about the existing Socket.IO
// DM path (services/socket.service.js's emitNewDirectMessage) changes,
// and no fake/placeholder credentials are ever used.
//
// See notifications/PLATFORM-NOTES.md (public/js/notifications/) for
// the exact Firebase Console + environment setup this needs.
// ============================================================

const {
  getApps,
  getApp,
  initializeApp,
  applicationDefault,
} = require('firebase-admin/app');

const { getMessaging } = require('firebase-admin/messaging');

const {
  getPushTokensForUser,
  deletePushTokenByValue,
} = require('./pushToken.service');

const { isConversationMuted } = require('./conversationMutes.service');
// R6.3: a conversation with an active disappearing-message timer gets
// a suppressed push preview (title only, no body) — the content
// preview is the largest plaintext leak window a timed conversation
// has on a locked screen (design doc §8.2 item 1).
const conversationTimers = require('./conversationTimers.service');

const { signPushAvatarToken } = require('../utils/jwt');
const constants = require('../config/constants');

let firebaseApp = null;
let initAttempted = false;

function tryInitFirebase() {
  if (initAttempted) return firebaseApp;
  initAttempted = true;

  // firebase-admin's applicationDefault() uses
  // GOOGLE_APPLICATION_CREDENTIALS when it is set to the path of a
  // service-account JSON file.
  //
  // Nothing here invents, generates, or commits any credential.
  // If it is unset, push is simply disabled.
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    console.warn(
      '[Push] GOOGLE_APPLICATION_CREDENTIALS is not set — FCM push notifications ' +
        'are disabled. DMs still deliver normally over Socket.IO to any connected ' +
        'client. See notifications/PLATFORM-NOTES.md to enable push for ' +
        'backgrounded/killed Android devices.'
    );

    return null;
  }

  try {
    // Firebase Admin SDK v14 uses modular entry points.
    //
    // Do not use the removed legacy namespace API:
    //   require('firebase-admin')
    //   admin.apps
    //   admin.credential
    //   admin.messaging()
    //
    // applicationDefault() reads GOOGLE_APPLICATION_CREDENTIALS and
    // authenticates using the service-account JSON file.
    firebaseApp = getApps().length
      ? getApp()
      : initializeApp({
          credential: applicationDefault(),
        });

    console.log(
      '[Push] Firebase Admin initialized — FCM push notifications enabled.'
    );
  } catch (e) {
    console.error(
      '[Push] Failed to initialize Firebase Admin:',
      {
        name: e?.name || 'Error',
        code: e?.code || 'unknown',
        message: e?.message || 'Unknown error',
      }
    );

    firebaseApp = null;
  }

  return firebaseApp;
}

// Every field here is either already public within the conversation
// (sender id/name, the fact that *a* message exists) or a
// non-sensitive category derived from plaintext DB columns
// (has_attachment / attachment_mime / is_voice_message — never
// decrypted). Text message content is end-to-end encrypted (see
// dm.controller.js's sendMessage — `content` stored there is the
// client's ciphertext); the server cannot read it and must not guess
// at it, so a plain text message gets a generic preview here. This is
// the one place the push preview differs from the rich, real preview
// notification-manager.js's buildPreview() shows for a live,
// already-decrypted app — see PLATFORM-NOTES.md for this tradeoff.
// R6.3: does this conversation have an active disappearing-message
// timer? A timer lookup failure must not silently drop or alter
// pushes: fail OPEN (push as usual) — same reasoning as the mute
// filter above.
function isTimerActive(kind, conversationId) {
  try {
    return Boolean(conversationTimers.getTimer(kind, conversationId));
  } catch (e) {
    console.error('[Push] timer lookup failed, failing open:', e.message);
    return false;
  }
}

function buildSafePushPreview(message) {
  if (message.is_voice_message) return '🎤 Voice message';

  if (message.has_attachment) {
    const mime = message.attachment_mime || '';

    if (mime.startsWith('image/')) return '📷 Photo';
    if (mime.startsWith('video/')) return '🎞️ Video';
    if (mime.startsWith('audio/')) return '🎤 Voice message';

    return '📎 File';
  }

  return 'Sent you a message';
}

// Same derivation as the frontend's
// notifications/notification-manager.js:androidNotificationIdForMessage() —
// kept as a small best-effort measure so a Local Notification and an
// FCM-displayed notification for the same message share an
// identifier, but see that function's own comment and
// PLATFORM-NOTES.md: whether Android's notification manager actually
// collapses these into one hasn't been verified on a real device, and
// the visibility-based guard in dispatchToCapacitor() is the
// mechanism this design actually relies on to avoid double-notifying.
function androidNotificationTag(messageId) {
  return `wire-dm-${Math.abs(Number(messageId) % 2147483647)}`;
}

// Builds an absolute, short-lived, single-user-scoped avatar URL for
// android.notification.imageUrl below — or null if either there's
// nothing to point at (no avatar) or nowhere externally-reachable to
// point it at (PUBLIC_BASE_URL unset), in which case Android just
// shows its normal default notification icon, same as before this
// feature existed. Never the raw avatar_path, and never any form of
// the sender's long-lived session token — see
// middleware/mediaAuth.js's avatarMediaAuth and utils/jwt.js's
// signPushAvatarToken for the scope this token is limited to.
function buildAvatarUrl(message) {
  if (!constants.PUBLIC_BASE_URL) return null;
  if (!message.sender_avatar_path) return null;

  const token = signPushAvatarToken(message.sender_id);

  return `${constants.PUBLIC_BASE_URL}/api/me/avatar/${message.sender_id}?token=${encodeURIComponent(token)}`;
}

// Called from services/socket.service.js's emitNewDirectMessage() —
// the one existing choke point for every outgoing DM — right
// alongside the existing Socket.IO emit, never instead of it. Never
// awaited by the caller (fire-and-forget): a slow or failing push
// must never delay or break real-time delivery to a connected client.
async function sendDmPush(message) {
  const app = tryInitFirebase();
  if (!app) return;

  // Server-side mute filter (R2.3): a DM conversation is keyed by the
  // peer's user id (message.sender_id) — the same key the client's
  // chat/mute.js store uses — so a recipient who muted this person
  // gets no push even with the app backgrounded/killed. A mute-lookup
  // failure must not silently drop pushes: fail OPEN (log, push
  // anyway) — the alternative is a mute preference becoming a
  // delivery outage whenever the database hiccups.
  try {
    if (isConversationMuted(message.recipient_id, 'dm', message.sender_id)) {
      return;
    }
  } catch (e) {
    console.error('[Push] DM mute lookup failed, failing open:', e.message);
  }

  let tokens;

  try {
    tokens = getPushTokensForUser(message.recipient_id);
  } catch (e) {
    console.error('[Push] Failed to load push tokens:', e.message);
    return;
  }

  if (!tokens.length) return;

  const preview = buildSafePushPreview(message);
  const tag = androidNotificationTag(message.id);
  const avatarUrl = buildAvatarUrl(message);
  const messaging = getMessaging(app);

  // R6.3 §8.2 item 1: a timed conversation gets a title-only push —
  // no body preview, no preview in data. The message itself still
  // delivers over Socket.IO; only the lock-screen preview shrinks.
  const suppressPreview = isTimerActive('dm', message.sender_id);

  const results = await Promise.allSettled(
    tokens.map(({ token }) =>
      messaging.send({
        token,

        notification: {
          title: message.sender_username || 'New message',
          ...(suppressPreview ? {} : { body: preview }),
        },

        // Everything Android needs to route a tap to the right DM.
        // Deliberately no ciphertext, tokens, or identity/session data.
        data: {
          conversationId: String(message.sender_id),
          senderId: String(message.sender_id),
          senderName: message.sender_username || '',
          messageId: String(message.id),
          ...(suppressPreview ? {} : { preview }),
        },

        android: {
          priority: 'high',

          notification: {
            channelId: 'wire-dm',
            tag,
            // The sender's avatar, shown as the notification's large
            // icon when present. `undefined` here means the field is
            // simply omitted from the payload (the SDK drops
            // undefined keys), leaving Android's existing default
            // icon behavior completely unchanged for senders with no
            // avatar or when PUBLIC_BASE_URL isn't configured.
            imageUrl: avatarUrl || undefined,
          },
        },
      })
    )
  );

  results.forEach((result, i) => {
    if (result.status !== 'rejected') return;

    // Never log the token itself — only the SDK's error code.
    const code =
      result.reason &&
      result.reason.errorInfo &&
      result.reason.errorInfo.code;

    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      deletePushTokenByValue(tokens[i].token);
    } else {
      console.error(
        '[Push] Send failed:',
        code || 'unknown_error'
      );
    }
  });
}

// ============================================================
// Group pushes (roadmap R2.3)
// ------------------------------------------------------------
// Same contract as sendDmPush above, with the group-specific pieces:
//
//   - The server cannot read group content (it is Sender-Key
//     ciphertext), so the preview is derived from the SAME plaintext
//     DB columns as the DM path — buildSafePushPreview() — and the
//     title is the verified sender name the server sees on the row.
//   - Muted members are skipped HERE, on the server, against the
//     conversation_mutes mirror that chat/mute.js syncs on every
//     change (R2.3's point): a member who muted the group while the
//     app was closed must not receive the push, and no client is
//     around to say so.
//   - The sender never gets a push for their own message (the
//     member list from emitNewGroupMessage includes them).
//   - The data block carries conversationType: 'group' and the GROUP
//     id as conversationId — the exact shape notification-
//     manager.js's routeNotificationClick() and the Electron main
//     process already route on (R2.1).
// ============================================================

function groupPushTag(groupId) {
  // Same modulus trick as androidNotificationTag(); the 'wire-group-'
  // prefix keeps group tags from ever clobbering a DM tag even when
  // the numbers coincide (independent id spaces, same reason the
  // client dedupe keys are prefixed).
  return `wire-group-${Math.abs(Number(groupId) % 2147483647)}`;
}

async function sendGroupPush({ groupId, message, memberUserIds }) {
  const app = tryInitFirebase();
  if (!app) return;

  const senderId = Number(message?.sender_id);
  const gid = Number(groupId);
  if (!Number.isInteger(gid) || gid <= 0 || !Number.isInteger(senderId)) return;

  // The member list handed to emitNewGroupMessage includes the sender;
  // a push for one's own message is noise, never a feature.
  const recipients = (memberUserIds || [])
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0 && id !== senderId);
  if (!recipients.length) return;

  // Server-side mute filter (R2.2/R2.3). A store read that fails must
  // not silently drop pushes: fail OPEN per member (log, push anyway)
  // — the alternative is a muted-conversation preference turning into
  // a delivery outage whenever the database hiccups.
  const active = [];
  for (const userId of recipients) {
    try {
      if (isConversationMuted(userId, 'group', gid)) continue;
    } catch (e) {
      console.error('[Push] mute lookup failed, failing open:', e.message);
    }
    active.push(userId);
  }
  if (!active.length) return;

  let tokens;
  try {
    tokens = active.flatMap((userId) =>
      getPushTokensForUser(userId).map((t) => ({ token: t.token, userId }))
    );
  } catch (e) {
    console.error('[Push] Failed to load push tokens:', e.message);
    return;
  }
  if (!tokens.length) return;

  const preview = buildSafePushPreview(message);
  const tag = groupPushTag(gid);
  const avatarUrl = buildAvatarUrl(message);
  const messaging = getMessaging(app);

  // R6.3 §8.2 item 1: same as the DM path — a timed group gets a
  // title-only push (no body preview, no preview in data).
  const suppressPreview = isTimerActive('group', gid);

  const results = await Promise.allSettled(
    tokens.map(({ token }) =>
      messaging.send({
        token,

        notification: {
          title: message.sender_username || 'New message',
          ...(suppressPreview ? {} : { body: preview }),
        },

        // Everything Android needs to route a tap to the right group.
        // Deliberately no ciphertext, tokens, or identity/session data.
        data: {
          conversationType: 'group',
          conversationId: String(gid),
          senderId: String(senderId),
          senderName: message.sender_username || '',
          messageId: String(message.id),
          ...(suppressPreview ? {} : { preview }),
        },

        android: {
          priority: 'high',

          notification: {
            // Reused from the DM channel on purpose: both Java
            // (WireFirebaseMessagingService.ensureChannel) and the JS
            // layer (push-registration.js) create exactly one
            // idempotent channel, and tap routing differentiates DMs
            // and groups by conversationType, not by channel.
            channelId: 'wire-dm',
            tag,
            imageUrl: avatarUrl || undefined,
          },
        },
      })
    )
  );

  results.forEach((result, i) => {
    if (result.status !== 'rejected') return;

    // Never log the token itself — only the SDK's error code.
    const code =
      result.reason &&
      result.reason.errorInfo &&
      result.reason.errorInfo.code;

    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      deletePushTokenByValue(tokens[i].token);
    } else {
      console.error(
        '[Push] Send failed:',
        code || 'unknown_error'
      );
    }
  });
}

module.exports = {
  sendDmPush,
  sendGroupPush,
};