const { verifySessionToken } = require('../utils/jwt');
const { effectiveNowMs } = require('../utils/clock');

const loginAttempts = new Map();

const WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 20;

// Every entry here naturally expires after WINDOW_MS (see the
// `now > entry.resetAt` check below), but expiry alone was never
// enough to bound this Map's size: an entry is only ever *deleted*
// by clearLoginAttempts(), called solely on a *successful* login.
// A failed/abandoned attempt (typo, forgotten password, a scan
// against a username that never logs in) left its entry sitting in
// memory forever — expired and functionally inert, but never
// reclaimed. Over a long-running server this grows without bound,
// one entry per distinct ip:username pair ever attempted.
//
// This sweep runs independently of any individual request and just
// clears out anything whose window has already closed, so the Map's
// size stays bounded by "recently active" attempts rather than "all
// attempts ever". SWEEP_INTERVAL_MS is deliberately coarser than
// WINDOW_MS — there's no correctness requirement to reclaim memory
// the instant an entry expires, only to reclaim it eventually.
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;

function sweepExpiredAttempts() {
  const now = effectiveNowMs();

  for (const [key, entry] of loginAttempts) {
    if (now > entry.resetAt) {
      loginAttempts.delete(key);
    }
  }
}

const sweepTimer =
  setInterval(
    sweepExpiredAttempts,
    SWEEP_INTERVAL_MS
  );

// Don't let this background sweep keep the process alive by itself
// (e.g. during tests, or a graceful-shutdown path that just stops
// accepting connections and waits for the event loop to drain).
sweepTimer.unref?.();


const registerAttempts = new Map();

const REGISTER_WINDOW_MS =
  15 * 60 * 1000;

const REGISTER_MAX_ATTEMPTS = 5;

function registerRateLimiter(req, res, next) {

  const ip = req.ip;

  const key =
    `register:${ip}`;

  const now =
    effectiveNowMs();

  const entry =
    registerAttempts.get(key);


  if (
    !entry ||
    now > entry.resetAt
  ) {

    registerAttempts.set(key, {
      count: 1,
      resetAt:
        now + REGISTER_WINDOW_MS
    });

    return next();
  }


  entry.count++;


  if (
    entry.count >
    REGISTER_MAX_ATTEMPTS
  ) {

    res.set(
      'Retry-After',
      String(
        Math.ceil(
          (entry.resetAt - now) /
            1000
        )
      )
    );

    return res.status(429).json({
      error:
        'Too many registration attempts, please try again later'
    });
  }


  next();
}


const registerSweepTimer =
  setInterval(() => {

    const now =
      effectiveNowMs();

    for (
      const [key, entry]
      of registerAttempts
    ) {

      if (
        now > entry.resetAt
      ) {
        registerAttempts.delete(key);
      }
    }

  }, 30 * 60 * 1000);

registerSweepTimer.unref?.();


function loginRateLimiter(
  req,
  res,
  next
) {

  const ip =
    req.ip;

  const username =
    (req.body.username || '')
      .trim()
      .toLowerCase();


  const key =
    `${ip}:${username}`;

  const now =
    effectiveNowMs();

  const entry =
    loginAttempts.get(key);


  if (
    !entry ||
    now > entry.resetAt
  ) {

    loginAttempts.set(key, {
      count: 1,
      resetAt:
        now + WINDOW_MS
    });

    return next();
  }


  entry.count++;


  if (
    entry.count >
    MAX_ATTEMPTS
  ) {

    return res.status(429).json({
      error:
        'Too many login attempts'
    });
  }


  next();
}


function clearLoginAttempts(
  ip,
  username
) {

  const key =
    `${ip}:${username.trim().toLowerCase()}`;

  loginAttempts.delete(key);
}


function clearRegisterAttempts() {

  for (
    const key of
    registerAttempts.keys()
  ) {

    registerAttempts.delete(key);
  }
}


// ---------------------------------------------------------------
// General-purpose rate limiter factory
// ---------------------------------------------------------------
//
// Used for:
//
//   1. A general limiter on all of /api.
//   2. Tighter per-endpoint limiters for expensive writes.
//
// Same fixed-window-per-key shape as loginRateLimiter above.
function createRateLimiter({
  windowMs,
  max,
  keyFn,
  message
}) {

  const hits =
    new Map();


  const sweep = () => {

    const now =
      effectiveNowMs();

    for (
      const [key, entry]
      of hits
    ) {

      if (
        now > entry.resetAt
      ) {
        hits.delete(key);
      }
    }
  };


  const timer =
    setInterval(
      sweep,
      Math.max(
        windowMs * 6,
        5 * 60 * 1000
      )
    );

  timer.unref?.();


  return function rateLimiter(
    req,
    res,
    next
  ) {

    const key =
      keyFn(req);

    const now =
      effectiveNowMs();

    const entry =
      hits.get(key);


    if (
      !entry ||
      now > entry.resetAt
    ) {

      hits.set(key, {
        count: 1,
        resetAt:
          now + windowMs
      });

      return next();
    }


    entry.count++;


    if (
      entry.count >
      max
    ) {

      // Test-only escape hatch.
      if (
        process.env.LOADTEST_DISABLE_RATE_LIMITS ===
        'true'
      ) {
        return next();
      }


      res.set(
        'Retry-After',
        String(
          Math.ceil(
            (entry.resetAt - now) /
              1000
          )
        )
      );


      return res.status(429).json({
        error:
          message ||
          'Too many requests, please slow down'
      });
    }


    next();
  };
}


