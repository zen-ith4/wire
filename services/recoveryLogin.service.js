// services/recoveryLogin.service.js
//
// Roadmap 11.3: the server side of the Recovery Key RECOVERY LOGIN.
// Enrolment (PUT/DELETE /api/me/recovery-key) stays in
// services/recoveryKey.service.js; this module only turns a Recovery Key
// into a new password.
//
// The flow is deliberately three unauthenticated calls so that the
// Recovery Key, the second factor (if any) and the new credentials are
// each one request, and the final one is a single transaction:
//
//   1. POST /api/auth/recovery/start        { username, recovery_auth_key }
//        The server compares SHA-256(recoveryAuthKey) with the stored
//        recovery_auth_hash in constant time. Success means the caller
//        holds the Recovery Key's auth half. If the account has TOTP, a
//        one-time 256-bit challenge id (hashed at rest) is returned; if
//        it has Email 2FA, a code is sent exactly like login sends one;
//        otherwise a ticket is issued immediately.
//      Failure (unknown user, no record, wrong key) is ONE generic 401
//      with an identical body and the same number of DB reads/compares,
//      so the endpoint does not tell an attacker whether a username has
//      a Recovery Key (see tests/recovery-login-timing.test.mjs).
//
//   2. POST /api/auth/recovery/verify-2fa   { challengeId, code }
//        TOTP/recovery codes and Email 2FA codes are verified with the
//        SAME code path rules as login (replay protection, email attempt
//        cap). Failures count in a SEPARATE guard namespace
//        (recovery_attempts.guard_*) so a recovery brute force can never
//        lock the account out of normal login, and a login lockout never
//        blocks recovery. Success, like /start without a second factor,
//        yields a single-use ticket.
//
//   3. POST /api/auth/recovery/complete     { ticket, new_auth_key,
//                                             new_kdf_salt,
//                                             new_kdf_iterations, identity }
//        ONE transaction: consume the ticket (CAS), CAS the credentials
//        (old hash), CAS the identity wrapper (public key untouched),
//        CAS-delete the SAME recovery record the flow was verified
//        against (a Replace during the flow must never delete the newer
//        record), clear must_change_password, bump token_version, write
//        the `recovered` security event, and delete every other in-flight
//        recovery/login state for the account. Any failure rolls back
//        everything, including the ticket consumption, so the user can
//        retry with the same ticket after fixing the request.
//
// Nothing secret is stored: challenges and tickets are opaque 256-bit
// tokens whose SHA-256 is all the database sees; the Recovery Key, its
// auth output, the new auth key and the identity private key never enter
// this module's logs or its rows.

const crypto = require('crypto');

const { getDb } = require('../config/database');
const { effectiveNowMs, effectiveSqlTimestamp } = require('../utils/clock');
const { hashPassword } = require('../utils/password');
const {
  isValidAuthKey,
  isValidKdfSalt,
  isValidIterations,
  validateIdentityV3,
} = require('../utils/credentials');
const totpService = require('./totp.service');
const {
  isValidRecoveryAuthKey,
  hashRecoveryAuthKey,
  strictBase64ToBuffer,
  validateNewRecoveryKeyPayload,
  RECOVERY_IDENTITY_VERSION,
  RECOVERY_PUBLIC_KEY_BYTES,
} = require('./recoveryKey.service');
const {
  createAndSendTwoFactorCode,
  verifyTwoFactorCode,
} = require('./email2fa.service');
const { isEmailEnabled } = require('./email.service');
const { recordSecurityEvent } = require('./securityEvents.service');
const { revokeAllSessions } = require('./sessions.service');

// Same shape/length as the TOTP login challenge token: 32 random bytes,
// base64url, 43 chars.
const RECOVERY_TOKEN_BYTES = 32;
const RECOVERY_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

