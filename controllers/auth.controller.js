const {
  authenticateUser,
  registerUser,
  issueSession
} = require('../services/auth.service');

const {
  isEmailEnabled
} = require('../services/email.service');

const {
  getRegistrationMode
} = require('../services/serverSettings.service');

const {
  INVITE_NOT_VALID
} = require('../services/invite.service');

const {
  verifyEmailCode,
  createAndSendVerificationCode
} = require('../services/emailVerification.service');

const {
  verifyTwoFactorCode
} = require('../services/email2fa.service');

const {
  verifyTotpLogin,
  isTotpChallengeToken
} = require('../services/totp.service');

const {
  getDb
} = require('../config/database');

const {
  signToken
} = require('../utils/jwt');

const {
  clearLoginAttempts
} = require('../middleware/rateLimiter');

const {
  issueTicket,
  migrateCredentials
} = require('../services/credentialMigration.service');

const {
  fakeKdfSalt,
  KDF_ITERATIONS
} = require('../utils/credentials');


/* =========================================================
 * Login
 * ========================================================= */

// GET /api/auth/kdf-params?username=...   (public, rate limited)
//   scheme 1 (not migrated yet) -> { scheme: 1 }          (accepted leak, plan T3)
//   scheme 2                    -> { scheme: 2, salt, iterations }
//   unknown / inactive          -> { scheme: 2, salt: <fake>, iterations }
function getKdfParams(req, res) {
  const username =
    String(req.query?.username || '')
      .trim()
      .toLowerCase();

  if (!username || username.length > 64) {
    return res.status(400).json({
      error: 'username required'
    });
  }

  const row =
    getDb().prepare(`
      SELECT auth_scheme, kdf_salt, kdf_iterations, is_active
      FROM users
      WHERE username = ? COLLATE NOCASE
      ORDER BY (username = ?) DESC, id
      LIMIT 1
    `).get(username, username);

  if (row && row.is_active !== 0) {
    if (row.auth_scheme === 1) {
      return res.json({ scheme: 1 });
    }
    if (row.kdf_salt && row.kdf_iterations) {
      return res.json({
        scheme: 2,
        salt: row.kdf_salt,
        iterations: row.kdf_iterations
      });
    }
  }

  return res.json({
    scheme: 2,
    salt: fakeKdfSalt(username),
    iterations: KDF_ITERATIONS
  });
}


/*
 * Roadmap 07.3: public auth config. The auth card reads this before
 * rendering so it can ask for the invite code only in invite mode, hide
 * the email field when the email feature is OFF, and say plainly that
 * registration is closed. It answers only what the register endpoint
 * would already reveal; it never lists invites.
 */
function getAuthConfig(req, res) {
  const emailEnabled = isEmailEnabled();
  const registrationMode = getRegistrationMode();

  return res.json({
    registration_mode: registrationMode,
    registration_open: registrationMode !== 'closed',
    invite_required: registrationMode === 'invite',
    email_enabled: emailEnabled,
    email_required: emailEnabled
  });
}


async function login(req, res) {
  const username =
    req.body?.username?.trim();

  const password =
    req.body?.password;

  const authKey =
    req.body?.auth_key;

  const hasPassword =
    typeof password === 'string' && password.length > 0;

  const hasAuthKey =
    typeof authKey === 'string' && authKey.length > 0;

  if (!username || (!hasPassword && !hasAuthKey)) {
    return res.status(400).json({
      error:
        'Username and password required'
    });
  }

  // Never mix the two forms in one request.
  if (hasPassword && hasAuthKey) {
    return res.status(400).json({
      error: 'Send either password or auth_key'
    });
  }


  let result;
  try {
    result = await authenticateUser(
      username,
      hasAuthKey
        ? { authKey }
        : { password }
    );
  } catch (error) {
    // Email 2FA just sent a code: refuse with 429 instead of a 500.
    if (error.code === 'RESEND_COOLDOWN') {
      return res.status(429).json({
        error: 'Please wait before requesting another code'
      });
    }
    throw error;
  }


  if (!result) {
    return res.status(401).json({
      error:
        'Invalid credentials'
    });
  }


  clearLoginAttempts(
    req.ip,
    username
  );


  return res.json(result);
}


/* =========================================================
 * Register
 * ========================================================= */

