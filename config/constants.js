const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const { isEmailEnabled } = require('../services/email.service');
const {
  secretProblem,
  isFirstRunSetupInProgress,
} = require('../utils/envSecrets');
const {
  readSecretKeyUpgradeEnabled,
} = require('../utils/envFlags');

const isProduction = process.env.NODE_ENV === 'production';

// ROADMAP 13.2c: strictly parse the Secret Key kill switch before any other
// fatal startup check, so a typo in the variable name or value fails loudly
// instead of silently falling back to false/true. server.js also calls this
// pre-constants; repeating it here keeps a direct
// `require('./config/constants.js')` equally strict.
const secretKeyUpgradeEnabled = readSecretKeyUpgradeEnabled();

// Roadmap 05 commit 2: DM_E2EE_DEFAULT_MIN_VERSION used to default the
// per-account DM version floor (users.dm_e2ee_min_version). The floor is
// gone — every client speaks v2 and the server refuses v1 — so the
// variable is obsolete. An environment that still sets it must NOT fail
// startup: log one line and ignore it.
if (process.env.DM_E2EE_DEFAULT_MIN_VERSION !== undefined) {
  console.warn('[config] DM_E2EE_DEFAULT_MIN_VERSION is obsolete and ignored (the DM version floor was removed)');
}

// Example secrets that shipped in .env.example are defined in
// utils/envSecrets.js, shared with the setup pre-flight and the wizard, so
// there is one definition of "usable".

function fatal(message) {
  console.error('❌ FATAL: ' + message);
  process.exit(1);
}

function getJwtSecret() {
  if (process.env.JWT_SECRET) {
    const problem = secretProblem(process.env.JWT_SECRET);

    if (problem) {
      fatal(`JWT_SECRET is unsafe: ${problem}.`);
    }

    return process.env.JWT_SECRET;
  }

  if (isProduction) {
    console.error('❌ FATAL: JWT_SECRET is required in production.');
    process.exit(1);
  }

  const secret = crypto.randomBytes(32).toString('hex');

  console.warn(
    '⚠️  JWT_SECRET not set — using a random secret (all sessions will reset after restart).'
  );

  return secret;
}

// EMAIL_VERIFICATION_SECRET keys the HMAC of email OTP codes
// (services/emailVerification.service.js). Checked here so a bad value stops
// the server at startup instead of failing on the first verification email.
function checkEmailVerificationSecret() {
  const secret = process.env.EMAIL_VERIFICATION_SECRET;
  const emailEnabled = isEmailEnabled();

  if (!secret) {
    if (isProduction && emailEnabled) {
      fatal('EMAIL_VERIFICATION_SECRET is required in production when email is enabled.');
    }

    return;
  }

  const problem = secretProblem(secret);

  if (problem) {
    fatal(`EMAIL_VERIFICATION_SECRET is unsafe: ${problem}.`);
  }
}

checkEmailVerificationSecret();

// KDF_FAKE_SALT_SECRET keys the fake salts served for unknown/inactive
// usernames (utils/credentials.js fakeKdfSalt). Unlike JWT_SECRET it has NO
// fallback and NO development random value, in either mode: a missing,
// placeholder, example or too-short value is fatal, and so is a value equal
// to JWT_SECRET (the two secrets must be independent — see
// docs/FAKE_SALT_SECRET_DESIGN.md). The minimum is the shared
// MIN_SECRET_LENGTH (32 chars, secretProblem in utils/envSecrets.js), the
// same floor as the other application secrets; generated values are 64 hex
// chars. The only allowance is the first-run window
// (isFirstRunSetupInProgress), where the pre-flight generates the value into
// process.env/.env before this module loads in the normal server flow;
// anywhere else, fatal is the point — a random per-process value would make
// fake salts change on every restart, recreating the rotation oracle.
// This secret must not be rotated.
function getKdfFakeSaltSecret() {
  const secret = process.env.KDF_FAKE_SALT_SECRET;

  if (isFirstRunSetupInProgress()) {
    return secret || '';
  }

  const problem = secretProblem(secret);
  if (problem) {
    fatal(`KDF_FAKE_SALT_SECRET is unsafe: ${problem}.`);
  }

  if (secret === process.env.JWT_SECRET && process.env.JWT_SECRET) {
    fatal('KDF_FAKE_SALT_SECRET must be independent of JWT_SECRET (they must not be equal).');
  }

  return secret;
}

checkEmailVerificationSecret();