// Step 2 (TOTP) lives as long as a login 2FA challenge. The email path
// stores the expiry of the email code it sent instead.
const RECOVERY_TOTP_CHALLENGE_TTL_MINUTES = 5;
const RECOVERY_TOTP_CHALLENGE_TTL_MS = RECOVERY_TOTP_CHALLENGE_TTL_MINUTES * 60 * 1000;
// Step 3: the ticket is the only thing that can complete the recovery, so
// it is short-lived and single-use. Roadmap 11.4 raised it from 10 to 30
// minutes because the user now has to read, write down and re-type the new
// Recovery Key before the completion request is sent.
const RECOVERY_TICKET_TTL_MINUTES = 30;
const RECOVERY_TICKET_TTL_MS = RECOVERY_TICKET_TTL_MINUTES * 60 * 1000;

const RECOVERY_GUARD_NAMESPACE = totpService.GUARD_NAMESPACE_RECOVERY;

const GENERIC_FAILURE = Object.freeze({
  ok: false,
  status: 401,
  code: 'recovery_failed',
  error: 'Recovery failed. Check the username and the Recovery Key.',
});

const INVALID_CODE = Object.freeze({
  ok: false,
  status: 401,
  code: 'invalid_code',
  error: 'Invalid verification code',
});

const LOCKED = Object.freeze({
  ok: false,
  status: 429,
  code: 'locked',
  error: 'Too many attempts. Try again later.',
});

const INVALID_TICKET = Object.freeze({
  ok: false,
  status: 401,
  code: 'invalid_ticket',
  error: 'This recovery has expired or was already used. Start again.',
});

const RECOVERY_KEY_RECORD_REQUIRED = Object.freeze({
  ok: false,
  status: 400,
  code: 'recovery_key_record_required',
  error: 'A new Recovery Key is required to finish recovery',
});

const RECOVERY_KEY_REUSE = Object.freeze({
  ok: false,
  status: 400,
  code: 'recovery_key_reuse',
  error: 'The new Recovery Key must be different from the one it replaces',
});

const PUBLIC_KEY_MISMATCH = Object.freeze({
  ok: false,
  status: 409,
  code: 'public_key_mismatch',
  error: 'Identity public key does not match the account identity key',
});

function randomToken() {
  return crypto.randomBytes(RECOVERY_TOKEN_BYTES).toString('base64url');
}

