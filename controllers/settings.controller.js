const {
  getSecuritySettings,
  beginEnableEmail2FA,
  confirmEnableEmail2FA,
  disableEmail2FA: disableEmail2FAService,
  beginTotpEnrollment,
  confirmTotpEnrollment,
  disableTotp: disableTotpService,
  regenerateTotpRecoveryCodes
} = require('../services/settings.service');

const {
  getPrivacySettings,
  updatePrivacySettings
} = require('../services/user.service');

const { isOnline } = require('../services/presence.service');
const { getDb } = require('../config/database');
const { isValidAuthKey } = require('../utils/credentials');
const conversationTimers = require('../services/conversationTimers.service');
const groupsService = require('../services/groups.service');
const { emitConversationTimerUpdated } = require('../services/socket.service');

// "Confirm your password" steps send the authKey the browser derives from
// the typed password (never the password). Returns the key to compare against
// the stored bcrypt hash, or sends the error response itself and returns null.
function readCurrentAuthKey(req, res) {
  const body = req.body || {};

  if ('current_password' in body) {
    res.status(400).json({
      error: 'Raw passwords are not accepted. Update the app.',
      code: 'raw_password_rejected'
    });

    return null;
  }

  if (!isValidAuthKey(body.current_auth_key)) {
    res.status(400).json({
      error: 'Current password is required'
    });

    return null;
  }

  const user =
    getDb()
      .prepare('SELECT auth_scheme FROM users WHERE id = ?')
      .get(req.user.id);

  if (!user || user.auth_scheme !== 3) {
    res.status(409).json({
      error: 'This account uses an older login scheme that is no longer supported. Create a new account.',
      code: 'scheme_unsupported'
    });

    return null;
  }

  return body.current_auth_key;
}
const { emit } = require('../services/socket.service');


async function getSecurity(req, res) {
  const userId = req.user.id;

  const settings =
    await getSecuritySettings(userId);

  return res.json(settings);
}


async function enableEmail2FA(req, res) {
  const userId = req.user.id;

  const currentPassword =
    readCurrentAuthKey(req, res);

  if (!currentPassword) {
    return;
  }

  try {
    const result =
      await beginEnableEmail2FA(
        userId,
        currentPassword
      );

    return res.json(result);

  } catch (error) {
    if (error.code === 'INVALID_PASSWORD') {
      return res.status(401).json({
        error: 'Current password or Secret Key is incorrect.'
      });
    }

    if (error.code === 'EMAIL_NOT_VERIFIED') {
      return res.status(400).json({
        error: 'Your email must be verified before enabling Email 2FA'
      });
    }

    if (error.code === 'ALREADY_ENABLED') {
      return res.status(400).json({
        error: 'Email 2FA is already enabled'
      });
    }

    if (error.code === 'RESEND_COOLDOWN') {
      return res.status(429).json({
        error: 'Please wait before requesting another code'
      });
    }

    if (error.code === 'EMAIL_DISABLED') {
      return res.status(409).json({
        error: 'Email 2FA is unavailable because the email feature is disabled'
      });
    }

    throw error;
  }
}


async function verifyEmail2FA(req, res) {
  const userId = req.user.id;

  const challengeId =
    req.body?.challengeId;

  const code =
    typeof req.body?.code === 'string'
      ? req.body.code.trim()
      : '';

  if (!challengeId) {
    return res.status(400).json({
      error: 'Verification session is required'
    });
  }

  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({
      error: 'Enter the 6-digit verification code'
    });
  }

  try {
    const result =
      await confirmEnableEmail2FA(
        userId,
        challengeId,
        code
      );

    return res.json(result);

  } catch (error) {
    if (error.code === 'INVALID_CODE') {
      return res.status(400).json({
        error: 'Incorrect verification code'
      });
    }

    if (error.code === 'EXPIRED') {
      return res.status(400).json({
        error: 'This verification code has expired'
      });
    }

    if (error.code === 'TOO_MANY_ATTEMPTS') {
      return res.status(429).json({
        error: 'Too many incorrect attempts. Please request a new code'
      });
    }

    if (error.code === 'INVALID_CHALLENGE') {
      return res.status(400).json({
        error: 'This verification session is no longer valid'
      });
    }

    if (error.code === 'EMAIL_DISABLED') {
      return res.status(409).json({
        error: 'Email 2FA is unavailable because the email feature is disabled'
      });
    }

    throw error;
  }
}