async function register(req, res) {
  const username =
    req.body?.username?.trim();

  const email =
    req.body?.email?.trim();

  const password =
    req.body?.password;

  const authKey =
    req.body?.auth_key;

  const isV2 =
    typeof authKey === 'string';

  if (isV2 && password) {
    return res.status(400).json({
      error: 'Send either password or auth_key'
    });
  }

  /*
   * Roadmap 07.3: email is required only while the email feature is ON.
   * With email OFF an account may be created without one; the register
   * form sends an empty string, which registerUser() stores as NULL.
   */
  const emailRequired = isEmailEnabled();

  if (
    !username ||
    (emailRequired && !email) ||
    (!password && !isV2)
  ) {
    return res.status(400).json({
      error: emailRequired
        ? 'Username, email and password required'
        : 'Username and password required'
    });
  }

  try {

    const result =
      await registerUser(
        username,
        email,
        isV2
          ? {
              authKey,
              kdfSalt: req.body?.kdf_salt,
              kdfIterations: req.body?.kdf_iterations
            }
          : password,
        {
          inviteCode:
            typeof req.body?.invite_code === 'string'
              ? req.body.invite_code
              : ''
        }
      );

    return res.status(201).json(result);

  } catch (error) {

    /*
     * Roadmap 07.3: closed mode and every invalid-invite state answer
     * with a fixed, non-enumerating error. INVITE_NOT_VALID covers
     * unknown / used-up / revoked / expired / missing codes with ONE
     * identical text and status, and REGISTRATION_CLOSED never hints
     * that invites exist.
     */
    if (error.code === 'REGISTRATION_CLOSED') {
      return res.status(403).json({
        error: 'Registration is closed'
      });
    }

    if (
      error.code === INVITE_NOT_VALID ||
      error.message === 'Invalid invite'
    ) {
      return res.status(403).json({
        error: 'Invalid invite'
      });
    }

    if (
      error.code === 'USERNAME_EXISTS' ||
      error.message ===
        'Username already exists'
    ) {
      return res.status(409).json({
        error:
          'Username already exists'
      });
    }

    if (
      error.code === 'EMAIL_EXISTS' ||
      error.message ===
        'Email already exists'
    ) {
      return res.status(409).json({
        error:
          'Email already exists'
      });
    }

    if (
      error.code === 'INVALID_USERNAME' ||
      error.message ===
        'Username is required'
    ) {
      return res.status(400).json({
        error:
          'Username is required'
      });
    }

    if (
      error.code === 'INVALID_EMAIL' ||
      error.message ===
        'Invalid email address'
    ) {
      return res.status(400).json({
        error:
          'Invalid email address'
      });
    }

    if (
      error.code === 'INVALID_PASSWORD' ||
      error.message ===
        'Password must be at least 6 characters'
    ) {
      return res.status(400).json({
        error:
          'Password must be at least 6 characters'
      });
    }

    if (error.code === 'INVALID_CREDENTIALS') {
      return res.status(400).json({
        error: 'Invalid credentials'
      });
    }

    if (
      error.code === 'RESEND_COOLDOWN'
    ) {
      return res.status(429).json({
        error:
          'Please wait before requesting another code'
      });
    }

    throw error;
  }
}


/* =========================================================
 * Verify Email
 * ========================================================= */

async function verifyEmail(req, res) {
  if (!isEmailEnabled()) {
    return res.status(400).json({
      error:
        'Email feature disabled'
    });
  }

  const userId =
    req.body?.userId;

  const code =
    req.body?.code?.trim();

  if (
    !Number.isInteger(userId) ||
    !/^\d{6}$/.test(code || '')
  ) {
    return res.status(400).json({
      error:
        'Invalid verification code'
    });
  }


  const result =
    await verifyEmailCode(
      userId,
      code
    );


  if (!result.success) {

    switch (result.reason) {

      case 'TOO_MANY_ATTEMPTS':
        return res.status(429).json({
          error:
            'Too many verification attempts'
        });

      case 'EXPIRED':
        return res.status(400).json({
          error:
            'Verification code expired'
        });

      case 'INVALID_USER':
      case 'INVALID_CODE':
      default:
        return res.status(400).json({
          error:
            'Invalid verification code'
        });
    }
  }


  /*
   * Email has now been successfully verified.
   *
   * Issue the normal authentication token only
   * after successful verification.
   */
  const db =
    getDb();


  const user =
    db.prepare(`
      SELECT
        id,
        username,
        email,
        email_verified,
        is_admin,
        is_active,
        accent_color,
        token_version,
        must_change_password
      FROM users
      WHERE id = ?
    `).get(userId);


  if (
    !user ||
    user.is_active === 0
  ) {
    return res.status(401).json({
      error:
        'Account is not available'
    });
  }


  const session =
    issueSession(user);


  return res.json({
    id: user.id,
    username: user.username,
    email: user.email,
    email_verified: true,
    is_admin: Boolean(
      user.is_admin
    ),
    accent_color: user.accent_color || null,
    ...session
  });
}


