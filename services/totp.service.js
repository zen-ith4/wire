// services/totp.service.js
//
// TOTP second factor (roadmap 07.2): RFC 4226 HOTP / RFC 6238 TOTP with
// HMAC-SHA1, 6 digits, 30-second step, ±1 step tolerance. THE CLOCK HERE
// IS THE RAW CLOCK on purpose: the authenticator app computes codes from
// the phone's clock, so verification must compare against the same wall
// time (see docs/CLOCK_MODEL.md and docs/TOTP_DESIGN.md). Everything else
// in this file — challenge expiry, lockouts, recovery-code stamps — uses
// the EFFECTIVE clock. Replay is prevented by storing the last accepted
// step and accepting only strictly greater steps.
//
// Secrets at rest: random 20-byte secret, AES-256-GCM under TOTP_ENC_KEY
// (independent env secret; see config/constants.js), AAD binds the user
// id (`wire-totp-secret/v1|<userId>`). Stored format:
// `v1.<iv>.<ciphertext>.<tag>` (base64url). The key must never be logged
// and has no rotation command: losing/rotating it makes every enrolled
// secret undecryptable, and recovery codes + admin `totp reset` are the
// way back in (login stays fail-closed until then).

const crypto = require('crypto');

const { getDb } = require('../config/database');
const { revokeAllSessions } = require('./sessions.service');
const constants = require('../config/constants');
const {
  rawNowMs,
  effectiveNowMs,
  effectiveSqlTimestamp,
  CLOCK_BEHIND_TOLERANCE_MS,
} = require('../utils/clock');

const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW_STEPS = 1;
const TOTP_SECRET_BYTES = 20;
const TOTP_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const TOTP_CHALLENGE_TOKEN_BYTES = 32; // 256-bit opaque challenge id
const TOTP_CHALLENGE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes -> 43 base64url chars
const TOTP_PENDING_TTL_MS = 10 * 60 * 1000;
const TOTP_MAX_ATTEMPTS = 5;
const TOTP_LOCKOUT_MS = 15 * 60 * 1000;
const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_BYTES = 10; // 80 bits of entropy per code
const TOTP_ISSUER = 'Wire';
const TOTP_SECRET_AAD_PREFIX = 'wire-totp-secret/v1|';

// ------------------------------------------------------------------ base32

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(bytes) {
  let bits = 0;
  let value = 0n;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[Number((value >> BigInt(bits)) & 31n)];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[Number((value << BigInt(5 - bits)) & 31n)];
  }
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0n;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('invalid base32');
    value = (value << 5n) | BigInt(idx);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(Number((value >> BigInt(bits)) & 0xffn));
    }
  }
  return Buffer.from(bytes);
}

// ------------------------------------------------------------------- HOTP

function hotpCode(secretBytes, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', secretBytes).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24) |
    (mac[offset + 1] << 16) |
    (mac[offset + 2] << 8) |
    mac[offset + 3];
  return String(binary % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, '0');
}

function totpStepAt(rawMs) {
  return Math.floor(rawMs / 1000 / TOTP_STEP_SECONDS);
}

function totpCode(secretBytes, rawMs) {
  return hotpCode(secretBytes, totpStepAt(rawMs));
}

// Verify against steps [s-window, s+window] (raw clock). Returns the
// matched step, or null. Comparison is constant-time per candidate.
function verifyTotpAgainstSteps(secretBytes, code, rawMs) {
  if (!/^\d{6}$/.test(code || '')) return null;
  const step = totpStepAt(rawMs);
  const submitted = Buffer.from(code, 'utf8');
  let matched = null;
  for (let s = step - TOTP_WINDOW_STEPS; s <= step + TOTP_WINDOW_STEPS; s++) {
    if (s < 0) continue;
    const candidate = Buffer.from(hotpCode(secretBytes, s), 'utf8');
    if (candidate.length === submitted.length && crypto.timingSafeEqual(candidate, submitted)) {
      matched = s;
    }
  }
  return matched;
}