// TOTP_ENC_KEY encrypts enrolled TOTP secrets at rest (AES-256-GCM,
// services/totp.service.js). Same discipline as KDF_FAKE_SALT_SECRET plus
// independence from EVERY other application secret: fatal in both modes
// when missing, placeholder, example, shorter than MIN_SECRET_LENGTH (32;
// generated values are 64 hex chars), or equal to JWT_SECRET /
// KDF_FAKE_SALT_SECRET / EMAIL_VERIFICATION_SECRET. Losing or rotating it
// makes every enrolled TOTP secret undecryptable (recovery codes + admin
// reset are the way out) — there is intentionally no rotation command.
// First-run window allowance mirrors getKdfFakeSaltSecret.
function getTotpEncKey() {
  const secret = process.env.TOTP_ENC_KEY;

  if (isFirstRunSetupInProgress()) {
    return secret || '';
  }

  const problem = secretProblem(secret);
  if (problem) {
    fatal(`TOTP_ENC_KEY is unsafe: ${problem}.`);
  }

  for (const other of ['JWT_SECRET', 'KDF_FAKE_SALT_SECRET', 'EMAIL_VERIFICATION_SECRET']) {
    if (process.env[other] && secret === process.env[other]) {
      fatal(`TOTP_ENC_KEY must be independent of ${other} (they must not be equal).`);
    }
  }

  return secret;
}

// Validate that the value is a finite positive number; otherwise use the default.
function parseMaxMB(envName, def) {
  const n = Number(process.env[envName]);
  if (!Number.isFinite(n) || n <= 0) return def;
  return n;
}