/* =========================================================
 * Resend Verification
 * ========================================================= */

async function resendVerification(req, res) {
  if (!isEmailEnabled()) {
    return res.status(400).json({
      error:
        'Email feature disabled'
    });
  }

  const userId =
    req.body?.userId;

  if (!Number.isInteger(userId)) {
    return res.status(400).json({
      error:
        'Invalid user ID'
    });
  }


  const db =
    getDb();


  const user =
    db.prepare(`
      SELECT
        id,
        username,
        email,
        email_verified,
        is_active
      FROM users
      WHERE id = ?
    `).get(userId);


  if (
    !user ||
    user.is_active === 0
  ) {
    return res.status(404).json({
      error:
        'User not found'
    });
  }


  if (user.email_verified) {
    return res.status(400).json({
      error:
        'Email already verified'
    });
  }


  try {

    await createAndSendVerificationCode(
      user
    );


    return res.json({
      success: true
    });

  } catch (error) {

    if (
      error.code === 'RESEND_COOLDOWN'
    ) {
      return res.status(429).json({
        error:
          'Please wait before requesting another code'
      });
    }

    throw error;
  }
}


/* =========================================================
 * Verify 2FA (email code, TOTP code, or recovery code)
 * ========================================================= */

async function verifyTwoFactor(req, res) {
  const userId =
    req.body?.userId;

  const challengeId =
    req.body?.challengeId;

  const code =
    typeof req.body?.code === 'string' ? req.body.code.trim() : '';


  if (
    !Number.isInteger(userId) ||
    !code
  ) {
    return res.status(400).json({
      error:
        'Invalid verification code'
    });
  }

  const genericInvalid = {
    error: 'Invalid verification code'
  };

  // Reject malformed TOTP challenge tokens BEFORE any DB work. A TOTP
  // challenge id is an opaque 43-char base64url token (never an integer);
  // Email 2FA challenges are numeric ids and are out of scope for this PR,
  // so all-digit strings/numbers stay allowed here and are dispatched by the
  // (single, indexed) user-method read below.
  const isDigitString = typeof challengeId === 'string' && /^\d+$/.test(challengeId);
  if (typeof challengeId === 'string' && !isDigitString && !isTotpChallengeToken(challengeId)) {
    return res.status(400).json(genericInvalid);
  }

  const db =
    getDb();

  const methodRow =
    db.prepare(`
      SELECT totp_enabled, email_2fa_enabled
      FROM users
      WHERE id = ?
      LIMIT 1
    `).get(userId);

  if (!methodRow) {
    return res.status(400).json(genericInvalid);
  }

  const method = methodRow.totp_enabled === 1
    ? 'totp'
    : methodRow.email_2fa_enabled === 1
      ? 'email'
      : null;

  if (!method) {
    return res.status(400).json(genericInvalid);
  }

  let recoveryInfo = null;

  if (method === 'email') {
    if (!isEmailEnabled()) {
      return res.status(400).json(genericInvalid);
    }

    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({
        error:
          'Invalid verification code'
      });
    }

    const result =
      await verifyTwoFactorCode(
        userId,
        challengeId,
        code
      );


    if (!result.success) {

      switch (result.reason) {

        case 'TOO_MANY_ATTEMPTS':
          return res.status(429).json({
            error:
              'Too many verification attempts'
          });

        case 'EXPIRED':
          return res.status(400).json({
            error:
              'Verification code expired'
          });

        case 'INVALID_CHALLENGE':
        case 'INVALID_USER':
        case 'INVALID_CODE':
        default:
          return res.status(400).json(genericInvalid);
      }
    }
  } else {
    // TOTP (including recovery codes): one generic failure text for wrong,
    // expired, replayed and unknown-challenge codes alike. The only
    // variation is a server-clock hint, shown only when the SERVER's own
    // raw clock demonstrably disagrees with its persisted last_seen — a
    // fact about the server, not about the submitted code, so it leaks
    // nothing about which part failed.
    //
    // A TOTP challenge id must be the opaque token string issued at login.
    // Anything else (a number, a too-short/long string) cannot address a
    // challenge; the service also enforces this before its DB work.
    if (!isTotpChallengeToken(challengeId)) {
      return res.status(400).json(genericInvalid);
    }
    const result = verifyTotpLogin(userId, challengeId, code);

    if (!result.success) {
      if (result.reason === 'SECRET_UNREADABLE') {
        return res.status(503).json({
          error: 'Two-factor authentication is unavailable for this account. Sign-in is refused. Ask an administrator to reset two-factor authentication (admin CLI: totp reset).'
        });
      }
      if (result.reason === 'LOCKED') {
        return res.status(429).json({
          error: 'Too many verification attempts'
        });
      }
      const body = { ...genericInvalid };
      if (result.clockLooksWrong) {
        body.error = 'Invalid verification code. If this code is correct, the server clock may be wrong — use a recovery code instead, or ask an administrator to check the server clock.';
      }
      return res.status(400).json(body);
    }

    recoveryInfo = result;
  }


  /*
   * The 2FA challenge has now been successfully
   * verified. Only now is the final JWT issued.
   */
  const user =
    db.prepare(`
      SELECT
        id,
        username,
        email,
        email_verified,
        email_2fa_enabled,
        totp_enabled,
        is_admin,
        is_active,
        accent_color,
        auth_scheme,
        legacy_login_closed,
        token_version,
        must_change_password
      FROM users
      WHERE id = ?
      LIMIT 1
    `).get(userId);


  if (
    !user ||
    user.is_active === 0 ||
    (method === 'email' && user.email_verified === 0)
  ) {
    return res.status(401).json({
      error:
        'Account is not available'
    });
  }


  /*
   * Prevent a stale or otherwise invalidated
   * 2FA challenge from being used to obtain
   * a token if 2FA is no longer enabled.
   */
  if (
    method === 'email'
      ? user.email_2fa_enabled !== 1
      : user.totp_enabled !== 1
  ) {
    return res.status(401).json({
      error:
        'Two-factor authentication is not enabled'
    });
  }


  // A challenge for a scheme-1 account can only have come from a successful
  // raw-password login, so the migration ticket is released here (and never
  // earlier). If the admin closed legacy login in the meantime, it is refused.
  const isLegacy = user.auth_scheme === 1;

  if (isLegacy && user.legacy_login_closed) {
    return res.status(401).json({
      error: 'Account is not available'
    });
  }

  const session =
    issueSession(user);


  return res.json({
    id: user.id,
    username: user.username,
    email: user.email,
    email_verified: method === 'email' ? true : Boolean(user.email_verified),
    is_admin: Boolean(
      user.is_admin
    ),
    accent_color: user.accent_color || null,
    email_2fa_enabled: method === 'email',
    totp_enabled: method === 'totp',
    ...(recoveryInfo && recoveryInfo.recoveryUsed
      ? {
          recoveryCodeUsed: true,
          recoveryCodesRemaining: recoveryInfo.recoveryRemaining
        }
      : {}),
    auth_scheme: user.auth_scheme,
    ...session,
    ...(isLegacy
      ? { credential_migration: issueTicket(user.id) }
      : {})
  });
}


/* =========================================================
 * Migrate credentials (legacy -> authKey)
 * ========================================================= */

async function migrateCredentialsHandler(req, res) {
  const result =
    await migrateCredentials(
      req.user.id,
      req.body
    );

  if (!result.ok) {
    return res.status(result.status).json({
      error: result.error,
      code: result.code
    });
  }

  return res.json({
    success: true,
    auth_scheme: 2
  });
}


module.exports = {
  login,
  register,
  verifyEmail,
  resendVerification,
  verifyTwoFactor,
  getKdfParams,
  getAuthConfig,
  migrateCredentials: migrateCredentialsHandler
};