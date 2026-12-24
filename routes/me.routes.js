const express = require('express');
const router = express.Router();

const { authenticate, authenticatePasswordChange } = require('../middleware/authenticate');
const { avatarMediaAuth } = require('../middleware/mediaAuth');
const { asyncHandler } = require('../middleware/asyncHandler');
const {
    pushTokenLimiter,
    identityRotateRateLimiter,
    identityHistoryRateLimiter,
    recoveryKeySettingsRateLimiter,
    secretKeySettingsRateLimiter,
    securityEventsRateLimiter,
    sessionsRateLimiter
} = require('../middleware/rateLimiter');
const constants = require('../config/constants');

const {
    getIdentityKey,
    saveIdentityKey,
    rotateIdentityKey,
    getIdentityKeyHistory,
    getRecoveryKey,
    setRecoveryKey,
    removeRecoveryKey,
    enableSecretKey,
    rotateSecretKey,
    disableSecretKey,
    getSecurityEvents
} = require('../controllers/me.controller');

const {
  avatarUpload,
  bannerUpload
} = require('../config/multer');

const {
  getMe,
  updateBio,
  updateAccentColor,
  changePassword,
  logoutAll,
  getOwnKdfParams,
  uploadAvatar,
  removeAvatar,
  getAvatar,
  uploadBanner,
  removeBanner,
  getBanner,
  getUserProfile,
  getUserIdentityPublicKey,
  registerPushToken,
  deregisterPushToken,
  getConversationMutes,
  updateConversationMutes,
  getSessions,
  revokeSession,
  revokeOtherSessions,
} = require('../controllers/me.controller');


router.get('/', authenticate, getMe);

router.get('/kdf-params', authenticatePasswordChange, getOwnKdfParams);

router.put('/', authenticate, updateBio);

router.put(
  '/accent-color',
  authenticate,
  updateAccentColor
);

router.put(
  '/password',
  authenticatePasswordChange,
  asyncHandler(changePassword)
);

// Roadmap R7.1: sign out of all devices (this device gets a fresh token).
router.post(
  '/logout-all',
  authenticate,
  sessionsRateLimiter,
  asyncHandler(logoutAll)
);

// Multi-session management. Literal segments before the generic
// '/:userId' below. No re-authentication: the session token suffices.
router.get(
  '/sessions',
  authenticate,
  sessionsRateLimiter,
  getSessions
);

router.delete(
  '/sessions/:id',
  authenticate,
  sessionsRateLimiter,
  revokeSession
);

router.post(
  '/sessions/revoke-others',
  authenticate,
  sessionsRateLimiter,
  revokeOtherSessions
);

router.post(
  '/avatar',
  authenticate,
  avatarUpload.single('file'),
  uploadAvatar
);

router.delete(
  '/avatar',
  authenticate,
  removeAvatar
);

// avatarMediaAuth accepts EITHER the normal session Bearer token (the
// logged-in WebView's usual path, unchanged) OR a short-lived,
// single-user-scoped `?token=` (Android's FCM notification image path
// — see middleware/mediaAuth.js and utils/jwt.js's
// signPushAvatarToken). Strictly more permissive than the old
// `authenticate`-only guard in exactly that one narrow, scoped way.
router.get(
  '/avatar/:userId',
  avatarMediaAuth,
  getAvatar
);

router.post(
  '/banner',
  authenticate,
  bannerUpload.single('file'),
  uploadBanner
);

router.delete(
  '/banner',
  authenticate,
  removeBanner
);

router.get(
  '/banner/:userId',
  authenticate,
  getBanner
);

router.get(
    '/identity-key',
    authenticatePasswordChange,
    getIdentityKey
);

router.put(
    '/identity-key',
    authenticate,
    saveIdentityKey
);

router.post(
    '/identity-key/rotate',
    authenticate,
    identityRotateRateLimiter,
    asyncHandler(rotateIdentityKey)
);

router.get(
    '/identity-key/:userId',
    authenticate,
    getUserIdentityPublicKey
);

// The peer's RETIRED identity keys, so a client can still decrypt history that
// predates their last rotation. Deliberately its own literal segment rather than
// a sub-path of identity-key/:userId, so Express cannot fold the two together.
//
// Returns the same 404 for "not your contact", "no such user" and "that user has
// no identity key" - see getIdentityKeyHistory in me.controller.js.
router.get(
    '/identity-key-history/:userId',
    authenticate,
    identityHistoryRateLimiter,
    getIdentityKeyHistory
);

// Roadmap 11.2: Recovery Key enrolment status/set/replace/remove. All
// three sit behind the dedicated recoveryKeySettingsRateLimiter (its own
// counter namespace) in addition to authenticate; PUT/DELETE re-prove the
// password (+ TOTP code when enabled) in the handler. Literal segment
// before the generic /:userId below.
router.get(
    '/recovery-key',
    authenticate,
    recoveryKeySettingsRateLimiter,
    getRecoveryKey
);

router.put(
    '/recovery-key',
    authenticate,
    recoveryKeySettingsRateLimiter,
    asyncHandler(setRecoveryKey)
);

router.delete(
    '/recovery-key',
    authenticate,
    recoveryKeySettingsRateLimiter,
    asyncHandler(removeRecoveryKey)
);

// Roadmap 13.2c: SECRET_KEY_UPGRADE_ENABLED is a kill switch for NEW
// exposure only. While false, POST (enable) and PUT (rotate) are not mounted
// (404); DELETE (disable) stays mounted with the same authenticate +
// secretKeySettingsRateLimiter + handler re-auth/TOTP rules so an account
// that enabled a Secret Key before the switch was turned off can always turn
// it off. They use the normal session `authenticate` (never the restricted
// password-change token), the dedicated secretKeySettingsRateLimiter
// namespace, and the handlers re-prove current_auth_key (+ TOTP code where
// enrolled) before any state check. Literal segment before /:userId below.
if (constants.SECRET_KEY_UPGRADE_ENABLED) {
    router.post(
        '/secret-key',
        authenticate,
        secretKeySettingsRateLimiter,
        asyncHandler(enableSecretKey)
    );

    router.put(
        '/secret-key',
        authenticate,
        secretKeySettingsRateLimiter,
        asyncHandler(rotateSecretKey)
    );
}

// Always mounted: disable is the escape hatch when the flag is off.
router.delete(
    '/secret-key',
    authenticate,
    secretKeySettingsRateLimiter,
    asyncHandler(disableSecretKey)
);

// Roadmap 11.3: the caller's own security-event log (newest first). Read-only,
// authenticated, own rows only — see getSecurityEvents in me.controller.js.
router.get(
    '/security-events',
    authenticate,
    securityEventsRateLimiter,
    getSecurityEvents
);

router.post(
    '/push-token',
    authenticate,
    pushTokenLimiter,
    registerPushToken
);

router.delete(
    '/push-token',
    authenticate,
    pushTokenLimiter,
    deregisterPushToken
);

// Per-conversation mutes (R2.3): the server-side mirror of the
// client's chat/mute.js store, used by the push path to skip muted
// members while the app is backgrounded/killed. User-scoped
// preference data, so no group-protocol gate — the same
// authenticate-only shape as the privacy settings routes. Registered
// BEFORE the generic '/:userId' below, or 'conversation-mutes' would
// be swallowed as a user id.
router.get(
    '/conversation-mutes',
    authenticate,
    getConversationMutes
);

router.put(
    '/conversation-mutes',
    authenticate,
    updateConversationMutes
);

// Generic single-segment pattern must stay last.
router.get(
  '/:userId',
  authenticate,
  getUserProfile
);

module.exports = router;