// ------------------------------------------------------- secret encryption

function deriveEncKey() {
  const secret = constants.TOTP_ENC_KEY;
  if (/^[0-9a-fA-F]{64}$/.test(secret || '')) {
    return Buffer.from(secret, 'hex');
  }
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptSecret(userId, secretBytes) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveEncKey(), iv);
  cipher.setAAD(Buffer.from(`${TOTP_SECRET_AAD_PREFIX}${userId}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(secretBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  const b64 = (b) => b.toString('base64url');
  return `v1.${b64(iv)}.${b64(ct)}.${b64(tag)}`;
}

function decryptSecret(userId, stored) {
  const parts = String(stored || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('totp secret: unsupported format');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    deriveEncKey(),
    Buffer.from(parts[1], 'base64url')
  );
  decipher.setAAD(Buffer.from(`${TOTP_SECRET_AAD_PREFIX}${userId}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(parts[3], 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64url')), decipher.final()]);
}

// ------------------------------------------------------------ recovery codes

function normalizeRecoveryCode(input) {
  return String(input || '').toUpperCase().replace(/[\s-]/g, '');
}

function hashRecoveryCode(normalized) {
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    const raw32 = base32Encode(crypto.randomBytes(RECOVERY_CODE_BYTES)); // 16 chars
    const plaintext = raw32.match(/.{4}/g).join('-');
    codes.push({ plaintext, hash: hashRecoveryCode(raw32) });
  }
  return codes;
}

function storeRecoveryCodes(db, userId, codes) {
  db.prepare('DELETE FROM totp_recovery_codes WHERE user_id = ?').run(userId);
  const insert = db.prepare(
    'INSERT INTO totp_recovery_codes (user_id, code_hash) VALUES (?, ?)'
  );
  for (const c of codes) insert.run(userId, c.hash);
}

function recoveryRemaining(userId) {
  return getDb().prepare(
    'SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL'
  ).get(userId).n;
}

// ------------------------------------------------------- challenge tokens
//
// The value handed to the client is an opaque 256-bit random token; the
// database stores only its SHA-256 hash (same principle as recovery codes).
// Sequential ids are never accepted, so knowing a victim's userId is not
// enough to address (or lock) their challenge.
function isTotpChallengeToken(value) {
  return typeof value === 'string' && TOTP_CHALLENGE_TOKEN_RE.test(value);
}

function hashChallengeToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

// --------------------------------------------------------------- guard/locks
//
// Semantics (see docs/TOTP_DESIGN.md):
//   - Only a failure on a REAL, unexpired challenge is counted: that is the
//     caller who proved knowledge of the password by obtaining the challenge.
//     Missing/foreign/expired/malformed challenges never touch this row.
//   - `fails` counts failures inside a window that starts at the first
//     failure and lasts TOTP_LOCKOUT_MS. When the window (or an actual
//     lockout) has passed, the next failure starts a fresh count, so one
//     failure after expiry never instantly re-locks the account.
//   - At TOTP_MAX_ATTEMPTS the account is locked until now + TOTP_LOCKOUT_MS.
//   - A successful code (login or authenticated verification) clears the row.
//
// NAMESPACES (roadmap 11.3): the same counters and lockout rules serve two
// INDEPENDENT surfaces. Namespace 'login' is every pre-11.3 caller and keeps
// using totp_login_guard byte-for-byte (same SQL, same semantics). Namespace
// 'recovery' is the Recovery Key recovery login
// (services/recoveryLogin.service.js) and stores its counters in the
// recovery_attempts row; it can NEVER lock out normal login and vice versa.
// Anything other than these two names is a programming error and throws.

const GUARD_NAMESPACE_LOGIN = 'login';
const GUARD_NAMESPACE_RECOVERY = 'recovery';
const GUARD_NAMESPACES = new Set([GUARD_NAMESPACE_LOGIN, GUARD_NAMESPACE_RECOVERY]);

function guardNamespace(namespace) {
  if (namespace === undefined || namespace === null) return GUARD_NAMESPACE_LOGIN;
  if (!GUARD_NAMESPACES.has(namespace)) {
    throw new Error(`Unknown TOTP guard namespace: ${String(namespace)}`);
  }
  return namespace;
}

function guardRow(db, userId, namespace) {
  if (namespace === GUARD_NAMESPACE_RECOVERY) {
    return db.prepare(`
      SELECT guard_fails AS fails, guard_locked_until_ms AS locked_until_ms,
             guard_window_started_ms AS window_started_ms
      FROM recovery_attempts WHERE user_id = ?
    `).get(userId);
  }
  return db.prepare('SELECT fails, locked_until_ms, window_started_ms FROM totp_login_guard WHERE user_id = ?').get(userId);
}

function writeGuardRow(db, userId, namespace, fails, lockedUntil, windowStarted) {
  if (namespace === GUARD_NAMESPACE_RECOVERY) {
    db.prepare(`
      INSERT INTO recovery_attempts (user_id, guard_fails, guard_locked_until_ms, guard_window_started_ms, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        guard_fails = excluded.guard_fails,
        guard_locked_until_ms = excluded.guard_locked_until_ms,
        guard_window_started_ms = excluded.guard_window_started_ms,
        updated_at = excluded.updated_at
    `).run(userId, fails, lockedUntil, windowStarted, effectiveSqlTimestamp());
    return;
  }

  db.prepare(`
    INSERT INTO totp_login_guard (user_id, fails, locked_until_ms, window_started_ms)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      fails = excluded.fails,
      locked_until_ms = excluded.locked_until_ms,
      window_started_ms = excluded.window_started_ms
  `).run(userId, fails, lockedUntil, windowStarted);
}

function clearGuardRow(db, userId, namespace) {
  if (namespace === GUARD_NAMESPACE_RECOVERY) {
    db.prepare(`
      UPDATE recovery_attempts
      SET guard_fails = 0, guard_locked_until_ms = 0, guard_window_started_ms = 0, updated_at = ?
      WHERE user_id = ?
    `).run(effectiveSqlTimestamp(), userId);
    return;
  }
  db.prepare('DELETE FROM totp_login_guard WHERE user_id = ?').run(userId);
}

function isLockedOut(userId, namespace = GUARD_NAMESPACE_LOGIN) {
  const ns = guardNamespace(namespace);
  const row = guardRow(getDb(), userId, ns);
  return Boolean(row && row.locked_until_ms > effectiveNowMs());
}

function recordLoginFailure(userId, namespace = GUARD_NAMESPACE_LOGIN) {
  const ns = guardNamespace(namespace);
  const db = getDb();
  const now = effectiveNowMs();
  const row = guardRow(db, userId, ns);

  const lockExpired = Boolean(row && row.locked_until_ms > 0 && row.locked_until_ms <= now);
  const windowExpired = Boolean(
    row && row.window_started_ms > 0 && now - row.window_started_ms >= TOTP_LOCKOUT_MS
  );
  const freshWindow = !row || lockExpired || windowExpired;

  const fails = freshWindow ? 1 : row.fails + 1;
  const windowStarted = freshWindow || !row.window_started_ms ? now : row.window_started_ms;
  const lockedUntil = fails >= TOTP_MAX_ATTEMPTS ? now + TOTP_LOCKOUT_MS : 0;

  writeGuardRow(db, userId, ns, fails, lockedUntil, windowStarted);

  return fails >= TOTP_MAX_ATTEMPTS;
}

function recordLoginSuccess(userId, namespace = GUARD_NAMESPACE_LOGIN) {
  clearGuardRow(getDb(), userId, guardNamespace(namespace));
}

function clockLooksWrong(db) {
  const row = db.prepare('SELECT last_seen FROM server_clock WHERE id = 1').get();
  if (!row || !Number.isFinite(row.last_seen)) return false;
  return row.last_seen - rawNowMs() > CLOCK_BEHIND_TOLERANCE_MS;
}

// ------------------------------------------------------------------ status

function getTotpStatus(userId) {
  const db = getDb();
  const user = db.prepare('SELECT totp_enabled FROM users WHERE id = ?').get(userId);
  const secret = db.prepare('SELECT pending_enc_secret FROM totp_secrets WHERE user_id = ?').get(userId);
  return {
    totp_enabled: Boolean(user && user.totp_enabled === 1),
    recovery_remaining: recoveryRemaining(userId),
    pending: Boolean(secret && secret.pending_enc_secret),
  };
}

// --------------------------------------------------------------- enrollment

function buildOtpAuthUri(username, secretBase32) {
  const label = encodeURIComponent(`${TOTP_ISSUER}:${username}`);
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer: TOTP_ISSUER,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

async function beginEnrollment(user) {
  const db = getDb();
  const secretBytes = crypto.randomBytes(TOTP_SECRET_BYTES);
  const secretBase32 = base32Encode(secretBytes);
  const enc = encryptSecret(user.id, secretBytes);
  const expiresAtMs = effectiveNowMs() + TOTP_PENDING_TTL_MS;

  db.prepare(`
    INSERT INTO totp_secrets (user_id, enc_secret, pending_enc_secret, pending_expires_at_ms, pending_attempts, updated_at)
    VALUES (?, '', ?, ?, 0, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      pending_enc_secret = excluded.pending_enc_secret,
      pending_expires_at_ms = excluded.pending_expires_at_ms,
      pending_attempts = 0,
      updated_at = excluded.updated_at
  `).run(user.id, enc, expiresAtMs, effectiveSqlTimestamp());

  const uri = buildOtpAuthUri(user.username, secretBase32);
  let qrDataUrl = null;
  try {
    const QRCode = require('qrcode');
    // toDataURL ignores the svg type (always raster); toString with
    // type:'svg' returns the markup, which we wrap as a data URL.
    const svg = await QRCode.toString(uri, { type: 'svg', margin: 1, width: 240 });
    qrDataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
  } catch {
    qrDataUrl = null; // text secret/URI still shown; enrollment does not depend on QR
  }

  return {
    secretBase32,
    otpauthUri: uri,
    qrDataUrl,
    pendingExpiresAtMs: expiresAtMs,
    serverRawMs: rawNowMs(),
  };
}

function codedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function confirmEnrollment(userId, code) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM totp_secrets WHERE user_id = ?').get(userId);
  if (!row || !row.pending_enc_secret) {
    throw codedError('No pending TOTP enrollment', 'NO_PENDING');
  }
  if (!row.pending_expires_at_ms || effectiveNowMs() > row.pending_expires_at_ms) {
    db.prepare('UPDATE totp_secrets SET pending_enc_secret = NULL, pending_expires_at_ms = NULL, pending_attempts = 0 WHERE user_id = ?').run(userId);
    throw codedError('Invalid verification code', 'INVALID_CODE');
  }
  if (row.pending_attempts >= TOTP_MAX_ATTEMPTS) {
    db.prepare('UPDATE totp_secrets SET pending_enc_secret = NULL, pending_expires_at_ms = NULL, pending_attempts = 0 WHERE user_id = ?').run(userId);
    throw codedError('Invalid verification code', 'INVALID_CODE');
  }

  db.prepare('UPDATE totp_secrets SET pending_attempts = pending_attempts + 1 WHERE user_id = ?').run(userId);

  let secretBytes;
  try {
    secretBytes = decryptSecret(userId, row.pending_enc_secret);
  } catch {
    throw codedError('TOTP secret cannot be decrypted', 'SECRET_UNREADABLE');
  }

  const matchedStep = verifyTotpAgainstSteps(secretBytes, String(code || '').trim(), rawNowMs());
  if (matchedStep === null) {
    throw codedError('Invalid verification code', 'INVALID_CODE');
  }

  const codes = generateRecoveryCodes();
  db.transaction(() => {
    db.prepare(`
      UPDATE totp_secrets
      SET enc_secret = pending_enc_secret, pending_enc_secret = NULL,
          pending_expires_at_ms = NULL, pending_attempts = 0,
          last_accepted_step = ?, updated_at = ?
      WHERE user_id = ?
    `).run(matchedStep, effectiveSqlTimestamp(), userId);
    db.prepare('UPDATE users SET totp_enabled = 1, updated_at = ? WHERE id = ?')
      .run(effectiveSqlTimestamp(), userId);
    storeRecoveryCodes(db, userId, codes);
  })();

  return { recoveryCodes: codes.map((c) => c.plaintext), recoveryRemaining: codes.length };
}

// ------------------------------------------------------------- login verify

function createTotpChallenge(userId) {
  const db = getDb();
  const now = effectiveNowMs();
  // Opaque 256-bit token; only its hash is persisted. One live challenge per
  // user (DELETE first, UNIQUE(user_id) as the invariant).
  const token = crypto.randomBytes(TOTP_CHALLENGE_TOKEN_BYTES).toString('base64url');
  db.transaction(() => {
    db.prepare('DELETE FROM totp_challenges WHERE user_id = ?').run(userId);
    db.prepare(
      'INSERT INTO totp_challenges (user_id, token_hash, attempts, created_at_ms, expires_at_ms) VALUES (?, ?, 0, ?, ?)'
    ).run(userId, hashChallengeToken(token), now, now + TOTP_CHALLENGE_TTL_MS);
  })();
  return { challengeId: token, expiresAtMs: now + TOTP_CHALLENGE_TTL_MS, serverRawMs: rawNowMs() };
}

function failTotp(userId, reason, db, namespace = GUARD_NAMESPACE_LOGIN) {
  const locked = recordLoginFailure(userId, namespace);
  return {
    success: false,
    reason: locked ? 'LOCKED' : reason,
    clockLooksWrong: clockLooksWrong(db),
  };
}

function tryConsumeRecoveryCode(userId, rawCode) {
  const normalized = normalizeRecoveryCode(rawCode);
  if (!/^[A-Z2-7]{16}$/.test(normalized)) return null;
  const db = getDb();
  const row = db.prepare(
    'SELECT id FROM totp_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL'
  ).get(userId, hashRecoveryCode(normalized));
  if (!row) return null;
  db.prepare('UPDATE totp_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
    .run(effectiveSqlTimestamp(), row.id);
  return { recoveryRemaining: recoveryRemaining(userId) };
}

function invalidChallengeResult(db) {
  return { success: false, reason: 'INVALID_CODE', clockLooksWrong: clockLooksWrong(db) };
}

function verifyTotpLogin(userId, challengeId, codeInput) {
  const db = getDb();
  const code = String(codeInput || '').trim();

  // Shape checks before any DB work: only an opaque token can address a TOTP
  // challenge, so junk ids/types cannot reach the account guard below.
  if (!Number.isSafeInteger(userId) || userId <= 0 || !isTotpChallengeToken(challengeId)) {
    return { success: false, reason: 'INVALID_CODE', clockLooksWrong: false };
  }

  const challenge = db.prepare(
    'SELECT id, attempts, expires_at_ms FROM totp_challenges WHERE user_id = ? AND token_hash = ?'
  ).get(userId, hashChallengeToken(challengeId));

  // Unknown/foreign token: the caller has demonstrated nothing, so this is
  // never counted against the account (the per-IP verify rate limiter is the
  // control for unauthenticated junk). Same for an expired challenge.
  if (!challenge) return invalidChallengeResult(db);

  if (effectiveNowMs() > challenge.expires_at_ms) {
    db.prepare('DELETE FROM totp_challenges WHERE user_id = ?').run(userId);
    return invalidChallengeResult(db);
  }

  if (isLockedOut(userId)) {
    return { success: false, reason: 'LOCKED', clockLooksWrong: clockLooksWrong(db) };
  }

  if (challenge.attempts >= TOTP_MAX_ATTEMPTS) {
    // Defensive: normally the account guard locks at the same count already.
    db.prepare('DELETE FROM totp_challenges WHERE user_id = ?').run(userId);
    return invalidChallengeResult(db);
  }

  const secretRow = db.prepare('SELECT * FROM totp_secrets WHERE user_id = ?').get(userId);
  if (!secretRow || !secretRow.enc_secret) return invalidChallengeResult(db);

  let secretBytes;
  try {
    secretBytes = decryptSecret(userId, secretRow.enc_secret);
  } catch {
    return { success: false, reason: 'SECRET_UNREADABLE', clockLooksWrong: clockLooksWrong(db) };
  }

  // From here the caller proved the password (real, unexpired challenge), so
  // failures count against the account guard.
  db.prepare('UPDATE totp_challenges SET attempts = attempts + 1 WHERE id = ?').run(challenge.id);

  if (/^\d{6}$/.test(code)) {
    const matchedStep = verifyTotpAgainstSteps(secretBytes, code, rawNowMs());
    const lastAccepted = secretRow.last_accepted_step == null ? -1 : secretRow.last_accepted_step;
    if (matchedStep !== null && matchedStep > lastAccepted) {
      db.transaction(() => {
        db.prepare('UPDATE totp_secrets SET last_accepted_step = ?, updated_at = ? WHERE user_id = ?')
          .run(matchedStep, effectiveSqlTimestamp(), userId);
        db.prepare('DELETE FROM totp_challenges WHERE id = ?').run(challenge.id);
      })();
      recordLoginSuccess(userId);
      return { success: true, recoveryUsed: false, recoveryRemaining: recoveryRemaining(userId) };
    }
    return failTotp(userId, 'INVALID_CODE', db);
  }

  const recovery = tryConsumeRecoveryCode(userId, code);
  if (recovery) {
    db.prepare('DELETE FROM totp_challenges WHERE id = ?').run(challenge.id);
    recordLoginSuccess(userId);
    return { success: true, recoveryUsed: true, recoveryRemaining: recovery.recoveryRemaining };
  }

  return failTotp(userId, 'INVALID_CODE', db);
}

// Verify a code (TOTP or recovery) outside a login challenge — used by
// disable/regenerate, which the caller has already password-gated (see
// services/settings.service.js verifyPasswordForTotp). Because the caller is
// authenticated AND password-checked, failures here count against the same
// account guard as login failures and return LOCKED; the guard is shared, so
// hammering this endpoint locks the login 2FA too (and vice versa).
//
// Roadmap 11.3: `namespace` selects which guard the counters live in. The
// default ('login') reproduces the pre-11.3 behaviour exactly; the recovery
// login passes 'recovery' so its attempts use recovery_attempts and cannot
// lock out normal login. The code checks themselves (secret, replay
// protection, recovery-code consumption) are identical in both namespaces.
function verifyTotpOrRecovery(userId, codeInput, namespace = GUARD_NAMESPACE_LOGIN) {
  const ns = guardNamespace(namespace);
  const db = getDb();
  const code = String(codeInput || '').trim();

  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return { success: false, reason: 'INVALID_CODE' };
  }

  if (isLockedOut(userId, ns)) {
    return { success: false, reason: 'LOCKED' };
  }

  const secretRow = db.prepare('SELECT * FROM totp_secrets WHERE user_id = ?').get(userId);
  if (!secretRow || !secretRow.enc_secret) return { success: false, reason: 'INVALID_CODE' };

  let secretBytes;
  try {
    secretBytes = decryptSecret(userId, secretRow.enc_secret);
  } catch {
    return { success: false, reason: 'SECRET_UNREADABLE' };
  }

  if (/^\d{6}$/.test(code)) {
    const matchedStep = verifyTotpAgainstSteps(secretBytes, code, rawNowMs());
    const lastAccepted = secretRow.last_accepted_step == null ? -1 : secretRow.last_accepted_step;
    if (matchedStep !== null && matchedStep > lastAccepted) {
      db.prepare('UPDATE totp_secrets SET last_accepted_step = ?, updated_at = ? WHERE user_id = ?')
        .run(matchedStep, effectiveSqlTimestamp(), userId);
      recordLoginSuccess(userId, ns);
      return { success: true, recoveryUsed: false };
    }
  } else {
    const recovery = tryConsumeRecoveryCode(userId, code);
    if (recovery) {
      recordLoginSuccess(userId, ns);
      return { success: true, recoveryUsed: true, recoveryRemaining: recovery.recoveryRemaining };
    }
  }

  const locked = recordLoginFailure(userId, ns);
  return { success: false, reason: locked ? 'LOCKED' : 'INVALID_CODE' };
}

// ------------------------------------------------------------ disable/reset

function disableTotp(userId) {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM totp_secrets WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM totp_recovery_codes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM totp_challenges WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM totp_login_guard WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM recovery_attempts WHERE user_id = ?').run(userId);
    db.prepare('UPDATE users SET totp_enabled = 0, token_version = token_version + 1, updated_at = ? WHERE id = ?')
      .run(effectiveSqlTimestamp(), userId);
  })();
}