function isRecoveryToken(value) {
  return typeof value === 'string' && RECOVERY_TOKEN_RE.test(value);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

const DUMMY_RECOVERY_AUTH_HASH = crypto
  .createHash('sha256')
  .update(crypto.randomBytes(32))
  .digest('hex');

function hashEqualsHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

// One query for everything the start step needs, including the recovery
// record and the identity public key. Failure branches stop after this
// query plus the constant-time hash comparison, which keeps their DB
// shape identical for users that do and do not have a record.
function loadAccount(username) {
  const db = getDb();
  const name = String(username || '').trim();
  return db.prepare(`
    SELECT
      u.id, u.username, u.email, u.email_verified, u.is_admin, u.accent_color,
      u.auth_scheme, u.is_active, u.totp_enabled, u.email_2fa_enabled,
      u.token_version, u.must_change_password,
      rk.version AS record_version, rk.iv AS record_iv,
      rk.ciphertext AS record_ciphertext, rk.public_key AS record_public_key,
      rk.recovery_auth_hash AS record_auth_hash,
      ik.public_key AS identity_public_key, ik.version AS identity_version
    FROM users u
    LEFT JOIN recovery_keys rk ON rk.user_id = u.id
    LEFT JOIN identity_keys ik ON ik.user_id = u.id
    WHERE u.username = ? COLLATE NOCASE
    ORDER BY (u.username = ?) DESC, u.id
    LIMIT 1
  `).get(name, name);
}

// True only when the account is in a state a Recovery Key record may be
// bound to: scheme 3, an active account and a v3 identity whose public key
// is the one the record was written for. Anything else is the same
// generic failure as a wrong key.
function accountIsRecoverable(user) {
  return Boolean(
    user &&
      user.is_active !== 0 &&
      user.auth_scheme === 3 &&
      user.record_auth_hash &&
      user.record_version &&
      user.record_public_key &&
      user.identity_public_key &&
      user.identity_version === RECOVERY_IDENTITY_VERSION &&
      user.record_public_key === user.identity_public_key
  );
}

function ticketPayload(user, ticket, expiresAtMs) {
  return {
    ok: true,
    status: 200,
    body: {
      status: 'ticket',
      ticket,
      expiresAtMs,
      userId: user.id,
      identityPublicKey: user.record_public_key,
      record: {
        version: user.record_version,
        iv: user.record_iv,
        ciphertext: user.record_ciphertext,
      },
    },
  };
}

// Writes the step-2 challenge (or, without a second factor, the ticket) in
// one statement. `recovery_auth_hash` is remembered so completion can
// CAS-delete exactly the record this flow was verified against. Guard
// counters survive: a new start does not reset a lockout.
function storeChallenge(userId, { challengeHash, method, expiresAtMs, emailChallengeId, authHash }) {
  const db = getDb();
  db.prepare(`
    INSERT INTO recovery_attempts (
      user_id, challenge_hash, challenge_method, challenge_expires_at_ms,
      email_challenge_id, ticket_hash, ticket_expires_at_ms, ticket_used_at_ms,
      recovery_auth_hash, guard_fails, guard_locked_until_ms,
      guard_window_started_ms, updated_at
    )
    VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 0, 0, 0, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      challenge_hash = excluded.challenge_hash,
      challenge_method = excluded.challenge_method,
      challenge_expires_at_ms = excluded.challenge_expires_at_ms,
      email_challenge_id = excluded.email_challenge_id,
      ticket_hash = NULL,
      ticket_expires_at_ms = NULL,
      ticket_used_at_ms = NULL,
      recovery_auth_hash = excluded.recovery_auth_hash,
      updated_at = excluded.updated_at
  `).run(
    userId,
    challengeHash || null,
    method || null,
    expiresAtMs || null,
    emailChallengeId || null,
    authHash,
    effectiveSqlTimestamp()
  );
}

function storeTicket(userId, ticketHash, expiresAtMs, authHash) {
  const db = getDb();
  db.prepare(`
    INSERT INTO recovery_attempts (
      user_id, challenge_hash, challenge_method, challenge_expires_at_ms,
      email_challenge_id, ticket_hash, ticket_expires_at_ms, ticket_used_at_ms,
      recovery_auth_hash, guard_fails, guard_locked_until_ms,
      guard_window_started_ms, updated_at
    )
    VALUES (?, NULL, NULL, NULL, NULL, ?, ?, NULL, ?, 0, 0, 0, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      challenge_hash = NULL,
      challenge_method = NULL,
      challenge_expires_at_ms = NULL,
      email_challenge_id = NULL,
      ticket_hash = excluded.ticket_hash,
      ticket_expires_at_ms = excluded.ticket_expires_at_ms,
      ticket_used_at_ms = NULL,
      recovery_auth_hash = excluded.recovery_auth_hash,
      updated_at = excluded.updated_at
  `).run(userId, ticketHash, expiresAtMs, authHash, effectiveSqlTimestamp());
}

function clearChallenge(columnsSql, params) {
  getDb().prepare(`
    UPDATE recovery_attempts
    SET challenge_hash = NULL, challenge_method = NULL,
        challenge_expires_at_ms = NULL, email_challenge_id = NULL,
        updated_at = ?
    ${columnsSql}
  `).run(effectiveSqlTimestamp(), ...params);
}

// ---------------------------------------------------------------- step 1

async function startRecovery({ username, recoveryAuthKey }) {
  if (typeof username !== 'string' || username.trim().length === 0 || username.length > 64) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid recovery request' };
  }
  if (!isValidRecoveryAuthKey(recoveryAuthKey)) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid recovery request' };
  }

  const user = loadAccount(username);
  const suppliedHash = hashRecoveryAuthKey(recoveryAuthKey);
  // Always run exactly one comparison. For an unknown username (or an
  // account without a record) the stored side is a fixed dummy hash, so
  // "no such account", "no record" and "wrong key" cost the same work.
  const known = accountIsRecoverable(user);
  const storedHash = known ? user.record_auth_hash : DUMMY_RECOVERY_AUTH_HASH;
  const matched = hashEqualsHex(suppliedHash, storedHash);

  if (!known || !matched) {
    return GENERIC_FAILURE;
  }

  if (totpService.isLockedOut(user.id, RECOVERY_GUARD_NAMESPACE)) {
    return LOCKED;
  }

  const authHash = user.record_auth_hash;

  if (user.totp_enabled === 1) {
    const token = randomToken();
    const expiresAtMs = effectiveNowMs() + RECOVERY_TOTP_CHALLENGE_TTL_MS;
    storeChallenge(user.id, {
      challengeHash: hashToken(token),
      method: 'totp',
      expiresAtMs,
      authHash,
    });
    return {
      ok: true,
      status: 200,
      body: {
        status: 'second_factor_required',
        method: 'totp',
        challengeId: token,
        expiresAtMs,
      },
    };
  }

  if (user.email_2fa_enabled === 1) {
    // Fail closed: with email delivery off there is no way to perform the
    // second factor, so recovery must not silently skip it (same rule as
    // login in services/auth.service.js).
    if (!isEmailEnabled()) {
      return {
        ok: false,
        status: 409,
        code: 'email_2fa_unavailable',
        error:
          'Two-factor authentication is enabled for this account, but email delivery is disabled on this server, so the verification code cannot be sent. Recovery is refused. Ask an administrator to reset two-factor authentication (admin CLI: totp reset).',
      };
    }

    let challenge;
    try {
      challenge = await createAndSendTwoFactorCode(user);
    } catch (err) {
      if (err && err.code === 'RESEND_COOLDOWN') {
        return {
          ok: false,
          status: 429,
          code: 'resend_cooldown',
          error: 'Please wait before requesting another code',
        };
      }
      console.error('[recovery] failed to send the email 2FA code:', err && err.message);
      return {
        ok: false,
        status: 503,
        code: 'email_2fa_unavailable',
        error:
          'The verification code could not be sent right now. Try again in a moment; if this persists, ask an administrator to reset two-factor authentication (admin CLI: totp reset).',
      };
    }

    storeChallenge(user.id, {
      method: 'email',
      expiresAtMs: challenge.expiresAt,
      emailChallengeId: challenge.challengeId,
      authHash,
    });

    return {
      ok: true,
      status: 200,
      body: {
        status: 'second_factor_required',
        method: 'email',
        challengeId: String(challenge.challengeId),
        expiresAtMs: challenge.expiresAt,
      },
    };
  }

  // No second factor: holding the Recovery Key is the whole proof.
  return issueTicket(user, authHash);
}

