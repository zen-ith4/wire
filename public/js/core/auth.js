import { api } from './api.js';
import { escapeHtml } from './utils.js';

import {
  clearAllAttachmentSecrets
} from '../media/attachment-e2ee.js';
import {
  clearMediaTokenCache
} from '../media/mediaToken.js';
import {
  purgeMediaStreams
} from '../media/lazy-e2ee-media.js';

import {
  getServerEndpoint,
  setServerEndpoint,
  isNativeApp,
  isRemoteServerMode
} from './server.js';

import {
  createIdentity,
  restoreIdentity,
  restoreIdentityWithUnlockKey,
  prepareCredentialChange,
  lockIdentity
} from '../crypto/identity-service.js';

import {
  clearSessionKeys
} from '../crypto/keys/session.js';

import {
  deriveCredentials,
  generateKdfSalt,
  KDF_ITERATIONS
} from '../crypto/credentials.js';

import {
  fetchPublicKdfParams,
  MIN_PASSWORD_LENGTH
} from '../crypto/account-kdf.js';

import {
  idbStoreUnlockKey,
  idbGetUnlockKey,
  idbClearUnlockKey
} from '../crypto/keys/unlock-key-store.js';

import {
  zeroSecretKeySlot,
  resetSessionSecretKeyState,
  finalizeLoginSecretKey,
  createLoginSecretKeyController,
  finalizeRecoverySecretKey,
  generateNewSecretKeySlot,
  formatSecretKeySlotText,
  pickSecretKeyCheckGroups,
  verifySecretKeyCheckGroups,
  WEB_SECRET_KEY_WARNING
} from './secret-key-login.js';

let currentUser = null;

/* =========================================================
 * Registration mode + invite link (roadmap 07.3)
 *
 * The invite code travels in the URL FRAGMENT (`#invite=<code>`), so it
 * never reaches the server in a request path or a Referer header. It is
 * read and stripped here, at module load, before the router can interpret
 * the fragment as a view name.
 * ========================================================= */

const INVITE_CODE_RE = /^[A-Za-z0-9_-]{43}$/;

function readAndStripInviteFragment() {
  try {
    const hash = window.location.hash || '';
    const match = /(?:^#|[#&])invite=([A-Za-z0-9_-]+)/.exec(hash);

    if (!match) return '';

    // Drop the fragment from the address bar (replaceState does not fire
    // hashchange) so it is not kept in history or re-read as a route.
    try {
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.search
      );
    } catch {
      // Non-fatal: the code is still used below.
    }

    return INVITE_CODE_RE.test(match[1]) ? match[1] : '';
  } catch {
    return '';
  }
}

const initialInviteCode = readAndStripInviteFragment();

// Cleared as soon as the user leaves the register card or signs out, so a
// stale code never re-opens the register form on its own.
let invitePrefillPending = Boolean(initialInviteCode);

/*
 * Public auth config: registration mode and whether email is required.
 * Cached per page load; a server without the endpoint behaves exactly as
 * before it existed (open registration, email required).
 */
let authConfigCache = null;

async function loadAuthConfig() {
  if (authConfigCache) return authConfigCache;

  try {
    const cfg = await api('/api/auth/config');

    authConfigCache = {
      registration_mode: cfg?.registration_mode || 'open',
      registration_open: cfg?.registration_open !== false,
      invite_required: cfg?.invite_required === true,
      email_enabled: cfg?.email_enabled !== false,
      email_required: cfg?.email_required !== false
    };
  } catch {
    authConfigCache = {
      registration_mode: 'open',
      registration_open: true,
      invite_required: false,
      email_enabled: true,
      email_required: true
    };
  }

  return authConfigCache;
}

/*
 * Per-server token scoping: the auth token is stored under a key that
 * includes the server endpoint, so a token minted for server A is never
 * sent to server B. In web same-origin mode the endpoint is the page origin,
 * so behaviour is unchanged for existing users (migration below).
 */
function tokenStorageKey() {
  try {
    return 'token::' + getServerEndpoint();
  } catch {
    return 'token';
  }
}

// Migrate legacy unscoped 'token' key to the scoped key (once).
(function migrateTokenKey() {
  try {
    const scoped = tokenStorageKey();
    if (scoped === 'token') return;
    if (localStorage.getItem(scoped)) return; // already migrated
    const legacy = localStorage.getItem('token');
    if (legacy) {
      localStorage.setItem(scoped, legacy);
      localStorage.removeItem('token');
    }
  } catch {
    // fail closed: leave token as-is
  }
})();

let token = (function () {
  try {
    return localStorage.getItem(tokenStorageKey());
  } catch {
    return localStorage.getItem('token');
  }
})();

/*
 * Password is kept only in memory while the user
 * is completing email verification or 2FA.
 *
 * Never store this in localStorage/sessionStorage.
 */
let pendingVerification = null;

/*
 * Drop the pending Secret Key slot (if any) before clearing the pending
 * verification record, so a cancelled / failed flow leaves no key bytes in
 * module memory. Registration and recovery records have no secretKey field.
 */
function clearPendingVerification() {
  if (
    pendingVerification &&
    pendingVerification.secretKey &&
    pendingVerification.secretKey.slot
  ) {
    zeroSecretKeySlot(
      pendingVerification.secretKey.slot
    );
  }

  pendingVerification = null;
}

/* =========================================================
 * Token / User
 * ========================================================= */

export function getToken() {
  return token;
}

export function setToken(newToken) {
  token = newToken;

  const key = tokenStorageKey();

  if (newToken) {
    localStorage.setItem(key, newToken);
  } else {
    localStorage.removeItem(key);
  }
}

export function getCurrentUser() {
  return currentUser;
}

export function setCurrentUser(user) {
  currentUser = user;

  // Login responses are hand-built field-by-field (see login()/
  // verifyTwoFactor() etc. below) and don't carry groups_enabled the way
  // GET /api/me does -- refresh just that flag here instead of touching
  // every login code path on the server. Fire-and-forget: the nav simply
  // renders without the Groups entry until this resolves. Skipped when the
  // caller already passed a full /api/me object (app.js startup, settings
  // saves), which avoids a redundant request.
  if (user && typeof user.groups_enabled !== 'boolean') {
    api('/api/me')
      .then((me) => {
        // Only patch the flag -- a slower-resolving response here must
        // never clobber a newer currentUser set in the meantime (e.g. a
        // fast logout/login).
        if (currentUser) currentUser.groups_enabled = !!me.groups_enabled;
      })
      .catch(() => {}); // best-effort; nav just stays without Groups
  }
}

export function logout() {
  const signedOutUser = currentUser;

  /*
   * C4: purge this client's streams before the session keys are cleared
   * and before the controller can be lost. The worker derives the client
   * from event.source.id, so this can never purge another tab.
   */
  try {
    purgeMediaStreams();
  } catch {
    /* fail closed: a purge error must not skip secret clearing */
  }

  setToken(null);
  currentUser = null;
  clearPendingVerification();
  resetSessionSecretKeyState();
  invitePrefillPending = false;

  /*
   * R3: lock the in-memory identity and drop every derived session key NOW,
   * synchronously, before any view gets the logout event. A 401-triggered
   * logout does not reload the page, so without this the identity private key,
   * DM session keys and cached group KDM keys stayed usable in memory.
   *
   * lockIdentity() also clears the group local-wrap and Sender Key caches.
   * Nothing persisted is touched here: this is an in-memory lock, and the
   * unlock-key removal below is the separate persisted step.
   */
  lockIdentity();
  clearSessionKeys();

  /*
   * Item 3 / C4: drop every cached attachment secret and media token so a
   * later session on this page cannot reuse them.
   */
  try {
    clearAllAttachmentSecrets();
  } catch {
    /* best effort: never skip the rest of logout */
  }
  try {
    clearMediaTokenCache();
  } catch {
    /* best effort: never skip the rest of logout */
  }

  /*
   * Views keep in-memory copies of the signed-in user's data (files,
   * chat, DMs, settings) so tab switches can paint locally. Tell them
   * to drop it: nothing from this session may be visible to the next.
   */
  window.dispatchEvent(new Event('wire:logout'));

  /*
   * Explicit sign-out must also invalidate auto-unlock: clear the
   * cached unlock key (OS-secured via safeStorage in Electron,
   * IndexedDB in the browser) so the next launch goes through the
   * normal password flow, exactly like a fresh device.
   *
   * Fire-and-forget: logout() has always been synchronous and
   * existing callers (api.js on a real 401, the Settings sign-out
   * button before window.location.reload()) call it without awaiting.
   */
  clearPersistedUnlockKey(signedOutUser).catch(err => {
    console.error(
      '[Identity] Failed to clear unlock key on logout:',
      err
    );
  });
}

/* =========================================================
 * Server switching
 * ========================================================= */

async function changeNativeServer(rawAddress, errorElement = null) {
  if (!isNativeApp()) {
    return;
  }

  try {
    /*
     * Validate and normalize before changing anything.
     */
    const newEndpoint =
      setServerEndpoint(rawAddress);

    /*
     * The unlock key belongs to the old server origin.
     * Remove it before switching origins.
     */
    if (currentUser) {
      await clearPersistedUnlockKey(currentUser);
    }

    /*
     * Never send the old server's JWT to the new server.
     */
    setToken(null);
    currentUser = null;
    clearPendingVerification();
    resetSessionSecretKeyState();

    /*
     * The endpoint is already stored by setServerEndpoint().
     * Reload so every module starts from the new server.
     */
    window.location.reload();

    return newEndpoint;

  } catch (error) {
    console.error(
      '[Server] Failed to change server:',
      error
    );

    if (errorElement) {
      errorElement.textContent =
        error?.message ||
        'Failed to change server';
    }

    throw error;
  }
}

/* =========================================================
 * Auto-unlock ("Remember me on this device")
 *
 * The E2EE identity's derived unlock key (see identity.js /
 * identity-service.js) can be cached locally so a valid,
 * already-authenticated session can restore the identity on
 * the next launch without a password prompt.
 *
 * This is never the password itself and never the raw private key.
 *
 * Two backends, chosen automatically:
 * - Electron: OS-level secure storage
 * - Browser: IndexedDB, scoped by the server origin.
 * - Capacitor Android: IndexedDB, scoped by the selected server
 *   endpoint rather than capacitor://localhost.
 *
 * Both are opt-in: nothing is cached unless the user checks
 * "Remember me on this device" at login/unlock time.
 * ========================================================= */

function isElectron() {
  return (
    typeof window !== 'undefined' &&
    Boolean(
      window.electronAPI &&
      window.electronAPI.isElectron
    )
  );
}

/*
 * True only for the bundled Electron client.
 *
 * preload.js exposes electronAPI on both bundled and server-loaded Electron
 * pages, but exposes window.wireHost only when main passed the bundled
 * --wire-server-endpoint argument AND the page is wire-bundled:. Server-loaded
 * Electron has electronAPI but no wireHost, so the Secret Key surface must
 * treat it exactly like web.
 */
function isBundledClient() {
  return isElectron() && isRemoteServerMode();
}

/*
 * Returns the identity storage scope.
 *
 * Browser:
 * window.location.origin
 *
 * Electron:
 * The remote server's origin, which is also
 * window.location.origin.
 *
 * Capacitor:
 * The actual selected backend server.
 */
function getIdentityStorageOrigin() {
  return getServerEndpoint();
}

async function persistUnlockKey(
  unlockKey,
  user
) {
  if (
    !unlockKey ||
    !user
  ) {
    return;
  }

  try {
    const storageOrigin =
      getIdentityStorageOrigin();

    if (isElectron()) {
      await window.electronAPI.storeIdentityUnlockKey(
        storageOrigin,
        user.id,
        unlockKey
      );
    } else {
      await idbStoreUnlockKey(
        storageOrigin,
        user.id,
        unlockKey
      );
    }

  } catch (err) {
    console.error(
      '[Identity] Failed to persist unlock key:',
      err
    );
  }
}

export async function clearPersistedUnlockKey(user) {
  if (!user) {
    return;
  }

  try {
    const storageOrigin =
      getIdentityStorageOrigin();

    if (isElectron()) {
      await window.electronAPI.clearIdentityUnlockKey(
        storageOrigin,
        user.id
      );
    } else {
      await idbClearUnlockKey(
        storageOrigin,
        user.id
      );
    }

  } catch (err) {
    console.error(
      '[Identity] Failed to clear unlock key:',
      err
    );
  }
}

/*
 * Attempts to unlock the E2EE identity using material cached from
 * a previous successful login on this device.
 */
export async function attemptAutoUnlock(
  user,
  currentToken
) {
  if (
    !user ||
    !currentToken
  ) {
    return false;
  }

  let cached;

  try {
    const storageOrigin =
      getIdentityStorageOrigin();

    cached =
      isElectron()
        ? await window.electronAPI.getIdentityUnlockKey(
            storageOrigin,
            user.id
          )
        : await idbGetUnlockKey(
            storageOrigin,
            user.id
          );

  } catch (err) {
    console.error(
      '[Identity] Failed to read unlock key:',
      err
    );

    return false;
  }

  const unlockKey =
    cached && cached.unlockKey;

  if (!unlockKey) {
    return false;
  }

  try {
    await restoreIdentityWithUnlockKey(
      unlockKey,
      currentToken
    );

    return true;

  } catch (err) {
    console.warn(
      '[Identity] Auto-unlock failed, falling back to password:',
      err
    );

    await clearPersistedUnlockKey(user);

    return false;
  }
}

