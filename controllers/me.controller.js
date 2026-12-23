const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const constants = require('../config/constants');
const { getDb } = require('../config/database');
const { effectiveSqlTimestamp, effectiveNowSeconds } = require('../utils/clock');
const {
  getIdentityKeyHistory: readIdentityKeyHistory,
  canViewIdentityKeyHistory
} = require('../services/identityKeyHistory.service');

const {
  findUserById,
  findUserWithPassword,
  updateBio: updateUserBio,
  updateAccentColor: updateUserAccentColor,
  updateAvatar: updateUserAvatar,
  updateBanner: updateUserBanner,
  changeCredentialsV3,
  bumpTokenVersion,
  getStorageUsage,
  isShowLastSeenEnabled,
} = require('../services/user.service');
const {
  getConversationMutes: getConversationMutesForUser,
  replaceConversationMutes
} = require('../services/conversationMutes.service');
const { isOnline } = require('../services/presence.service');

const { comparePassword } = require('../utils/password');
const { issueSessionToken, listActiveSessions, revokeSessionById, revokeAllSessions } = require('../services/sessions.service');
const {
  isValidAuthKey,
  isValidKdfSalt,
  isValidIterations,
  validateIdentityV3
} = require('../utils/credentials');
const { AVATAR_MIME_MAP } = require('../config/multer');
const {
  emitProfileAvatarUpdate,
  emitProfileBannerUpdate,
  disconnectUserSockets,
  disconnectSessionSockets,
} = require('../services/socket.service');
const {
  upsertPushToken,
  deletePushToken,
} = require('../services/pushToken.service');
const {
  getRecoveryKeyStatus,
  upsertRecoveryKey,
  deleteRecoveryKey,
  validateRecoveryRecord,
  validateNewRecoveryKeyPayload,
  hashRecoveryAuthKey,
  strictBase64ToBuffer,
} = require('../services/recoveryKey.service');
const totpService = require('../services/totp.service');
const { recordSecurityEvent, listSecurityEvents } = require('../services/securityEvents.service');
const { changeSecretKey } = require('../services/secretKey.service');


// GET /me
function getMe(req, res) {
  const user = findUserById(req.user.id);

  if (!user) {
    return res.status(404).json({
      error: 'User not found'
    });
  }

  res.json({
    id: user.id,
    username: user.username,
    is_admin: !!user.is_admin,
    bio: user.bio || '',
    has_avatar: !!user.avatar_path,
    has_banner: !!user.banner_path,
    accent_color: user.accent_color || null,
    created_at: user.created_at,
    groups_enabled: !!constants.GROUPS_ENABLED,
    group_attachments_enabled: !!constants.GROUP_ATTACHMENTS_UI_ENABLED
  });
}


// PUT /me/accent
function updateAccentColor(req, res) {
  const accentColor =
    typeof req.body?.accent_color === 'string'
      ? req.body.accent_color.trim()
      : '';

  if (!/^#[0-9a-fA-F]{6}$/.test(accentColor)) {
    return res.status(400).json({
      error: 'Invalid accent color'
    });
  }

  const normalizedColor = accentColor.toUpperCase();

  updateUserAccentColor(
    req.user.id,
    normalizedColor
  );

  res.json({
    success: true,
    accent_color: normalizedColor
  });
}


// PUT /me
function updateBio(req, res) {
  const bio =
    typeof req.body?.bio === 'string'
      ? req.body.bio.trim().slice(0, 300)
      : '';

  updateUserBio(
    req.user.id,
    bio
  );

  res.json({
    success: true,
    bio
  });
}


// GET /me/kdf-params  -  the caller's own account KDF parameters. The browser
// needs them to derive the current authKey for "confirm your password" steps
// and the wrapKey for identity creation. Scheme 3 only.
function getOwnKdfParams(req, res) {
  const user =
    findUserWithPassword(req.user.id);

  if (!user) {
    return res.status(404).json({
      error: 'User not found'
    });
  }

  if (user.auth_scheme !== 3) {
    return res.status(409).json({
      error: 'This account uses an older login scheme that is no longer supported. Create a new account.',
      code: 'scheme_unsupported'
    });
  }

  return res.json({
    scheme: 3,
    salt: user.kdf_salt,
    iterations: user.kdf_iterations
  });
}


// PUT /me/password
//
// F12: no raw password ever reaches the server. The browser derives, from the
// old and the new password, two authKeys (and wrapKeys); it decrypts the identity
// with the old wrapKey, re-encrypts it with the new wrapKey under a FRESH salt,
// and sends:
//   current_auth_key   proves knowledge of the old password
//   new_auth_key       becomes the new bcrypt'd credential
//   new_kdf_salt / new_kdf_iterations   parameters of the new derivation
//   identity           the identity private key re-encrypted client-side
//                      (required when the account has an identity)
async function changePassword(req, res) {
  const body = req.body || {};

  if (
    'current_password' in body ||
    'new_password' in body ||
    'password' in body
  ) {
    return res.status(400).json({
      error: 'Raw passwords are not accepted. Update the app.',
      code: 'raw_password_rejected'
    });
  }

  const {
    current_auth_key,
    new_auth_key,
    new_kdf_salt,
    new_kdf_iterations,
    identity
  } = body;

  if (
    !isValidAuthKey(current_auth_key) ||
    !isValidAuthKey(new_auth_key) ||
    !isValidKdfSalt(new_kdf_salt) ||
    !isValidIterations(new_kdf_iterations)
  ) {
    return res.status(400).json({
      error: 'Invalid credential data'
    });
  }

  const user =
    findUserWithPassword(
      req.user.id
    );

  if (!user) {
    return res.status(404).json({
      error: 'User not found'
    });
  }

  if (user.auth_scheme !== 3) {
    return res.status(409).json({
      error: 'This account uses an older login scheme that is no longer supported. Create a new account.',
      code: 'scheme_unsupported'
    });
  }

  if (new_kdf_salt === user.kdf_salt) {
    return res.status(400).json({
      error: 'A fresh salt is required',
      code: 'salt_reuse'
    });
  }

  const valid =
    await comparePassword(
      current_auth_key,
      user.password_hash
    );

  if (!valid) {
    return res.status(401).json({
      error: 'Current password or Secret Key is incorrect.'
    });
  }

  const db = getDb();

  const existingIdentity =
    db.prepare(`
      SELECT id
      FROM identity_keys
      WHERE user_id = ?
    `).get(req.user.id);

  // An account with an identity MUST send it re-wrapped (otherwise the new
  // password could never decrypt it). An account without one must not invent
  // one here: creating it is the write-once PUT /me/identity-key.
  let validatedIdentity = null;

  if (existingIdentity) {
    const check =
      validateIdentityV3(
        identity,
        new_kdf_salt,
        new_kdf_iterations
      );

    if (!check.ok) {
      return res.status(400).json({
        error: check.error
      });
    }

    validatedIdentity = check.value;

  } else if (identity != null) {
    return res.status(400).json({
      error: 'Identity key does not exist'
    });
  }

  let result;

  try {
    result =
      await changeCredentialsV3(
        req.user.id,
        {
          currentHash: user.password_hash,
          newAuthKey: new_auth_key,
          kdfSalt: new_kdf_salt,
          kdfIterations: new_kdf_iterations,
          identity: validatedIdentity
        }
      );
  } catch (err) {
    console.error(
      'Password change failed:',
      err.message
    );

    return res.status(500).json({
      error: 'Password change failed'
    });
  }

  if (!result.ok) {
    return res.status(409).json({
      error: 'Password was changed concurrently, try again',
      code: 'conflict'
    });
  }

  // The change revoked every existing session, this device's included.
  // Forcefully disconnect the user's other live sockets so they cannot
  // keep sending/receiving with a now-revoked token. The client must
  // reconnect with the fresh token returned below.
  disconnectUserSockets(req.user.id);

  if (req.viaPasswordChangeToken) {
    return res.json({
      success: true
    });
  }

  return res.json({
    success: true,
    token: issueSessionToken({
      id: req.user.id,
      username: req.user.username,
      is_admin: req.user.is_admin,
      token_version: result.tokenVersion
    }, { userAgent: req.headers?.['user-agent'] || '' }).token
  });
}