function issueTicket(user, authHash) {
  const token = randomToken();
  const expiresAtMs = effectiveNowMs() + RECOVERY_TICKET_TTL_MS;
  storeTicket(user.id, hashToken(token), expiresAtMs, authHash);
  return ticketPayload(user, token, expiresAtMs);
}

// ---------------------------------------------------------------- step 2

function loadAttemptForChallenge(challengeId) {
  const db = getDb();
  const raw = String(challengeId == null ? '' : challengeId);

  if (RECOVERY_TOKEN_RE.test(raw)) {
    return db.prepare(`
      SELECT user_id, challenge_hash, challenge_method, challenge_expires_at_ms,
             email_challenge_id, recovery_auth_hash
      FROM recovery_attempts
      WHERE challenge_hash = ?
    `).get(hashToken(raw));
  }

  if (/^\d{1,18}$/.test(raw)) {
    const numericId = Number(raw);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return null;
    return db.prepare(`
      SELECT user_id, challenge_hash, challenge_method, challenge_expires_at_ms,
             email_challenge_id, recovery_auth_hash
      FROM recovery_attempts
      WHERE email_challenge_id = ?
    `).get(numericId);
  }

  return null;
}

function loadTicketRecord(userId) {
  return getDb().prepare(`
    SELECT
      u.id, u.username,
      rk.version AS record_version, rk.iv AS record_iv,
      rk.ciphertext AS record_ciphertext, rk.public_key AS record_public_key,
      rk.recovery_auth_hash AS record_auth_hash
    FROM users u
    JOIN recovery_keys rk ON rk.user_id = u.id
    WHERE u.id = ?
  `).get(userId);
}

