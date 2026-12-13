const { getDb } = require('../config/database');
const { effectiveSqlTimestamp } = require('../utils/clock');
const { comparePassword } = require('../utils/password');
const {
  createAndSendTwoFactorCode,
  verifyTwoFactorCode
} = require('./email2fa.service');
const { isEmailEnabled } = require('./email.service');
const totpService = require('./totp.service');

async function getSecuritySettings(userId) {
  const user = getDb()
    .prepare(`
      SELECT
        email_verified,
        email_2fa_enabled,
        totp_enabled
      FROM users
      WHERE id = ?
    `)
    .get(userId);

  if (!user) {
    const error = new Error('User not found');
    error.code = 'USER_NOT_FOUND';
    throw error;
  }

  return {
    email_enabled: isEmailEnabled(),
    email_verified: Boolean(user.email_verified),
    email_2fa_enabled: Boolean(user.email_2fa_enabled),
    totp_enabled: Boolean(user.totp_enabled),
    totp_recovery_remaining: totpService.recoveryRemaining(userId)
  };
}


async function beginEnableEmail2FA(userId, currentPassword) {
  /*
   * Email 2FA cannot be enabled while the email subsystem is
   * disabled — there is no delivery mechanism for the OTP, and
   * the HMAC secret used to hash it is not guaranteed to be
   * configured. Fail fast with a normal client error.
   */
  if (!isEmailEnabled()) {
    const error = new Error(
      'Email 2FA is unavailable because the email feature is disabled'
    );
    error.code = 'EMAIL_DISABLED';
    throw error;
  }

  if (!currentPassword) {
    const error = new Error('Current password is required');
    error.code = 'PASSWORD_REQUIRED';
    throw error;
  }

  const db = getDb();

  const user = db
    .prepare(`
      SELECT
        id,
        username,
        email,
        password_hash,
        email_verified,
        email_2fa_enabled,
        totp_enabled
      FROM users
      WHERE id = ?
    `)
    .get(userId);

  if (!user) {
    const error = new Error('User not found');
    error.code = 'USER_NOT_FOUND';
    throw error;
  }

  if (!user.email_verified) {
    const error = new Error(
      'Your email address must be verified before enabling Email 2FA'
    );
    error.code = 'EMAIL_NOT_VERIFIED';
    throw error;
  }

  if (user.email_2fa_enabled) {
    const error = new Error('Email 2FA is already enabled');
    error.code = 'ALREADY_ENABLED';
    throw error;
  }

  const validPassword =
    await comparePassword(
      currentPassword,
      user.password_hash
    );

  if (!validPassword) {
    const error = new Error('Current password is incorrect');
    error.code = 'INVALID_PASSWORD';
    throw error;
  }

  const result =
    await createAndSendTwoFactorCode(user);

  return {
    challengeId: result.challengeId,
    expiresAt: result.expiresAt,
    email: user.email
  };
}


async function confirmEnableEmail2FA(
  userId,
  challengeId,
  code
) {
  /*
   * Reject stale challenges outright once email is disabled —
   * including challenges created while email was previously
   * enabled. This also avoids hashing the submitted code against
   * a secret that is not guaranteed to be configured anymore.
   */
  if (!isEmailEnabled()) {
    const error = new Error(
      'Email 2FA is unavailable because the email feature is disabled'
    );
    error.code = 'EMAIL_DISABLED';
    throw error;
  }

  const result =
    await verifyTwoFactorCode(
      userId,
      challengeId,
      code
    );

  if (!result.success) {
    const errorMap = {
      INVALID_USER: 'Invalid user',
      INVALID_CHALLENGE: 'Invalid or expired verification request',
      INVALID_CODE: 'Invalid verification code',
      EXPIRED: 'Verification code has expired',
      TOO_MANY_ATTEMPTS:
        'Too many verification attempts'
    };

    const error = new Error(
      errorMap[result.reason] ||
      'Failed to verify two-factor code'
    );

    error.code = result.reason;

    throw error;
  }

  const db = getDb();

  const transaction =
    db.transaction(() => {

      const update =
        db.prepare(`
          UPDATE users
          SET email_2fa_enabled = 1,
              updated_at = ?
          WHERE id = ?
            AND email_verified = 1
            AND email_2fa_enabled = 0
        `).run(effectiveSqlTimestamp(), userId);

      if (update.changes !== 1) {
        throw new Error(
          'Failed to enable Email 2FA'
        );
      }
    });

  transaction();

  return {
    success: true
  };
}


