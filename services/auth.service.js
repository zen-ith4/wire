const { getDb } = require('../config/database');
const { effectiveSqlTimestamp } = require('../utils/clock');

const {
  hashPassword,
  comparePassword
} = require('../utils/password');

const { signToken, signPasswordChangeToken } = require('../utils/jwt');
const { validateNewUsername } = require('../utils/username');

// ======================================================
// TIMING SIDE-CHANNEL MITIGATION
//
// A nonexistent username used to make authenticateUser() return
// immediately, while a valid username with a wrong password had to
// wait for bcrypt.compare() to finish. That timing difference lets
// an attacker enumerate valid usernames purely by measuring response
// time, even though both cases return an identical error message.
//
// The fix: whenever we're about to return null without ever calling
// comparePassword() against a real stored hash, run one against a
// fixed dummy hash instead, so both paths pay the same bcrypt cost.
// The dummy hash is generated (once, lazily) via the same
// hashPassword()/BCRYPT_ROUNDS config as real user passwords, so its
// cost tracks whatever cost factor is actually configured rather
// than a hardcoded guess.
// ======================================================

let dummyHashPromise = null;

function getDummyHash() {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword(
      'wire-timing-mitigation-dummy-password'
    );
  }

  return dummyHashPromise;
}

async function compareAgainstDummyHash(password) {
  try {
    await comparePassword(
      password,
      await getDummyHash()
    );
  } catch (err) {
    // Never let a failure here (or a slow first-call hash
    // generation) turn into an unhandled rejection / crash — the
    // caller is returning null regardless.
  }
}

const {
  createAndSendVerificationCode
} = require('./emailVerification.service');

const {
  createAndSendTwoFactorCode
} = require('./email2fa.service');

const {
  isEmailEnabled
} = require('./email.service');

const totpService = require('./totp.service');

const { isValidAuthKey, isValidKdfSalt, isValidIterations } = require('../utils/credentials');
const { issueTicket } = require('./credentialMigration.service');

// Roadmap 07.3: registration invites + the server-wide registration mode.
const {
  consumeInviteForRegistration
} = require('./invite.service');
const { getRegistrationMode } = require('./serverSettings.service');
const { recordAdminAction } = require('./adminAudit.service');


// F12: `credentials` is either
//   { password }  - legacy raw-password login (scheme 1 accounts only), or
//   { authKey }   - browser-derived key (scheme 2 accounts only).
// A bare string is treated as { password } for older callers.
// Any mismatch (wrong form for the account's scheme, closed legacy login,
// unknown/inactive user) costs the same bcrypt comparison and returns null.
// Normal session token, or - while an admin-set temporary password has not been
// replaced yet - the restricted password-change token instead.
function issueSession(user) {
  if (user.must_change_password === 1) {
    return {
      requiresPasswordChange: true,
      token: signPasswordChangeToken({
        id: user.id,
        username: user.username,
        token_version: user.token_version
      })
    };
  }

  return {
    token: signToken({
      id: user.id,
      username: user.username,
      is_admin: Boolean(user.is_admin),
      token_version: user.token_version
    })
  };
}