// POST /me/avatar
function uploadAvatar(req, res) {
  if (!req.file) {
    return res.status(400).json({
      error: 'No image uploaded'
    });
  }

  const user = findUserById(req.user.id);

  if (user?.avatar_path) {
    const oldPath = path.join(
      constants.AVATAR_DIR,
      user.avatar_path
    );

    if (fs.existsSync(oldPath)) {
      fs.unlink(oldPath, err => {
        if (err) {
          console.error(
            'Avatar delete failed:',
            err.message
          );
        }
      });
    }
  }

  updateUserAvatar(
    req.user.id,
    req.file.filename
  );

  emitProfileAvatarUpdate(req.user.id);

  res.json({
    success: true
  });
}


// DELETE /me/avatar
function removeAvatar(req, res) {
  const user = findUserById(req.user.id);

  if (user?.avatar_path) {
    const filePath = path.join(
      constants.AVATAR_DIR,
      user.avatar_path
    );

    if (fs.existsSync(filePath)) {
      fs.unlink(filePath, err => {
        if (err) {
          console.error(
            'Avatar delete failed:',
            err.message
          );
        }
      });
    }
  }

  updateUserAvatar(
    req.user.id,
    null
  );

  emitProfileAvatarUpdate(req.user.id);

  res.json({
    success: true
  });
}


// GET /avatar/:userId
function getAvatar(req, res) {
  const user = findUserById(
    req.params.userId
  );

  if (!user || !user.avatar_path) {
    return res.status(404).json({
      error: 'No avatar'
    });
  }

  const filePath = path.join(
    constants.AVATAR_DIR,
    user.avatar_path
  );

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({
      error: 'Avatar file not found'
    });
  }

  const ext = path.extname(
    user.avatar_path
  ).toLowerCase();

  const mime =
    AVATAR_MIME_MAP[ext] ||
    'application/octet-stream';

  res.setHeader(
    'Content-Type',
    mime
  );

  res.setHeader(
    'Cache-Control',
    'no-cache'
  );

  const avatarStream = fs.createReadStream(filePath);
  // Same reasoning as chat.controller.js/dm.controller.js's
  // getAttachment: without this, a client that navigates away
  // mid-load leaves the server still reading the file for no one.
  // Avatars are small, so the impact here is minor, but the fix is
  // free and keeps this endpoint consistent with the others.
  req.on('close', () => {
    if (!avatarStream.destroyed) avatarStream.destroy();
  });
  avatarStream.pipe(res);
}


// POST /me/banner
function uploadBanner(req, res) {
  if (!req.file) {
    return res.status(400).json({
      error: 'No image uploaded'
    });
  }

  const user = findUserById(req.user.id);

  if (user?.banner_path) {
    const oldPath = path.join(
      constants.BANNER_DIR,
      user.banner_path
    );

    if (fs.existsSync(oldPath)) {
      fs.unlink(oldPath, err => {
        if (err) {
          console.error(
            'Banner delete failed:',
            err.message
          );
        }
      });
    }
  }

  updateUserBanner(
    req.user.id,
    req.file.filename
  );

  emitProfileBannerUpdate(req.user.id);

  res.json({
    success: true
  });
}


// DELETE /me/banner
function removeBanner(req, res) {
  const user = findUserById(req.user.id);

  if (user?.banner_path) {
    const filePath = path.join(
      constants.BANNER_DIR,
      user.banner_path
    );

    if (fs.existsSync(filePath)) {
      fs.unlink(filePath, err => {
        if (err) {
          console.error(
            'Banner delete failed:',
            err.message
          );
        }
      });
    }
  }

  updateUserBanner(
    req.user.id,
    null
  );

  emitProfileBannerUpdate(req.user.id);

  res.json({
    success: true
  });
}


// GET /banner/:userId
function getBanner(req, res) {
  const user = findUserById(
    req.params.userId
  );

  if (!user || !user.banner_path) {
    return res.status(404).json({
      error: 'No banner'
    });
  }

  const filePath = path.join(
    constants.BANNER_DIR,
    user.banner_path
  );

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({
      error: 'Banner file not found'
    });
  }

  const ext = path.extname(
    user.banner_path
  ).toLowerCase();

  const mime =
    AVATAR_MIME_MAP[ext] ||
    'application/octet-stream';

  res.setHeader(
    'Content-Type',
    mime
  );

  res.setHeader(
    'Cache-Control',
    'no-cache'
  );

  const bannerStream = fs.createReadStream(filePath);
  req.on('close', () => {
    if (!bannerStream.destroyed) bannerStream.destroy();
  });
  bannerStream.pipe(res);
}