async function verifySecondFactor({ challengeId, code }) {
  if (typeof code !== 'string' || code.trim().length === 0 || code.length > 64) {
    return { ok: false, status: 401, code: 'invalid_code', error: 'Invalid verification code' };
  }

  const attempt = loadAttemptForChallenge(challengeId);
  if (!attempt) return INVALID_CODE;

  const board = attempt.challenge_method === 'email' ? 'email' : 'totp';

  if (!attempt.challenge_expires_at_ms || effectiveNowMs() > attempt.challenge_expires_at_ms) {
    clearChallenge('WHERE user_id = ? AND challenge_method = ?', [attempt.user_id, board]);
    return INVALID_CODE;
  }

  const db = getDb();

  if (board === 'totp') {
    if (totpService.isLockedOut(attempt.user_id, RECOVERY_GUARD_NAMESPACE)) return LOCKED;

    const result = totpService.verifyTotpOrRecovery(attempt.user_id, code, RECOVERY_GUARD_NAMESPACE);
    if (!result.success) {
      // The challenge only exists after a valid Recovery Key, so this is a
      // real "someone has the key but not the second factor" event.
      recordSecurityEvent(db, attempt.user_id, 'recovery_2fa_failed');
      return result.reason === 'LOCKED' ? LOCKED : INVALID_CODE;
    }
  } else {
    if (totpService.isLockedOut(attempt.user_id, RECOVERY_GUARD_NAMESPACE)) return LOCKED;

    const result = await verifyTwoFactorCode(attempt.user_id, attempt.email_challenge_id, code);
    if (!result.success) {
      recordSecurityEvent(db, attempt.user_id, 'recovery_2fa_failed');
      const locked = totpService.recordLoginFailure(attempt.user_id, RECOVERY_GUARD_NAMESPACE);
      const tooMany = result.reason === 'TOO_MANY_ATTEMPTS';
      return locked || tooMany
        ? {
            ok: false,
            status: 429,
            code: 'locked',
            error: 'Too many attempts. Try again later.',
          }
        : INVALID_CODE;
    }
    totpService.recordLoginSuccess(attempt.user_id, RECOVERY_GUARD_NAMESPACE);
  }

  // Success: swap the challenge for a ticket, atomically. The CAS makes a
  // concurrent second start (which replaced the challenge) win.
  const user = loadTicketRecord(attempt.user_id);
  if (!user || !user.record_auth_hash || user.record_auth_hash !== attempt.recovery_auth_hash) {
    return INVALID_CODE;
  }

  const token = randomToken();
  const expiresAtMs = effectiveNowMs() + RECOVERY_TICKET_TTL_MS;
  const consume = db.transaction(() => {
    const result =
      attempt.challenge_method === 'email'
        ? db.prepare(`
            UPDATE recovery_attempts
            SET ticket_hash = ?, ticket_expires_at_ms = ?, ticket_used_at_ms = NULL,
                challenge_hash = NULL, challenge_method = NULL,
                challenge_expires_at_ms = NULL, email_challenge_id = NULL,
                updated_at = ?
            WHERE user_id = ? AND email_challenge_id = ?
          `).run(hashToken(token), expiresAtMs, effectiveSqlTimestamp(), attempt.user_id, attempt.email_challenge_id)
        : db.prepare(`
            UPDATE recovery_attempts
            SET ticket_hash = ?, ticket_expires_at_ms = ?, ticket_used_at_ms = NULL,
                challenge_hash = NULL, challenge_method = NULL,
                challenge_expires_at_ms = NULL, email_challenge_id = NULL,
                updated_at = ?
            WHERE user_id = ? AND challenge_hash = ?
          `).run(hashToken(token), expiresAtMs, effectiveSqlTimestamp(), attempt.user_id, attempt.challenge_hash);
    return result.changes;
  });

  if (consume() !== 1) return INVALID_CODE;

  return ticketPayload(user, token, expiresAtMs);
}

