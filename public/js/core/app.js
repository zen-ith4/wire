import { initRouter, navigate, resetRouter } from './router.js';
import { isRemoteServerMode, getRemoteModeError } from './server.js';
import { t } from './i18n.js';

import { initSocket, disconnectSocket } from './socket.js';

import {
  getToken,
  getCurrentUser,
  setCurrentUser,
  renderLogin,
  logout,
  renderUnlock,
  attemptAutoUnlock
} from './auth.js';

import { showToast, escapeHtml } from './utils.js';

import { api } from './api.js';

import { applyAvatar } from '../ui/avatar.js';

import { ICONS } from '../icons.js';

import { refreshUnreadBadge } from '../chat/dm.js';

import { startAutoEnhance } from '../ui/ui-enhance.js';

import { initDragDrop } from '../files/dragdrop.js';

import { initKeyboardShortcuts } from './shortcuts.js';

import { syncMutesFromServer } from '../chat/mute.js';
import { loadBlocks } from './blocks.js';

// R6.9: group invite links arrive as ?invite=<token> — a QUERY parameter,
// not the hash router's fragment, so the token survives the login screen
// without a router change. captureInviteEntry() takes it off the URL and
// consumes it (or stashes it); both are non-fatal startup steps.
import { captureInviteEntry, processPendingInvite } from '../chat/invite-join.js';
// R6.3: disappearing messages — pull the server-side timer store once
// per session, and start the two minute ticks that keep expired rows
// and countdown labels honest (chat/expiry.js watch, chat/timers.js
// countdown refresh).
import { hydrateTimers, startExpiryCountdown } from '../chat/timers.js';
import { startExpiryWatch } from '../chat/expiry.js';

import {
  initAccent,
  initTheme,
  initBackgroundTheme,
  initAnimations,
  initAnimationScale,
  initFontFamily,
  initMessageBubbleStyle,
  initOwnBubbleGradient,
  initUIDensity,
  initFontSize
} from '../settings/theme.js';

import { initSurfaces } from '../settings/appearance-surfaces.js';

import { initCustomBackground } from '../settings/custom-background.js';

// The click-time glue lives in its own module so the render chain
// (formatting.js -> link-safety.js classification) stays free of
// ui/confirm.js, which needs a browser at module load.
import { initLinkSafety } from '../chat/link-safety-actions.js';

import { initSidebarResize } from '../ui/sidebar-resize.js';

import {
  initMobileShell,
  navBadgeHtml,
  renderMobileNav
} from '../ui/mobile-shell.js';

import {
  isIdentityUnlocked
} from '../crypto/identity-service.js';

import '../ui/actions.js';
import { installDynamicVarsObserver } from '../ui/dynamic-vars.js';
installDynamicVarsObserver();
import '../ui/profile-card.js';
import '../media/image-viewer.js';

import {
  registerServiceWorker,
  updateServiceWorker
} from './pwa.js';

import { initAndroidUpdateCheck } from './appUpdate.js';

import { showConfirm } from '../ui/confirm.js';

import {
  initNotificationClickRouting,
  markAppReadyForNotificationNavigation
} from '../notifications/notification-manager.js';

import { initPushRegistration } from '../notifications/push-registration.js';


const NAV_ITEMS = [
  {
    view: 'files',
    labelKey: 'nav.files',
    icon: ICONS.folders
  },

  {
    view: 'messages',
    labelKey: 'nav.messages',
    icon: ICONS.mail,
    badge: 'dm'
  },

  {
    view: 'settings',
    labelKey: 'nav.settings',
    icon: ICONS.settings
  }
];


// Not in NAV_ITEMS itself (that array is a static constant): this entry
// only appears once the server's GROUPS_ENABLED flag comes back true on
// /api/me (controllers/me.controller.js). buildNav() below splices it in
// between Messages and Settings, so the primary order is always
// Files, Messages, Groups, Settings - top to bottom in the sidebar and
// left to right in the phone bottom bar (same list feeds both). The
// admin "More" menu is unchanged.
const GROUPS_NAV_ITEM = {
  view: 'groups',
  labelKey: 'nav.groups',
  icon: ICONS.users
};