if (
  process.env.LOADTEST_DISABLE_RATE_LIMITS ===
  'true'
) {

  // This is a load-test-only escape hatch that disables real
  // rate limiting (apiLimiter/chatWriteLimiter/uploadLimiter)
  // outright. A startup warning alone was easy to miss in deploy
  // logs, and it's exactly the kind of env var that can get copied
  // into a production .env by accident — so in production this is
  // now a hard failure instead of just a warning, mirroring how
  // config/constants.js already refuses to start in production
  // without a real JWT_SECRET.
  if (process.env.NODE_ENV === 'production') {
    console.error(
      '❌ FATAL: LOADTEST_DISABLE_RATE_LIMITS=true is not allowed when NODE_ENV=production — it disables all rate limiting. Remove it (or set NODE_ENV to something other than production for load testing) and restart.'
    );
    process.exit(1);
  }

  console.warn(
    '⚠️  LOADTEST_DISABLE_RATE_LIMITS=true — general/write rate limiting (apiLimiter/chatWriteLimiter/uploadLimiter) is DISABLED. Load-test use only, never set this in production.'
  );
}


// Prefer the authenticated user's id when available,
// falling back to IP.
function userOrIpKey(req) {

  if (req.user?.id) {
    return `u:${req.user.id}`;
  }


  const header =
    req.headers.authorization;


  if (
    header?.startsWith('Bearer ')
  ) {

    try {

      // Same fix as authenticate.js/mediaAuth.js: don't let a media
      // token be treated as identifying a full session here either.
      const payload =
        verifySessionToken(
          header.slice(7)
        );

      const id =
        payload.sub ||
        payload.id;

      if (id) {
        return `u:${id}`;
      }

    } catch {
      // Invalid token: fall through to IP.
    }
  }


  return `ip:${req.ip}`;
}


// General API limiter.
const apiLimiter =
  createRateLimiter({
    windowMs:
      60 * 1000,

    max:
      300,

    keyFn:
      userOrIpKey,

    message:
      'Too many requests, please slow down'
  });


// Chat / DM message sends.
const chatWriteLimiter =
  createRateLimiter({
    windowMs:
      60 * 1000,

    max:
      30,

    keyFn:
      userOrIpKey,

    message:
      'You are sending messages too quickly'
  });


// Roadmap R4.2: report submissions. Tighter than chat sends — a report
// is a rare, deliberate action, and the limit exists so a broken or
// hostile client cannot flood the reports table (which the admin list
// reads on every visit).
const reportLimiter =
  createRateLimiter({
    windowMs:
      60 * 1000,

    max:
      10,

    keyFn:
      userOrIpKey,

    message:
      'Too many reports, please slow down'
  });


// File uploads.
const uploadLimiter =
  createRateLimiter({
    windowMs:
      60 * 1000,

    max:
      20,

    keyFn:
      userOrIpKey,

    message:
      'Too many uploads, please slow down'
  });


// Link previews (R6.6): a fetch proxy, so tighter than chat writes —
// a broken or hostile client must not turn it into a scraping relay.
const previewLimiter =
  createRateLimiter({
    windowMs:
      60 * 1000,

    max:
      30,

    keyFn:
      userOrIpKey,

    message:
      'Too many preview requests, please slow down'
  });


// ---------------------------------------------------------------
// Email verification
// ---------------------------------------------------------------

const verifyEmailRateLimiter =
  createRateLimiter({

    windowMs:
      10 * 60 * 1000,

    max:
      10,

    keyFn: req => {

      const userId =
        String(
          req.body?.userId || ''
        );

      return (
        `verify:${req.ip}:${userId}`
      );
    },

    message:
      'Too many verification attempts, please try again later'
  });


const resendVerificationRateLimiter =
  createRateLimiter({

    windowMs:
      15 * 60 * 1000,

    max:
      3,

    keyFn: req => {

      const userId =
        String(
          req.body?.userId || ''
        );

      return (
        `resend-verification:${req.ip}:${userId}`
      );
    },

    message:
      'Too many verification code requests, please try again later'
  });