async function disableEmail2FA(
  userId,
  currentPassword
) {
  if (!currentPassword) {
    const error = new Error('Current password is required');
    error.code = 'PASSWORD_REQUIRED';
    throw error;
  }

  const db = getDb();

  const user = db
    .prepare(`
      SELECT
        id,
        password_hash,
        email_2fa_enabled
      FROM users
      WHERE id = ?
    `)
    .get(userId);

  if (!user) {
    const error = new Error('User not found');
    error.code = 'USER_NOT_FOUND';
    throw error;
  }

  const validPassword =
    await comparePassword(
      currentPassword,
      user.password_hash
    );

  if (!validPassword) {
    const error = new Error('Current password is incorrect');
    error.code = 'INVALID_PASSWORD';
    throw error;
  }

  const transaction =
    db.transaction(() => {

      db.prepare(`
        DELETE FROM email_2fa_codes
        WHERE user_id = ?
      `).run(userId);

      const update =
        db.prepare(`
          UPDATE users
          SET email_2fa_enabled = 0,
              updated_at = ?
          WHERE id = ?
        `).run(effectiveSqlTimestamp(), userId);

      if (update.changes !== 1) {
        throw new Error(
          'Failed to disable Email 2FA'
        );
      }
    });

  transaction();

  return {
    success: true
  };
}



async function verifyPasswordForTotp(userId, currentAuthKey) {
  if (!currentAuthKey) {
    const error = new Error('Current password is required');
    error.code = 'PASSWORD_REQUIRED';
    throw error;
  }
  const user = getDb().prepare(`
    SELECT id, username, password_hash, totp_enabled, email_2fa_enabled
    FROM users WHERE id = ?
  `).get(userId);
  if (!user) {
    const error = new Error('User not found');
    error.code = 'USER_NOT_FOUND';
    throw error;
  }
  const valid = await comparePassword(currentAuthKey, user.password_hash);
  if (!valid) {
    const error = new Error('Current password is incorrect');
    error.code = 'INVALID_PASSWORD';
    throw error;
  }
  return user;
}

async function beginTotpEnrollment(userId, currentAuthKey) {
  const user = await verifyPasswordForTotp(userId, currentAuthKey);
  if (user.totp_enabled) {
    const error = new Error('TOTP is already enabled');
    error.code = 'ALREADY_ENABLED';
    throw error;
  }
  if (user.email_2fa_enabled) {
    const error = new Error('Email 2FA is enabled for this account; disable it before enabling TOTP');
    error.code = 'OTHER_METHOD_ENABLED';
    throw error;
  }
  return totpService.beginEnrollment(user);
}

async function confirmTotpEnrollment(userId, code) {
  try {
    return totpService.confirmEnrollment(userId, code);
  } catch (error) {
    if (error.code === 'NO_PENDING') {
      const wrapped = new Error('No pending TOTP enrollment');
      wrapped.code = 'INVALID_CODE';
      throw wrapped;
    }
    throw error;
  }
}

async function disableTotp(userId, currentAuthKey, code) {
  const user = await verifyPasswordForTotp(userId, currentAuthKey);
  if (!user.totp_enabled) {
    const error = new Error('TOTP is not enabled');
    error.code = 'NOT_ENABLED';
    throw error;
  }
  const verified = totpService.verifyTotpOrRecovery(userId, code);
  if (!verified.success) {
    const error = new Error('Invalid verification code');
    error.code = verified.reason === 'SECRET_UNREADABLE'
      ? 'SECRET_UNREADABLE'
      : verified.reason === 'LOCKED' ? 'LOCKED' : 'INVALID_CODE';
    throw error;
  }
  totpService.disableTotp(userId);
  return { success: true };
}

async function regenerateTotpRecoveryCodes(userId, currentAuthKey, code) {
  const user = await verifyPasswordForTotp(userId, currentAuthKey);
  if (!user.totp_enabled) {
    const error = new Error('TOTP is not enabled');
    error.code = 'NOT_ENABLED';
    throw error;
  }
  const verified = totpService.verifyTotpOrRecovery(userId, code);
  if (!verified.success) {
    const error = new Error('Invalid verification code');
    error.code = verified.reason === 'SECRET_UNREADABLE'
      ? 'SECRET_UNREADABLE'
      : verified.reason === 'LOCKED' ? 'LOCKED' : 'INVALID_CODE';
    throw error;
  }
  return totpService.regenerateRecoveryCodes(userId);
}

module.exports = {
  getSecuritySettings,
  beginEnableEmail2FA,
  confirmEnableEmail2FA,
  disableEmail2FA,
  beginTotpEnrollment,
  confirmTotpEnrollment,
  disableTotp,
  regenerateTotpRecoveryCodes
};