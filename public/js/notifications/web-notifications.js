// ============================================================
// Web Notification API adapter.
// ------------------------------------------------------------
// Pure display + click-routing. Whether to notify at all is
// decided in notification-manager.js before this module is ever
// called — this file never re-checks the active conversation, the
// setting, or dedup.
// ============================================================

import { navigate } from '../core/router.js';

export function isWebNotificationSupported() {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function getWebNotificationPermission() {
  // window.Notification, not the bare global: in a real browser the
  // two are identical, but this module is also loaded inside the test
  // harness's per-actor realm, where the bare global belongs to the
  // test process, not the actor.
  return isWebNotificationSupported() ? window.Notification.permission : 'unsupported';
}

// Only ever called from an explicit user action (turning the
// Settings toggle on) — never from an incoming-message code path.
// Notification.permission already remembers a previous "denied"
// answer for us; requestPermission() itself is a no-op prompt-wise
// once the user has answered, but we still guard on `=== 'default'`
// so this function is never the thing that decides to re-prompt.
export async function requestWebNotificationPermission() {
  if (!isWebNotificationSupported()) return 'unsupported';
  if (window.Notification.permission !== 'default') return window.Notification.permission;

  try {
    return await window.Notification.requestPermission();
  } catch {
    return window.Notification.permission;
  }
}

export function showWebNotification({
  conversationType,
  conversationId,
  messageId,
  senderId,
  senderName,
  preview,
  icon,
}) {
  if (!isWebNotificationSupported()) return;
  if (window.Notification.permission !== 'granted') return;

  // 'dm' for payloads from before group notifications existed (R2.1).
  const type = conversationType === 'group' ? 'group' : 'dm';

  let notification;
  try {
    notification = new window.Notification(senderName, {
      body: preview,
      // Falls back to the existing default app icon whenever no
      // avatar was available (or couldn't be loaded) — see
      // notification-manager.js's maybeNotifyDM()/maybeNotifyGroup(),
      // the only callers and the only place that decides `icon`.
      icon: icon || '/img/logo.jpg',
      // One notification per conversation, not one per message — a
      // second message while the first is still showing replaces it
      // instead of stacking. The tag is scoped by conversation type:
      // group ids and user ids are independent id spaces, so a DM
      // tag `wire-dm-<peer>` and a group tag `wire-group-<id>` can
      // never clobber each other even when the numbers coincide.
      tag: `wire-${type}-${conversationId}`,
      renotify: true,
      data: { conversationId, messageId, senderId },
    });
  } catch (e) {
    console.warn('[Wire][Notifications] Failed to show notification:', e);
    return;
  }

  notification.onclick = () => {
    window.focus();
    // Same routing the Electron/FCM click path uses: a group
    // notification deep-links into that group, a DM into its thread.
    if (type === 'group') {
      navigate('groups', { groupId: conversationId });
    } else {
      navigate('messages', { id: conversationId, username: senderName });
    }
    notification.close();
  };
}