async function disableEmail2FA(req, res) {
  const userId = req.user.id;

  const currentPassword =
    readCurrentAuthKey(req, res);

  if (!currentPassword) {
    return;
  }

  try {
    const result =
      await disableEmail2FAService(
        userId,
        currentPassword
      );

    return res.json(result);

  } catch (error) {
    if (error.code === 'INVALID_PASSWORD') {
      return res.status(401).json({
        error: 'Current password or Secret Key is incorrect.'
      });
    }

    if (error.code === 'NOT_ENABLED') {
      return res.status(400).json({
        error: 'Email 2FA is not enabled'
      });
    }

    throw error;
  }
}


// GET /api/settings/privacy
async function getPrivacy(req, res) {
  const settings = getPrivacySettings(req.user.id);
  return res.json(settings);
}


// PUT /api/settings/privacy
//
// Each field is independent (see updatePrivacySettings): sending only
// one of them leaves the other untouched, so disabling "Send Read
// Receipts" can never accidentally disable "Show Last Seen" or vice
// versa.
async function updatePrivacy(req, res) {
  const body = req.body || {};

  const updates = {};
  if (typeof body.show_last_seen === 'boolean') {
    updates.show_last_seen = body.show_last_seen;
  }
  if (typeof body.send_read_receipts === 'boolean') {
    updates.send_read_receipts = body.send_read_receipts;
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({
      error: 'No valid privacy settings provided'
    });
  }

  const result = updatePrivacySettings(req.user.id, updates);

  // If Show Last Seen changed while the user is currently online,
  // reflect that immediately rather than waiting for their next
  // connect/disconnect — other connected clients should stop (or
  // start) seeing this user's presence in real time, same as any
  // other presence event (see config/socket.js).
  if ('show_last_seen' in updates && isOnline(req.user.id)) {
    if (result.show_last_seen) {
      emit('chat', 'presence:online', { user_id: req.user.id });
    } else {
      // No last_seen_at here: hiding presence must not hand out a
      // timestamp in the same event that's supposed to hide them.
      emit('chat', 'presence:offline', { user_id: req.user.id, last_seen_at: null });
    }
  }

  return res.json(result);
}



function totpError(res, error) {
  switch (error.code) {
    case 'INVALID_PASSWORD':
      return res.status(401).json({ error: 'Current password or Secret Key is incorrect.' });
    case 'PASSWORD_REQUIRED':
      return res.status(400).json({ error: 'Current password is required' });
    case 'ALREADY_ENABLED':
      return res.status(400).json({ error: 'TOTP is already enabled' });
    case 'OTHER_METHOD_ENABLED':
      return res.status(400).json({ error: error.message });
    case 'NOT_ENABLED':
      return res.status(400).json({ error: 'TOTP is not enabled' });
    case 'SECRET_UNREADABLE':
      return res.status(503).json({ error: 'Two-factor authentication is unavailable. Ask an administrator to reset it (admin CLI: totp reset).' });
    case 'LOCKED':
      return res.status(429).json({ error: 'Too many verification attempts' });
    case 'INVALID_CODE':
    default:
      return res.status(400).json({ error: 'Invalid verification code' });
  }
}

async function enableTotp(req, res) {
  const currentPassword = readCurrentAuthKey(req, res);
  if (!currentPassword) return;
  try {
    return res.json(await beginTotpEnrollment(req.user.id, currentPassword));
  } catch (error) {
    if (error.code) return totpError(res, error);
    throw error;
  }
}

async function confirmTotp(req, res) {
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!code) {
    return res.status(400).json({ error: 'Enter the 6-digit verification code' });
  }
  try {
    return res.json(await confirmTotpEnrollment(req.user.id, code));
  } catch (error) {
    if (error.code) return totpError(res, error);
    throw error;
  }
}