/* =========================================================
 * Identity
 * ========================================================= */

export async function initializeIdentity(
  password,
  onSuccess = null,
  { rememberMe = undefined, secretKeyBytes = null } = {}
) {
  if (!token) {
    throw new Error(
      'Authentication token not found'
    );
  }

  if (
    typeof password !== 'string' ||
    password.length === 0
  ) {
    throw new Error(
      'Password is required'
    );
  }

  const identity =
    await api(
      '/api/me/identity-key',
      {
        method: 'GET',

        headers: {
          'Authorization': `Bearer ${token}`
        }
      }
    );

  if (
    !identity ||
    typeof identity.exists !== 'boolean'
  ) {
    throw new Error(
      'Invalid identity response'
    );
  }

  let firstIdentityCreated = false;

  let result;

  if (!identity.exists) {
    console.log(
      '[Identity] Creating identity...'
    );

    result = await createIdentity(
      password,
      token,
      secretKeyBytes
    );

    firstIdentityCreated = true;

    console.log(
      '[Identity] Identity created successfully'
    );

  } else {
    console.log(
      '[Identity] Restoring identity...'
    );

    result = await restoreIdentity(
      password,
      token,
      secretKeyBytes
    );

    console.log(
      '[Identity] Identity restored successfully'
    );
  }

  if (rememberMe === true) {
    await persistUnlockKey(
      result?.unlockKey,
      currentUser
    );

  } else if (rememberMe === false) {
    await clearPersistedUnlockKey(
      currentUser
    );
  }

  if (
    typeof onSuccess === 'function'
  ) {
    await onSuccess();
  }

  // Roadmap 11.2: after the FIRST identity creation, offer Recovery Key
  // setup once. Fire-and-forget, after onSuccess has mounted the app:
  // the offer must never block or fail login/onboarding, and a retry
  // that lands on the restore branch does not re-offer.
  if (firstIdentityCreated) {
    void (async () => {
      try {
        const {
          offerRecoveryKeySetup
        } = await import(
          '../settings/settings-security.js'
        );

        await offerRecoveryKeySetup();
      } catch (error) {
        console.warn(
          '[Identity] Recovery Key offer failed:',
          error?.message || error
        );
      }
    })();
  }

  // Roadmap 11.3: after the app mounts, show a one-time notice when a
  // recovery event (a completed recovery or a recovery attempt that failed
  // the second factor) is newer than the last one this browser showed.
  // Fire-and-forget: it must never block or fail login/auto-unlock.
  void (async () => {
    try {
      const {
        maybeShowSecurityEventsNotice
      } = await import(
        '../settings/settings-security.js'
      );

      await maybeShowSecurityEventsNotice();
    } catch (error) {
      console.warn(
        '[Identity] Security events notice failed:',
        error?.message || error
      );
    }
  })();
}

/*
 * Runs initializeIdentity() with a couple of automatic retries.
 *
 * Used right after a fresh registration: the account and session are
 * already valid at that point (register() has already called
 * setToken()/setCurrentUser()), so a failure here is almost always
 * something transient — slow IndexedDB, a brief network hiccup on the
 * identity-key upload, a race with another tab — rather than a real,
 * permanent problem. Retrying a couple of times before giving up saves
 * the user from an avoidable "please sign in again" round trip.
 *
 * Each retry re-does the GET /api/me/identity-key check, so if an
 * earlier attempt's createIdentity() actually succeeded server-side
 * before failing locally, the retry correctly takes the "restore"
 * branch instead of trying to create a second identity.
 */
async function initializeIdentityWithRetries(
  password,
  options = {},
  attempts = 3
) {
  let lastError = null;

  /*
   * Deliberately does not take/call an onSuccess callback: this
   * function's job is identity setup only, so nothing here can
   * accidentally catch a later, unrelated failure (e.g. the caller's
   * post-identity app-startup step throwing) and mistake it for, or
   * retry it as, an identity-setup failure.
   */
  for (
    let attempt = 1;
    attempt <= attempts;
    attempt++
  ) {

    try {

      await initializeIdentity(
        password,
        null,
        options
      );

      lastError = null;

      break;

    } catch (err) {

      lastError = err;

      console.warn(
        `[Identity] initializeIdentity attempt ${attempt}/${attempts} failed:`,
        err
      );
    }
  }

  if (lastError) {
    throw lastError;
  }
}

/* =========================================================
 * Login
 * ========================================================= */

export async function login(
  username,
  password,
  options = {}
) {
  const { secretKeyBytes = null } = options;
  // Scheme 3 only: derive in the browser with the optional Secret Key slot
  // (zero slot when none is supplied, exactly as in 13.2a) and send only the
  // authKey. Unknown usernames get a deterministic fake salt of the same
  // shape, so the parameters reveal nothing.
  const kdf =
    await fetchPublicKdfParams(
      username
    );

  const { authKey, wrapKeyBytes } =
    await deriveCredentials(
      password,
      kdf.salt,
      kdf.iterations,
      secretKeyBytes
    );

  wrapKeyBytes.fill(0);

  const credentials = {
    username,
    auth_key: authKey
  };

  const data =
    await api(
      '/api/auth/login',
      {
        method: 'POST',

        headers: {
          'Content-Type': 'application/json'
        },

        body: JSON.stringify(credentials)
      }
    );

  if (
    !data ||
    data.id == null ||
    !data.username
  ) {
    throw new Error(
      'Invalid login response'
    );
  }

  if (
    data.requiresEmailVerification === true ||
    (
      data.email &&
      data.email_verified === false
    )
  ) {
    return data;
  }

  if (
    data.requiresTwoFactor === true
  ) {
    if (
      !data.challengeId
    ) {
      throw new Error(
        'Invalid two-factor authentication response'
      );
    }

    return data;
  }

  if (!data.token) {
    throw new Error(
      'Invalid login response'
    );
  }

  // An admin-set temporary password: the server only issued the restricted
  // password-change token. No session, no current user, no identity yet; the
  // caller shows the "choose a new password" step.
  if (data.requiresPasswordChange === true) {
    setToken(data.token);

    return data;
  }

  setToken(data.token);

  setCurrentUser({
    id: data.id,
    username: data.username,
    email: data.email ?? null,
    email_verified: Boolean(
      data.email_verified
    ),
    is_admin: Boolean(
      data.is_admin
    ),
    email_2fa_enabled: Boolean(
      data.email_2fa_enabled
    ),
    totp_enabled: Boolean(
      data.totp_enabled
    ),
    accent_color: data.accent_color ?? null
  });

  return data;
}

/* =========================================================
 * Verify Email 2FA
 * ========================================================= */

export async function verifyTwoFactor(
  userId,
  challengeId,
  code
) {
  const data =
    await api(
      '/api/auth/verify-2fa',
      {
        method: 'POST',

        headers: {
          'Content-Type': 'application/json'
        },

        body: JSON.stringify({
          userId,
          challengeId,
          code
        })
      }
    );

  if (
    !data ||
    !data.token ||
    data.id == null ||
    !data.username
  ) {
    throw new Error(
      'Invalid two-factor authentication response'
    );
  }

  // Restricted password-change token (see login()): no session yet.
  if (data.requiresPasswordChange === true) {
    setToken(data.token);

    return data;
  }

  setToken(data.token);

  setCurrentUser({
    id: data.id,
    username: data.username,
    email: data.email ?? null,
    email_verified: Boolean(
      data.email_verified
    ),
    is_admin: Boolean(
      data.is_admin
    ),
    email_2fa_enabled: Boolean(
      data.email_2fa_enabled
    ),
    totp_enabled: Boolean(
      data.totp_enabled
    ),
    accent_color: data.accent_color ?? null
  });

  return data;
}

/* =========================================================
 * Register
 * ========================================================= */