// ---------------------------------------------------------------- step 3

function validateCompletePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid recovery request' };
  }
  // The identity public key is NOT part of the recovery: it is write-once
  // (PUT /api/me/identity-key) and the wrapper carries no public key. A
  // request that tries to name one is refused rather than silently ignored.
  if (Object.prototype.hasOwnProperty.call(body, 'identity_public_key') ||
      Object.prototype.hasOwnProperty.call(body, 'public_key')) {
    return {
      ok: false,
      status: 400,
      code: 'public_key_not_accepted',
      error: 'The identity public key cannot be changed by recovery',
    };
  }
  // Roadmap 13.2b: two-sided Secret Key contract for /complete. The field is
  // `new_secret_key` (the wire name is the shipped one; the design draft's
  // longer name was never implemented). It is OPTIONAL on the wire:
  //   - absent: treated as false; accepted only when the account has no
  //     Secret Key (the shipped 11.4 flow is unchanged);
  //   - present: must be a boolean, otherwise 400 invalid_request;
  //   - true/false with the flag on/off is decided inside the transaction
  //     (409 secret_key_required when on without true; 400
  //     secret_key_not_enabled when off and the property is present at all).
  // The field is a client attestation: the server cannot verify that the new
  // wrapper was actually derived with a non-zero slot (see
  // docs/SECRET_KEY_DESIGN.md §8.2 and the 13.2b deviations note).
  const hasNewSecretKey = Object.prototype.hasOwnProperty.call(body, 'new_secret_key');
  let newSecretKey = false;
  if (hasNewSecretKey) {
    if (typeof body.new_secret_key !== 'boolean') {
      return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid recovery request' };
    }
    newSecretKey = body.new_secret_key;
  }
  // Roadmap 11.4: the completion MUST atomically replace the consumed
  // record with a new Recovery Key. The old record is never deleted
  // without its replacement.
  if (
    !Object.prototype.hasOwnProperty.call(body, 'new_recovery_key') ||
    body.new_recovery_key === null ||
    body.new_recovery_key === undefined
  ) {
    return RECOVERY_KEY_RECORD_REQUIRED;
  }
  const newRecoveryKey = validateNewRecoveryKeyPayload(body.new_recovery_key);
  if (!newRecoveryKey) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid recovery record' };
  }
  if (
    !isRecoveryToken(body.ticket) ||
    !isValidAuthKey(body.new_auth_key) ||
    !isValidKdfSalt(body.new_kdf_salt) ||
    !isValidIterations(body.new_kdf_iterations)
  ) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid recovery request' };
  }
  const identity = validateIdentityV3(body.identity, body.new_kdf_salt, body.new_kdf_iterations);
  if (!identity.ok) {
    return { ok: false, status: 400, code: 'invalid_request', error: identity.error };
  }
  return {
    ok: true,
    identity: identity.value,
    newRecoveryKey,
    newSecretKeyPresent: hasNewSecretKey,
    newSecretKey
  };
}