async function authenticateUser(username, credentials) {
  const db = getDb();

  const creds =
    typeof credentials === 'string'
      ? { password: credentials }
      : (credentials || {});

  const useAuthKey = typeof creds.authKey === 'string';
  const secret = useAuthKey ? creds.authKey : creds.password;

  username = String(username || '')
    .trim()
    .toLowerCase();

  const user = db.prepare(`
    SELECT
      id,
      username,
      email,
      email_verified,
      email_2fa_enabled,
      totp_enabled,
      password_hash,
      is_admin,
      is_active,
      accent_color,
      auth_scheme,
      legacy_login_closed,
      must_change_password,
      token_version
    FROM users
    WHERE username = ? COLLATE NOCASE
    ORDER BY (username = ?) DESC, id
    LIMIT 1
  `).get(username, username);

  if (!user) {
    // No such user — still pay the bcrypt cost of a real comparison
    // so this doesn't return measurably faster than a wrong password
    // for a real username (see the timing side-channel note above).
    await compareAgainstDummyHash(secret);
    return null;
  }

  if (user.is_active === 0) {
    // Same reasoning: a deactivated account shouldn't be
    // distinguishable from a wrong password by response timing
    // either.
    await compareAgainstDummyHash(secret);
    return null;
  }

  const isLegacy = user.auth_scheme === 1;

  // Anti-downgrade: a migrated account never accepts a raw password, and an
  // unmigrated one never accepts an authKey. A closed legacy login behaves
  // exactly like a wrong password.
  const formAllowed =
    useAuthKey
      ? (!isLegacy && isValidAuthKey(secret))
      : (isLegacy && !user.legacy_login_closed && typeof secret === 'string' && secret.length > 0);

  if (!formAllowed) {
    await compareAgainstDummyHash(secret);
    return null;
  }

  const passwordValid =
    await comparePassword(
      secret,
      user.password_hash
    );

  if (!passwordValid) {
    return null;
  }

  if (isLegacy) {
    db.prepare(
      'UPDATE users SET legacy_last_login_at = ? WHERE id = ?'
    ).run(effectiveSqlTimestamp(), user.id);
  }

  /*
   * Fail-closed 2FA (roadmap 07.2 Commit 1): an account with Email 2FA
   * enabled must NEVER receive a session when its method cannot be
   * performed. With email off there is no delivery path for the code, so
   * login is refused with recovery guidance instead of silently skipping
   * the second factor. (Accounts WITHOUT 2FA are unaffected: email-off
   * deliberately has no dependency on email state — unverified emails do
   * not block them, per the block below.)
   */
  // Fail-closed method resolution (roadmap 07.2): at most one active
  // method — TOTP when enrolled (it needs no email at all), else Email 2FA.
  const hasTotp = user.totp_enabled === 1;
  const hasEmail2fa = user.email_2fa_enabled === 1;

  if (!hasTotp && !isEmailEnabled() && hasEmail2fa) {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      email_verified: Boolean(user.email_verified),
      is_admin: Boolean(user.is_admin),
      accent_color: user.accent_color || null,
      token: null,
      twoFactorUnavailable: true,
      error: 'Two-factor authentication is enabled for this account, but email delivery is disabled on this server, so the verification code cannot be sent. Sign-in is refused. Use your recovery codes, or ask an administrator to reset two-factor authentication (admin CLI: totp reset).'
    };
  }

  if (hasTotp) {
    let challenge;
    try {
      challenge = totpService.createTotpChallenge(user.id);
    } catch (err) {
      console.error('[auth] TOTP challenge creation failed:', err);
      return {
        id: user.id,
        username: user.username,
        email: user.email,
        email_verified: Boolean(user.email_verified),
        is_admin: Boolean(user.is_admin),
        accent_color: user.accent_color || null,
        token: null,
        twoFactorUnavailable: true,
        error: 'Two-factor authentication is unavailable for this account. Sign-in is refused. Ask an administrator to reset two-factor authentication (admin CLI: totp reset).'
      };
    }
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      email_verified: Boolean(user.email_verified),
      is_admin: Boolean(user.is_admin),
      accent_color: user.accent_color || null,
      requiresTwoFactor: true,
      twoFactorMethod: 'totp',
      totp_enabled: true,
      challengeId: challenge.challengeId,
      serverRawMs: challenge.serverRawMs,
      token: null
    };
  }

  /*
   * When the email subsystem is disabled, authentication must
   * have no dependency on email state at all. A stale
   * "email_verified = 0" left over from when email was enabled must never
   * block login — accounts without 2FA go straight to a normal JWT below.
   * (An enabled email_2fa_enabled is handled fail-closed above.)
   */
  if (isEmailEnabled()) {

    /*
     * Password is correct, but the account is not
     * allowed to receive a normal authentication token
     * until the email has been verified.
     */
    if (user.email_verified === 0) {
      return {
        id: user.id,
        username: user.username,
        email: user.email,
        email_verified: false,
        is_admin: Boolean(user.is_admin),
        accent_color: user.accent_color || null,
        requiresEmailVerification: true,
        token: null
      };
    }

    /*
     * Email is verified.
     *
     * If Email 2FA is enabled, do NOT issue the
     * normal JWT yet. Create a temporary 2FA challenge
     * and require the email OTP first.
     */
    if (user.email_2fa_enabled === 1) {

      const challenge =
        await createAndSendTwoFactorCode(user);

      return {
        id: user.id,
        username: user.username,
        email: user.email,
        email_verified: true,
        is_admin: Boolean(user.is_admin),
        accent_color: user.accent_color || null,

        requiresTwoFactor: true,
        twoFactorMethod: 'email',
        challengeId: challenge.challengeId,

        token: null
      };
    }
  }

  /*
   * Either email is disabled (authentication never depends on
   * email state), or email is enabled and the account is
   * verified with Email 2FA disabled. Either way, issue the
   * normal authentication JWT.
   */
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    email_verified: isEmailEnabled()
      ? true
      : Boolean(user.email_verified),
    is_admin: Boolean(user.is_admin),
    accent_color: user.accent_color || null,
    auth_scheme: user.auth_scheme,

    ...issueSession(user),

    ...(isLegacy
      ? { credential_migration: issueTicket(user.id) }
      : {})
  };
}


