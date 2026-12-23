// controllers/recovery.controller.js
//
// Roadmap 11.3: the three UNAUTHENTICATED Recovery Key recovery endpoints.
// The logic lives in services/recoveryLogin.service.js; this file only maps
// service results to HTTP and hands the fresh session back the same way
// login does.
//
// Every response is `Cache-Control: no-store`: these responses can carry a
// ticket or a session token, and none of them may be cached.

const { disconnectUserSockets } = require('../services/socket.service');
const { issueSessionToken } = require('../services/sessions.service');
const {
  startRecovery,
  verifySecondFactor,
  completeRecovery,
} = require('../services/recoveryLogin.service');

function noStore(res) {
  res.set('Cache-Control', 'no-store');
}

function failure(res, result) {
  noStore(res);
  return res.status(result.status).json({
    error: result.error,
    code: result.code,
  });
}

// POST /api/auth/recovery/start
// { username, recovery_auth_key } -> { status: 'second_factor_required',
//   method: 'totp'|'email', challengeId, expiresAtMs }
// or { status: 'ticket', ticket, expiresAtMs, userId, identityPublicKey,
//      record: { version, iv, ciphertext } }
// Unknown user / no record / wrong key are ONE generic 401.
async function recoveryStart(req, res) {
  const result = await startRecovery({
    username: req.body?.username,
    recoveryAuthKey: req.body?.recovery_auth_key,
  });
  if (!result.ok) return failure(res, result);
  noStore(res);
  return res.json(result.body);
}

// POST /api/auth/recovery/verify-2fa
// { challengeId, code } -> the same ticket body as /start without a 2FA.
async function recoveryVerifySecondFactor(req, res) {
  const result = await verifySecondFactor({
    challengeId: req.body?.challengeId ?? req.body?.challenge_id,
    code: req.body?.code,
  });
  if (!result.ok) return failure(res, result);
  noStore(res);
  return res.json(result.body);
}

// POST /api/auth/recovery/complete
// { ticket, new_auth_key, new_kdf_salt, new_kdf_iterations, identity,
//   new_recovery_key: { recovery_auth_key, record, identity_public_key } }
// -> a normal session (same fields login returns) and a fresh token.
async function recoveryComplete(req, res) {
  const result = await completeRecovery(req.body);
  if (!result.ok) return failure(res, result);

  // The credentials and token_version changed: every socket holding the
  // revoked token is disconnected before the caller gets the new token.
  disconnectUserSockets(result.userId);

  noStore(res);
  return res.json({
    id: result.userId,
    username: result.username,
    email: result.email,
    email_verified: result.email_verified,
    is_admin: result.is_admin,
    accent_color: result.accent_color,
    auth_scheme: 3,
    token: issueSessionToken({
      id: result.userId,
      username: result.username,
      is_admin: result.is_admin,
      token_version: result.tokenVersion,
    }, { userAgent: req.headers?.['user-agent'] || '' }).token,
  });
}

module.exports = {
  recoveryStart,
  recoveryVerifySecondFactor,
  recoveryComplete,
};