function regenerateRecoveryCodes(userId) {
  const db = getDb();
  const codes = generateRecoveryCodes();
  db.transaction(() => {
    storeRecoveryCodes(db, userId, codes);
  })();
  return { recoveryCodes: codes.map((c) => c.plaintext), recoveryRemaining: codes.length };
}

// Admin break-glass: clears TOTP + recovery codes (and Email 2FA, whose
// account would otherwise stay locked out when email is off), revokes
// sessions via token_version. Audit-logged by the caller.
function resetTotpForUser(userId) {
  const db = getDb();
  const user = db.prepare('SELECT totp_enabled, email_2fa_enabled FROM users WHERE id = ?').get(userId);
  if (!user) return null;
  db.transaction(() => {
    db.prepare('DELETE FROM totp_secrets WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM totp_recovery_codes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM totp_challenges WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM totp_login_guard WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM recovery_attempts WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM email_2fa_codes WHERE user_id = ?').run(userId);
    db.prepare('UPDATE users SET totp_enabled = 0, email_2fa_enabled = 0, token_version = token_version + 1, updated_at = ? WHERE id = ?')
      .run(effectiveSqlTimestamp(), userId);
    revokeAllSessions(db, userId);
  })();
  return { wasTotp: user.totp_enabled === 1, wasEmail: user.email_2fa_enabled === 1 };
}