const ADMIN_NAV_ITEMS = [
  {
    view: 'admin-users',
    labelKey: 'nav.admin.users',
    icon: ICONS.users,
    groupKey: 'nav.admin.group.people_access'
  },

  {
    view: 'admin-folders',
    labelKey: 'nav.admin.folders',
    icon: ICONS.folders,
    groupKey: 'nav.admin.group.server'
  },

  {
    view: 'admin-permissions',
    labelKey: 'nav.admin.permissions',
    icon: ICONS.key,
    groupKey: 'nav.admin.group.people_access'
  },

  {
    view: 'admin-reports',
    labelKey: 'nav.admin.reports',
    icon: ICONS.alert,
    groupKey: 'nav.admin.group.people_access'
  },

  {
    view: 'admin-audit',
    labelKey: 'nav.admin.audit',
    icon: ICONS.key,
    groupKey: 'nav.admin.group.server'
  },

  {
    view: 'admin-registration',
    labelKey: 'nav.admin.registration',
    icon: ICONS.userPlus,
    groupKey: 'nav.admin.group.people_access'
  },

  {
    view: 'admin-wireguard',
    labelKey: 'nav.admin.wireguard',
    icon: ICONS.shield,
    groupKey: 'nav.admin.group.server'
  }
];


function buildNav(user) {

  const container =
    document.getElementById(
      'nav-links'
    );


  if (!container) return;


  container.innerHTML = '';


  // The one admin permission check for navigation:
  // feeds the desktop sidebar AND the phone "more" menu.
  const adminItems =
    user.is_admin
      ? ADMIN_NAV_ITEMS
      : [];


  const groupsItems =
    user.groups_enabled
      ? [GROUPS_NAV_ITEM]
      : [];


  // Primary tabs: Groups sits right after Messages, before Settings.
  const primaryItems =
    groupsItems.length
      ? [
          ...NAV_ITEMS.filter(i => i.view !== 'settings'),
          ...groupsItems,
          ...NAV_ITEMS.filter(i => i.view === 'settings')
        ]
      : NAV_ITEMS;


  const items =
    [
      ...primaryItems,
      ...adminItems
    ];


  items.forEach(item => {

    const el =
      document.createElement('div');


    el.className =
      'nav-link';


    el.setAttribute(
      'role',
      'link'
    );


    el.tabIndex = 0;


    el.dataset.view =
      item.view;


    el.innerHTML = `
      ${item.icon || ''}
      <span>${t(item.labelKey)}</span>
      ${navBadgeHtml(item)}
    `;


    el.addEventListener(
      'click',
      () => {

        navigate(item.view);
      }
    );


    el.addEventListener(
      'keydown',
      (e) => {

        if (
          e.key === 'Enter'
          || e.key === ' '
        ) {

          e.preventDefault();

          navigate(item.view);
        }
      }
    );


    container.appendChild(el);
  });


  /*
   * Phones: bottom tab bar + admin "more" menu,
   * built from the same lists and driven by
   * the same navigate().
   */
  renderMobileNav({
    tabs: primaryItems,
    adminItems,
    navigate
  });
}


function fillProfile(user) {

  const nameEl =
    document.getElementById(
      'profile-username'
    );


  const initialsEl =
    document.getElementById(
      'profile-initials'
    );


  const sectionEl =
    document.getElementById(
      'sidebar-profile-section'
    );


  if (nameEl) {

    nameEl.textContent =
      user.username;
  }


  if (initialsEl) {

    const initialsSpan =
      initialsEl.querySelector(
        '.avatar-initials'
      );


    const initialsText =
      (user.username || '?')
        .charAt(0)
        .toUpperCase();


    if (initialsSpan) {

      initialsSpan.textContent =
        initialsText;

    } else {

      initialsEl.textContent =
        initialsText;
    }


    initialsEl.dataset.avatarUser =
      user.id;


    applyAvatar(
      'profile-initials',
      user.id
    );
  }


  if (sectionEl) {

    sectionEl.title =
      t('nav.view_profile', { username: user.username });


    sectionEl.onclick = () => {

      window.openProfileCard?.(
        user.id
      );

    };
  }
}