const constants = {
  // ======================================================
  // Server
  // ======================================================

  PORT: Number(process.env.PORT) || 3000,
  HOST: process.env.HOST || '10.10.0.7',
  NODE_ENV: process.env.NODE_ENV || 'development',

  // ======================================================
  // Database
  // ======================================================

  DB_PATH:
    process.env.DB_PATH ||
    path.join(__dirname, '..', 'data.db'),

  // ======================================================
  // Security
  // ======================================================

  ALLOWED_SUBNET:
    process.env.ALLOWED_SUBNET || '10.10.0.0/24',

  JWT_SECRET: getJwtSecret(),

  KDF_FAKE_SALT_SECRET: getKdfFakeSaltSecret(),

  TOTP_ENC_KEY: getTotpEncKey(),

  // ======================================================
  // WireGuard
  // ======================================================

  WG_INTERFACE: process.env.WG_INTERFACE || 'wg0',

  // ======================================================
  // Push notifications (Android FCM) — avatar image
  // ======================================================
  //
  // Used only by services/push.service.js to build an absolute
  // avatarUrl for the FCM notification payload's
  // android.notification.imageUrl. Every other URL in this app is
  // relative/same-origin because it's only ever rendered inside the
  // WebView; FCM's own image-fetching infrastructure has no "current
  // origin" to resolve a relative URL against, so this is the one
  // place that genuinely needs an absolute, externally-reachable URL.
  //
  // Optional: if unset, sendDmPush() simply omits imageUrl and the
  // notification shows Android's normal default icon, exactly as
  // before this feature existed. Never guessed/derived from HOST,
  // since HOST here is a bind address (often a WireGuard LAN IP),
  // not necessarily the address a phone off that VPN can reach.
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL
    ? process.env.PUBLIC_BASE_URL.replace(/\/+$/, '')
    : null,

  // ======================================================
  // Upload Limits (MB)
  // ======================================================

  UPLOAD_MAX_MB: parseMaxMB('UPLOAD_MAX_MB', 2048),
  CHAT_UPLOAD_MAX_MB: parseMaxMB('CHAT_UPLOAD_MAX_MB', 50),
  DM_UPLOAD_MAX_MB: parseMaxMB('DM_UPLOAD_MAX_MB', 50),
  AVATAR_MAX_MB: parseMaxMB('AVATAR_MAX_MB', 5),
  BANNER_MAX_MB: parseMaxMB('BANNER_MAX_MB', 8),
  GROUP_UPLOAD_MAX_MB: parseMaxMB('GROUP_UPLOAD_MAX_MB', 50),

  // ======================================================
  // Storage Directories
  // ======================================================

  USER_DATA_ROOT:
    process.env.USER_DATA_ROOT ||
    path.join(__dirname, '..', 'user-data'),

  // Folders an admin may share must sit inside one of these directories.
  // Comma-separated. Defaults to USER_DATA_ROOT only. See utils/folderPolicy.js.
  ALLOWED_FOLDER_ROOTS:
    (process.env.ALLOWED_FOLDER_ROOTS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .concat(
        process.env.ALLOWED_FOLDER_ROOTS
          ? []
          : [process.env.USER_DATA_ROOT || path.join(__dirname, '..', 'user-data')]
      ),

  CHAT_UPLOAD_DIR:
    process.env.CHAT_UPLOAD_DIR ||
    path.join(__dirname, '..', 'chat-uploads'),

  DM_UPLOAD_DIR:
    process.env.DM_UPLOAD_DIR ||
    path.join(__dirname, '..', 'dm-uploads'),

  AVATAR_DIR:
    process.env.AVATAR_DIR ||
    path.join(__dirname, '..', 'avatars'),

  BANNER_DIR:
    process.env.BANNER_DIR ||
    path.join(__dirname, '..', 'banners'),

  // ======================================================
  // E2EE group chat (routes/groups.routes.js, sockets/group.socket.js)
  // ======================================================
  //
  // Off by default: the routes/sockets exist but refuse every request
  // and /api/me reports groups_enabled=false, so no Groups UI appears.
  // Set GROUPS_ENABLED=true to turn the feature on.
  GROUPS_ENABLED: process.env.GROUPS_ENABLED === 'true',

  // Roadmap 13.2c: Secret Key kill switch for NEW exposure only. When false,
  // POST /api/me/secret-key (enable) and PUT /api/me/secret-key (rotate) are
  // not mounted (404); DELETE /api/me/secret-key (disable) stays mounted so
  // an account with a Secret Key can always turn it off. Strictly parsed by
  // utils/envFlags.js: unset/empty -> false, exact "true"/"false" after trim,
  // anything else (or a near-miss variable name) is FATAL at startup. The
  // client service ships from 13.2b; the UI lands in 13.3.
  SECRET_KEY_UPGRADE_ENABLED: secretKeyUpgradeEnabled,

  // Group attachments use the same routes whether or not this is set; it only
  // gates the composer's attach/voice controls. Off by default: GET /api/me
  // reports group_attachments_enabled=false and the shipped client constant
  // (public/js/chat/group-attachments-flag.js) stays false, so a tree with no
  // .env entry behaves exactly as before. Set GROUP_ATTACHMENTS_UI_ENABLED=true
  // to show the controls; the operator owns that decision, no page code can
  // flip it.
  GROUP_ATTACHMENTS_UI_ENABLED:
    process.env.GROUP_ATTACHMENTS_UI_ENABLED === 'true',

  GROUP_UPLOAD_DIR:
    process.env.GROUP_UPLOAD_DIR ||
    path.join(__dirname, '..', 'group-uploads'),

  // ======================================================
  // Default Admin
  // ======================================================

  DEFAULT_ADMIN_USER: process.env.DEFAULT_ADMIN_USER,
  DEFAULT_ADMIN_PASS: process.env.DEFAULT_ADMIN_PASS,

  // ======================================================
  // Android APK update (routes/apk.routes.js)
  // ======================================================
  //
  // Resolved relative to THIS file's location (the backend's real
  // project root), never process.cwd() — the process may be started
  // from a different working directory (systemd, pm2, a parent
  // deploy script, ...), and cwd-relative resolution would then
  // silently look in the wrong place or, worse, let a manipulated
  // cwd be used for path construction.
  //
  // APK_VERSION_NAME / APK_VERSION_CODE are deliberately NOT derived
  // from package.json's version (used by /api/version for Electron)
  // or from android/app/build.gradle's versionName/versionCode.
  // Nothing in this project currently re-stamps either of those
  // automatically when a new app-debug.apk is dropped in, so trusting
  // either would risk telling Android clients about a "new version"
  // that doesn't match what's actually in the APK on disk (or vice
  // versa — silently hiding a real update). Until a build pipeline
  // wires these together, whoever publishes a new app-debug.apk must
  // also set these two env vars to match the version actually built
  // into that APK. If APK_VERSION_NAME is unset, the APK is treated
  // as unavailable/unpublished (see controllers/apk.controller.js)
  // rather than guessing.
  // Prefer the current build-artifact name (app-debug.apk). Fall back to the
  // pre-rename name (apk-debug.apk) when the new artifact is not present, so
  // the rename is not a breaking change for deployments that never re-pointed
  // their APK_PATH. An explicit APK_PATH env var always wins.
  APK_PATH:
    process.env.APK_PATH ||
    (fs.existsSync(path.join(__dirname, '..', 'app-debug.apk'))
      ? path.join(__dirname, '..', 'app-debug.apk')
      : path.join(__dirname, '..', 'apk-debug.apk')),

  APK_VERSION_NAME: process.env.APK_VERSION_NAME || null,

  APK_VERSION_CODE: process.env.APK_VERSION_CODE
    ? Number(process.env.APK_VERSION_CODE)
    : null,

  // Must match android/app/build.gradle's applicationId so the
  // Android client's native verification step (WireApkUpdatePlugin)
  // can confirm the downloaded APK is really Wire before offering to
  // install it.
  APK_PACKAGE_ID: process.env.APK_PACKAGE_ID || 'com.wireapp.arman',
};

// Refuse configurations that are clearly unsafe for a production launch.
// Development keeps its current behavior so the first-run/setup workflow
// remains usable locally.
if (constants.NODE_ENV === 'production') {
  const wildcardSubnet =
    constants.ALLOWED_SUBNET === '0.0.0.0/0' ||
    constants.ALLOWED_SUBNET === '::/0';

  if (wildcardSubnet) {
    console.error(
      '❌ FATAL: ALLOWED_SUBNET must be restricted in production.'
    );
    process.exit(1);
  }

  // A first run must reach the setup wizard before this can be required;
  // server.js sets the module flag only while the pre-flight is preparing
  // secrets for that wizard. Once setup completes, or for any direct
  // require of this module, the check is unchanged.
  if (
    process.env.SETUP_COMPLETED !== 'true' &&
    !isFirstRunSetupInProgress()
  ) {
    console.error(
      '❌ FATAL: SETUP_COMPLETED=true is required in production.'
    );
    process.exit(1);
  }
}

module.exports = Object.freeze(constants);
