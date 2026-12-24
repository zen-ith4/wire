// ============================================================
// Settings > Notifications
// ------------------------------------------------------------
// Binds the "DM Notifications" and "Message sounds" toggles. Both
// follow the same pattern as bindAnimations() in
// settings-appearance.js/theme.js: a plain on/off switch backed by
// localStorage, initialized from the real persisted state and never
// from whatever class happens to be in the freshly-rendered DOM.
// ============================================================

import { showToast } from '../core/utils.js';
import { isNativeApp } from '../core/server.js';
import { t } from '../core/i18n.js';
import {
  getDmNotificationsEnabled,
  setDmNotificationsEnabled,
  getGroupNotificationsEnabled,
  setGroupNotificationsEnabled,
} from '../notifications/notification-manager.js';
import { messageSoundManager } from '../notifications/message-sounds.js';
import {
  getLinkPreviewsEnabled,
  setLinkPreviewsEnabled,
} from '../chat/link-preview.js';
import {
  isWebNotificationSupported,
  requestWebNotificationPermission,
} from '../notifications/web-notifications.js';
import {
  requestPushPermissionAndRegister,
  deregisterPushNotifications,
} from '../notifications/push-registration.js';

function isElectronApp() {
  return Boolean(window.electronAPI && window.electronAPI.isElectron);
}

// The platform permission a notification toggle needs before it can
// actually deliver anything. Shared by the DM and group switches (R2.1):
// on Android one explicit prompt covers the "app alive" Local
// Notification path AND the FCM device-token registration for
// backgrounded/killed delivery (push-registration.js); on the web it is
// the Notification API prompt; Electron needs no step (it uses Electron's
// native Notification API directly, see notification-manager.js).
async function requestPlatformNotificationPermission() {
  if (isNativeApp()) {
    const permission = await requestPushPermissionAndRegister();

    if (permission === 'denied') {
      showToast(
        t('settings.notifications.blocked_android'),
        'error'
      );
      // The in-app preference still turns on below — this app never
      // tries to bypass an OS-level notification block.
    }
    return;
  }

  if (!isElectronApp() && isWebNotificationSupported()) {
    const permission = await requestWebNotificationPermission();

    if (permission === 'denied') {
      showToast(
        t('settings.notifications.blocked_browser'),
        'error'
      );
    }
  }
}

function bindNotificationToggle(toggleId, getEnabled, setEnabled, { deregisterOnOff = false } = {}) {
  const toggle = document.getElementById(toggleId);
  if (!toggle) return;

  const paint = (enabled) => {
    toggle.classList.toggle('on', enabled);
    toggle.setAttribute('aria-checked', String(enabled));
  };

  paint(getEnabled());

  toggle.addEventListener('click', async () => {
    const next = !getEnabled();

    if (next) {
      await requestPlatformNotificationPermission();
    } else if (deregisterOnOff) {
      // Only the DM switch deregisters FCM: pushing is device-wide, so
      // turning groups off must not stop DMs from reaching this device
      // (and vice versa). Server-side group mutes are R2.3.
      await deregisterPushNotifications();
    }

    const applied = setEnabled(next);
    paint(applied);
  });
}

function bindMessageSoundsToggle() {
  const toggle = document.getElementById('message-sounds-toggle');
  if (!toggle) return;

  const paint = (enabled) => {
    toggle.classList.toggle('on', enabled);
    toggle.setAttribute('aria-checked', String(enabled));
  };

  paint(messageSoundManager.isEnabled());

  toggle.addEventListener('click', () => {
    const next = !messageSoundManager.isEnabled();
    const applied = messageSoundManager.setEnabled(next);
    paint(applied);

    // Turning sounds on plays a preview. The click is also the user
    // gesture browsers need before they will let the page play audio.
    if (applied) messageSoundManager.playReceived();
  });
}

export function bindNotificationSettings() {
  bindMessageSoundsToggle();

  bindNotificationToggle(
    'dm-notifications-toggle',
    getDmNotificationsEnabled,
    setDmNotificationsEnabled,
    { deregisterOnOff: true }
  );

  bindNotificationToggle(
    'group-notifications-toggle',
    getGroupNotificationsEnabled,
    setGroupNotificationsEnabled
  );

  // R6.6: link previews are a plain localStorage preference (no
  // platform permission is involved), so it gets its own binder.
  const linkPreviewsToggle = document.getElementById('link-previews-toggle');
  if (linkPreviewsToggle) {
    const paint = (enabled) => {
      linkPreviewsToggle.classList.toggle('on', enabled);
      linkPreviewsToggle.setAttribute('aria-checked', String(enabled));
    };
    paint(getLinkPreviewsEnabled());
    linkPreviewsToggle.addEventListener('click', () => {
      paint(setLinkPreviewsEnabled(!getLinkPreviewsEnabled()));
    });
  }
}
