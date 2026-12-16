const express = require('express');

const router = express.Router();

const {
  login,
  register,
  verifyEmail,
  resendVerification,
  verifyTwoFactor,
  getKdfParams,
  getAuthConfig,
  migrateCredentials
} = require('../controllers/auth.controller');

const {
  loginRateLimiter,
  registerRateLimiter,
  verifyEmailRateLimiter,
  resendVerificationRateLimiter,
  verifyTwoFactorRateLimiter,
  recoveryStartRateLimiter,
  recoveryStartUserRateLimiter,
  recoveryVerifyRateLimiter,
  recoveryCompleteRateLimiter,
  kdfParamsRateLimiter,
  authConfigRateLimiter,
  migrateCredentialsRateLimiter
} = require('../middleware/rateLimiter');

const {
  authenticate
} = require('../middleware/authenticate');

const {
  asyncHandler
} = require('../middleware/asyncHandler');

const {
  recoveryStart,
  recoveryVerifySecondFactor,
  recoveryComplete
} = require('../controllers/recovery.controller');


router.get(
  '/kdf-params',
  kdfParamsRateLimiter,
  getKdfParams
);


// Roadmap 07.3: public registration-mode / email-feature config.
router.get(
  '/config',
  authConfigRateLimiter,
  getAuthConfig
);


router.post(
  '/migrate-credentials',
  migrateCredentialsRateLimiter,
  authenticate,
  asyncHandler(migrateCredentials)
);


router.post(
  '/login',
  loginRateLimiter,
  asyncHandler(login)
);


router.post(
  '/register',
  registerRateLimiter,
  asyncHandler(register)
);


router.post(
  '/verify-email',
  verifyEmailRateLimiter,
  asyncHandler(verifyEmail)
);


router.post(
  '/resend-verification',
  resendVerificationRateLimiter,
  asyncHandler(resendVerification)
);


router.post(
  '/verify-2fa',
  verifyTwoFactorRateLimiter,
  asyncHandler(verifyTwoFactor)
);


// Roadmap 11.3: Recovery Key recovery, three unauthenticated steps.
// Each has its own limiter; the second-factor guard is a SEPARATE
// namespace (see services/totp.service.js) so recovery attempts cannot
// lock normal login out and vice versa.
router.post(
  '/recovery/start',
  recoveryStartRateLimiter,
  recoveryStartUserRateLimiter,
  asyncHandler(recoveryStart)
);


router.post(
  '/recovery/verify-2fa',
  recoveryVerifyRateLimiter,
  asyncHandler(recoveryVerifySecondFactor)
);


router.post(
  '/recovery/complete',
  recoveryCompleteRateLimiter,
  asyncHandler(recoveryComplete)
);

module.exports = router;