// ---------------------------------------------------------------
// Email 2FA verification
// ---------------------------------------------------------------
//
// This is intentionally separate from loginRateLimiter.
//
// loginRateLimiter protects the password-authentication step,
// while this limiter protects the OTP verification endpoint.
//
// The email2fa service itself also enforces a maximum number of
// incorrect OTP attempts per challenge. This limiter adds another
// independent layer against request flooding.
const verifyTwoFactorRateLimiter =
  createRateLimiter({

    windowMs:
      10 * 60 * 1000,

    max:
      10,

    keyFn: req => {

      const userId =
        String(
          req.body?.userId || ''
        );

      return (
        `verify-2fa:${req.ip}:${userId}`
      );
    },

    message:
      'Too many two-factor authentication attempts, please try again later'
  });


// ---------------------------------------------------------------
// Share-link resolution
//
// The tokens themselves are 256-bit random values and cannot be
// guessed, so this is not what protects them. It only keeps the
// resolve/media-token endpoints from being used as a cheap
// enumeration/DoS surface by a logged-in account.
// ---------------------------------------------------------------
const shareLinkLimiter =
  createRateLimiter({

    windowMs:
      5 * 60 * 1000,

    max:
      60,

    keyFn: req =>
      userOrIpKey(req),

    message:
      'Too many link requests, please try again later'
  });


// ---------------------------------------------------------------
// Push-token registration
//
// Not exposed to unauthenticated requests (see routes/me.routes.js —
// this sits behind `authenticate` like every other /me endpoint), so
// this only needs to guard against a compromised/misbehaving client
// hammering the endpoint, not against enumeration/abuse from anyone
// unauthenticated.
// ---------------------------------------------------------------
const pushTokenLimiter =
  createRateLimiter({
    windowMs:
      10 * 60 * 1000,

    max:
      20,

    keyFn:
      userOrIpKey,

    message:
      'Too many push-token requests, please try again later'
  });


// Public salt lookup used before every login/registration (F12). Cheap, but
// unauthenticated, so keep it from being a scraping/DoS surface.
const kdfParamsRateLimiter =
  createRateLimiter({
    windowMs: 60 * 1000,
    max: 60,
    keyFn: req => `kdf-params:${req.ip}`,
    message: 'Too many requests, please try again later'
  });

// Public auth config (registration mode + email feature state). The auth card
// reads it before rendering, so it is unauthenticated; it leaks nothing beyond
// what the register endpoint already answers and is bounded like kdf-params.
const authConfigRateLimiter =
  createRateLimiter({
    windowMs: 60 * 1000,
    max: 60,
    keyFn: req => `auth-config:${req.ip}`,
    message: 'Too many requests, please try again later'
  });

// TOTP settings endpoints (enable/confirm/disable/regenerate). They sit behind
// `authenticate` and (for enable/disable/regenerate) a password check, so this
// is not an unauthenticated surface — it bounds per-user password/code
// guessing and accidental hammering. Code-failure lockout is separate: it is
// the shared account guard in services/totp.service.js.
const totpSettingsRateLimiter =
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 10,
    keyFn: req => `totp-settings:${userOrIpKey(req)}`,
    message: 'Too many two-factor authentication attempts, please try again later'
  });

// Recovery Key enrolment endpoints (roadmap 11.2: GET/PUT/DELETE
// /api/me/recovery-key). Authenticated, and PUT/DELETE additionally
// re-prove the password (+ TOTP code when enabled), so this is not an
// unauthenticated surface — it bounds per-user password/code guessing
// and accidental hammering, like totpSettingsRateLimiter above. It is a
// SEPARATE limiter (own counter namespace) so recovery-key attempts do
// not consume the TOTP-settings budget. Code-failure lockout is separate:
// PUT/DELETE reuse the shared account guard via
// services/totp.service.js:verifyTotpOrRecovery, exactly like
// disable/regenerate 2FA.
const recoveryKeySettingsRateLimiter =
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 10,
    keyFn: req => `recovery-key-settings:${userOrIpKey(req)}`,
    message: 'Too many requests, please try again later'
  });

// Roadmap 13.2b: Secret Key enable/rotate/disable. Its own counter namespace
// (same window/max as recovery-key settings per SECRET_KEY_DESIGN §7.2) so
// harmonising the Secret Key does not consume the recovery-key budget;
// code-failure lockout is the shared guard in services/totp.service.js
// (verifyTotpOrRecovery), exactly like PUT/DELETE /api/me/recovery-key.
const secretKeySettingsRateLimiter =
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 10,
    keyFn: req => `secret-key-settings:${userOrIpKey(req)}`,
    message: 'Too many requests, please try again later'
  });