export async function register(
  username,
  email,
  password,
  options = {}
) {
  // Client-side policy: the server never sees the password, so it cannot
  // enforce a length. (Not checked at login: accounts created earlier may have
  // shorter passwords and must still be able to sign in.)
  if (
    typeof password !== 'string' ||
    password.length < MIN_PASSWORD_LENGTH
  ) {
    throw new Error(
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters`
    );
  }

  // Roadmap 07.3: the invite code is only sent when one is held; email is
  // omitted entirely when the account has none (email feature OFF), so the
  // server stores NULL instead of an empty string.
  const inviteCode =
    typeof options.inviteCode === 'string'
      ? options.inviteCode.trim()
      : '';

  const emailValue =
    typeof email === 'string'
      ? email.trim()
      : '';

  // F12: a fresh salt is generated here and the KDF runs in the browser; the
  // server receives the authKey and the salt, never the password.
  const kdfSalt =
    generateKdfSalt();

  const { authKey, wrapKeyBytes } =
    await deriveCredentials(
      password,
      kdfSalt,
      KDF_ITERATIONS
    );

  wrapKeyBytes.fill(0);

  const data =
    await api(
      '/api/auth/register',
      {
        method: 'POST',

        headers: {
          'Content-Type': 'application/json'
        },

        body: JSON.stringify({
          username,

          // Only present when the account has an address.
          ...(emailValue ? { email: emailValue } : {}),

          auth_key: authKey,
          kdf_salt: kdfSalt,
          kdf_iterations: KDF_ITERATIONS,

          // Only present when the link carried one.
          ...(inviteCode ? { invite_code: inviteCode } : {})
        })
      }
    );

  if (
    !data ||
    data.id == null ||
    !data.username
  ) {
    throw new Error(
      'Invalid registration response'
    );
  }

  if (data.requiresEmailVerification === true) {
    if (!data.email) {
      throw new Error(
        'Invalid registration response'
      );
    }

    pendingVerification = {
      userId: data.id,
      username: data.username,
      email: data.email,
      password
    };

    return data;
  }

  if (!data.token) {
    throw new Error(
      'Invalid registration response'
    );
  }

  setToken(data.token);

  setCurrentUser({
    id: data.id,
    username: data.username,
    email: data.email ?? null,
    email_verified: true,
    is_admin: Boolean(
      data.is_admin
    ),
    email_2fa_enabled: Boolean(
      data.email_2fa_enabled
    ),
    totp_enabled: Boolean(
      data.totp_enabled
    ),
    accent_color: data.accent_color ?? null
  });

  return data;
}

/* =========================================================
 * Email Verification
 * ========================================================= */

export async function verifyEmail(
  userId,
  code
) {
  const data =
    await api(
      '/api/auth/verify-email',
      {
        method: 'POST',

        headers: {
          'Content-Type': 'application/json'
        },

        body: JSON.stringify({
          userId,
          code
        })
      }
    );

  if (
    !data ||
    !data.token ||
    data.id == null ||
    !data.username
  ) {
    throw new Error(
      'Invalid email verification response'
    );
  }

  setToken(data.token);

  setCurrentUser({
    id: data.id,
    username: data.username,
    email: data.email ?? null,
    email_verified: true,
    is_admin: Boolean(
      data.is_admin
    ),
    email_2fa_enabled: Boolean(
      data.email_2fa_enabled
    ),
    totp_enabled: Boolean(
      data.totp_enabled
    ),
    accent_color: data.accent_color ?? null
  });

  return data;
}

export async function resendVerification(
  userId
) {
  const data =
    await api(
      '/api/auth/resend-verification',
      {
        method: 'POST',

        headers: {
          'Content-Type': 'application/json'
        },

        body: JSON.stringify({
          userId
        })
      }
    );

  if (
    !data ||
    data.success !== true
  ) {
    throw new Error(
      'Failed to resend verification code'
    );
  }

  return data;
}

/* =========================================================
 * Email Verification UI
 * ========================================================= */

function renderVerification(
  verification,
  onSuccess
) {
  const loginSecretKey =
    verification?.secretKey || null;

  const wrap =
    document.getElementById(
      'login-wrap'
    );

  if (!wrap) {
    console.error(
      'Login container not found'
    );
    return;
  }

  wrap.style.display = 'flex';

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    Verify your email
  </h1>

  <p class="hint">
    We sent a 6-digit verification code to
    <strong>${escapeHtml(verification.email)}</strong>
  </p>

  <form id="verification-form">

    <input
      type="text"
      id="verification-code"
      inputmode="numeric"
      autocomplete="one-time-code"
      maxlength="6"
      pattern="[0-9]{6}"
      placeholder="Verification code"
      required
    >

    <button
      type="submit"
      class="btn btn-primary"
    >
      Verify email
    </button>

  </form>

  <div
    id="verification-error"
    class="field-error"
  ></div>

  <div class="auth-switch">
    Didn't receive the code?

    <button
      type="button"
      id="resend-verification"
      class="btn btn-ghost btn-sm auth-link-btn"
     
    >
      Resend
    </button>
  </div>

  <div class="auth-switch">
    <button
      type="button"
      id="back-to-login"
      class="btn btn-ghost btn-sm"
    >
      Back to login
    </button>
  </div>

</div>
`;

  const form =
    document.getElementById(
      'verification-form'
    );

  const codeInput =
    document.getElementById(
      'verification-code'
    );

  const errorEl =
    document.getElementById(
      'verification-error'
    );

  const resendButton =
    document.getElementById(
      'resend-verification'
    );

  const backButton =
    document.getElementById(
      'back-to-login'
    );

  if (form) {
    form.onsubmit = async (event) => {
      event.preventDefault();

      const code =
        codeInput?.value.trim() || '';

      if (!/^\d{6}$/.test(code)) {
        if (errorEl) {
          errorEl.textContent =
            'Enter the 6-digit verification code';
        }

        codeInput?.focus();

        return;
      }

      const button =
        form.querySelector(
          'button[type="submit"]'
        );

      if (button) {
        button.disabled = true;
      }

      if (errorEl) {
        errorEl.textContent = '';
      }

      let verified = false;

      try {
        await verifyEmail(
          verification.userId,
          code
        );

        verified = true;

        const password =
          verification.password;

        if (
          typeof password !== 'string' ||
          password.length === 0
        ) {
          throw new Error(
            'Registration password is no longer available'
          );
        }

        /*
         * verifyEmail() has already set a valid token/currentUser.
         * From here, identity setup is the same separate, retriable
         * step as in the direct-registration path above (see
         * initializeIdentityWithRetries()), so a failure here must not
         * be reported as an "Email verification failed" error either.
         */
        await initializeIdentityWithRetries(
          password,
          loginSecretKey
            ? {
                secretKeyBytes:
                  loginSecretKey.slot
              }
            : {}
        );

        if (!loginSecretKey) {
          clearPendingVerification();
        }

        if (
          typeof onSuccess === 'function'
        ) {
          await onSuccess();
        }

        if (loginSecretKey) {
          await finalizeLoginSecretKey({
            electronApp: isBundledClient(),
            origin: getServerEndpoint(),
            username: verification.username,
            slot: loginSecretKey.slot,
            usedRealKey:
              loginSecretKey.usedRealKey === true,
            fromSaved:
              loginSecretKey.fromSaved === true
          });

          clearPendingVerification();
        }

      } catch (error) {
        console.error(
          verified
            ? 'Account verified, but identity setup failed:'
            : 'Email verification failed:',
          error
        );

        if (verified) {

          /*
           * The account is verified and the session is valid — route
           * to a normal sign-in screen, which retries the exact same
           * initializeIdentity() call, rather than leaving the user
           * stuck on the verification form.
           */
          clearPendingVerification();

          renderLogin(
            onSuccess
          );

          const retryErrorEl =
            document.getElementById(
              'auth-error'
            );

          if (retryErrorEl) {
            retryErrorEl.textContent =
              loginSecretKey
                ? "Your email was verified, but we couldn't finish " +
                  'setting up encryption. Please sign in to try again.'
                : "Your account was created, but we couldn't finish " +
                  'setting up encryption. Please sign in to try again.';
          }

          return;
        }

        if (errorEl) {
          errorEl.textContent =
            error?.message ||
            'Email verification failed';
        }

        if (button) {
          button.disabled = false;
        }

        if (codeInput) {
          codeInput.value = '';
          codeInput.focus();
        }
      }
    };
  }

  if (resendButton) {
    resendButton.onclick = async () => {
      resendButton.disabled = true;

      if (errorEl) {
        errorEl.textContent = '';
      }

      try {
        await resendVerification(
          verification.userId
        );

        if (errorEl) {
          errorEl.textContent =
            'A new verification code has been sent.';
        }

      } catch (error) {
        console.error(
          'Failed to resend verification code:',
          error
        );

        if (errorEl) {
          errorEl.textContent =
            error?.message ||
            'Failed to resend verification code';
        }

      } finally {
        setTimeout(() => {
          resendButton.disabled = false;
        }, 1000);
      }
    };
  }

  if (backButton) {
    backButton.onclick = () => {
      clearPendingVerification();
      renderLogin(onSuccess);
    };
  }

  codeInput?.focus();
}

/* =========================================================
 * Two-Factor Authentication UI
 * ========================================================= */

/* =========================================================
 * Forced password change (admin-created account, first login)
 * ========================================================= */

function renderForcedPasswordChange(
  username,
  temporaryPassword,
  onSuccess
) {
  const wrap =
    document.getElementById(
      'login-wrap'
    );

  if (!wrap) {
    console.error(
      'Login container not found'
    );
    return;
  }

  wrap.style.display = 'flex';

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    Choose a new password
  </h1>

  <p class="hint">
    An administrator set a temporary password for
    <strong>${escapeHtml(username)}</strong>.
    Choose your own (at least ${MIN_PASSWORD_LENGTH} characters) to continue.
    It also protects your encryption keys and cannot be recovered.
  </p>

  <form id="forced-change-form">

    <input
      type="password"
      id="forced-new-password"
      placeholder="New password"
      autocomplete="new-password"
      required
    >

    <input
      type="password"
      id="forced-new-password-confirm"
      placeholder="Confirm new password"
      autocomplete="new-password"
      required
    >

    <button
      type="submit"
      class="btn btn-primary"
    >
      Change password
    </button>

  </form>

  <div
    id="forced-change-error"
    class="field-error"
  ></div>

</div>
`;

  const form =
    document.getElementById(
      'forced-change-form'
    );

  const errorEl =
    document.getElementById(
      'forced-change-error'
    );

  form.onsubmit = async (event) => {
    event.preventDefault();

    const next =
      document.getElementById(
        'forced-new-password'
      ).value;

    const confirmation =
      document.getElementById(
        'forced-new-password-confirm'
      ).value;

    const button =
      form.querySelector(
        'button[type="submit"]'
      );

    errorEl.textContent = '';

    if (next.length < MIN_PASSWORD_LENGTH) {
      errorEl.textContent =
        `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
      return;
    }

    if (next !== confirmation) {
      errorEl.textContent =
        'Passwords do not match';
      return;
    }

    if (next === temporaryPassword) {
      errorEl.textContent =
        'Choose a password different from the temporary one';
      return;
    }

    button.disabled = true;

    try {
      const change =
        await prepareCredentialChange(
          temporaryPassword,
          next,
          token
        );

      await api(
        '/api/me/password',
        {
          method: 'PUT',

          headers: {
            'Content-Type': 'application/json'
          },

          body: JSON.stringify(change)
        }
      );

      // The restricted token is spent. Sign in normally with the new password.
      setToken(null);

      await login(
        username,
        next
      );

      await initializeIdentity(
        next,
        async () => {
          if (
            typeof onSuccess === 'function'
          ) {
            await onSuccess();
          }
        }
      );

    } catch (error) {
      console.error(
        'Forced password change failed:',
        error
      );

      errorEl.textContent =
        error.message ||
        'Failed to change password';

      button.disabled = false;
    }
  };

  document.getElementById(
    'forced-new-password'
  )?.focus();
}


function renderTwoFactor(
  twoFactor,
  password,
  onSuccess
) {
  const pendingSecretKey =
    pendingVerification?.secretKey || null;

  const wrap =
    document.getElementById(
      'login-wrap'
    );

  if (!wrap) {
    console.error(
      'Login container not found'
    );
    return;
  }

  wrap.style.display = 'flex';

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    Two-factor authentication
  </h1>

  <p class="hint">
    ${
      twoFactor.twoFactorMethod === 'totp'
        ? 'Enter the 6-digit code from your authenticator app, or a recovery code.'
        : `We sent a 6-digit verification code to
    <strong>${escapeHtml(twoFactor.email || 'your email')}</strong>`
    }
  </p>

  <p class="hint" id="two-factor-clock-diff"></p>

  <form id="two-factor-form">

    <input
      type="text"
      id="two-factor-code"
      inputmode="text"
      autocomplete="one-time-code"
      maxlength="19"
      placeholder="Verification code"
      required
    >

    <button
      type="submit"
      class="btn btn-primary"
    >
      Verify
    </button>

  </form>

  <div
    id="two-factor-error"
    class="field-error"
  ></div>

  <div class="auth-switch">
    <button
      type="button"
      id="two-factor-back"
      class="btn btn-ghost btn-sm"
    >
      Back to login
    </button>
  </div>

</div>
`;

  const form =
    document.getElementById(
      'two-factor-form'
    );

  const codeInput =
    document.getElementById(
      'two-factor-code'
    );

  const errorEl =
    document.getElementById(
      'two-factor-error'
    );

  const backButton =
    document.getElementById(
      'two-factor-back'
    );

  if (form) {
    form.onsubmit = async (event) => {
      event.preventDefault();

      const code =
        codeInput?.value.trim() || '';

      const isTotp = twoFactor.twoFactorMethod === 'totp';
      const codeOk = isTotp
        ? (/^\d{6}$/.test(code) || /^[A-Za-z2-7]{4}(-[A-Za-z2-7]{4}){3}$/.test(code))
        : /^\d{6}$/.test(code);
      if (!codeOk) {
        if (errorEl) {
          errorEl.textContent = isTotp
            ? 'Enter the 6-digit code or a recovery code'
            : 'Enter the 6-digit verification code';
        }

        codeInput?.focus();

        return;
      }

      const button =
        form.querySelector(
          'button[type="submit"]'
        );

      if (button) {
        button.disabled = true;
      }

      if (errorEl) {
        errorEl.textContent = '';
      }

      let twoFactorVerified = false;

      try {
        const verified =
          await verifyTwoFactor(
            twoFactor.id,
            twoFactor.challengeId,
            code
          );

        twoFactorVerified = true;

        if (verified.recoveryCodeUsed) {
          try {
            const { showToast } = await import('./utils.js');
            showToast(`Recovery code used. ${verified.recoveryCodesRemaining ?? 0} recovery codes remaining.`, 'success');
          } catch { /* toast is cosmetic */ }
        }

        if (verified.requiresPasswordChange === true) {
          clearPendingVerification();

          renderForcedPasswordChange(
            verified.username,
            password,
            onSuccess
          );

          return;
        }

        await initializeIdentity(
          password,
          async () => {
            if (
              typeof onSuccess === 'function'
            ) {
              await onSuccess();
            }

            if (pendingSecretKey) {
              await finalizeLoginSecretKey({
                electronApp: isBundledClient(),
                origin: getServerEndpoint(),
                username: verified.username,
                slot: pendingSecretKey.slot,
                usedRealKey:
                  pendingSecretKey.usedRealKey === true,
                fromSaved:
                  pendingSecretKey.fromSaved === true
              });

              clearPendingVerification();
            }
          },
          pendingSecretKey
            ? {
                secretKeyBytes:
                  pendingSecretKey.slot
              }
            : {}
        );

        if (!pendingSecretKey) {
          clearPendingVerification();
        }

      } catch (error) {
        console.error(
          'Two-factor authentication failed:',
          error
        );

        if (twoFactorVerified) {
          /*
           * The second factor was accepted, so the account/session is
           * valid; only the local identity step failed. Drop the held
           * Secret Key slot and route to a clean sign-in retry instead
           * of leaving the user on the 2FA form.
           */
          clearPendingVerification();

          renderLogin(onSuccess);

          const retryErrorEl =
            document.getElementById(
              'auth-error'
            );

          if (retryErrorEl) {
            retryErrorEl.textContent =
              "Two-factor verification succeeded, but we couldn't " +
              'finish setting up encryption. Please sign in to try again.';
          }

          return;
        }

        if (errorEl) {
          errorEl.textContent =
            error?.message ||
            'Two-factor authentication failed';
        }

        if (button) {
          button.disabled = false;
        }

        if (codeInput) {
          codeInput.value = '';
          codeInput.focus();
        }
      }
    };
  }

  if (backButton) {
    backButton.onclick = () => {
      clearPendingVerification();
      renderLogin(onSuccess);
    };
  }

  const clockDiffEl = document.getElementById('two-factor-clock-diff');
  if (clockDiffEl && twoFactor.serverRawMs) {
    const diffSec = Math.round((Number(twoFactor.serverRawMs) - Date.now()) / 1000);
    clockDiffEl.textContent = Math.abs(diffSec) < 2
      ? 'Server clock matches your device clock.'
      : diffSec > 0
        ? `Server clock is about ${diffSec}s ahead of your device clock.`
        : `Server clock is about ${-diffSec}s behind your device clock.`;
  }

  codeInput?.focus();
}

/* =========================================================
 * Recovery Key login (roadmap 11.3 + 11.4 atomic replacement)
 *
 * Five cards, all rendered into #login-wrap like the login cards:
 *   1. username + Recovery Key          (POST /api/auth/recovery/start)
 *   2. second factor, when the account has one (POST .../verify-2fa)
 *   3. choose a new password            (local prepare; sends nothing)
 *   4. save the NEW Recovery Key and re-type 3 groups
 *                                       (POST .../complete, which also
 *                                        installs the new record atomically)
 *   5. save a forced NEW Secret Key and re-type 3 groups (ROADMAP 13.3d;
 *      shown only after /complete returns 409 secret_key_required; the
 *      Retry /complete reuses the same pending Recovery Key and the same
 *      retained Secret Key slot)
 *
 * The old Recovery Key text only ever lives in this closure: it is not put
 * in the DOM after step 1 (the input is destroyed with the card), not stored,
 * and not logged. The crypto (unwrap + rewrap under the new password + build
 * and self-check the new record) is in crypto/recovery-service.js.
 *
 * Step 3 sends NOTHING: the new key is generated locally and the server
 * keeps the old record until step 4 is confirmed. Leaving before confirming
 * therefore leaves the old key valid. On an ambiguous /complete failure
 * (network loss, 5xx, invalid_ticket after send) the UI never claims nothing
 * changed: the user is sent to sign in with the new password, which succeeds
 * only if the atomic commit really happened. The pending new key/password
 * stay in memory (module-level, one per username) for a retry/restart and
 * are NOT regenerated; they are dropped on success or page close.
 * The forced Secret Key slot lives in the same entry (never in the DOM as
 * bytes; only its canonical text is shown), is retained across recoverable
 * retry failures and is zeroed when the flow is completed, abandoned or
 * superseded.
 * ========================================================= */

function recoveryCardShell() {
  const wrap =
    document.getElementById(
      'login-wrap'
    );

  if (!wrap) {
    console.error(
      'Login container not found'
    );
    return null;
  }

  wrap.style.display = 'flex';
  return wrap;
}

// One pending prepared recovery per page (the pending new key/password must
// not be regenerated on retry or on a restart of the recovery cards).
let recoveryPendingEntry = null;

function findPendingRecovery(username) {
  if (!recoveryPendingEntry) return null;
  if (recoveryPendingEntry.username !== username) return null;
  return recoveryPendingEntry.pending;
}

function storePendingRecovery(username, pending) {
  if (recoveryPendingEntry) {
    if (recoveryPendingEntry.username !== username) {
      clearPendingRecovery(recoveryPendingEntry.username);
    } else {
      const oldPending = recoveryPendingEntry.pending;
      if (recoveryPendingEntry.forced) {
        zeroSecretKeySlot(recoveryPendingEntry.forced.keyBytes);
      }
      recoveryPendingEntry = null;
      if (oldPending && oldPending !== pending) {
        disposePreparedRecovery(oldPending);
      }
    }
  }
  recoveryPendingEntry = { username, pending, forced: null };
}

function disposePreparedRecovery(pending) {
  if (!pending) return;
  void import('../crypto/recovery-service.js').then(({ disposeRecoveryLogin }) => {
    disposeRecoveryLogin(pending);
  }).catch(() => {});
}

function clearPendingRecovery(username) {
  if (!recoveryPendingEntry) return;
  if (username !== undefined && recoveryPendingEntry.username !== username) return;
  const entry = recoveryPendingEntry;
  recoveryPendingEntry = null;
  if (entry.forced) {
    zeroSecretKeySlot(entry.forced.keyBytes);
  }
  disposePreparedRecovery(entry.pending);
}

// Return the retained forced Secret Key slot for `pending`, creating it once
// and reusing the exact same bytes for every retry/restart of this pending
// recovery. Returns null when the entry no longer matches (abandoned).
function getOrCreateForcedSecretKey(pending) {
  const entry = recoveryPendingEntry;
  if (!entry || entry.pending !== pending) return null;
  if (
    entry.forced &&
    entry.forced.newPassword === pending.newPassword &&
    entry.forced.keyBytes instanceof Uint8Array &&
    entry.forced.keyBytes.length === 16
  ) {
    return entry.forced.keyBytes;
  }
  if (entry.forced) {
    zeroSecretKeySlot(entry.forced.keyBytes);
    entry.forced = null;
  }
  const keyBytes = generateNewSecretKeySlot();
  entry.forced = { newPassword: pending.newPassword, keyBytes };
  return keyBytes;
}

// /complete failures after which the server MAY have committed (lost
// response, 5xx, or the ticket was consumed by a commit whose response never
// arrived). Never tell the user "nothing was changed" in these cases.
function isAmbiguousRecoveryFailure(error) {
  if (!error) return true;
  if (error.code === 'invalid_pending') return false;
  if (error.code === 'network_error' || error.code === 'invalid_ticket' || error.code === 'invalid_response') {
    return true;
  }
  if (!Number.isInteger(error.status)) return true;
  return error.status >= 500;
}

function renderRecoveryStart(onSuccess) {
  const wrap = recoveryCardShell();
  if (!wrap) return;

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    Recover your account
  </h1>

  <p class="hint">
    Enter your username and your Recovery Key. Your password will be
    replaced, every other signed-in device will be signed out, and before
    recovery finishes you will be shown a new Recovery Key to replace the
    one you use now.
  </p>

  <form id="recovery-form">

    <input
      type="text"
      id="recovery-username"
      placeholder="Username"
      autocomplete="username"
      autocapitalize="none"
      spellcheck="false"
      required
    >

    <textarea
      id="recovery-key"
      placeholder="Recovery Key"
      autocomplete="off"
      autocapitalize="characters"
      spellcheck="false"
      rows="2"
      required
    ></textarea>

    <p class="hint auth-recovery-hint">
      The key has 55 characters in groups of four. Spaces, dashes and
      lower-case letters are fine.
    </p>

    <button
      type="submit"
      class="btn btn-primary"
    >
      Continue
    </button>

  </form>

  <div
    id="recovery-error"
    class="field-error"
  ></div>

  <div class="auth-switch">

    <button
      type="button"
      id="recovery-back"
      class="btn btn-ghost btn-sm"
    >
      Back to sign in
    </button>

  </div>

</div>
`;

  const form = document.getElementById('recovery-form');
  const usernameInput = document.getElementById('recovery-username');
  const keyInput = document.getElementById('recovery-key');
  const errorEl = document.getElementById('recovery-error');
  const backButton = document.getElementById('recovery-back');

  if (backButton) {
    backButton.onclick = () => renderLogin(onSuccess);
  }

  if (!form) return;

  form.onsubmit = async (event) => {
    event.preventDefault();

    const username = (usernameInput?.value || '').trim();
    const recoveryKeyText = keyInput?.value || '';

    if (!username) {
      if (errorEl) errorEl.textContent = 'Enter your username';
      usernameInput?.focus();
      return;
    }

    const button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    if (errorEl) errorEl.textContent = '';

    try {
      const {
        beginRecoveryLogin
      } = await import('../crypto/recovery-service.js');

      const started = await beginRecoveryLogin({
        username,
        recoveryKeyText,
      });

      const ctx = { username, recoveryKeyText };

      if (started.status === 'second_factor_required') {
        renderRecoveryTwoFactor(started, ctx, onSuccess);
        return;
      }

      renderRecoveryNewPassword(started, ctx, onSuccess);

    } catch (error) {
      console.error('Recovery start failed:', error);

      if (errorEl) {
        const pendingNotice = findPendingRecovery(username)
          ? ' If you already confirmed a new Recovery Key, sign in with your new password.'
          : '';
        errorEl.textContent =
          (error?.message ||
            'Recovery failed. Check the username and the Recovery Key.') +
          pendingNotice;
      }

      if (button) button.disabled = false;
      keyInput?.focus();
    }
  };

  usernameInput?.focus();
}