// `password` is either a raw string (legacy clients; the account starts on
// scheme 1 and migrates at its first login) or
// { authKey, kdfSalt, kdfIterations } (scheme 2, the server never sees the
// password).
async function registerUser(username, email, password, options = {}) {
  const db = getDb();

  const v2 =
    password && typeof password === 'object'
      ? password
      : null;

  email = String(email || '')
    .trim()
    .toLowerCase();

  // New accounts only: trim + lowercase, then the username rules (utils/username.js).
  const usernameCheck =
    validateNewUsername(username);

  if (!usernameCheck.ok) {
    const error = new Error(
      usernameCheck.message
    );

    error.code = 'INVALID_USERNAME';

    throw error;
  }

  username = usernameCheck.username;

  /*
   * Roadmap 07.3: registration mode gating.
   *   open   – no invite needed; any invite code sent along is ignored
   *            (not consumed, so open-mode links stay inert).
   *   invite – a valid invite code is required.
   *   closed – registration is refused; the error does not reveal that
   *            invites exist, so 'closed' never leaks that the invite
   *            machinery is running.
   */
  const registrationMode = getRegistrationMode();

  if (registrationMode === 'closed') {
    const error = new Error(
      'Registration is closed'
    );

    error.code = 'REGISTRATION_CLOSED';

    throw error;
  }

  const inviteRequired =
    registrationMode === 'invite';

  const inviteCode =
    options && typeof options.inviteCode === 'string'
      ? options.inviteCode
      : '';

  /*
   * Email is account metadata. When the email feature is OFF an account
   * may be created without an email (stored as NULL — users.email is
   * nullable and UNIQUE, and '' would collide with other empty strings,
   * so never store one). When email is ON it stays required, exactly as
   * before.
   */
  const emailEnabled = isEmailEnabled();

  if (email) {
    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      const error = new Error(
        'Invalid email address'
      );

      error.code = 'INVALID_EMAIL';

      throw error;
    }
  } else if (emailEnabled) {
    const error = new Error(
      'Invalid email address'
    );

    error.code = 'INVALID_EMAIL';

    throw error;
  }

  if (
    v2 &&
    (
      !isValidAuthKey(v2.authKey) ||
      !isValidKdfSalt(v2.kdfSalt) ||
      !isValidIterations(v2.kdfIterations)
    )
  ) {
    const error = new Error('Invalid credentials');
    error.code = 'INVALID_CREDENTIALS';
    throw error;
  }

  if (!v2 && (!password || password.length < 6)) {
    const error = new Error(
      'Password must be at least 6 characters'
    );

    error.code = 'INVALID_PASSWORD';

    throw error;
  }


  const passwordHash =
    await hashPassword(v2 ? v2.authKey : password);

  /*
   * When email is disabled there is no verification mechanism
   * available, so newly created users are considered verified
   * immediately. The email address may still be stored as
   * account metadata, but no email-dependent flow is triggered.
   */
  const initialEmailVerified = emailEnabled ? 0 : 1;

  /*
   * Roadmap 07.3: username/email checks, invite consumption and the
   * users INSERT all run in ONE better-sqlite3 transaction. If anything
   * later fails — including a duplicate username — the transaction
   * rolls back, so a rejected registration never consumes an invite
   * slot. The invite-consume UPDATE is guarded by uses < max_uses,
   * revoked_at IS NULL and the effective-clock expiry check, and
   * `changes === 1` proves exactly one slot was taken.
   */
  const registrationResult = db.transaction(() => {

    let consumedInvite = null;

    if (inviteRequired) {
      /*
       * Consume first, so a caller without a valid invite learns nothing
       * about which usernames exist: every invalid-invite state
       * (unknown, used-up, revoked, expired, missing) throws the
       * identical INVITE_NOT_VALID error after the same hash + lookup
       * work. The surrounding transaction rolls the consumption back if
       * a later step (duplicate username, duplicate email) fails.
       */
      consumedInvite = consumeInviteForRegistration(
        db,
        inviteCode
      );
    }


    const existingUsername = db.prepare(`
      SELECT id
      FROM users
      WHERE username = ? COLLATE NOCASE
      LIMIT 1
    `).get(username);

    if (existingUsername) {
      const error = new Error(
        'Username already exists'
      );

      error.code = 'USERNAME_EXISTS';

      throw error;
    }


    if (email) {
      const existingEmail = db.prepare(`
        SELECT id
        FROM users
        WHERE email = ?
        LIMIT 1
      `).get(email);

      if (existingEmail) {
        const error = new Error(
          'Email already exists'
        );

        error.code = 'EMAIL_EXISTS';

        throw error;
      }
    }


    // NULL when email-less (email feature OFF), never an empty string.
    const emailValue = email || null;

    let userId;

    try {
      const result = db.prepare(`
        INSERT INTO users (
          username,
          email,
          password_hash,
          email_verified,
          auth_scheme,
          kdf_salt,
          kdf_iterations
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        username,
        emailValue,
        passwordHash,
        initialEmailVerified,
        v2 ? 2 : 1,
        v2 ? v2.kdfSalt : null,
        v2 ? v2.kdfIterations : null
      );

      userId =
        Number(result.lastInsertRowid);

    } catch (error) {

      if (
        error.code ===
          'SQLITE_CONSTRAINT_UNIQUE' ||
        error.code ===
          'SQLITE_CONSTRAINT'
      ) {

        const duplicateUsername =
          db.prepare(`
            SELECT id
            FROM users
            WHERE username = ? COLLATE NOCASE
            LIMIT 1
          `).get(username);

        if (duplicateUsername) {
          const duplicateError =
            new Error(
              'Username already exists'
            );

          duplicateError.code =
            'USERNAME_EXISTS';

          throw duplicateError;
        }


        if (emailValue) {
          const duplicateEmail =
            db.prepare(`
              SELECT id
              FROM users
              WHERE email = ?
              LIMIT 1
            `).get(emailValue);

          if (duplicateEmail) {
            const duplicateError =
              new Error(
                'Email already exists'
              );

            duplicateError.code =
              'EMAIL_EXISTS';

            throw duplicateError;
          }
        }
      }

      throw error;
    }


    if (consumedInvite) {
      /*
       * Audit the successful invite registration in the same
       * transaction: invite id only, never the code. admin_id is NULL
       * because this is an anonymous registration, not an admin action
       * (the same NULL convention the CLI uses).
       */
      recordAdminAction({
        adminId: null,
        action: 'invite_register',
        targetType: 'invite',
        targetId: consumedInvite.id,
        details: { username }
      });
    }


    return { userId };

  })();

  const userId = registrationResult.userId;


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
        token_version
      FROM users
      WHERE id = ?
    `).get(userId);


  if (!emailEnabled) {
    /*
     * No verification mechanism is available. The account is
     * already fully usable, so issue the normal authentication
     * JWT immediately instead of requiring a separate login.
     */
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      email_verified: true,
      is_admin: Boolean(user.is_admin),
      accent_color: user.accent_color || null,
      requiresEmailVerification: false,

      token: signToken({
        id: user.id,
        username: user.username,
        is_admin: Boolean(user.is_admin),
        token_version: user.token_version
      })
    };
  }


  await createAndSendVerificationCode(
    user
  );


  return {
    id: user.id,
    username: user.username,
    email: user.email,
    email_verified: false,
    requiresEmailVerification: true
  };
}


module.exports = {
  issueSession,
  authenticateUser,
  registerUser
};