async function completeRecovery(body) {
  const payload = validateCompletePayload(body);
  if (!payload.ok) return payload;

  const db = getDb();
  const ticketHash = hashToken(body.ticket);
  const newHash = await hashPassword(body.new_auth_key);
  const identity = payload.identity;

  const run = db.transaction(() => {
    const now = effectiveNowMs();

    const attempt = db.prepare(`
      SELECT user_id, ticket_hash, ticket_expires_at_ms, ticket_used_at_ms, recovery_auth_hash
      FROM recovery_attempts
      WHERE ticket_hash = ? AND ticket_used_at_ms IS NULL AND ticket_expires_at_ms > ?
    `).get(ticketHash, now);

    if (!attempt || !attempt.recovery_auth_hash) {
      return { ok: false, status: 401, code: 'invalid_ticket', error: INVALID_TICKET.error };
    }

    const user = db.prepare(`
      SELECT id, username, email, email_verified, is_admin, accent_color,
             password_hash, kdf_salt, token_version, auth_scheme, is_active,
             must_change_password, secret_key_enabled
      FROM users WHERE id = ?
    `).get(attempt.user_id);

    if (!user || user.auth_scheme !== 3 || user.is_active === 0) {
      return { ok: false, status: 401, code: 'invalid_ticket', error: INVALID_TICKET.error };
    }

    // Roadmap 13.2b: Secret Key state is enforced before any write and
    // before the ticket is consumed. An account with a Secret Key cannot
    // finish recovery while installing a zero-slot wrapper; a retry that
    // omits/denies the new Secret Key leaves the ticket untouched so the
    // user can retry with a new Secret Key. Conversely an account without a
    // Secret Key must not accept the field at all (never silently enable).
    if (user.secret_key_enabled === 1) {
      if (payload.newSecretKey !== true) {
        return {
          ok: false,
          status: 409,
          code: 'secret_key_required',
          error: 'This account has a Secret Key. Create a new one to finish recovering.',
        };
      }
    } else if (payload.newSecretKeyPresent) {
      return {
        ok: false,
        status: 400,
        code: 'secret_key_not_enabled',
        error: 'This account does not use a Secret Key. Leave it off; you can turn it on later in Settings.',
      };
    }

    // A fresh salt is mandatory: the whole point is that a new password
    // re-derives a new auth/wrap key pair, so cached unlock keys and the
    // old password become useless together.
    if (body.new_kdf_salt === user.kdf_salt) {
      return {
        ok: false,
        status: 400,
        code: 'salt_reuse',
        error: 'A fresh salt is required',
      };
    }

    const record = db.prepare(`
      SELECT version, iv, ciphertext, public_key, recovery_auth_hash
      FROM recovery_keys WHERE user_id = ?
    `).get(user.id);

    if (!record || record.recovery_auth_hash !== attempt.recovery_auth_hash) {
      return {
        ok: false,
        status: 409,
        code: 'stale_ticket',
        error: 'This recovery can no longer be completed because the Recovery Key changed. Start again.',
      };
    }

    const identityRow = db.prepare(
      'SELECT public_key FROM identity_keys WHERE user_id = ?'
    ).get(user.id);

    if (!identityRow || identityRow.public_key !== record.public_key) {
      return {
        ok: false,
        status: 409,
        code: 'stale_ticket',
        error: 'This recovery can no longer be completed because the identity key changed. Start again.',
      };
    }

    const newRecoveryKey = payload.newRecoveryKey;
    const suppliedPublicKey = strictBase64ToBuffer(
      newRecoveryKey.identityPublicKey,
      RECOVERY_PUBLIC_KEY_BYTES
    );
    const storedPublicKey = strictBase64ToBuffer(record.public_key, RECOVERY_PUBLIC_KEY_BYTES);
    if (
      !suppliedPublicKey ||
      !storedPublicKey ||
      suppliedPublicKey.length !== storedPublicKey.length ||
      !crypto.timingSafeEqual(suppliedPublicKey, storedPublicKey)
    ) {
      return PUBLIC_KEY_MISMATCH;
    }

    // The consumed key must not become the next key: otherwise the old key
    // would still work after recovery (it is spent).
    if (newRecoveryKey.recoveryAuthHash === attempt.recovery_auth_hash) {
      return RECOVERY_KEY_REUSE;
    }

    // Single-use CAS: exactly one completion can consume the ticket.
    const consumed = db.prepare(`
      UPDATE recovery_attempts
      SET ticket_used_at_ms = ?, updated_at = ?
      WHERE user_id = ? AND ticket_hash = ? AND ticket_used_at_ms IS NULL
        AND ticket_expires_at_ms > ?
    `).run(now, effectiveSqlTimestamp(), user.id, ticketHash, now);

    if (consumed.changes !== 1) {
      return { ok: false, status: 401, code: 'invalid_ticket', error: INVALID_TICKET.error };
    }

    // CAS on the old password hash: a concurrent change wins, and we roll
    // back instead of overwriting it.
    const updated = db.prepare(`
      UPDATE users
      SET password_hash = ?, kdf_salt = ?, kdf_iterations = ?,
          must_change_password = 0,
          token_version = token_version + 1,
          updated_at = ?
      WHERE id = ? AND auth_scheme = 3 AND password_hash = ?
    `).run(
      newHash,
      body.new_kdf_salt,
      body.new_kdf_iterations,
      effectiveSqlTimestamp(),
      user.id,
      user.password_hash
    );

    if (updated.changes !== 1) {
      return {
        ok: false,
        status: 409,
        code: 'conflict',
        error: 'The credentials changed while the recovery was being completed. Start again.',
      };
    }

    // Re-wrap the SAME identity: public_key is not in the SET list, so the
    // identity cannot be swapped by a recovery.
    const rewrapped = db.prepare(`
      UPDATE identity_keys
      SET encrypted_private_key = ?, kdf = ?, kdf_params = ?, salt = ?, iv = ?,
          version = ?, updated_at = ?
      WHERE user_id = ? AND public_key = ?
    `).run(
      identity.encryptedPrivateKey,
      identity.kdf,
      JSON.stringify(identity.kdfParams),
      identity.salt,
      identity.iv,
      identity.version,
      effectiveSqlTimestamp(),
      user.id,
      identityRow.public_key
    );

    if (rewrapped.changes !== 1) {
      throw new Error('Failed to update identity encryption');
    }

    // Roadmap 11.4: replace the record IN PLACE in this same transaction.
    // The CAS still matches exactly the record this flow was verified
    // against, and the old record is never deleted first: either the old
    // record with the old key remains, or the new record with the new key
    // is committed together with the new password and wrapper.
    const replaced = db.prepare(`
      UPDATE recovery_keys
      SET version = ?, iv = ?, ciphertext = ?, public_key = ?,
          recovery_auth_hash = ?, created_at = ?
      WHERE user_id = ? AND recovery_auth_hash = ? AND public_key = ?
    `).run(
      newRecoveryKey.record.version,
      newRecoveryKey.record.iv,
      newRecoveryKey.record.ciphertext,
      record.public_key,
      newRecoveryKey.recoveryAuthHash,
      effectiveSqlTimestamp(),
      user.id,
      attempt.recovery_auth_hash,
      record.public_key
    );

    if (replaced.changes !== 1) {
      throw new Error('Failed to replace the recovery record');
    }

    // The ticket is spent; no other in-flight recovery/login state may
    // survive a successful recovery.
    db.prepare('DELETE FROM recovery_attempts WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM email_2fa_codes WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM totp_challenges WHERE user_id = ?').run(user.id);

    recordSecurityEvent(db, user.id, 'recovered', effectiveSqlTimestamp());
    revokeAllSessions(db, user.id);
    // Roadmap 13.2b: recovery of a Secret Key account installs a NEW Secret
    // Key in the same transaction; record that reset alongside `recovered`.
    if (payload.newSecretKey === true) {
      recordSecurityEvent(db, user.id, 'secret_key_recovery_reset', effectiveSqlTimestamp());
    }

    const { token_version: tokenVersion } =
      db.prepare('SELECT token_version FROM users WHERE id = ?').get(user.id);

    return {
      ok: true,
      status: 200,
      userId: user.id,
      username: user.username,
      email: user.email,
      email_verified: Boolean(user.email_verified),
      is_admin: Boolean(user.is_admin),
      accent_color: user.accent_color || null,
      tokenVersion,
    };
  });

  return run();
}

module.exports = {
  RECOVERY_TOKEN_BYTES,
  RECOVERY_TOKEN_RE,
  RECOVERY_TOTP_CHALLENGE_TTL_MINUTES,
  RECOVERY_TICKET_TTL_MINUTES,
  RECOVERY_TOTP_CHALLENGE_TTL_MS,
  RECOVERY_TICKET_TTL_MS,
  isRecoveryToken,
  startRecovery,
  verifySecondFactor,
  completeRecovery,
};