function renderRecoveryTwoFactor(recovery, ctx, onSuccess) {
  const wrap = recoveryCardShell();
  if (!wrap) return;

  const isTotp = recovery.method === 'totp';

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    Two-factor authentication
  </h1>

  <p class="hint">
    ${
      isTotp
        ? 'Enter the 6-digit code from your authenticator app, or a recovery code.'
        : 'We sent a 6-digit verification code to the email address on the account.'
    }
  </p>

  ${
    isTotp
      ? `<p class="hint auth-recovery-hint">
          A code cannot be used twice: if you already used it, wait for the next
          code or use another recovery code. Recovery steps expire 30 minutes
          after the Recovery Key was accepted; if that happens, start again.
        </p>`
      : `<p class="hint auth-recovery-hint">
          Recovery steps expire 30 minutes after the Recovery Key was accepted.
          If that happens, start again.
        </p>`
  }

  <form id="recovery-2fa-form">

    <input
      type="text"
      id="recovery-2fa-code"
      inputmode="text"
      autocomplete="one-time-code"
      maxlength="19"
      placeholder="Verification code"
      required
    >

    <button
      type="submit"
      class="btn btn-primary"
    >
      Verify
    </button>

  </form>

  <div
    id="recovery-2fa-error"
    class="field-error"
  ></div>

  <div class="auth-switch">

    <button
      type="button"
      id="recovery-2fa-back"
      class="btn btn-ghost btn-sm"
    >
      Start again
    </button>

  </div>

</div>
`;

  const form = document.getElementById('recovery-2fa-form');
  const codeInput = document.getElementById('recovery-2fa-code');
  const errorEl = document.getElementById('recovery-2fa-error');
  const backButton = document.getElementById('recovery-2fa-back');

  if (backButton) {
    backButton.onclick = () => renderRecoveryStart(onSuccess);
  }

  if (!form) return;

  form.onsubmit = async (event) => {
    event.preventDefault();

    const code = codeInput?.value.trim() || '';
    const codeOk = isTotp
      ? (/^\d{6}$/.test(code) || /^[A-Za-z2-7]{4}(-[A-Za-z2-7]{4}){3}$/.test(code))
      : /^\d{6}$/.test(code);

    if (!codeOk) {
      if (errorEl) {
        errorEl.textContent = isTotp
          ? 'Enter the 6-digit code or a recovery code'
          : 'Enter the 6-digit verification code';
      }
      codeInput?.focus();
      return;
    }

    const button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    if (errorEl) errorEl.textContent = '';

    try {
      const {
        verifyRecoverySecondFactor
      } = await import('../crypto/recovery-service.js');

      const ticket = await verifyRecoverySecondFactor({
        challengeId: recovery.challengeId,
        code,
      });

      renderRecoveryNewPassword(ticket, ctx, onSuccess);

    } catch (error) {
      console.error('Recovery second factor failed:', error);

      if (errorEl) {
        errorEl.textContent =
          error?.message ||
          'That code is not valid';
      }

      if (button) button.disabled = false;
      if (codeInput) {
        codeInput.value = '';
        codeInput.focus();
      }
    }
  };

  codeInput?.focus();
}

async function finishRecoverySignIn(
  data,
  newPassword,
  onSuccess,
  { secretKeyBytes = null } = {}
) {
  setToken(data.token);

  setCurrentUser({
    id: data.id,
    username: data.username,
    email: data.email ?? null,
    email_verified: Boolean(data.email_verified),
    is_admin: Boolean(data.is_admin),
    email_2fa_enabled: Boolean(data.email_2fa_enabled),
    totp_enabled: Boolean(data.totp_enabled),
    accent_color: data.accent_color ?? null,
  });

  // The user just performed this recovery: do not tell them about it
  // as if it were someone else's action.
  try {
    const {
      fetchSecurityEvents,
      markSecurityEventsSeen
    } = await import('./security-events.js');

    markSecurityEventsSeen(data.id, await fetchSecurityEvents());
  } catch {
    // Notice suppression is cosmetic; never block the recovery.
  }

  await initializeIdentity(
    newPassword,
    async () => {
      if (typeof onSuccess === 'function') {
        await onSuccess();
      }
    },
    { rememberMe: false, secretKeyBytes }
  );
}

// Ambiguous /complete failure: the server MAY have committed the new
// password + Recovery Key (+ Secret Key on the forced 13.3d retry). Never say
// "nothing was changed"; send the user to sign in with the new password
// (success proves the commit happened). The pending key/password (and the
// retained forced Secret Key slot) stay in memory so a failed sign-in can
// retry or restart recovery without regenerating them.
async function showRecoverySignInAfterAmbiguous(ctx, onSuccess, { message = null } = {}) {
  const wrappedSuccess = async () => {
    clearPendingRecovery(ctx.username);
    if (typeof onSuccess === 'function') await onSuccess();
  };

  // renderLogin() is asynchronous (it awaits the auth config before it
  // replaces the card), so wait for the sign-in card before filling in the
  // username and the ambiguous-result message. Setting them synchronously
  // would target the old card (or nothing) and lose the message.
  await renderLogin(wrappedSuccess);

  const errorEl = document.getElementById('auth-error');
  if (errorEl) {
    errorEl.textContent = typeof message === 'string' && message
      ? message
      : 'The recovery request did not get a clear answer, so your new password ' +
        'and Recovery Key may already be active. Sign in with your new password. ' +
        'If sign-in fails, start recovery again with your old Recovery Key (it ' +
        'still works if recovery did not finish).';
  }
  const usernameInput = document.getElementById('auth-username');
  if (usernameInput && ctx.username) usernameInput.value = ctx.username;
  document.getElementById('auth-password')?.focus();
}

function renderRecoveryNewPassword(ticketBody, ctx, onSuccess) {
  const wrap = recoveryCardShell();
  if (!wrap) return;

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    Choose a new password
  </h1>

  <p class="hint">
    This password unlocks your encrypted messages on this device. Other
    devices will have to sign in again. Next you will be shown a new Recovery
    Key to replace the one you just used.
  </p>

  <form id="recovery-password-form">

    <input
      type="password"
      id="recovery-new-password"
      placeholder="New password"
      autocomplete="new-password"
      required
    >

    <input
      type="password"
      id="recovery-confirm-password"
      placeholder="Confirm new password"
      autocomplete="new-password"
      required
    >

    <button
      type="submit"
      class="btn btn-primary"
    >
      Continue
    </button>

  </form>

  <div
    id="recovery-password-error"
    class="field-error"
  ></div>

  <div class="auth-switch">

    <button
      type="button"
      id="recovery-restart"
      class="btn btn-ghost btn-sm"
    >
      Start again
    </button>

    <button
      type="button"
      id="recovery-signout"
      class="btn btn-ghost btn-sm"
    >
      Back to sign in
    </button>

  </div>

</div>
`;

  const form = document.getElementById('recovery-password-form');
  const passwordInput = document.getElementById('recovery-new-password');
  const confirmInput = document.getElementById('recovery-confirm-password');
  const errorEl = document.getElementById('recovery-password-error');
  const button = form?.querySelector('button[type="submit"]');

  const restart = document.getElementById('recovery-restart');
  if (restart) {
    restart.onclick = () => {
      ctx.recoveryKeyText = '';
      renderRecoveryStart(onSuccess);
    };
  }
  const signout = document.getElementById('recovery-signout');
  if (signout) {
    signout.onclick = () => {
      const wrappedSuccess = async () => {
        clearPendingRecovery(ctx.username);
        if (typeof onSuccess === 'function') await onSuccess();
      };
      renderLogin(wrappedSuccess);
    };
  }

  if (!form) return;

  form.onsubmit = async (event) => {
    event.preventDefault();

    const newPassword = passwordInput?.value || '';
    const confirmPassword = confirmInput?.value || '';

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      if (errorEl) errorEl.textContent = `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
      passwordInput?.focus();
      return;
    }

    if (newPassword !== confirmPassword) {
      if (errorEl) errorEl.textContent = 'Passwords do not match';
      confirmInput?.focus();
      return;
    }

    if (button) button.disabled = true;
    if (errorEl) errorEl.textContent = '';

    try {
      const {
        prepareRecoveryLogin
      } = await import('../crypto/recovery-service.js');

      // Reuse the pending new key/password if the user restarted recovery
      // with the same new password: never regenerate a key that was already
      // shown while the old record is still valid. A different password
      // cannot reuse it (the wrapper is bound to the password), so prepare a
      // fresh pending (the old key is still valid because nothing was sent).
      let pending = findPendingRecovery(ctx.username);
      if (pending && pending.newPassword !== newPassword) {
        clearPendingRecovery(ctx.username);
        pending = null;
      }
      if (!pending) {
        pending = await prepareRecoveryLogin({
          recoveryKeyText: ctx.recoveryKeyText,
          ticket: ticketBody,
          newPassword,
        });
        storePendingRecovery(ctx.username, pending);
      } else {
        pending.ticketToken = ticketBody.ticket;
      }

      if (passwordInput) passwordInput.value = '';
      if (confirmInput) confirmInput.value = '';

      await renderRecoveryNewKey(pending, ticketBody, ctx, onSuccess);

    } catch (error) {
      console.error('Recovery preparation failed:', error);

      if (errorEl) {
        errorEl.textContent =
          error?.message ||
          'Recovery failed. Nothing was changed.';
      }

      if (button) button.disabled = false;
      if (passwordInput) passwordInput.value = '';
      if (confirmInput) confirmInput.value = '';
      passwordInput?.focus();
    }
  };

  passwordInput?.focus();
}

/* ---------- Forced new Secret Key on recovery (ROADMAP 13.3d, §11.4) ---------- */

const RECOVERY_SECRET_KEY_HEADING =
  'This account had a Secret Key. Create a new one.';
const RECOVERY_SECRET_KEY_BODY =
  'Your old password and Secret Key stop working when you finish recovery. Nothing has changed yet.';
const RECOVERY_SECRET_KEY_SAVE_ONCE =
  'Save it now; it cannot be shown again.';
const RECOVERY_SECRET_KEY_WEB_SAVE =
  'This browser will not save it. You need it at your next sign-in. Consider changing it later in the desktop app.';
const RECOVERY_SECRET_KEY_FORMAT_HINT =
  'Secret Keys start with WSK1 and look like WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX.';
const RECOVERY_SECRET_KEY_LOSS_WARNING =
  'If you lose your Secret Key and your password and you have no Recovery Key, your encrypted messages cannot be recovered — not by you and not by the server operator.';
const RECOVERY_SECRET_KEY_RETYPE_PROMPT =
  'Type these groups from your Secret Key to confirm you saved it:';
const RECOVERY_SECRET_KEY_BUTTON =
  'Create new Secret Key';
const RECOVERY_SECRET_KEY_MISMATCH =
  'Those groups do not match the Secret Key above. Check them and try again.';
const RECOVERY_SECRET_KEY_AMBIGUOUS =
  'We could not confirm the change. Your new password, Recovery Key and Secret Key may already be active. Keep all of them and try the new ones first.';
const RECOVERY_SECRET_KEY_LOCAL_FAILURE =
  'Your password, Recovery Key and Secret Key were changed, but this device could not unlock your messages. Sign in again with your new password and Secret Key.';

/**
 * Build and mount the forced new Secret Key card. The key bytes and canonical
 * text are generated once per pending recovery and reused on every retry; the
 * card itself shows only the text. Every node is created with DOM APIs and
 * textContent/value; no innerHTML, href or src is written here.
 */
function startForcedRecoverySecretKey({
  pending,
  ticketBody,
  ctx,
  onSuccess,
}) {
  if (!pending || !pending.newPassword) return false;
  const recoveryKeyText = ctx.recoveryKeyText;
  if (typeof recoveryKeyText !== 'string' || !recoveryKeyText) return false;

  let keyBytes;
  let keyText;
  try {
    keyBytes = getOrCreateForcedSecretKey(pending);
    if (!keyBytes) return false;
    keyText = formatSecretKeySlotText(keyBytes);
  } catch (error) {
    console.error('Could not create a new Secret Key:', error);
    return false;
  }

  let controller = null;

  const handleConfirm = async () => {
    let attemptPending = null;
    let disposeAttempt = null;
    let submitted = false;
    let completed = false;

    try {
      const {
        prepareRecoveryLogin,
        submitRecoveryLogin,
        disposeRecoveryLogin,
      } = await import('../crypto/recovery-service.js');
      disposeAttempt = disposeRecoveryLogin;

      attemptPending = await prepareRecoveryLogin({
        recoveryKeyText,
        ticket: ticketBody,
        newPassword: pending.newPassword,
        secretKeyBytes: keyBytes,
        reuseRecoveryKey: pending,
        confirmSecretKey: async ({ keyText: preparedKeyText }) => {
          if (preparedKeyText !== keyText) return '';
          return controller?.verifyGroups() ? preparedKeyText : '';
        },
      });

      submitted = true;
      const data = await submitRecoveryLogin(attemptPending, {
        ticketToken: ticketBody.ticket,
      });

      completed = true;
      controller?.clearDisplay();
      ctx.recoveryKeyText = '';

      try {
        try {
          await finalizeRecoverySecretKey({
            electronApp: isBundledClient(),
            electronAPI: typeof window !== 'undefined' ? window.electronAPI : undefined,
            origin: getServerEndpoint(),
            username: data?.username || ctx.username,
            slot: keyBytes,
          });
        } catch {
          // finalizeRecoverySecretKey is written not to throw; keep the
          // committed recovery usable even if it ever did.
        }

        await finishRecoverySignIn(
          data,
          pending.newPassword,
          onSuccess,
          { secretKeyBytes: keyBytes }
        );
      } finally {
        clearPendingRecovery(ctx.username);
        ctx.recoveryKeyText = '';
        zeroSecretKeySlot(keyBytes);
      }
      return;
    } catch (error) {
      if (completed) {
        // The server committed password + Recovery Key + Secret Key; only
        // local identity restore failed. Pending state is already dropped.
        console.error('Forced recovery identity restore failed:', error);
        await renderLogin(onSuccess);
        const retryErrorEl = document.getElementById('auth-error');
        if (retryErrorEl) retryErrorEl.textContent = RECOVERY_SECRET_KEY_LOCAL_FAILURE;
        const usernameInput = document.getElementById('auth-username');
        if (usernameInput && ctx.username) usernameInput.value = ctx.username;
        return;
      }

      if (error?.code === 'invalid_ticket') {
        // Definitive expiry on the forced retry: nothing was committed. Keep
        // the pending keys and the shown candidate key so the user can still
        // save what they see, and let them restart or go back.
        controller?.setError(
          error?.message || 'This recovery has expired or was already used. Start again.'
        );
        controller?.setExpired();
        return;
      }

      if (
        submitted &&
        error?.name === 'RecoveryLoginError' &&
        isAmbiguousRecoveryFailure(error)
      ) {
        // The forced retry may have committed all three secrets. Keep the
        // pending Recovery Key and retained Secret Key slot in memory, drop
        // the displayed key, and never claim nothing changed.
        controller?.clearDisplay();
        ctx.recoveryKeyText = '';
        void showRecoverySignInAfterAmbiguous(ctx, onSuccess, {
          message: RECOVERY_SECRET_KEY_AMBIGUOUS,
        }).catch((renderError) => {
          console.error('Recovery sign-in screen failed:', renderError);
        });
        return;
      }

      controller?.setError(
        error?.message || 'Recovery failed. Nothing was changed.'
      );
      controller?.setBusy(false);
    } finally {
      if (attemptPending && attemptPending !== pending && disposeAttempt) {
        try {
          disposeAttempt(attemptPending);
        } catch {
          // Best effort: pending recovery 1 is retained separately.
        }
      }
    }
  };

  controller = showRecoverySecretKeyRequired({
    ctx,
    onSuccess,
    keyText,
    onConfirm: handleConfirm,
  });

  return controller !== null;
}

function showRecoverySecretKeyRequired({
  ctx,
  onSuccess,
  keyText,
  onConfirm,
}) {
  const wrap = recoveryCardShell();
  if (!wrap) return null;

  const selectionsMeta = pickSecretKeyCheckGroups(keyText);
  if (selectionsMeta.length !== 3) return null;
  const existingMark = wrap.querySelector('.login-mark');

  const card = document.createElement('div');
  card.className = 'card login-card';
  card.id = 'recovery-secret-key-card';
  if (existingMark) card.appendChild(existingMark.cloneNode(true));

  const heading = document.createElement('h1');
  heading.id = 'recovery-secret-key-heading';
  heading.textContent = RECOVERY_SECRET_KEY_HEADING;
  card.appendChild(heading);

  const body = document.createElement('p');
  body.className = 'hint';
  body.id = 'recovery-secret-key-body';
  body.textContent = RECOVERY_SECRET_KEY_BODY;
  card.appendChild(body);

  const secretArea = document.createElement('div');
  secretArea.className = 'auth-secret-key';
  card.appendChild(secretArea);

  const saveOnce = document.createElement('p');
  saveOnce.id = 'recovery-secret-key-save-once';
  saveOnce.className = 'auth-secret-key-save-once';
  saveOnce.textContent = RECOVERY_SECRET_KEY_SAVE_ONCE;
  secretArea.appendChild(saveOnce);

  if (!isBundledClient()) {
    const webBox = document.createElement('div');
    webBox.id = 'auth-secret-key-web';
    webBox.className = 'auth-secret-key-web';

    const warning = document.createElement('p');
    warning.id = 'auth-secret-key-warning';
    warning.className = 'auth-secret-key-warning';
    warning.textContent = WEB_SECRET_KEY_WARNING;
    webBox.appendChild(warning);

    const webSave = document.createElement('p');
    webSave.id = 'auth-secret-key-never-store';
    webSave.className = 'auth-secret-key-never-store';
    webSave.textContent = RECOVERY_SECRET_KEY_WEB_SAVE;
    webBox.appendChild(webSave);

    secretArea.appendChild(webBox);
  }

  const keyTextEl = document.createElement('textarea');
  keyTextEl.id = 'recovery-secret-key-text';
  keyTextEl.rows = 3;
  keyTextEl.readOnly = true;
  keyTextEl.autocomplete = 'off';
  keyTextEl.spellcheck = false;
  // Canonical key text reaches the DOM only as the textarea value.
  keyTextEl.value = keyText;
  secretArea.appendChild(keyTextEl);

  const copyRow = document.createElement('div');
  copyRow.className = 'settings-row-between-wide';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.id = 'recovery-secret-key-copy';
  copyBtn.className = 'btn btn-sm';
  copyBtn.textContent = 'Copy';
  copyRow.appendChild(copyBtn);
  secretArea.appendChild(copyRow);

  const formatHint = document.createElement('p');
  formatHint.id = 'recovery-secret-key-format-hint';
  formatHint.className = 'auth-secret-key-hint';
  formatHint.textContent = RECOVERY_SECRET_KEY_FORMAT_HINT;
  secretArea.appendChild(formatHint);

  const lossWarning = document.createElement('p');
  lossWarning.id = 'recovery-secret-key-loss';
  lossWarning.className = 'auth-secret-key-loss';
  lossWarning.textContent = RECOVERY_SECRET_KEY_LOSS_WARNING;
  secretArea.appendChild(lossWarning);

  const retypePrompt = document.createElement('p');
  retypePrompt.id = 'recovery-secret-key-retype-prompt';
  retypePrompt.className = 'auth-secret-key-hint';
  retypePrompt.textContent = RECOVERY_SECRET_KEY_RETYPE_PROMPT;
  secretArea.appendChild(retypePrompt);

  const checksEl = document.createElement('div');
  checksEl.id = 'recovery-secret-key-checks';
  secretArea.appendChild(checksEl);

  const checkInputs = [];
  for (const selection of selectionsMeta) {
    const groupWrap = document.createElement('div');
    groupWrap.className = 'recovery-secret-key-check';
    const label = document.createElement('div');
    label.className = 'settings-row-sublabel';
    label.textContent = `Retype ${selection.label} from the key above`;
    const input = document.createElement('input');
    input.type = 'text';
    input.id = `recovery-secret-key-check-${selection.index + 1}`;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', `Retype ${selection.label}`);
    groupWrap.appendChild(label);
    groupWrap.appendChild(input);
    checksEl.appendChild(groupWrap);
    checkInputs.push({ index: selection.index, input });
  }

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.id = 'recovery-secret-key-confirm';
  confirmBtn.className = 'btn btn-primary';
  confirmBtn.textContent = RECOVERY_SECRET_KEY_BUTTON;
  confirmBtn.disabled = true;
  card.appendChild(confirmBtn);

  const errorEl = document.createElement('div');
  errorEl.id = 'recovery-secret-key-error';
  errorEl.className = 'field-error';
  card.appendChild(errorEl);

  const switchRow = document.createElement('div');
  switchRow.className = 'auth-switch';
  const restartBtn = document.createElement('button');
  restartBtn.type = 'button';
  restartBtn.id = 'recovery-secret-key-restart';
  restartBtn.className = 'btn btn-ghost btn-sm';
  restartBtn.textContent = 'Start recovery again';
  const signinBtn = document.createElement('button');
  signinBtn.type = 'button';
  signinBtn.id = 'recovery-secret-key-signin';
  signinBtn.className = 'btn btn-ghost btn-sm';
  signinBtn.textContent = 'Back to sign in';
  switchRow.appendChild(restartBtn);
  switchRow.appendChild(signinBtn);
  card.appendChild(switchRow);

  let busy = false;
  let expired = false;
  let cleared = false;
  let mismatchShown = false;

  function collectSelections() {
    return checkInputs.map(({ index, input }) => ({ index, value: input.value }));
  }

  function groupsMatch() {
    return verifySecretKeyCheckGroups(keyText, collectSelections());
  }

  function setError(message = '') {
    errorEl.textContent = message;
    mismatchShown = message === RECOVERY_SECRET_KEY_MISMATCH;
  }

  function refresh() {
    if (cleared) return;
    for (const { input } of checkInputs) {
      input.disabled = busy || expired;
    }
    copyBtn.disabled = busy;
    restartBtn.disabled = busy;
    signinBtn.disabled = busy;
    confirmBtn.disabled = busy || expired || !groupsMatch();
  }

  function evaluateTyping() {
    if (busy || expired || cleared) return;
    const allFilled = checkInputs.every(
      ({ input }) => String(input.value || '').trim().length > 0
    );
    const matches = groupsMatch();
    if (allFilled && !matches) {
      setError(RECOVERY_SECRET_KEY_MISMATCH);
    } else if (mismatchShown) {
      setError('');
    }
    refresh();
  }

  function setBusy(value) {
    if (cleared) return;
    busy = value === true;
    refresh();
  }

  function setExpired() {
    if (cleared) return;
    busy = false;
    expired = true;
    refresh();
  }

  function clearDisplay() {
    cleared = true;
    busy = false;
    keyTextEl.value = '';
    for (const { input } of checkInputs) {
      input.value = '';
      input.disabled = true;
    }
    checksEl.replaceChildren();
    confirmBtn.disabled = true;
    copyBtn.disabled = true;
    restartBtn.disabled = true;
    signinBtn.disabled = true;
    errorEl.textContent = '';
  }

  for (const { input } of checkInputs) {
    input.addEventListener('input', evaluateTyping);
    input.addEventListener('change', evaluateTyping);
  }

  copyBtn.addEventListener('click', async () => {
    if (busy || cleared) return;
    try {
      await navigator.clipboard.writeText(keyText);
      const { showToast } = await import('./utils.js');
      showToast('Secret Key copied', 'success');
    } catch {
      keyTextEl.focus();
      keyTextEl.select();
    }
  });

  restartBtn.addEventListener('click', () => {
    if (busy || cleared) return;
    clearDisplay();
    ctx.recoveryKeyText = '';
    // Keep pending Recovery Key + retained Secret Key slot so a restart with
    // the same new password reuses both the same new Recovery Key and the
    // same new Secret Key. Nothing has been sent by leaving this card.
    renderRecoveryStart(onSuccess);
  });

  signinBtn.addEventListener('click', () => {
    if (busy || cleared) return;
    clearDisplay();
    ctx.recoveryKeyText = '';
    // Explicit abandon: drop pending keys too; nothing was sent by leaving.
    clearPendingRecovery(ctx.username);
    const wrappedSuccess = async () => {
      if (typeof onSuccess === 'function') await onSuccess();
    };
    renderLogin(wrappedSuccess);
  });

  confirmBtn.addEventListener('click', () => {
    if (busy || expired || cleared) return;
    if (!groupsMatch()) {
      setError(RECOVERY_SECRET_KEY_MISMATCH);
      refresh();
      return;
    }
    setError('');
    setBusy(true);
    void Promise.resolve(onConfirm()).catch(() => {
      if (cleared) return;
      setError('Recovery failed. Nothing was changed.');
      setBusy(false);
    });
  });

  const controller = {
    verifyGroups: groupsMatch,
    setError,
    setBusy,
    setExpired,
    clearDisplay,
  };

  wrap.replaceChildren(card);
  keyTextEl.focus();
  return controller;
}

async function renderRecoveryNewKey(pending, ticketBody, ctx, onSuccess) {
  const wrap = recoveryCardShell();
  if (!wrap) return;

  const {
    pickRecoveryKeyCheckGroups,
    verifyRecoveryKeyCheckGroups,
  } = await import('../crypto/recovery-service.js');

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    Save your new Recovery Key
  </h1>

  <p class="hint">
    This is the only time your new Recovery Key will be shown. Write it down
    and keep it somewhere safe. When you finish below, your old Recovery Key
    is spent and this new one replaces it. Without the key and your password,
    nobody — including the admin — can recover your encrypted messages.
  </p>

  <textarea
    id="recovery-new-key-text"
    rows="3"
    readonly
    autocomplete="off"
    spellcheck="false"
  ></textarea>

  <div class="settings-row-between-wide">
    <button type="button" id="recovery-new-key-copy" class="btn btn-sm">Copy</button>
    <button type="button" id="recovery-new-key-download" class="btn btn-sm">Download</button>
  </div>

  <div id="recovery-new-key-checks"></div>

  <button
    type="button"
    id="recovery-new-key-confirm"
    class="btn btn-primary"
  >
    Save key and finish recovery
  </button>

  <div
    id="recovery-new-key-error"
    class="field-error"
  ></div>

  <div class="auth-switch">

    <button
      type="button"
      id="recovery-new-key-restart"
      class="btn btn-ghost btn-sm"
    >
      Start recovery again
    </button>

    <button
      type="button"
      id="recovery-new-key-signin"
      class="btn btn-ghost btn-sm"
    >
      Back to sign in
    </button>

  </div>

</div>
`;

  const keyTextEl = document.getElementById('recovery-new-key-text');
  const checksEl = document.getElementById('recovery-new-key-checks');
  const errorEl = document.getElementById('recovery-new-key-error');
  const confirmBtn = document.getElementById('recovery-new-key-confirm');
  const restartBtn = document.getElementById('recovery-new-key-restart');
  const signinBtn = document.getElementById('recovery-new-key-signin');
  const copyBtn = document.getElementById('recovery-new-key-copy');
  const downloadBtn = document.getElementById('recovery-new-key-download');

  // Key text reaches the DOM only through the textarea value (never HTML).
  if (keyTextEl) keyTextEl.value = pending.keyText;

  const checkInputs = [];
  if (checksEl) {
    for (const sel of pickRecoveryKeyCheckGroups(pending.keyText)) {
      const groupWrap = document.createElement('div');
      const label = document.createElement('div');
      label.className = 'settings-row-sublabel';
      label.textContent = `Retype ${sel.label} from the key above`;
      const input = document.createElement('input');
      input.type = 'text';
      input.autocomplete = 'off';
      input.setAttribute('aria-label', `Retype ${sel.label}`);
      groupWrap.appendChild(label);
      groupWrap.appendChild(input);
      checksEl.appendChild(groupWrap);
      checkInputs.push({ index: sel.index, input });
    }
  }

  function setError(message = '') {
    if (errorEl) errorEl.textContent = message;
  }

  function clearKeyDisplay() {
    if (keyTextEl) keyTextEl.value = '';
    if (checksEl) {
      while (checksEl.firstChild) checksEl.removeChild(checksEl.firstChild);
    }
    checkInputs.length = 0;
  }

  copyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(pending.keyText);
      const { showToast } = await import('./utils.js');
      showToast('Recovery Key copied', 'success');
    } catch {
      keyTextEl?.select();
    }
  });

  downloadBtn?.addEventListener('click', () => {
    const blob = new Blob([pending.keyText], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    // xss-sink-owner: renderRecoveryNewKey
    a.href = url;
    a.download = 'wire-recovery-key.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });

  restartBtn?.addEventListener('click', () => {
    // Keep the pending key/password in memory: if the user comes back with
    // the same new password it is reused, not regenerated. The old key is
    // still valid because /complete has not been sent.
    ctx.recoveryKeyText = '';
    renderRecoveryStart(onSuccess);
  });

  signinBtn?.addEventListener('click', () => {
    const wrappedSuccess = async () => {
      ctx.recoveryKeyText = '';
      clearPendingRecovery(ctx.username);
      if (typeof onSuccess === 'function') await onSuccess();
    };
    renderLogin(wrappedSuccess);
  });

  confirmBtn?.addEventListener('click', async () => {
    setError('');

    if (!pending || !pending.keyText || !pending.newRecoveryKey) {
      setError('This recovery has expired. Start again.');
      return;
    }

    const selections = checkInputs.map(({ index, input }) => ({ index, value: input.value }));
    if (!verifyRecoveryKeyCheckGroups(pending.keyText, selections)) {
      setError('Those groups do not match the new Recovery Key above. Check them and try again.');
      return;
    }

    if (confirmBtn) confirmBtn.disabled = true;
    if (restartBtn) restartBtn.disabled = true;
    if (signinBtn) signinBtn.disabled = true;

    let completed = false;
    const newPassword = pending.newPassword;

    try {
      const {
        submitRecoveryLogin
      } = await import('../crypto/recovery-service.js');

      // The only network write in the whole recovery flow: password wrapper +
      // new_recovery_key travel together and are applied in one transaction.
      const data = await submitRecoveryLogin(pending, { ticketToken: ticketBody.ticket });

      completed = true;
      clearPendingRecovery(ctx.username);
      ctx.recoveryKeyText = '';
      clearKeyDisplay();

      await finishRecoverySignIn(data, newPassword, onSuccess);

    } catch (error) {
      console.error('Recovery completion failed:', error);

      if (completed) {
        // The server already committed the new password and signed the user
        // in; only local identity restore failed. Say so instead of claiming
        // nothing changed, and send them to a normal sign-in retry.
        ctx.recoveryKeyText = '';
        await renderLogin(onSuccess);
        const retryErrorEl = document.getElementById('auth-error');
        if (retryErrorEl) {
          retryErrorEl.textContent =
            'Your password and Recovery Key were changed, but this device ' +
            'could not unlock your messages. Sign in again with your new ' +
            'password.';
        }
        return;
      }

      // ROADMAP 13.3d: an account with a Secret Key cannot finish recovery
      // until a new one is created. The server refused the zero-slot request
      // definitively (ticket still valid, nothing changed); show the forced
      // new Secret Key card and retry with the same pending Recovery Key.
      if (
        error?.status === 409 &&
        error?.code === 'secret_key_required' &&
        pending.newSecretKey !== true
      ) {
        const entry = recoveryPendingEntry;
        if (entry && entry.username === ctx.username && entry.pending === pending) {
          clearKeyDisplay();
          let started = false;
          try {
            started = startForcedRecoverySecretKey({
              pending,
              ticketBody,
              ctx,
              onSuccess,
            });
          } catch (forcedError) {
            console.error('Forced Secret Key screen failed:', forcedError);
          }
          if (started) return;
          setError('Could not create a new Secret Key screen. Start recovery again.');
          if (confirmBtn) confirmBtn.disabled = false;
          if (restartBtn) restartBtn.disabled = false;
          if (signinBtn) signinBtn.disabled = false;
          return;
        }
      }

      if (isAmbiguousRecoveryFailure(error)) {
        // Leave the pending key/password in memory and navigate to sign-in;
        // success with the new password proves the commit happened.
        ctx.recoveryKeyText = '';
        clearKeyDisplay();
        void showRecoverySignInAfterAmbiguous(ctx, onSuccess).catch((renderError) => {
          console.error('Recovery sign-in screen failed:', renderError);
        });
        return;
      }

      // Definitive refusal (4xx): the server changed nothing, so the old key
      // and old password still work and the pending new key can be retried.
      setError(error?.message || 'Recovery failed. Nothing was changed.');
      if (confirmBtn) confirmBtn.disabled = false;
      if (restartBtn) restartBtn.disabled = false;
      if (signinBtn) signinBtn.disabled = false;
    }
  });

  keyTextEl?.focus();
}

/* =========================================================
 * Auth UI
 * ========================================================= */

async function renderAuthCard(
  mode,
  onSuccess
) {
  const wrap =
    document.getElementById(
      'login-wrap'
    );

  if (!wrap) {
    console.error(
      'Login container not found'
    );
    return;
  }

  wrap.style.display = 'flex';

  const isRegister =
    mode === 'register';

  const authConfig =
    await loadAuthConfig();

  /*
   * Roadmap 07.3: closed mode refuses registration in the API. Say so
   * plainly here instead of showing a form the server would reject — and
   * without hinting that invite codes exist.
   */
  if (
    isRegister &&
    !authConfig.registration_open
  ) {
    wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>Registration is closed</h1>

  <p class="hint">
    This server is not accepting new accounts.
    Ask an admin for an account.
  </p>

  <div class="auth-switch">

    <button
      type="button"
      id="switch-auth"
      class="btn btn-ghost btn-sm auth-link-btn"
    >
      Sign in
    </button>

  </div>

</div>
`;

    const closedSwitch =
      document.getElementById(
        'switch-auth'
      );

    if (closedSwitch) {
      closedSwitch.onclick = () =>
        renderLogin(onSuccess);
    }

    return;
  }

  const nativeApp =
    isNativeApp();

  /*
   * Any Electron window (server-loaded or bundled) still has the native
   * connect screen for the server selector below. The Secret Key surface
   * uses the narrower bundled-client helper so server-loaded Electron gets
   * the web warning/label and never touches saved-key IPC.
   */
  const electronWindow =
    isElectron();

  const bundledClient =
    isBundledClient();

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    ${
      isRegister
        ? 'Create your Wire account'
        : 'Sign in to Wire'
    }
  </h1>

  <p class="hint">
    Your private drive over WireGuard
  </p>

  <form id="auth-form">

    ${
      isRegister && authConfig.invite_required
        ? `
          <input
            type="text"
            id="auth-invite"
            placeholder="Invite code"
            autocomplete="off"
            spellcheck="false"
            value="${escapeHtml(initialInviteCode)}"
            required
          >
        `
        : ''
    }

    <input
      type="text"
      id="auth-username"
      placeholder="Username"
      autocomplete="username"
      required
    >

    ${
      isRegister
        ? `
          <input
            type="email"
            id="auth-email"
            placeholder="${
              authConfig.email_required
                ? 'Email'
                : 'Email (optional)'
            }"
            autocomplete="email"
            ${authConfig.email_required ? 'required' : ''}
          >

          ${
            authConfig.email_required
              ? ''
              : `
                <p class="hint auth-email-hint">
                  This server has email turned off, so an address is
                  optional. Without one there is no email-based password
                  recovery. An administrator cannot reset your password
                  or restore your encrypted keys and message history.
                  After you sign up, set up a Recovery Key in Settings
                  (Security) — it is shown once, and without it there is
                  no way back in if you forget your password.
                </p>
              `
          }
        `
        : ''
    }

    <input
      type="password"
      id="auth-password"
      placeholder="Password"
      autocomplete="${
        isRegister
          ? 'new-password'
          : 'current-password'
      }"
      required
    >

    ${
      isRegister
        ? `
          <input
            type="password"
            id="auth-password-confirm"
            placeholder="Confirm password"
            autocomplete="new-password"
            required
          >
        `
        : ''
    }

    ${
      !isRegister
        ? `
          <div
            class="auth-secret-key"
            id="auth-secret-key-field"
          >
            <label
              class="auth-secret-key-label"
              for="auth-secret-key"
              id="auth-secret-key-label"
            ></label>

            <input
              type="text"
              id="auth-secret-key"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
            >

            <p
              class="hint auth-secret-key-hint"
              id="auth-secret-key-hint"
            ></p>

            <div
              class="auth-secret-key-web"
              id="auth-secret-key-web"
              hidden
            >
              <p
                class="auth-secret-key-warning"
                id="auth-secret-key-warning"
              ></p>

              <p
                class="auth-secret-key-never-store"
                id="auth-secret-key-never-store"
              ></p>
            </div>

            <div
              class="auth-secret-key-saved"
              id="auth-secret-key-saved"
              hidden
            >
              <p
                class="auth-secret-key-saved-indicator"
                id="auth-secret-key-saved-indicator"
              ></p>

              <div class="auth-secret-key-actions">
                <span
                  role="button"
                  tabindex="0"
                  id="auth-secret-key-different"
                  class="btn btn-ghost btn-sm auth-secret-key-btn"
                ></span>

                <span
                  role="button"
                  tabindex="0"
                  id="auth-secret-key-forget"
                  class="btn btn-ghost btn-sm auth-secret-key-btn"
                ></span>
              </div>
            </div>

            <p
              class="auth-secret-key-empty"
              id="auth-secret-key-empty"
              hidden
            ></p>

            <div
              class="auth-secret-key-failed"
              id="auth-secret-key-failed"
              hidden
            >
              <div class="auth-secret-key-actions">
                <span
                  role="button"
                  tabindex="0"
                  id="auth-secret-key-without"
                  class="btn btn-ghost btn-sm auth-secret-key-btn"
                ></span>
              </div>

              <p
                class="auth-secret-key-note"
                id="auth-secret-key-without-note"
              ></p>
            </div>
          </div>
        `
        : ''
    }

    ${
      !isRegister
        ? `
          <label class="auth-remember-me">
            <input
              type="checkbox"
              id="auth-remember-me"
            >
            Remember me on this device
          </label>
        `
        : ''
    }

    <button
      type="submit"
      class="btn btn-primary"
    >
      ${
        isRegister
          ? 'Create account'
          : 'Sign in'
      }
    </button>

    ${
      !isRegister
        ? `
          <button
            type="button"
            id="auth-recovery-link"
            class="btn btn-ghost btn-sm auth-link-btn auth-recovery-link"
          >
            Forgot password? Use your Recovery Key
          </button>
        `
        : ''
    }

  </form>

  <div
    id="auth-error"
    class="field-error"
  ></div>

  <div class="auth-switch">

    ${
      isRegister
        ? `
          Already have an account?

          <button
            type="button"
            id="switch-auth"
            class="btn btn-ghost btn-sm auth-link-btn"
           
          >
            Sign in
          </button>
        `
        : authConfig.registration_open
        ? `
          Don't have an account?

          <button
            type="button"
            id="switch-auth"
            class="btn btn-ghost btn-sm auth-link-btn"
           
          >
            Create account
          </button>
        `
        : `
          <span class="hint">
            Registration is closed on this server. Ask an admin for an account.
          </span>
        `
    }

  </div>

  ${
    nativeApp
      ? `
        <div
          class="auth-server-row auth-server-row--native"
          id="auth-server-row"
         
        >

          <div class="auth-server-head"
           
          >
            <span>Server</span>

            <button
              type="button"
              id="auth-server-change"
              class="auth-server-change-btn"
            >
              Change
            </button>
          </div>

          <span
            class="auth-server-value auth-server-value--native"
            id="auth-server-value"
           
          >${escapeHtml(getServerEndpoint())}</span>

          <div class="auth-is-hidden"
            id="auth-server-editor"
           
          >
            <input
              type="text"
              id="auth-server-input"
              placeholder="https://example.com"
              autocomplete="url"
              autocapitalize="none"
              spellcheck="false"
              value="${escapeHtml(getServerEndpoint())}"
            >

            <div class="auth-server-actions"
             
            >
              <button
                type="button"
                id="auth-server-connect"
                class="btn btn-primary auth-flex-1"
               
              >
                Connect
              </button>

              <button
                type="button"
                id="auth-server-cancel"
                class="btn btn-ghost auth-flex-1"
               
              >
                Cancel
              </button>
            </div>

            <div
              id="auth-server-error"
              class="field-error auth-mt-8"
             
            ></div>
          </div>

        </div>
      `
      : ''
  }

  ${
    !isRegister && electronWindow
      ? `
        <div
          class="auth-server-row auth-server-row--electron"
          id="auth-server-row"
         
        >

          <span>Server:</span>

          <span
            class="auth-server-value auth-server-value--electron"
           
          >
            ${escapeHtml(getServerEndpoint())}
          </span>

          <button
            type="button"
            id="auth-server-change"
            class="auth-server-change-btn"
          >
            Change
          </button>

        </div>
      `
      : ''
  }

</div>
`;

  const form =
    document.getElementById(
      'auth-form'
    );

  const switchButton =
    document.getElementById(
      'switch-auth'
    );

  if (switchButton) {
    switchButton.onclick = () => {
      if (isRegister) {
        invitePrefillPending = false;
        renderLogin(onSuccess);
      } else {
        renderRegister(onSuccess);
      }
    };
  }

  const recoveryLink =
    document.getElementById(
      'auth-recovery-link'
    );

  if (recoveryLink) {
    recoveryLink.onclick = () =>
      renderRecoveryStart(onSuccess);
  }

  /* ---------------------------------------------------------
   * Native Android server selector
   * --------------------------------------------------------- */

  if (nativeApp) {
    const changeButton =
      document.getElementById(
        'auth-server-change'
      );

    const editor =
      document.getElementById(
        'auth-server-editor'
      );

    const input =
      document.getElementById(
        'auth-server-input'
      );

    const connectButton =
      document.getElementById(
        'auth-server-connect'
      );

    const cancelButton =
      document.getElementById(
        'auth-server-cancel'
      );

    const errorEl =
      document.getElementById(
        'auth-server-error'
      );

    if (changeButton) {
      changeButton.onclick = () => {
        if (editor) {
          editor.style.display = 'block';
        }

        changeButton.style.display = 'none';

        input?.focus();
        input?.select();
      };
    }

    if (cancelButton) {
      cancelButton.onclick = () => {
        if (editor) {
          editor.style.display = 'none';
        }

        if (changeButton) {
          changeButton.style.display = '';
        }

        if (input) {
          input.value =
            getServerEndpoint();
        }

        if (errorEl) {
          errorEl.textContent = '';
        }
      };
    }

    if (connectButton) {
      connectButton.onclick = async () => {
        if (errorEl) {
          errorEl.textContent = '';
        }

        if (input) {
          input.disabled = true;
        }

        connectButton.disabled = true;

        try {
          await changeNativeServer(
            input?.value || '',
            errorEl
          );

        } catch {
          if (input) {
            input.disabled = false;
          }

          connectButton.disabled = false;
        }
      };
    }
  }

  /* ---------------------------------------------------------
   * Electron server selector
   *
   * Electron has a separate native connect screen handled by
   * the main process. Do not use changeNativeServer() here:
   * that function is intentionally restricted to Capacitor.
   * --------------------------------------------------------- */

  if (
    electronWindow &&
    !isRegister
  ) {
    const changeButton =
      document.getElementById(
        'auth-server-change'
      );

    if (changeButton) {
      changeButton.onclick = async () => {
        changeButton.disabled = true;

        try {
          if (
            !window.electronAPI ||
            typeof window.electronAPI.showConnectScreen !== 'function'
          ) {
            throw new Error(
              'Electron server configuration is unavailable'
            );
          }

          await window.electronAPI.showConnectScreen();

        } catch (error) {
          console.error(
            '[Server] Failed to open Electron connect screen:',
            error
          );

          changeButton.disabled = false;
        }
      };
    }
  }

  if (!form) {
    return;
  }

  /* ---------------------------------------------------------
   * Secret Key login field (ROADMAP 13.3b)
   *
   * Login only (never registration). The controller owns local parsing,
   * the bundled saved-key lookup / indicator, and the session-only
   * "was a real Secret Key used?" marker. auth.js keeps the 16-byte slot
   * in memory only for the duration of the login flow.
   * --------------------------------------------------------- */

  let failedSavedRetry = null;
  let skipSavedKeyOnce = false;

  const secretKeyController = !isRegister
    ? createLoginSecretKeyController({
        electronApp: bundledClient,
        electronAPI:
          typeof window !== 'undefined'
            ? window.electronAPI
            : undefined,
        origin: getServerEndpoint(),
        usernameInput:
          document.getElementById(
            'auth-username'
          ),
        secretKeyInput:
          document.getElementById(
            'auth-secret-key'
          ),
        onUsernameChanged: () => {
          failedSavedRetry = null;
        },
        onForgetSaved: () => {
          failedSavedRetry = null;
        },
        onSignInWithoutSaved: async () => {
          if (!failedSavedRetry) {
            return;
          }

          const retry = failedSavedRetry;
          failedSavedRetry = null;

          const retryUsernameInput =
            document.getElementById(
              'auth-username'
            );

          const retryPasswordInput =
            document.getElementById(
              'auth-password'
            );

          if (retryUsernameInput) {
            retryUsernameInput.value =
              retry.username;
          }

          if (retryPasswordInput) {
            retryPasswordInput.value =
              retry.password;
          }

          skipSavedKeyOnce = true;

          if (
            typeof form.requestSubmit ===
            'function'
          ) {
            form.requestSubmit();
          } else {
            form.dispatchEvent(
              new Event(
                'submit',
                {
                  bubbles: true,
                  cancelable: true
                }
              )
            );
          }
        }
      })
    : null;

  /* ---------------------------------------------------------
   * Submit
   * --------------------------------------------------------- */

  form.onsubmit = async (event) => {
    event.preventDefault();

    const usernameInput =
      document.getElementById(
        'auth-username'
      );

    const emailInput =
      document.getElementById(
        'auth-email'
      );

    const inviteInput =
      document.getElementById(
        'auth-invite'
      );

    const passwordInput =
      document.getElementById(
        'auth-password'
      );

    const confirmInput =
      document.getElementById(
        'auth-password-confirm'
      );

    const button =
      form.querySelector(
        'button[type="submit"]'
      );

    const errorEl =
      document.getElementById(
        'auth-error'
      );

    const username =
      usernameInput?.value || '';

    const email =
      emailInput?.value || '';

    const inviteCode =
      inviteInput?.value.trim() || '';

    const password =
      passwordInput?.value || '';

    const confirmPassword =
      confirmInput?.value || '';

    if (button) {
      button.disabled = true;
    }

    if (errorEl) {
      errorEl.textContent = '';
    }

    failedSavedRetry = null;

    let attemptSecretKey = null;
    let attemptFromSaved = false;
    let attemptLoginAccepted = false;

    try {
      /* -----------------------------------------------------
       * Registration
       * ----------------------------------------------------- */

      if (isRegister) {
        if (
          password !== confirmPassword
        ) {
          throw new Error(
            'Passwords do not match'
          );
        }

        // The server is the authority (403 for a bad invite); checking here
        // only saves a round trip and gives the same plain wording.
        if (
          authConfig.invite_required &&
          !INVITE_CODE_RE.test(inviteCode)
        ) {
          throw new Error(
            'An invite code is required to create an account'
          );
        }

        const registerData =
          await register(
            username,
            email,
            password,
            { inviteCode }
          );

        if (
          registerData.requiresEmailVerification === true
        ) {
          renderVerification(
            pendingVerification,
            onSuccess
          );

          return;
        }

        /*
         * The account was just created and register() has already
         * called setToken()/setCurrentUser(): the session is fully
         * valid, server-side and client-side, from this point on.
         *
         * Everything past here (the E2EE identity keypair) is a
         * separate step with its own failure handling — a failure
         * here is NOT a registration failure, and must never be
         * reported or left in a state that looks like one.
         */
        try {

          await initializeIdentityWithRetries(
            password
          );

        } catch (identityError) {

          console.error(
            'Account created, but identity setup failed:',
            identityError
          );

          /*
           * The account exists and localStorage already has a valid
           * token/currentUser (set by register() above) — the user is
           * technically already signed in. Route them to a normal
           * sign-in screen, which calls this exact same
           * initializeIdentity() and can retry it cleanly, instead of
           * leaving them stuck on the registration form with a
           * misleading "Registration failed" and no way forward
           * except a manual page refresh.
           */

          renderLogin(
            onSuccess
          );

          const retryErrorEl =
            document.getElementById(
              'auth-error'
            );

          if (retryErrorEl) {
            retryErrorEl.textContent =
              "Your account was created, but we couldn't finish " +
              'setting up encryption. Please sign in to try again.';
          }

          return;
        }

        if (passwordInput) {
          passwordInput.value = '';
        }

        if (confirmInput) {
          confirmInput.value = '';
        }

        /*
         * Registration AND identity setup both succeeded at this
         * point. Anything onSuccess() does from here (mounting the
         * app) is a separate concern again — see app.js's
         * startApplicationSafely()/hideApp() for how a failure there
         * is handled — so it's intentionally called outside the
         * try/catch above rather than being folded into it.
         */
        if (
          typeof onSuccess === 'function'
        ) {
          await onSuccess();
        }

        return;
      }

      /* -----------------------------------------------------
       * Login
       * ----------------------------------------------------- */

      const ignoreSavedKey =
        skipSavedKeyOnce;

      skipSavedKeyOnce = false;

      const secretKeyResult =
        await secretKeyController.readForSubmit({
          username,
          ignoreSaved: ignoreSavedKey
        });

      if (secretKeyResult.error) {
        throw new Error(
          secretKeyResult.error
        );
      }

      if (secretKeyResult.stale) {
        throw new Error(
          'The username changed. Please try again.'
        );
      }

      attemptSecretKey =
        secretKeyResult.slot;

      attemptFromSaved =
        secretKeyResult.fromSaved === true;

      const data =
        await login(
          username,
          password,
          {
            secretKeyBytes:
              attemptSecretKey
          }
        );

      attemptLoginAccepted = true;

      if (data.requiresPasswordChange === true) {
        zeroSecretKeySlot(attemptSecretKey);
        attemptSecretKey = null;

        renderForcedPasswordChange(
          data.username,
          password,
          onSuccess
        );

        return;
      }

      if (
        data.requiresEmailVerification === true ||
        (
          data.email &&
          !data.email_verified
        )
      ) {
        pendingVerification = {
          userId: data.id,
          username: data.username,
          email: data.email,
          password,
          secretKey: {
            slot: attemptSecretKey,
            usedRealKey:
              secretKeyResult.usedRealKey === true,
            fromSaved: attemptFromSaved
          }
        };

        attemptSecretKey = null;

        setToken(null);
        currentUser = null;

        renderVerification(
          pendingVerification,
          onSuccess
        );

        return;
      }

      /* -----------------------------------------------------
       * Email 2FA
       * ----------------------------------------------------- */

      if (
        data.requiresTwoFactor === true
      ) {
        pendingVerification = {
          userId: data.id,
          username: data.username,
          email: data.email,
          password,
          secretKey: {
            slot: attemptSecretKey,
            usedRealKey:
              secretKeyResult.usedRealKey === true,
            fromSaved: attemptFromSaved
          }
        };

        attemptSecretKey = null;

        setToken(null);
        currentUser = null;

        renderTwoFactor(
          data,
          password,
          onSuccess
        );

        return;
      }

      /* -----------------------------------------------------
       * Identity initialization
       * ----------------------------------------------------- */

      const rememberMeInput =
        document.getElementById(
          'auth-remember-me'
        );

      await initializeIdentity(
        password,
        async () => {
          if (
            typeof onSuccess === 'function'
          ) {
            await onSuccess();
          }

          await secretKeyController.finishLogin({
            slot: attemptSecretKey,
            usedRealKey:
              secretKeyResult.usedRealKey === true,
            fromSaved: attemptFromSaved,
            username: data.username
          });
        },
        {
          rememberMe: Boolean(
            rememberMeInput?.checked
          ),
          secretKeyBytes:
            attemptSecretKey
        }
      );

      attemptSecretKey = null;

      if (passwordInput) {
        passwordInput.value = '';
      }

      if (confirmInput) {
        confirmInput.value = '';
      }

    } catch (error) {
      if (attemptSecretKey) {
        zeroSecretKeySlot(attemptSecretKey);
        attemptSecretKey = null;
      }

      if (
        !isRegister &&
        attemptFromSaved &&
        !attemptLoginAccepted
      ) {
        /*
         * The saved Secret Key was used and the server rejected the
         * attempt. Keep the saved record (a failed login must never
         * delete or overwrite it) and offer the two explicit choices.
         */
        failedSavedRetry = {
          username,
          password
        };

        secretKeyController?.markLoginFailed({
          usedSavedKey: true
        });
      } else if (!isRegister) {
        secretKeyController?.markLoginFailed({
          usedSavedKey: false
        });
      }

      console.error(
        isRegister
          ? 'Registration failed:'
          : 'Login / identity initialization failed:',
        error
      );

      if (errorEl) {
        errorEl.textContent =
          error?.message ||
          (
            isRegister
              ? 'Registration failed'
              : 'Login failed'
          );
      }

      if (button) {
        button.disabled = false;
      }

      if (passwordInput) {
        passwordInput.value = '';
      }

      if (confirmInput) {
        confirmInput.value = '';
      }

      passwordInput?.focus();
    }
  };
}

/* =========================================================
 * HTML escaping
 * ========================================================= */

/* =========================================================
 * Login UI
 * ========================================================= */

export function renderLogin(
  onSuccess = null
) {
  // A valid invite link goes straight to the prefilled register card.
  if (invitePrefillPending) {
    return renderAuthCard(
      'register',
      onSuccess
    );
  }

  return renderAuthCard(
    'login',
    onSuccess
  );
}

/* =========================================================
 * Unlock UI
 * ========================================================= */

export function renderUnlock(
  user,
  onSuccess = null
) {
  const wrap =
    document.getElementById(
      'login-wrap'
    );

  if (!wrap) {
    console.error(
      'Login container not found'
    );

    return;
  }

  wrap.style.display = 'flex';

  const nativeApp =
    isNativeApp();

  wrap.innerHTML = `
<div class="card login-card">

  <div class="login-mark">
    <img
      src="/img/logo.jpg"
      alt="Wire"
    />
  </div>

  <h1>
    Welcome back, ${escapeHtml(user?.username || '')}
  </h1>

  <p class="hint">
    Enter your password to unlock your encrypted messages
    on this device.
  </p>

  <form id="unlock-form">

    <input
      type="password"
      id="unlock-password"
      placeholder="Password"
      autocomplete="current-password"
      required
    >

    <label class="auth-remember-me">
      <input
        type="checkbox"
        id="unlock-remember-me"
      >
      Remember me on this device
    </label>

    <button
      type="submit"
      class="btn btn-primary"
    >
      Unlock
    </button>

  </form>

  <div
    id="unlock-error"
    class="field-error"
  ></div>

  <div class="auth-switch">
    <button
      type="button"
      id="unlock-sign-out"
      class="btn btn-ghost btn-sm"
    >
      Not you? Sign out
    </button>
  </div>

  ${
    nativeApp
      ? `
        <div
          class="auth-server-row auth-server-row--native"
          id="unlock-server-row"
         
        >

          <div class="auth-server-head"
           
          >
            <span>Server</span>

            <button
              type="button"
              id="unlock-server-change"
              class="auth-server-change-btn"
            >
              Change
            </button>
          </div>

          <span class="auth-server-value--native"
            id="unlock-server-value"
           
          >${escapeHtml(getServerEndpoint())}</span>

          <div class="auth-is-hidden"
            id="unlock-server-editor"
           
          >

            <input
              type="text"
              id="unlock-server-input"
              placeholder="https://example.com"
              autocomplete="url"
              autocapitalize="none"
              spellcheck="false"
              value="${escapeHtml(getServerEndpoint())}"
            >

            <div class="auth-server-actions"
             
            >

              <button
                type="button"
                id="unlock-server-connect"
                class="btn btn-primary auth-flex-1"
               
              >
                Connect
              </button>

              <button
                type="button"
                id="unlock-server-cancel"
                class="btn btn-ghost auth-flex-1"
               
              >
                Cancel
              </button>

            </div>

            <div
              id="unlock-server-error"
              class="field-error auth-mt-8"
             
            ></div>

          </div>

        </div>
      `
      : ''
  }

</div>
`;

  const form =
    document.getElementById(
      'unlock-form'
    );

  const passwordInput =
    document.getElementById(
      'unlock-password'
    );

  const errorEl =
    document.getElementById(
      'unlock-error'
    );

  const signOutButton =
    document.getElementById(
      'unlock-sign-out'
    );

  /* ---------------------------------------------------------
   * Native Android server selector
   * --------------------------------------------------------- */

  if (nativeApp) {
    const changeButton =
      document.getElementById(
        'unlock-server-change'
      );

    const editor =
      document.getElementById(
        'unlock-server-editor'
      );

    const input =
      document.getElementById(
        'unlock-server-input'
      );

    const connectButton =
      document.getElementById(
        'unlock-server-connect'
      );

    const cancelButton =
      document.getElementById(
        'unlock-server-cancel'
      );

    const serverError =
      document.getElementById(
        'unlock-server-error'
      );

    if (changeButton) {
      changeButton.onclick = () => {
        if (editor) {
          editor.style.display = 'block';
        }

        changeButton.style.display = 'none';

        input?.focus();
        input?.select();
      };
    }

    if (cancelButton) {
      cancelButton.onclick = () => {
        if (editor) {
          editor.style.display = 'none';
        }

        changeButton.style.display = '';

        if (input) {
          input.value =
            getServerEndpoint();
        }

        if (serverError) {
          serverError.textContent = '';
        }
      };
    }

    if (connectButton) {
      connectButton.onclick = async () => {
        if (serverError) {
          serverError.textContent = '';
        }

        if (input) {
          input.disabled = true;
        }

        connectButton.disabled = true;

        try {
          await changeNativeServer(
            input?.value || '',
            serverError
          );

        } catch {
          if (input) {
            input.disabled = false;
          }

          connectButton.disabled = false;
        }
      };
    }
  }

  if (form) {
    form.onsubmit = async (event) => {
      event.preventDefault();

      const password =
        passwordInput?.value || '';

      if (!password) {
        if (errorEl) {
          errorEl.textContent =
            'Enter your password';
        }

        return;
      }

      const button =
        form.querySelector(
          'button[type="submit"]'
        );

      if (button) {
        button.disabled = true;
      }

      if (errorEl) {
        errorEl.textContent = '';
      }

      try {
        const rememberMeInput =
          document.getElementById(
            'unlock-remember-me'
          );

        await initializeIdentity(
          password,
          onSuccess,
          {
            rememberMe: Boolean(
              rememberMeInput?.checked
            )
          }
        );

      } catch (error) {
        console.error(
          'Identity unlock failed:',
          error
        );

        if (errorEl) {
          errorEl.textContent =
            error?.message ||
            'Incorrect password';
        }

        if (button) {
          button.disabled = false;
        }

        if (passwordInput) {
          passwordInput.value = '';
          passwordInput.focus();
        }
      }
    };
  }

  if (signOutButton) {
    signOutButton.onclick = () => {
      logout();
      renderLogin(onSuccess);
    };
  }

  passwordInput?.focus();
}

/* =========================================================
 * Register UI
 * ========================================================= */

export function renderRegister(
  onSuccess = null
) {
  renderAuthCard(
    'register',
    onSuccess
  );
}