module.exports = {
  TOTP_STEP_SECONDS,
  TOTP_DIGITS,
  TOTP_WINDOW_STEPS,
  TOTP_SECRET_BYTES,
  TOTP_CHALLENGE_TTL_MS,
  TOTP_CHALLENGE_TOKEN_BYTES,
  TOTP_PENDING_TTL_MS,
  TOTP_MAX_ATTEMPTS,
  TOTP_LOCKOUT_MS,
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_BYTES,
  TOTP_ISSUER,
  base32Encode,
  base32Decode,
  hotpCode,
  totpStepAt,
  totpCode,
  verifyTotpAgainstSteps,
  encryptSecret,
  decryptSecret,
  normalizeRecoveryCode,
  hashRecoveryCode,
  generateRecoveryCodes,
  recoveryRemaining,
  isTotpChallengeToken,
  hashChallengeToken,
  GUARD_NAMESPACE_LOGIN,
  GUARD_NAMESPACE_RECOVERY,
  isLockedOut,
  recordLoginFailure,
  recordLoginSuccess,
  clockLooksWrong,
  getTotpStatus,
  buildOtpAuthUri,
  beginEnrollment,
  confirmEnrollment,
  createTotpChallenge,
  verifyTotpLogin,
  verifyTotpOrRecovery,
  disableTotp,
  regenerateRecoveryCodes,
  resetTotpForUser,
};