// Roadmap R7.5: re-fetch /api/me on tab focus / visibility and rebuild
// the nav when is_admin (or groups_enabled) changed — e.g. an admin
// action on another device. Cheap guard: only rebuild on a real diff.
let navRefreshInFlight = false;
async function refreshNavFromServer() {
  if (navRefreshInFlight) return;
  const current = getCurrentUser();
  if (!current) return;
  navRefreshInFlight = true;
  try {
    const me = await api('/api/me');
    if (!getCurrentUser() || getCurrentUser().id !== me.id) return;
    if (!!me.is_admin !== !!current.is_admin ||
        !!me.groups_enabled !== !!current.groups_enabled) {
      setCurrentUser({ ...current, is_admin: !!me.is_admin, groups_enabled: !!me.groups_enabled });
      buildNav(getCurrentUser());
    }
  } catch {
    // best-effort: a failed refresh leaves the current nav in place
  } finally {
    navRefreshInFlight = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => { void refreshNavFromServer(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshNavFromServer();
  });
}

function showApp(user) {

  const loginWrap =
    document.getElementById(
      'login-wrap'
    );


  const app =
    document.getElementById(
      'app'
    );


  if (loginWrap) {

    loginWrap.style.display =
      'none';
  }


  if (app) {

    app.hidden = false;
  }


  buildNav(user);

  fillProfile(user);

  refreshUnreadBadge();
}


/*
 * Symmetric inverse of showApp().
 *
 * Used whenever startApplication() has to be aborted after showApp()
 * already ran (a later step — router, socket, etc. — threw) and the
 * UI is falling back to the login/unlock screen.
 *
 * Safe to call even if showApp()/startApplication() never ran, or
 * only partially ran.
 */
function hideApp() {

  const loginWrap =
    document.getElementById(
      'login-wrap'
    );


  const app =
    document.getElementById(
      'app'
    );


  if (app) {

    app.hidden = true;
  }


  if (loginWrap) {

    loginWrap.style.display =
      'flex';
  }


  // Close any socket connection opened by startApplication().
  disconnectSocket();

  // Allow initRouter() to run again from scratch.
  resetRouter();


  const navContainer =
    document.getElementById(
      'nav-links'
    );


  if (navContainer) {

    navContainer.innerHTML =
      '';
  }
}


/* =========================================================
 * Global helpers
 * ========================================================= */

window.logout =
  logout;


/* =========================================================
 * Application startup
 * ========================================================= */

async function startApplication(
  user,
  token
) {

  /*
   * Accent must already have been initialized from
   * user.accent_color before this function is called.
   *
   * This keeps the server-side account accent as the
   * source of truth across browser, Electron and
   * Capacitor Android.
   */

  showApp(user);


  /*
   * Each step below is independent. A single non-critical
   * step failing must not abort the whole startup.
   *
   * initRouter() is the one genuinely fatal step.
   */

  try {
    initSocket(token);
  } catch (err) {
    console.error(
      '[startApplication] initSocket failed (non-fatal):',
      err
    );
  }


  try {
    initRouter();
  } catch (err) {
    console.error(
      '[startApplication] initRouter failed (fatal):',
      err
    );

    throw err;
  }


  try {
    /*
     * Routing is only safe once the app shell above is mounted.
     *
     * A notification tapped from a cold start is held by
     * notification-manager.js until this exact point.
     */
    markAppReadyForNotificationNavigation();
  } catch (err) {
    console.error(
      '[startApplication] markAppReadyForNotificationNavigation failed (non-fatal):',
      err
    );
  }


  try {
    initPushRegistration();
  } catch (err) {
    console.error(
      '[startApplication] initPushRegistration failed (non-fatal):',
      err
    );
  }


  // R2.3: pull the server-side mute mirror once per session, so a
  // mute made on another device applies here. Every later local
  // change pushes the merged store back (chat/mute.js). The function
  // catches internally and never throws; sync failure is non-fatal.
  syncMutesFromServer();

  // R4.1: pull the block list once per session, so a block made on
  // another device hides that person here too (picker filtering,
  // event dropping, group-message hiding). Like the mute sync above,
  // it catches internally and never throws; a failure is non-fatal.
  void loadBlocks();

  // R6.3: pull every disappearing-message timer belonging to this
  // user once per session, then start the minute ticks: expiry.js's
  // watch removes crossed rows from mounted conversations (through the
  // same purge paths the server delete event uses), timers.js's
  // countdown refresh keeps visible expires_at labels honest. Both
  // catch internally; a failure is non-fatal.
  void hydrateTimers();
  startExpiryWatch();
  startExpiryCountdown();


  try {
    startAutoEnhance();
  } catch (err) {
    console.error(
      '[startApplication] startAutoEnhance failed (non-fatal):',
      err
    );
  }


  try {
    initDragDrop();
  } catch (err) {
    console.error(
      '[startApplication] initDragDrop failed (non-fatal):',
      err
    );
  }


  try {
    initKeyboardShortcuts();
  } catch (err) {
    console.error(
      '[startApplication] initKeyboardShortcuts failed (non-fatal):',
      err
    );
  }


  /*
   * R6.9: consume an invite token captured at bootstrap (or stashed by
   * a logged-out visit before login). Non-fatal like every step above:
   * a failure leaves the user on whatever view opened instead.
   */
  try {
    processPendingInvite();
  } catch (err) {
    console.error(
      '[startApplication] invite join failed (non-fatal):',
      err
    );
  }
}


/*
 * Wraps startApplication() so that any FATAL failure
 * tears #app back down via hideApp() before the error
 * is re-thrown to the caller.
 */
async function startApplicationSafely(
  user,
  token
) {

  try {

    await startApplication(
      user,
      token
    );

  } catch (err) {

    hideApp();

    throw err;
  }
}


/* =========================================================
 * Bootstrap
 * ========================================================= */

/*
 * Remote-mode fail-closed screen.
 *
 * When the host contract is present (window.wireHost defined, or the
 * wire-bundled: protocol) but the server endpoint is missing/invalid,
 * the app must not show the login form, must not attempt any auth or
 * API call, and must not open a socket. This renders a dedicated
 * blocking screen instead -- before any auth/API/socket code runs.
 */
function showRemoteModeErrorScreen(errorMessage) {
  const wrap = document.getElementById('login-wrap');
  if (!wrap) return;
  wrap.style.display = 'flex';
  wrap.innerHTML = `
    <div class="card login-card remote-error-card" id="remote-error-screen" role="alert">
      <h1>Server endpoint is invalid</h1>
      <p class="hint">${escapeHtml(errorMessage || 'no server endpoint supplied')}</p>
      <p class="hint">The bundled client cannot reach a server, so nothing has been loaded. Fix the server address in the host shell and restart the app.</p>
    </div>
  `;
}

async function bootstrap() {

  /*
   * Remote mode with an invalid/missing endpoint: show the blocking
   * error screen and stop before ANY auth/API/socket code runs.
   */

  if (isRemoteServerMode()) {
    const remoteError = getRemoteModeError();
    if (remoteError) {
      showRemoteModeErrorScreen(remoteError);
      return;
    }
  }

  /*
   * R6.9: an invite link may be sitting in the URL as ?invite=<token>.
   * Take it off the address bar and park it before anything else runs;
   * startApplication() consumes it once the session and the router are
   * up (and login completes without a reload, the logged-out case).
   */
  try {
    captureInviteEntry();
  } catch (err) {
    console.error('[bootstrap] invite capture failed (non-fatal):', err);
  }

  /*
   * Apply only local/device appearance settings
   * immediately.
   *
   * Accent is intentionally NOT initialized here.
   * It belongs to the authenticated account and must
   * come from /api/me or the freshly authenticated user.
   */

  initTheme();

  initBackgroundTheme();

  initAnimations();
  initAnimationScale();

  initFontFamily();

  initUIDensity();
  initFontSize();

  initMessageBubbleStyle();
  initOwnBubbleGradient();


  /*
   * Advanced appearance overrides and the local
   * custom background.
   */

  initSurfaces();

  initCustomBackground();

  // R6.5: delegated confirmation for suspicious message links
  // (hostname chips are rendered by formatting.js at paint time).
  initLinkSafety();


  /*
   * Restore sidebar width and initialize
   * the resize handle.
   */

  initSidebarResize();


  /*
   * Phone layout: keyboard awareness + the admin
   * menu's global listeners.
   */

  initMobileShell();


  /*
   * Check current authentication state.
   */

  const token =
    getToken();


  /*
   * No account session.
   */

  if (!token) {

    renderLogin(
      async () => {

        const user =
          getCurrentUser();

        const currentToken =
          getToken();


        if (
          !user ||
          !currentToken
        ) {
          throw new Error(
            'Authentication state is unavailable'
          );
        }


        /*
         * Apply the authenticated user's accent
         * before creating the application UI.
         */

        initAccent(
          user.accent_color || null
        );


        await startApplicationSafely(
          user,
          currentToken
        );
      }
    );

    return;
  }


  try {

    /* ------------------------------------------------------
     * Get authenticated user
     * ------------------------------------------------------ */

    const me =
      await api('/api/me');


    /* ------------------------------------------------------
     * Restore current user state
     * ------------------------------------------------------ */

    setCurrentUser(me);


    /*
     * Database accent is the account-level source of truth.
     */

    initAccent(
      me.accent_color || null
    );


    /* ------------------------------------------------------
     * Identity state
     * ------------------------------------------------------ */

    if (!isIdentityUnlocked()) {

      /*
       * Try silently using cached unlock material.
       */

      const autoUnlocked =
        await attemptAutoUnlock(
          me,
          token
        );


      if (autoUnlocked) {

        await startApplicationSafely(
          me,
          token
        );

        return;
      }


      /*
       * No cached unlock material.
       * Fall back to the password-only unlock step.
       */

      renderUnlock(
        me,
        async () => {

          await startApplicationSafely(
            me,
            token
          );
        }
      );

      return;
    }


    /* ------------------------------------------------------
     * Identity is already unlocked.
     * ------------------------------------------------------ */

    await startApplicationSafely(
      me,
      token
    );

  } catch (err) {

    /*
     * api() handles 401 itself.
     */

    if (
      err.message !== 'Session expired'
    ) {

      console.error(
        err
      );


      /*
       * Tear #app down before showing the login screen.
       */

      hideApp();


      showToast(
        'Failed to start application',
        'error'
      );


      renderLogin(
        async () => {

          const user =
            getCurrentUser();

          const currentToken =
            getToken();


          if (
            !user ||
            !currentToken
          ) {
            throw new Error(
              'Authentication state is unavailable'
            );
          }


          /*
           * Apply the server-side accent before
           * initializing the application UI.
           */

          initAccent(
            user.accent_color || null
          );


          await startApplicationSafely(
            user,
            currentToken
          );
        }
      );
    }
  }
}


/*
 * Browser/PWA only (no-op in the native app):
 * keep the app shell available locally.
 */

registerServiceWorker();


/*
 * Android (Capacitor) only:
 * checks the currently selected server for a newer APK.
 *
 * This is separate from the Service Worker and Electron
 * update mechanisms.
 */

initAndroidUpdateCheck();


/*
 * Registered exactly once per page load, regardless of
 * login state.
 */

initNotificationClickRouting();


/*
 * Electron update notifications.
 */

if (window.electronAPI?.isElectron) {

  let pendingUpdateVersion = null;

  window.electronAPI.onUpdateAvailable(
    ({ currentVersion, serverVersion }) => {

      console.log(
        `New version available: ${serverVersion} (current: ${currentVersion})`
      );


      if (pendingUpdateVersion === serverVersion) {
        return;
      }


      pendingUpdateVersion = serverVersion;


      showConfirm(
        t('shell.update.body', {
          current: currentVersion,
          available: serverVersion
        }),
        {
          title: t('shell.update.title', { available: serverVersion }),
          confirmText: t('shell.update.confirm'),
          cancelText: t('shell.update.cancel'),
          danger: false
        }
      ).then((updateConfirmed) => {

        pendingUpdateVersion = null;


        if (updateConfirmed) {
          updateServiceWorker();
        }
      });
    }
  );
}


bootstrap().catch(err => {

  console.error(
    err
  );


  showToast(
    'Failed to start application',
    'error'
  );
});


/* =========================================================
 * Global error handling
 * ========================================================= */

window.addEventListener(
  'unhandledrejection',
  event => {

    console.error(
      'Unhandled promise rejection:',
      event.reason
    );


    showToast(
      'An unexpected error occurred',
      'error'
    );
  }
);


window.addEventListener(
  'error',
  event => {

    console.error(
      'Unhandled error:',
      event.error || event.message
    );


    showToast(
      'An unexpected error occurred',
      'error'
    );
  }
);
