// services/sessions.service.js
//
// Multi-session tracking. One `sessions` row per tracked session JWT
// (the `sid` claim in utils/jwt.js). Privacy: NO IP address and NO raw
// User-Agent is stored — only a coarse "Browser on OS" label (max 80
// chars, plain text) and a coarse client_kind bucket, mirroring the
// security-events rule in services/securityEvents.service.js.
//
// Invariants:
//   * Legacy tokens (no `sid`, minted before this deploy) are accepted
//     until their normal expiry and die with token_version bumps.
//   * A token with a `sid` is rejected when its row is missing, revoked
//     or expired; last_seen_at is throttled to once per 5 minutes.
//   * Per-user cap of 20 active sessions; beyond it the oldest active
//     rows are revoked. Expired/revoked rows are purged lazily on every
//     issuance and by the periodic expiry sweeper.

const crypto = require('crypto');
const { getDb } = require('../config/database');
const { effectiveNowSeconds } = require('../utils/clock');
const { signToken, SESSION_TOKEN_TTL_SECONDS } = require('../utils/jwt');

const SESSION_CAP = 20;
const LAST_SEEN_THROTTLE_SECONDS = 300;
const DEVICE_LABEL_MAX = 80;

function generateSid() {
  // 128-bit random id, base64url (22 chars, no padding).
  return crypto.randomBytes(16).toString('base64url');
}

function parseBrowserOs(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent.trim()) {
    return { label: '', kind: 'unknown' };
  }
  const ua = userAgent;
  let browser = null;
  if (/Electron\//.test(ua)) browser = 'Electron';
  else if (/\bEdg\//.test(ua)) browser = 'Edge';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua) && /Version\//.test(ua)) browser = 'Safari';
  else if (/wv\)/.test(ua) || /Capacitor/.test(ua)) browser = 'Android WebView';

  let os = null;
  if (/Windows NT/.test(ua)) os = 'Windows';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/(?:iPhone|iPad|iPod)/.test(ua)) os = 'iOS';
  else if (/Mac OS X/.test(ua)) os = 'macOS';
  else if (/Linux/.test(ua)) os = 'Linux';

  let kind = 'web';
  if (browser === 'Electron') kind = 'electron';
  else if (browser === 'Android WebView' || /Capacitor/.test(ua)) kind = 'android';
  else if (!browser && !os) kind = 'unknown';

  let label = '';
  if (browser && os) label = `${browser} on ${os}`;
  else if (browser) label = browser;
  else if (os) label = os;
  if (label.length > DEVICE_LABEL_MAX) label = label.slice(0, DEVICE_LABEL_MAX);
  return { label, kind };
}

function describeClient(userAgent) {
  return parseBrowserOs(userAgent);
}

// Delete expired rows and revoked rows for this user (lazy purge).
function purgeDeadSessions(db, userId, nowSec = effectiveNowSeconds()) {
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND (expires_at <= ? OR revoked_at IS NOT NULL)')
    .run(userId, nowSec);
}

// Revoke every active session for the user, optionally sparing one id.
// Accepts a db handle so callers can run it inside their transaction.
function revokeAllSessions(db, userId, { exceptId = null, nowSec = effectiveNowSeconds() } = {}) {
  if (exceptId) {
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL')
      .run(nowSec, userId, exceptId);
  } else {
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(nowSec, userId);
  }
}

function createSession(userId, { userAgent = '' } = {}) {
  const db = getDb();
  const nowSec = effectiveNowSeconds();
  const { label, kind } = parseBrowserOs(userAgent);
  const id = generateSid();
  const expiresAt = nowSec + SESSION_TOKEN_TTL_SECONDS;
  const insert = db.transaction(() => {
    purgeDeadSessions(db, userId, nowSec);
    db.prepare(`
      INSERT INTO sessions (id, user_id, created_at, last_seen_at, expires_at, device_label, client_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, nowSec, nowSec, expiresAt, label, kind);
    // Enforce the cap: revoke the oldest active rows beyond it.
    const excess = db.prepare(`
      SELECT id FROM sessions
      WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
      ORDER BY created_at ASC, id ASC
    `).all(userId, nowSec);
    if (excess.length > SESSION_CAP) {
      const doomed = excess.slice(0, excess.length - SESSION_CAP).map((r) => r.id);
      db.prepare('UPDATE sessions SET revoked_at = ? WHERE id IN (' + doomed.map(() => '?').join(',') + ')')
        .run(nowSec, ...doomed);
    }
  });
  insert();
  return { id, expiresAt };
}

// Create a session row and sign a session JWT carrying its sid.
function issueSessionToken(user, { userAgent = '' } = {}) {
  const session = createSession(user.id, { userAgent });
  return { token: signToken(user, { sid: session.id }), sid: session.id };
}

// Validate a session payload against the sessions table. Legacy tokens
// (no sid) pass through; tokens with a sid must have a live row.
// Returns { ok, legacy, session } and throttles last_seen_at updates.
function checkSession(payload, userId) {
  if (!payload || typeof payload.sid !== 'string' || !payload.sid) {
    return { ok: true, legacy: true, session: null };
  }
  const row = getDb().prepare(
    'SELECT id, user_id, created_at, last_seen_at, expires_at, revoked_at, device_label, client_kind FROM sessions WHERE id = ?'
  ).get(payload.sid);
  if (!row || row.user_id !== Number(userId) || row.revoked_at != null) {
    return { ok: false, legacy: false, session: null };
  }
  const nowSec = effectiveNowSeconds();
  if (row.expires_at <= nowSec) {
    return { ok: false, legacy: false, session: null };
  }
  if (nowSec - row.last_seen_at >= LAST_SEEN_THROTTLE_SECONDS) {
    getDb().prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowSec, row.id);
  }
  return { ok: true, legacy: false, session: row };
}

function listActiveSessions(userId) {
  return getDb().prepare(`
    SELECT id, created_at, last_seen_at, expires_at, device_label, client_kind
    FROM sessions
    WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
    ORDER BY last_seen_at DESC, created_at DESC
  `).all(userId, effectiveNowSeconds());
}

function revokeSessionById(userId, sessionId) {
  const r = getDb().prepare(
    'UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
  ).run(effectiveNowSeconds(), sessionId, userId);
  return r.changes === 1;
}

// Periodic purge for the expiry sweeper: drop expired/revoked rows globally.
function purgeExpiredSessions() {
  try {
    getDb().prepare('DELETE FROM sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL')
      .run(effectiveNowSeconds());
  } catch (err) {
    console.error('[sessions] purge failed', err);
  }
}

module.exports = {
  SESSION_CAP,
  LAST_SEEN_THROTTLE_SECONDS,
  DEVICE_LABEL_MAX,
  generateSid,
  describeClient,
  purgeDeadSessions,
  revokeAllSessions,
  createSession,
  issueSessionToken,
  checkSession,
  listActiveSessions,
  revokeSessionById,
  purgeExpiredSessions,
};