// GET /me/:userId
function getUserProfile(req, res) {
  const userId = parseInt(
    req.params.userId,
    10
  );

  if (!Number.isInteger(userId)) {
    return res.status(400).json({
      error: 'Invalid user id'
    });
  }

  const user = findUserById(userId);

  if (!user) {
    return res.status(404).json({
      error: 'User not found'
    });
  }

  // Presence is only ever visible to the user themselves, or to
  // others when this user has "Show Last Seen & Online Status"
  // enabled — never through this endpoint, or any other, when it's
  // off. See services/user.service.js / config/socket.js for the
  // same rule applied to the live socket events.
  const isSelf = Number(user.id) === Number(req.user.id);
  const presenceVisible = isSelf || isShowLastSeenEnabled(user.id);

  res.json({
    id: user.id,
    username: user.username,
    is_admin: !!user.is_admin,
    bio: user.bio || '',
    has_avatar: !!user.avatar_path,
    has_banner: !!user.banner_path,
    accent_color: user.accent_color || null,
    created_at: user.created_at,
    online: presenceVisible ? isOnline(user.id) : false,
    last_seen_at: presenceVisible ? (user.last_seen_at || null) : null,
    storage_used: getStorageUsage(user.id)
  });
}

function getIdentityKey(req, res) {
    const db = getDb();

    const identity = db.prepare(`
        SELECT
            public_key,
            encrypted_private_key,
            kdf,
            kdf_params,
            salt,
            iv,
            version,
            updated_at
        FROM identity_keys
        WHERE user_id = ?
    `).get(req.user.id);

    if (!identity) {
        return res.json({
            exists: false
        });
    }

    return res.json({
        exists: true,
        publicKey: identity.public_key,
        encryptedPrivateKey: identity.encrypted_private_key,
        kdf: identity.kdf,
        kdfParams: JSON.parse(identity.kdf_params),
        salt: identity.salt,
        iv: identity.iv,
        version: identity.version,
        updatedAt: identity.updated_at
    });
}

// PUT /me/identity-key  -  WRITE-ONCE.
//
// The identity public key is what other users pin and what group key
// distribution is addressed to, so it must never be silently replaced:
//   - no identity yet  -> created here (this is the only way to create one
//                         outside the migration ticket)
//   - identity exists  -> 409 identity_exists, nothing changes
// Deliberate replacement is POST /me/identity-key/rotate.
// A scheme-3 account must send a v3 wrapper bound to its account KDF
// parameters; any other version is refused.
function saveIdentityKey(req, res) {
  const {
    publicKey,
    encryptedPrivateKey,
    kdf,
    kdfParams,
    salt,
    iv,
    version
  } = req.body || {};

  if (
    typeof publicKey !== 'string' ||
    typeof encryptedPrivateKey !== 'string' ||
    typeof kdf !== 'string' ||
    !kdfParams ||
    typeof kdfParams !== 'object' ||
    Array.isArray(kdfParams) ||
    typeof salt !== 'string' ||
    typeof iv !== 'string'
  ) {
    return res.status(400).json({
      error: 'Invalid identity key data'
    });
  }

  if (
    !Number.isInteger(version) ||
    version < 1
  ) {
    return res.status(400).json({
      error: 'Invalid identity key version'
    });
  }

  const publicKeyBuffer = Buffer.from(
    publicKey,
    'base64'
  );

  if (publicKeyBuffer.length !== 32) {
    return res.status(400).json({
      error: 'Invalid X25519 public key'
    });
  }

  const db = getDb();

  const user =
    findUserWithPassword(req.user.id);

  if (!user) {
    return res.status(404).json({
      error: 'User not found'
    });
  }

  let stored;

  if (user.auth_scheme !== 3) {
    return res.status(409).json({
      error: 'This account uses an older login scheme that is no longer supported. Create a new account.',
      code: 'scheme_unsupported'
    });
  }

  const check =
    validateIdentityV3(
      req.body,
      user.kdf_salt,
      user.kdf_iterations
    );

  if (!check.ok) {
    return res.status(400).json({
      error: check.error
    });
  }

  stored = check.value;

  const result = db.prepare(`
    INSERT INTO identity_keys (
      user_id,
      public_key,
      encrypted_private_key,
      kdf,
      kdf_params,
      salt,
      iv,
      version
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO NOTHING
  `).run(
    req.user.id,
    publicKey.trim(),
    stored.encryptedPrivateKey,
    stored.kdf,
    JSON.stringify(stored.kdfParams),
    stored.salt,
    stored.iv,
    stored.version
  );

  if (result.changes === 0) {
    return res.status(409).json({
      error: 'Identity key already exists',
      code: 'identity_exists'
    });
  }

  return res.json({
    success: true
  });
}

