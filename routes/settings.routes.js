const express = require('express');

const router = express.Router();

const {
  authenticate
} = require('../middleware/authenticate');

const {
  asyncHandler
} = require('../middleware/asyncHandler');

const {
  getSecurity,
  enableEmail2FA,
  verifyEmail2FA,
  disableEmail2FA,
  enableTotp,
  confirmTotp,
  disableTotp,
  regenerateTotpRecoveryCodes,
  getPrivacy,
  updatePrivacy,
  getDisappearing,
  updateDisappearing
} = require('../controllers/settings.controller');

const {
  totpSettingsRateLimiter
} = require('../middleware/rateLimiter');


router.get(
  '/security',
  authenticate,
  asyncHandler(getSecurity)
);


router.get(
  '/privacy',
  authenticate,
  asyncHandler(getPrivacy)
);


router.put(
  '/privacy',
  authenticate,
  asyncHandler(updatePrivacy)
);


// Roadmap R6.3: per-conversation disappearing-message timers.
// Registered before any generic route can shadow them.
router.get(
  '/disappearing',
  authenticate,
  asyncHandler(getDisappearing)
);

router.put(
  '/disappearing',
  authenticate,
  asyncHandler(updateDisappearing)
);


router.post(
  '/2fa/email/enable',
  authenticate,
  asyncHandler(enableEmail2FA)
);


router.post(
  '/2fa/email/verify',
  authenticate,
  asyncHandler(verifyEmail2FA)
);


router.post(
  '/2fa/email/disable',
  authenticate,
  asyncHandler(disableEmail2FA)
);

router.post(
  '/2fa/totp/enable',
  authenticate,
  totpSettingsRateLimiter,
  asyncHandler(enableTotp)
);

router.post(
  '/2fa/totp/confirm',
  authenticate,
  totpSettingsRateLimiter,
  asyncHandler(confirmTotp)
);

router.post(
  '/2fa/totp/disable',
  authenticate,
  totpSettingsRateLimiter,
  asyncHandler(disableTotp)
);

router.post(
  '/2fa/totp/recovery-codes/regenerate',
  authenticate,
  totpSettingsRateLimiter,
  asyncHandler(regenerateTotpRecoveryCodes)
);


module.exports = router;