async function disableTotp(req, res) {
  const currentPassword = readCurrentAuthKey(req, res);
  if (!currentPassword) return;
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  try {
    return res.json(await disableTotpService(req.user.id, currentPassword, code));
  } catch (error) {
    if (error.code) return totpError(res, error);
    throw error;
  }
}

async function regenerateTotpRecoveryCodesHandler(req, res) {
  const currentPassword = readCurrentAuthKey(req, res);
  if (!currentPassword) return;
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  try {
    return res.json(await regenerateTotpRecoveryCodes(req.user.id, currentPassword, code));
  } catch (error) {
    if (error.code) return totpError(res, error);
    throw error;
  }
}

// GET /api/settings/disappearing
//
// Roadmap R6.3: every disappearing-message timer belonging to
// conversations the caller participates in (DM peers + groups).
// Conversations without a timer are absent — the client treats a
// missing entry as OFF, exactly like a missing database row.
async function getDisappearing(req, res) {
  return res.json({
    timers: conversationTimers.getTimersForUser(req.user.id),
  });
}

// PUT /api/settings/disappearing
//
// Body: { kind: 'dm'|'group', conversationId, ttlMs }. ttlMs = 0 turns
// the timer OFF. Permissions live in
// services/conversationTimers.service.js canManageTimer (either DM
// participant; group owner/admin only) — the setting is visible to
// both/all sides but not editable by everyone.
async function updateDisappearing(req, res) {
  const body = req.body || {};
  const { kind, conversationId } = body;
  const { ttlMs } = body;

  if (kind !== 'dm' && kind !== 'group') {
    return res.status(400).json({ error: 'kind must be "dm" or "group"' });
  }
  if (!Number.isInteger(conversationId) || conversationId <= 0) {
    return res.status(400).json({ error: 'conversationId must be a positive integer' });
  }
  if (ttlMs === undefined || ttlMs === null || !Number.isInteger(ttlMs)) {
    return res.status(400).json({ error: 'ttlMs is required (0 turns the timer off)' });
  }

  const permission = conversationTimers.canManageTimer(req.user.id, kind, conversationId);
  if (!permission.ok) {
    return res.status(403).json({ error: permission.reason });
  }

  let timer;
  try {
    timer = conversationTimers.setTimer(kind, conversationId, ttlMs, req.user.id);
  } catch (err) {
    // setTimer only throws on input it cannot have stored; the same
    // fields were validated above, so this is defense in depth.
    return res.status(400).json({ error: err.message });
  }

  // Tell every device that should show the new setting. DM: both
  // participants (the requester included — their other devices).
  // Group: every current member, the same fan-out shape as
  // emitGroupMessageDeleted. The payload carries no message content.
  //
  // DM conversations are symmetric but each side addresses them by the
  // OTHER user's id, so a payload keyed by the setter's peer id would
  // be unmatchable on the receiving end. The DM payload therefore
  // carries both participants (`userIds`); the client matches by
  // "am I in there, and is the other one the conversation I have
  // open?". Group ids are symmetric already and stay conversationId.
  const notifyUserIds = kind === 'dm'
    ? [conversationId, req.user.id]
    : groupsService.getMemberUserIds(conversationId);
  const payload = kind === 'dm'
    ? {
        kind,
        userIds: [conversationId, req.user.id],
        ttlMs: timer.ttlMs,
        changedBy: req.user.id,
        changedByName: req.user.username,
      }
    : {
        kind,
        conversationId,
        ttlMs: timer.ttlMs,
        changedBy: req.user.id,
        changedByName: req.user.username,
      };
  emitConversationTimerUpdated(payload, notifyUserIds);

  return res.json({ timer });
}

module.exports = {
  getSecurity,
  enableEmail2FA,
  verifyEmail2FA,
  disableEmail2FA,
  enableTotp,
  confirmTotp,
  disableTotp,
  regenerateTotpRecoveryCodes: regenerateTotpRecoveryCodesHandler,
  getPrivacy,
  updatePrivacy,
  getDisappearing,
  updateDisappearing
};