// POST /me/identity-key/rotate  -  explicit, authenticated replacement of the
// identity KEY PAIR (there is no UI for it; it exists so a compromised or lost
// key is recoverable without editing the database). Requires:
//   current_auth_key       proves the password (a stolen JWT is not enough)
//   expected_public_key    }  compare-and-set against what the caller saw, so a
//   expected_updated_at    }  concurrent change makes this fail with 409
//   identity               new v3 wrapper including the NEW publicKey
// Every rotation is logged in identity_key_rotations.
async function rotateIdentityKey(req, res) {
  const {
    current_auth_key,
    expected_public_key,
    expected_updated_at,
    identity
  } = req.body || {};

  if (
    !isValidAuthKey(current_auth_key) ||
    typeof expected_public_key !== 'string' ||
    typeof expected_updated_at !== 'string' ||
    !identity ||
    typeof identity !== 'object' ||
    typeof identity.publicKey !== 'string' ||
    Buffer.from(identity.publicKey, 'base64').length !== 32
  ) {
    return res.status(400).json({
      error: 'Invalid rotation request'
    });
  }

  // Roadmap 11.4: when a recovery record exists it must be atomically
  // replaced with a new one bound to the NEW identity public key. The
  // payload mirrors PUT /api/me/recovery-key (same field names/validation).
  let newRecoveryKey = null;
  if (
    Object.prototype.hasOwnProperty.call(req.body, 'new_recovery_key') &&
    req.body.new_recovery_key !== undefined
  ) {
    newRecoveryKey = validateNewRecoveryKeyPayload(req.body.new_recovery_key);
    if (!newRecoveryKey) {
      return res.status(400).json({
        error: 'Invalid recovery record',
        code: 'invalid_request'
      });
    }
  }

  const user =
    findUserWithPassword(req.user.id);

  if (!user) {
    return res.status(404).json({
      error: 'User not found'
    });
  }

  if (user.auth_scheme !== 3) {
    return res.status(409).json({
      error: 'This account uses an older login scheme that is no longer supported. Create a new account.',
      code: 'scheme_unsupported'
    });
  }

  const valid =
    await comparePassword(
      current_auth_key,
      user.password_hash
    );

  if (!valid) {
    return res.status(401).json({
      error: 'Current password or Secret Key is incorrect.'
    });
  }

  const check =
    validateIdentityV3(
      identity,
      user.kdf_salt,
      user.kdf_iterations
    );

  if (!check.ok) {
    return res.status(400).json({
      error: check.error
    });
  }

  const newPublicKey =
    identity.publicKey.trim();

  if (newPublicKey === expected_public_key) {
    return res.status(400).json({
      error: 'The new public key must differ from the current one'
    });
  }

  const db = getDb();

  const run = db.transaction(() => {
    const recoveryRow = db.prepare(`
      SELECT recovery_auth_hash, public_key
      FROM recovery_keys WHERE user_id = ?
    `).get(req.user.id);

    if (recoveryRow && !newRecoveryKey) {
      return {
        ok: false,
        status: 400,
        code: 'recovery_key_record_required',
        error: 'A new Recovery Key is required when the account has one'
      };
    }

    if (newRecoveryKey) {
      const suppliedPublicKey = strictBase64ToBuffer(newRecoveryKey.identityPublicKey, 32);
      const newPublicKeyBytes = strictBase64ToBuffer(newPublicKey, 32);
      if (
        !suppliedPublicKey ||
        !newPublicKeyBytes ||
        suppliedPublicKey.length !== newPublicKeyBytes.length ||
        !crypto.timingSafeEqual(suppliedPublicKey, newPublicKeyBytes)
      ) {
        return {
          ok: false,
          status: 409,
          code: 'public_key_mismatch',
          error: 'Identity public key does not match the new identity key'
        };
      }

      if (recoveryRow && newRecoveryKey.recoveryAuthHash === recoveryRow.recovery_auth_hash) {
        return {
          ok: false,
          status: 400,
          code: 'recovery_key_reuse',
          error: 'The new Recovery Key must be different from the one it replaces'
        };
      }
    }

    const r = db.prepare(`
      UPDATE identity_keys
      SET
        public_key = ?,
        encrypted_private_key = ?,
        kdf = ?,
        kdf_params = ?,
        salt = ?,
        iv = ?,
        version = ?,
        updated_at = ?
      WHERE user_id = ?
        AND public_key = ?
        AND updated_at = ?
    `).run(
      newPublicKey,
      check.value.encryptedPrivateKey,
      check.value.kdf,
      JSON.stringify(check.value.kdfParams),
      check.value.salt,
      check.value.iv,
      check.value.version,
      effectiveSqlTimestamp(),
      req.user.id,
      expected_public_key,
      expected_updated_at
    );

    if (r.changes !== 1) {
      return { ok: false, conflict: true };
    }

    db.prepare(`
      INSERT INTO identity_key_rotations (
        user_id, old_public_key, new_public_key
      )
      VALUES (?, ?, ?)
    `).run(
      req.user.id,
      expected_public_key,
      newPublicKey
    );

    // Roadmap 11.4: the recovery record is bound (by AAD and by the stored
    // public_key) to the OLD identity key. If one exists it is replaced in
    // place by a record bound to the NEW key, in this SAME transaction:
    // either the rotation and the replacement commit together, or neither
    // does. A record is never deleted first, so there is no committed state
    // where the account has a recovery-enabled setup without a record.
    if (recoveryRow) {
      const replaced = db.prepare(`
        UPDATE recovery_keys
        SET version = ?, iv = ?, ciphertext = ?, public_key = ?,
            recovery_auth_hash = ?, created_at = ?
        WHERE user_id = ? AND recovery_auth_hash = ? AND public_key = ?
      `).run(
        newRecoveryKey.record.version,
        newRecoveryKey.record.iv,
        newRecoveryKey.record.ciphertext,
        newPublicKey,
        newRecoveryKey.recoveryAuthHash,
        effectiveSqlTimestamp(),
        req.user.id,
        recoveryRow.recovery_auth_hash,
        recoveryRow.public_key
      );

      if (replaced.changes !== 1) {
        throw new Error('Failed to replace the recovery record');
      }
    } else if (newRecoveryKey) {
      // Roadmap 11.4: an account with no record may still install one as
      // part of the rotation; it is stored atomically with the new identity.
      db.prepare(`
        INSERT INTO recovery_keys (
          user_id, version, iv, ciphertext, public_key, recovery_auth_hash, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        req.user.id,
        newRecoveryKey.record.version,
        newRecoveryKey.record.iv,
        newRecoveryKey.record.ciphertext,
        newPublicKey,
        newRecoveryKey.recoveryAuthHash,
        effectiveSqlTimestamp()
      );
    }

    // Roadmap 11.3: the account holder's own event log, same transaction.
    recordSecurityEvent(db, req.user.id, 'identity_rotated');

    return { ok: true };
  });

  const result = run();
  if (!result.ok) {
    if (result.conflict) {
      const exists =
        db.prepare(
          'SELECT 1 AS x FROM identity_keys WHERE user_id = ?'
        ).get(req.user.id);

      return res.status(exists ? 409 : 404).json({
        error: exists
          ? 'Identity key changed, reload and retry'
          : 'Identity key does not exist',
        code: exists ? 'conflict' : 'no_identity'
      });
    }

    return res.status(result.status).json({
      error: result.error,
      code: result.code
    });
  }

  return res.json({
    success: true
  });
}

function getUserIdentityPublicKey(req, res) {
    const db = getDb();

    const userId = Number(req.params.userId);

    if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({
            error: 'Invalid user ID'
        });
    }

    const identity = db.prepare(`
        SELECT public_key
        FROM identity_keys
        WHERE user_id = ?
    `).get(userId);

    if (!identity) {
        return res.status(404).json({
            error: 'Identity key not found'
        });
    }

    // Roadmap 05: the response used to also carry dmE2eeMinVersion, the
    // peer's per-account DM version floor. The floor is gone (every client
    // speaks v2; the server refuses v1 in controllers/dm.controller.js),
    // so the response is the public key only.
    return res.json({
        publicKey: identity.public_key
    });
}

// GET /me/identity-key-history/:userId
//
// The read side of the identity-key archive (identityKeyHistory.service.js).
// Rotation has always preserved the outgoing public key — identity_key_rotations
// is written in the same transaction as the UPDATE that replaces it — but
// nothing ever read it, so a client whose peer had rotated had no way to reach
// the key its old messages were actually encrypted to. This endpoint is that way
// in.
//
// AUTHORIZATION, AND WHAT IT DOES NOT LEAK
// Only for a user who shares a direct message or a group with the peer: those are
// the relationships over which the caller already receives ciphertext, so the
// keys behind that ciphertext are not a new disclosure. See
// canViewIdentityKeyHistory().
//
// Every failure below returns the SAME 404 body. "Not your contact", "no such
// user" and "that user has no identity key" are deliberately indistinguishable,
// because a caller able to tell them apart learns whether an account exists and
// whether it has set up E2EE — neither of which this endpoint has any business
// revealing to a stranger. A 403 would leak exactly the same thing, more
// politely.
//
// Fingerprints are SHA-256 over the raw public key bytes. The server can compute
// them because it holds the keys; that is a hash of a value the caller is
// already entitled to, not extra information about anyone.
function getIdentityKeyHistory(req, res) {
    const peerId = Number(req.params.userId);

    if (!Number.isInteger(peerId) || peerId <= 0) {
        return res.status(400).json({
            error: 'Invalid user ID'
        });
    }

    if (!canViewIdentityKeyHistory(req.user.id, peerId)) {
        return res.status(404).json({
            error: 'Not found'
        });
    }

    const history = readIdentityKeyHistory(peerId);

    if (!history) {
        return res.status(404).json({
            error: 'Not found'
        });
    }

    res.set('Cache-Control', 'private, no-store');
    res.json(history);
}

// POST /me/push-token
function registerPushToken(req, res) {
  const { token } = req.body || {};

  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({
      error: 'Push token required'
    });
  }

  const trimmedToken = token.trim();

  // FCM registration tokens are long opaque strings (typically
  // 140-200+ chars); these bounds just reject obvious garbage, not
  // any specific token format.
  if (trimmedToken.length < 32 || trimmedToken.length > 4096) {
    return res.status(400).json({
      error: 'Invalid push token'
    });
  }

  // Only Android ships push in this project right now (see
  // notifications/PLATFORM-NOTES.md) — Electron uses its own native
  // Notification API directly, with no token/backend involvement, so
  // there's nothing else this column could legitimately hold yet.
  const normalizedPlatform = 'android';

  upsertPushToken(
    req.user.id,
    trimmedToken,
    normalizedPlatform
  );

  res.json({
    success: true
  });
}


// DELETE /me/push-token
function deregisterPushToken(req, res) {
  const { token } = req.body || {};

  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({
      error: 'Push token required'
    });
  }

  // Scoped to req.user.id inside the service — this can never delete
  // another user's token, even if a stale/reused token value were
  // passed in.
  deletePushToken(
    req.user.id,
    token.trim()
  );

  res.json({
    success: true
  });
}


// ============================================================
// Per-conversation mutes (roadmap R2.3)
// ------------------------------------------------------------
// GET /me/conversation-mutes -> the full server-side mirror.
// PUT   /me/conversation-mutes -> full replacement from the client's
// local store (chat/mute.js syncs its whole blob here on every
// change). Validation lives in
// services/conversationMutes.service.js; these handlers only shape
// the HTTP surface. The client is the source of truth for WHICH
// conversations are muted — the server copy exists so the push path
// can honour mutes while the app is backgrounded/killed.
// ============================================================

// GET /me/conversation-mutes
function getConversationMutes(req, res) {
  const mutes = getConversationMutesForUser(req.user.id);

  res.json({
    mutes
  });
}

// PUT /me/conversation-mutes
function updateConversationMutes(req, res) {
  const { mutes } = req.body || {};

  try {
    const stored = replaceConversationMutes(req.user.id, mutes);

    res.json({
      success: true,
      mutes: stored
    });
  } catch (e) {
    const status = Number.isInteger(e.statusCode) ? e.statusCode : 500;
    if (status >= 500) {
      console.error('[Mutes] sync failed:', e.message);
    }
    res.status(status).json({
      error: e.statusCode ? e.message : 'Mute sync failed'
    });
  }
}


// ============================================================
// Recovery Key enrolment (roadmap 11.2)
//
// GET    /me/recovery-key  -> {enabled, createdAt, version} only
// PUT    /me/recovery-key  -> set up / replace the record
// DELETE /me/recovery-key  -> remove the record
//
// PUT/DELETE are sensitive actions and follow the disable-2FA
// convention (services/settings.service.js:disableTotp): the caller
// re-proves the password via current_auth_key (verified exactly like
// changePassword), and when TOTP is enabled also presents `code`
// (TOTP or recovery code) verified through the SHARED account guard
// (services/totp.service.js:verifyTotpOrRecovery) — wrong/missing
// codes count on totp_login_guard and lock at TOTP_MAX_ATTEMPTS with
// 429 LOCKED, a success clears the guard. A wrong password is 401 and,
// exactly like disable-2FA, does not count on the guard; the
// recoveryKeySettingsRateLimiter bounds password guessing instead.
// Email-2FA-only accounts have no single-request code convention to
// reuse (disable-E-mail-2FA is password-only), so they follow the
// password-only branch; only totp_enabled accounts present a code.
//
// Enrolment is only defined for the live scheme-3 shape
// (auth_scheme 3, identity version 3, no forced password change):
//   non-scheme-3 row -> 409 scheme_unsupported
//   no identity      -> 409 no_identity
//   non-v3 identity  -> 409 identity_v1 (unreachable by construction)
//   must_change_password -> 403 password_change_required
// A restricted password-change token never reaches these handlers at
// all: `authenticate` rejects every non-session token typ.
//
// The server stores only SHA-256(recoveryAuthKey) plus the wrapped
// record (services/recoveryKey.service.js); it never receives the
// Recovery Key or the wrap key, and nothing here logs request material.
//
// Audit: there is no user-level audit log. recordAdminAction
// (services/adminAudit.service.js) writes the ADMIN audit trail; using
// it for a user's own enrolment would misrecord the actor (the caller
// is not an admin, and admin_id=null rows present as server/CLI
// actions). 11.2 therefore writes no audit row; options for 11.3 are
// listed in docs/RECOVERY_KEY_DESIGN.md.

// Shared sensitive-action account reader for the Recovery Key write
// endpoints (roadmap 11.2) and the Secret Key upgrade endpoints (13.2b).
// Sends the error response and returns null on failure.
//
// Raw password fields are refused for every sensitive action: the client
// must derive the current authKey locally and send only that (or, for
// disable/rotate, the Secret Key-derived one). "password"/"new_password" are
// rejected too, not just "current_password", so an older/modified client
// cannot sneak a raw password past the scheme-3 contract.
function readSensitiveActionAccount(req, res) {
  const body = req.body || {};

  for (const field of ['current_password', 'password', 'new_password']) {
    if (field in body) {
      res.status(400).json({
        error: 'Raw passwords are not accepted. Update the app.',
        code: 'raw_password_rejected'
      });
      return null;
    }
  }

  if (!isValidAuthKey(body.current_auth_key)) {
    res.status(400).json({
      error: 'Current password is required'
    });
    return null;
  }

  const user = getDb()
    .prepare(`
      SELECT
        id, username, email, email_verified, is_admin, accent_color,
        password_hash, auth_scheme, totp_enabled, must_change_password,
        kdf_salt, kdf_iterations, secret_key_enabled, is_active
      FROM users
      WHERE id = ?
    `)
    .get(req.user.id);

  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return null;
  }

  if (user.auth_scheme !== 3) {
    res.status(409).json({
      error: 'This account uses an older login scheme that is no longer supported. Create a new account.',
      code: 'scheme_unsupported'
    });
    return null;
  }

  if (user.must_change_password) {
    res.status(403).json({
      error: 'Change your password first',
      code: 'password_change_required'
    });
    return null;
  }

  return { user, body };
}

// Re-proves the current authKey (+ TOTP/recovery code when TOTP is enabled)
// for a sensitive action (Recovery Key PUT/DELETE and Secret Key
// enable/rotate/disable). Sends the error response and returns false on
// failure. The 401 message is deliberately the same generic wording for
// both password-only and Secret Key accounts: a caller who does not already
// know the credential cannot learn which one was wrong.
async function verifySensitiveActionAuth(req, res, user, body) {
  const valid = await comparePassword(body.current_auth_key, user.password_hash);

  if (!valid) {
    res.status(401).json({ error: 'Current password or Secret Key is incorrect.' });
    return false;
  }

  if (user.totp_enabled) {
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const verified = totpService.verifyTotpOrRecovery(req.user.id, code);
    if (!verified.success) {
      if (verified.reason === 'LOCKED') {
        res.status(429).json({ error: 'Too many verification attempts' });
      } else if (verified.reason === 'SECRET_UNREADABLE') {
        res.status(503).json({
          error: 'Two-factor authentication is unavailable. Ask an administrator to reset it (admin CLI: totp reset).'
        });
      } else {
        res.status(400).json({ error: 'Invalid verification code' });
      }
      return false;
    }
  }

  return true;
}

// GET /me/recovery-key
function getRecoveryKey(req, res) {
  return res.json(getRecoveryKeyStatus(req.user.id));
}

// PUT /me/recovery-key
// Body: {current_auth_key, code?, recovery_auth_key,
//        record: {version, iv, ciphertext}, identity_public_key}
async function setRecoveryKey(req, res) {
  const account = readSensitiveActionAccount(req, res);
  if (!account) return;
  const { user, body } = account;

  const identity = getDb()
    .prepare('SELECT public_key, version FROM identity_keys WHERE user_id = ?')
    .get(req.user.id);

  if (!identity) {
    return res.status(409).json({
      error: 'Identity key does not exist',
      code: 'no_identity'
    });
  }

  if (identity.version !== 3) {
    return res.status(409).json({
      error: 'Log in again to upgrade this account first',
      code: 'identity_v1'
    });
  }

  const recoveryAuthHash = hashRecoveryAuthKey(body.recovery_auth_key);
  if (!recoveryAuthHash) {
    return res.status(400).json({
      error: 'Invalid recovery auth key',
      code: 'invalid_request'
    });
  }

  const record = validateRecoveryRecord(body.record);
  if (!record) {
    return res.status(400).json({
      error: 'Invalid recovery record',
      code: 'invalid_request'
    });
  }

  const suppliedPublicKey = strictBase64ToBuffer(body.identity_public_key, 32);
  if (!suppliedPublicKey) {
    return res.status(400).json({
      error: 'Invalid identity public key',
      code: 'invalid_request'
    });
  }

  const storedPublicKey = strictBase64ToBuffer(identity.public_key, 32);
  if (
    !storedPublicKey ||
    suppliedPublicKey.length !== storedPublicKey.length ||
    !crypto.timingSafeEqual(suppliedPublicKey, storedPublicKey)
  ) {
    return res.status(409).json({
      error: 'Identity public key does not match the account identity key',
      code: 'public_key_mismatch'
    });
  }

  if (!(await verifySensitiveActionAuth(req, res, user, body))) {
    return;
  }

  // The authoritative identity read + public-key comparison happens INSIDE
  // the upsert transaction (services/recoveryKey.service.js), so a rotation
  // that commits while the password/2FA proof above is awaited cannot be
  // missed: the record is never written against a stale key.
  const result = upsertRecoveryKey(req.user.id, {
    record,
    identityPublicKey: body.identity_public_key,
    recoveryAuthHash,
    createdAt: effectiveSqlTimestamp()
  });

  if (!result.ok) {
    if (result.reason === 'public_key_mismatch') {
      return res.status(409).json({
        error: 'Identity public key does not match the account identity key',
        code: 'public_key_mismatch'
      });
    }
    if (result.reason === 'identity_v1') {
      return res.status(409).json({
        error: 'Log in again to upgrade this account first',
        code: 'identity_v1'
      });
    }
    return res.status(409).json({
      error: 'Identity key does not exist',
      code: 'no_identity'
    });
  }

  return res.json({ success: true, ...result.status });
}

// DELETE /me/recovery-key  (idempotent: removing a missing record is a
// successful no-op, after the same password/2FA proof as PUT)
async function removeRecoveryKey(req, res) {
  const account = readSensitiveActionAccount(req, res);
  if (!account) return;
  const { user, body } = account;

  if (!(await verifySensitiveActionAuth(req, res, user, body))) {
    return;
  }

  // Roadmap 13.2b: services/recoveryKey.service.js decides INSIDE the delete
  // transaction whether the account still has a Secret Key. A Secret Key
  // depends on the Recovery Key as its only recovery path, so removal is
  // refused (409 recovery_key_required) until the Secret Key is turned off;
  // no delete and no recovery_key_removed event happens on refusal.
  const result = deleteRecoveryKey(req.user.id);
  if (!result || result.ok === false) {
    return res.status(409).json({
      error: 'This account uses a Secret Key. Turn it off before removing the Recovery Key.',
      code: 'recovery_key_required'
    });
  }

  return res.json({ success: true, enabled: false });
}


// ============================================================
// Sessions (multi-session management)
// ============================================================

function sessionRowToApi(row, currentSid) {
  return {
    id: row.id,
    current: row.id === currentSid,
    device_label: row.device_label || '',
    client_kind: row.client_kind || 'unknown',
    created_at: new Date(row.created_at * 1000).toISOString(),
    last_seen_at: new Date(row.last_seen_at * 1000).toISOString(),
  };
}

function getSessions(req, res) {
  const rows = listActiveSessions(req.user.id);
  const list = rows.map((row) => sessionRowToApi(row, req.session?.sid || null));
  if (req.session?.legacy) {
    // Legacy token (no sid): one synthetic "Older session" row, current.
    const iat = Number.isInteger(req.session.iat) ? req.session.iat : effectiveNowSeconds();
    list.unshift({
      id: 'legacy',
      current: true,
      device_label: 'Older session',
      client_kind: 'unknown',
      created_at: new Date(iat * 1000).toISOString(),
      last_seen_at: new Date(iat * 1000).toISOString(),
    });
  }
  res.json(list);
}

function revokeSession(req, res) {
  const id = req.params.id;
  if (typeof id !== 'string' || !id || id === 'legacy') {
    return res.status(404).json({ error: 'Session not found' });
  }
  const ok = revokeSessionById(req.user.id, id);
  if (!ok) {
    // Not yours, does not exist, or already revoked — same 404 (no enumeration).
    return res.status(404).json({ error: 'Session not found' });
  }
  disconnectSessionSockets(id);
  recordSecurityEvent(null, req.user.id, 'session_revoked');
  res.json({ success: true });
}

function revokeOtherSessions(req, res) {
  const userId = req.user.id;
  if (req.session?.legacy) {
    // A legacy caller has no sid row to spare: bump token_version to kill
    // legacy tokens, revoke every tracked row, then re-issue a fresh
    // tracked session for this device. Never leave it logged out.
    const newVersion = bumpTokenVersion(userId);
    if (newVersion == null) {
      return res.status(404).json({ error: 'User not found' });
    }
    recordSecurityEvent(null, userId, 'sessions_revoked_others');
    disconnectUserSockets(userId);
    const user = getDb().prepare('SELECT id, username, is_admin, token_version FROM users WHERE id = ?').get(userId);
    const issued = issueSessionToken(user, { userAgent: req.headers?.['user-agent'] || '' });
    return res.json({ success: true, token: issued.token });
  }
  const others = listActiveSessions(userId).filter((row) => row.id !== req.session.sid);
  revokeAllSessions(getDb(), userId, { exceptId: req.session.sid });
  for (const row of others) disconnectSessionSockets(row.id);
  recordSecurityEvent(null, userId, 'sessions_revoked_others');
  res.json({ success: true });
}

// Roadmap R7.1, fixed: sign out of all devices. Bumps token_version
// (every session token minted before it is revoked) and revokes every
// sessions row (bumpTokenVersion), then mints a fresh tracked session
// for THIS device so it stays signed in — the same contract as
// changePassword. (The old handler called signToken() on findUserById,
// which has no token_version, and 500'd after the bump committed.)
async function logoutAll(req, res) {
  const newVersion = bumpTokenVersion(req.user.id);
  if (newVersion == null) {
    return res.status(404).json({ error: 'User not found' });
  }
  const user = getDb().prepare('SELECT id, username, is_admin, token_version FROM users WHERE id = ?').get(req.user.id);
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }
  const issued = issueSessionToken(user, { userAgent: req.headers?.['user-agent'] || '' });
  disconnectUserSockets(req.user.id);
  res.json({ success: true, token: issued.token });
}

// Secret Key enable / rotate / disable (roadmap 13.2b, flag semantics 13.2c)
//
// POST   /api/me/secret-key  -> enable  (flag 0 -> 1)
// PUT    /api/me/secret-key  -> rotate  (flag 1 -> 1, new authKey/salt/wrapper)
// DELETE /api/me/secret-key  -> disable (flag 1 -> 0)
//
// SECRET_KEY_UPGRADE_ENABLED gates NEW exposure only (routes/me.routes.js):
// while false, POST (enable) and PUT (rotate) are not mounted and the
// controller refuses them with 404 as defence in depth; DELETE (disable)
// stays mounted so an existing Secret Key can always be turned off. The
// server never sees the password, the Secret Key or either KDF slot: the
// client derives the current authKey (zero slot for enable, Secret Key slot
// for rotate/disable), generates the new Secret Key / salt locally, re-wraps
// the identity container under the NEW slot and sends only the new authKey,
// new KDF parameters and the wrapped container.
//
// Security properties enforced here, in order:
//   1. Raw password fields are rejected; current_auth_key must be a valid
//      scheme-3 authKey and the session must be scheme 3 / not forced-change.
//   2. Password (+ TOTP/recovery code when enrolled) is verified through the
//      SAME shared helper and shared totp_login_guard as PUT/DELETE
//      /api/me/recovery-key, before any state check, so state errors
//      (already_enabled / not_enabled / no_identity / recovery_key_required)
//      are never an unauthenticated oracle.
//   3. State prechecks run after re-auth: enable needs flag 0 + recovery row
//      bound to the identity public key; rotate/disable need flag 1; all
//      need a v3 identity; salt reuse, unchanged credentials, wrapper shape
//      and public key mismatch are refused before any write.
//   4. services/secretKey.service.js performs the ONE atomic CAS-guarded
//      transaction (users CAS + identity CAS on public_key AND old wrapper +
//      event), rolling everything back on any failure; the controller hashes
//      nothing and writes nothing itself.
//   5. Success disconnects the user's live sockets, sets Cache-Control:
//      no-store and returns a fresh session token (old token_version is
//      revoked by the bump) with the same session fields as recovery
//      /complete. secret_key_enabled is NEVER included in any response.
// Raw request material (auth keys, password, Secret Key, wrapper) is never
// logged; an unexpected failure logs only the error class name.
// ============================================================

function validateSecretKeyBodyShape(body) {
  if (
    !isValidAuthKey(body.new_auth_key) ||
    !isValidKdfSalt(body.new_kdf_salt) ||
    !isValidIterations(body.new_kdf_iterations) ||
    typeof body.expected_identity_public_key !== 'string' ||
    !strictBase64ToBuffer(body.expected_identity_public_key, 32) ||
    !body.identity ||
    typeof body.identity !== 'object' ||
    Array.isArray(body.identity)
  ) {
    return false;
  }
  return true;
}

async function handleSecretKeyChange(req, res, mode) {
  // Kill switch for NEW exposure only: enable/rotate are unavailable while
  // the flag is off, but disable is always allowed so existing Secret Key
  // accounts are never locked out.
  if (!constants.SECRET_KEY_UPGRADE_ENABLED && mode !== 'disable') {
    return res.status(404).json({ error: 'Not found' });
  }
  res.set('Cache-Control', 'no-store');

  const account = readSensitiveActionAccount(req, res);
  if (!account) return;
  const { user, body } = account;

  if (!validateSecretKeyBodyShape(body)) {
    return res.status(400).json({
      error: 'Invalid Secret Key request',
      code: 'invalid_request'
    });
  }

  if (!(await verifySensitiveActionAuth(req, res, user, body))) {
    return;
  }

  // State checks come AFTER credentials/TOTP: they must not reveal whether
  // an account has a Secret Key or an identity to someone without the
  // current credential.
  const enabled = user.secret_key_enabled === 1;
  if (mode === 'enable' && enabled) {
    return res.status(409).json({
      error: 'This account already has a Secret Key. Enter it to change or turn it off.',
      code: 'already_enabled'
    });
  }
  if (mode !== 'enable' && !enabled) {
    return res.status(409).json({
      error: 'This account has no Secret Key. Turn one on instead.',
      code: 'not_enabled'
    });
  }

  const db = getDb();
  const identityRow = db.prepare(`
    SELECT public_key, encrypted_private_key, version
    FROM identity_keys
    WHERE user_id = ?
  `).get(req.user.id);

  if (!identityRow) {
    return res.status(409).json({
      error: 'Identity key does not exist',
      code: 'no_identity'
    });
  }
  if (identityRow.version !== 3) {
    return res.status(409).json({
      error: 'Log in again to upgrade this account first',
      code: 'identity_v1'
    });
  }

  const suppliedPublicKey = strictBase64ToBuffer(body.expected_identity_public_key, 32);
  const storedPublicKey = strictBase64ToBuffer(identityRow.public_key, 32);
  if (
    !suppliedPublicKey ||
    !storedPublicKey ||
    suppliedPublicKey.length !== storedPublicKey.length ||
    !crypto.timingSafeEqual(suppliedPublicKey, storedPublicKey)
  ) {
    return res.status(409).json({
      error: 'Identity key changed. Reload and try again.',
      code: 'conflict'
    });
  }

  if (mode === 'enable' || mode === 'rotate') {
    const recoveryRow = db
      .prepare('SELECT public_key FROM recovery_keys WHERE user_id = ?')
      .get(req.user.id);
    if (!recoveryRow) {
      return res.status(409).json({
        error: 'Set up a Recovery Key before turning on or changing a Secret Key.',
        code: 'recovery_key_required'
      });
    }
    const recoveryPublicKey = strictBase64ToBuffer(recoveryRow.public_key, 32);
    if (
      !recoveryPublicKey ||
      recoveryPublicKey.length !== suppliedPublicKey.length ||
      !crypto.timingSafeEqual(recoveryPublicKey, suppliedPublicKey)
    ) {
      return res.status(409).json({
        error: 'Identity key changed. Reload and try again.',
        code: 'conflict'
      });
    }
  }

  if (body.new_kdf_salt === user.kdf_salt) {
    return res.status(400).json({
      error: 'A fresh salt is required',
      code: 'salt_reuse'
    });
  }
  if (body.new_auth_key === body.current_auth_key) {
    return res.status(400).json({
      error: 'The new credentials must differ from the current ones',
      code: 'credentials_unchanged'
    });
  }

  const identity = validateIdentityV3(
    body.identity,
    body.new_kdf_salt,
    body.new_kdf_iterations
  );
  if (!identity.ok) {
    return res.status(400).json({
      error: identity.error,
      code: 'invalid_request'
    });
  }

  let result;
  try {
    result = await changeSecretKey(req.user.id, {
      mode,
      currentAuthKey: body.current_auth_key,
      currentAuthKeyHash: user.password_hash,
      newAuthKey: body.new_auth_key,
      newKdfSalt: body.new_kdf_salt,
      newKdfIterations: body.new_kdf_iterations,
      identity: identity.value,
      expectedIdentityPublicKey: body.expected_identity_public_key,
      currentIdentityEncryptedPrivateKey: identityRow.encrypted_private_key
    });
  } catch (err) {
    // Never log request material or error messages that could echo it.
    console.error('[SecretKey] change failed:', err && err.name ? err.name : 'Error');
    return res.status(500).json({ error: 'Secret Key change failed' });
  }

  if (!result.ok) {
    return res.status(result.status).json({
      error: result.error,
      ...(result.code ? { code: result.code } : {})
    });
  }

  // The token_version bump revoked every existing session, including this
  // device's old token: disconnect live sockets and hand back a fresh one
  // (same session shape as recovery /complete).
  disconnectUserSockets(result.userId);

  return res.json({
    success: true,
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
      token_version: result.tokenVersion
    }, { userAgent: req.headers?.['user-agent'] || '' }).token
  });
}

// POST /me/secret-key
async function enableSecretKey(req, res) {
  return handleSecretKeyChange(req, res, 'enable');
}

// PUT /me/secret-key
async function rotateSecretKey(req, res) {
  return handleSecretKeyChange(req, res, 'rotate');
}

// DELETE /me/secret-key
async function disableSecretKey(req, res) {
  return handleSecretKeyChange(req, res, 'disable');
}


// ============================================================
// Security events (roadmap 11.3)
//
// GET /me/security-events -> { events: [{kind, createdAt}] } newest
// first, the CALLER's own rows only (the query is scoped by req.user.id;
// there is no parameter that could select another user). Nothing else is
// returned: the table has no IP/free-text columns to leak.
//
// Read-only by design: clients cannot write events. Events are written
// only inside the transactions that perform the action (password change,
// identity rotation, recovery-key set/replace/remove, recovery completion
// and a recovery 2FA failure after a valid key), see
// services/securityEvents.service.js.
function getSecurityEvents(req, res) {
  return res.json({
    events: listSecurityEvents(req.user.id)
  });
}

module.exports = {
  getMe,
  updateBio,
  updateAccentColor,
  changePassword,
  logoutAll,
  getOwnKdfParams,
  uploadAvatar,
  removeAvatar,
  getAvatar,
  uploadBanner,
  removeBanner,
  getBanner,
  getUserProfile,
  getIdentityKey,
  saveIdentityKey,
  rotateIdentityKey,
  getUserIdentityPublicKey,
  getIdentityKeyHistory,
  registerPushToken,
  deregisterPushToken,
  getConversationMutes,
  updateConversationMutes,
  getRecoveryKey,
  setRecoveryKey,
  removeRecoveryKey,
  enableSecretKey,
  rotateSecretKey,
  disableSecretKey,
  getSecurityEvents,
  getSessions,
  revokeSession,
  revokeOtherSessions
};