// ============================================================
// Roadmap 11.3: Recovery Key recovery login (unauthenticated)
//
// Three independent, deliberately small budgets. They bound request
// volume only: account lockout for the second factor lives in the
// SEPARATE 'recovery' guard namespace (services/totp.service.js), which
// never touches totp_login_guard. There is deliberately NO hard
// per-account start lock — a Recovery Key has 256 bits, so a guess
// cannot succeed, and a hard lock would let an attacker deny recovery to
// an account it does not own.
// ============================================================

// Step 1: expensive (one hash + one account query) and the only step an
// unauthenticated stranger can reach without a valid key.
const recoveryStartRateLimiter =
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: Number(process.env.RECOVERY_START_MAX_PER_10_MIN) || 20,
    keyFn: req => `recovery-start:${req.ip}`,
    message: 'Too many recovery attempts, please try again later'
  });

// Same step keyed by the submitted username: bounds load per account
// across source IPs without ever blocking a legitimate single user (100
// attempts/hour is far above any human recovery flow).
const recoveryStartUserRateLimiter =
  createRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.RECOVERY_START_USER_MAX_PER_HOUR) || 100,
    keyFn: req => {
      const username = typeof req.body?.username === 'string'
        ? req.body.username.trim().toLowerCase()
        : '';
      return `recovery-start-user:${username}`;
    },
    message: 'Too many recovery attempts, please try again later'
  });

// Step 2: code submission. The account guard (namespace 'recovery')
// enforces the 5-attempts-then-15-minutes rule on top of this.
const recoveryVerifyRateLimiter =
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: Number(process.env.RECOVERY_VERIFY_MAX_PER_10_MIN) || 20,
    keyFn: req => `recovery-verify:${req.ip}`,
    message: 'Too many recovery attempts, please try again later'
  });

// Step 3: one bcrypt + one transaction per call; a ticket is single-use.
const recoveryCompleteRateLimiter =
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: Number(process.env.RECOVERY_COMPLETE_MAX_PER_10_MIN) || 20,
    keyFn: req => `recovery-complete:${req.ip}`,
    message: 'Too many recovery attempts, please try again later'
  });

// Replacing an identity key pair is rare and security-critical.
const identityRotateRateLimiter =
  createRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.IDENTITY_ROTATE_MAX_PER_HOUR) || 5,
    keyFn: userOrIpKey,
    message: 'Too many requests, please try again later'
  });

// Reading a peer's identity-key history (GET /me/identity-key-history/:userId).
//
// A client legitimately calls this once per conversation whose messages fail to
// decrypt, and then caches the answer, so a generous limit costs nothing in the
// normal case. What it bounds is a stranger walking the user-id space: each call
// is already answered with an indistinguishable 404 for anyone the caller does
// not share a DM or a group with, so this is about not letting the endpoint be
// hammered, not about hiding what it returns.
const identityHistoryRateLimiter =
  createRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.IDENTITY_HISTORY_MAX_PER_HOUR) || 120,
    keyFn: userOrIpKey,
    message: 'Too many requests, please try again later'
  });

// Reading your own security-event log (GET /me/security-events). The
// client reads it once per login (notice check) and when Settings opens,
// so a generous per-user budget costs nothing; this exists so a stolen
// session cannot hammer the DB endpoint. Own namespace, like the other
// per-feature limiters above.
const securityEventsRateLimiter =
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 120,
    keyFn: req => `security-events:${userOrIpKey(req)}`,
    message: 'Too many requests, please try again later'
  });

// Session management (GET /me/sessions, DELETE /me/sessions/:id,
// POST /me/sessions/revoke-others, POST /me/logout-all). Own namespace.
const sessionsRateLimiter =
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 120,
    keyFn: req => `sessions:${userOrIpKey(req)}`,
    message: 'Too many requests, please try again later'
  });

module.exports = {
  securityEventsRateLimiter,
  sessionsRateLimiter,
  identityRotateRateLimiter,
  identityHistoryRateLimiter,
  kdfParamsRateLimiter,
  authConfigRateLimiter,
  totpSettingsRateLimiter,
  recoveryKeySettingsRateLimiter,
  secretKeySettingsRateLimiter,
  recoveryStartRateLimiter,
  recoveryStartUserRateLimiter,
  recoveryVerifyRateLimiter,
  recoveryCompleteRateLimiter,
  loginRateLimiter,
  registerRateLimiter,
  verifyEmailRateLimiter,
  resendVerificationRateLimiter,
  verifyTwoFactorRateLimiter,
  clearLoginAttempts,
  clearRegisterAttempts,
  apiLimiter,
  chatWriteLimiter,
  reportLimiter,
  uploadLimiter,
  previewLimiter,
  shareLinkLimiter,
  pushTokenLimiter
};
