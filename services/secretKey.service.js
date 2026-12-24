// services/secretKey.service.js
//
// Roadmap 13.2b: the server-side state transition for turning a Secret Key
// on (enable), changing it (rotate), or turning it off (disable). The server
// never sees the Secret Key, the password, or the zero/non-zero KDF slot:
// it receives the new authKey, the new KDF salt/iterations and the re-wrapped
// v3 identity container, and binds them to the account in ONE atomic CAS-
// guarded transaction:
//
//   1. Re-read the account inside the transaction and refuse if anything
//      changed since the controller verified the current credential/TOTP:
//      password_hash, auth_scheme, Secret Key flag, KDF salt.
//   2. State checks: enable wants flag 0, rotate/disable want flag 1; the
//      account must already have a v3 identity row.
//   3. Enable/rotate require a recovery_keys row bound to the same identity
//      public key (never leave a Secret Key without its recovery path).
//   4. CAS users on (auth_scheme, password_hash, secret_key_enabled):
//      write the NEW bcrypt(authKey), the NEW KDF salt/iterations, the new
//      secret_key_enabled flag, bump token_version and updated_at.
//   5. CAS identity_keys on (public_key AND the old encrypted_private_key)
//      and write the re-wrapped container. A stale old wrapper (or a
//      concurrent identity change) fails this CAS; the throw rolls the
//      users update and the flag back too.
//   6. Record the lifecycle security event in the SAME transaction.
//
// Any failure after the first write rolls EVERYTHING back: there is no
// committed state with a half-changed credential, flag or identity.
// bcrypt(authKey) is computed before the transaction starts so the database
// is not locked during hashing. Current-password/TOTP verification and all
// rate limiting stay in controllers/me.controller.js (which reuses the
// shared sensitive-action helpers), exactly like the Recovery Key endpoints.

const crypto = require('crypto');
const { getDb } = require('../config/database');
const { hashPassword } = require('../utils/password');
const {
  isValidAuthKey,
  isValidKdfSalt,
  isValidIterations,
  validateIdentityV3
} = require('../utils/credentials');
const { effectiveSqlTimestamp } = require('../utils/clock');
const { recordSecurityEvent } = require('./securityEvents.service');
const { revokeAllSessions } = require('./sessions.service');
const {
  RECOVERY_IDENTITY_VERSION,
  RECOVERY_PUBLIC_KEY_BYTES,
  strictBase64ToBuffer
} = require('./recoveryKey.service');

const SECRET_KEY_MODES = Object.freeze({
  enable: {
    requiresRecoveryKey: true,
    fromFlag: 0,
    toFlag: 1,
    eventKind: 'secret_key_enabled'
  },
  rotate: {
    requiresRecoveryKey: true,
    fromFlag: 1,
    toFlag: 1,
    eventKind: 'secret_key_rotated'
  },
  disable: {
    requiresRecoveryKey: false,
    fromFlag: 1,
    toFlag: 0,
    eventKind: 'secret_key_disabled'
  }
});

class SecretKeyIdentityConflict extends Error {}

function conflict(message) {
  return {
    ok: false,
    status: 409,
    code: 'conflict',
    error: message || 'The account changed while the Secret Key was being changed. Try again.'
  };
}

function samePublicKey(a, b) {
  return (
    a instanceof Buffer &&
    b instanceof Buffer &&
    a.length === RECOVERY_PUBLIC_KEY_BYTES &&
    b.length === RECOVERY_PUBLIC_KEY_BYTES &&
    crypto.timingSafeEqual(a, b)
  );
}

/**
 * Atomically enable, rotate or disable an account's Secret Key.
 *
 * The caller (controllers/me.controller.js) has already verified the current
 * auth key and TOTP guard, checked shape/state, and passes the account's
 * current bcrypt hash (`currentAuthKeyHash`) plus the identity wrapper it
 * read during prechecks (`currentIdentityEncryptedPrivateKey`). This service
 * re-checks everything inside one transaction and returns a plain result
 * object; only unexpected database errors throw (the controller maps those
 * to a generic 500 without request material).
 *
 * @param {number} userId
 * @param {object} args
 * @param {'enable'|'rotate'|'disable'} args.mode
 * @param {string} args.currentAuthKeyHash bcrypt hash the current auth key was verified against
 * @param {string} [args.currentAuthKey] the current auth key (only used for the unchanged check)
 * @param {string} args.newAuthKey the new 43-char auth key (never logged or stored in clear)
 * @param {string} args.newKdfSalt
 * @param {number} args.newKdfIterations
 * @param {{encryptedPrivateKey:string,kdf:string,kdfParams:object,salt:string,iv:string,version:number}} args.identity
 * @param {string} args.expectedIdentityPublicKey base64 of the 32-byte identity public key
 * @param {string} args.currentIdentityEncryptedPrivateKey the identity wrapper the caller saw
 * @returns {Promise<object>} {ok:true,status:200,...sessionData,tokenVersion} or {ok:false,status,code,error}
 */
async function changeSecretKey(userId, args) {
  const {
    mode,
    currentAuthKeyHash,
    currentAuthKey = null,
    newAuthKey,
    newKdfSalt,
    newKdfIterations,
    identity,
    expectedIdentityPublicKey,
    currentIdentityEncryptedPrivateKey
  } = args || {};

  const config = SECRET_KEY_MODES[mode];
  if (!config) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid Secret Key request' };
  }
  if (
    typeof currentAuthKeyHash !== 'string' ||
    !currentAuthKeyHash ||
    !isValidAuthKey(newAuthKey) ||
    !isValidKdfSalt(newKdfSalt) ||
    !isValidIterations(newKdfIterations) ||
    typeof currentIdentityEncryptedPrivateKey !== 'string' ||
    !currentIdentityEncryptedPrivateKey ||
    typeof expectedIdentityPublicKey !== 'string'
  ) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid Secret Key request' };
  }

  const expectedPublicKey = strictBase64ToBuffer(
    expectedIdentityPublicKey,
    RECOVERY_PUBLIC_KEY_BYTES
  );
  if (!expectedPublicKey) {
    return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid Secret Key request' };
  }

  const check = validateIdentityV3(identity, newKdfSalt, newKdfIterations);
  if (!check.ok) {
    return { ok: false, status: 400, code: 'invalid_request', error: check.error };
  }
  const normalizedIdentity = check.value;

  if (currentAuthKey && newAuthKey === currentAuthKey) {
    return {
      ok: false,
      status: 400,
      code: 'credentials_unchanged',
      error: 'The new credentials must differ from the current ones'
    };
  }

  // Bcrypt hashing happens BEFORE the transaction starts: the DB is not
  // locked during hashing, and the hash is the value actually written.
  const newPasswordHash = await hashPassword(newAuthKey);

  const db = getDb();
  const run = db.transaction(() => {
    const user = db.prepare(`
      SELECT
        id, username, email, email_verified, is_admin, accent_color,
        password_hash, kdf_salt, kdf_iterations, auth_scheme,
        secret_key_enabled, is_active, must_change_password
      FROM users
      WHERE id = ?
    `).get(userId);

    if (!user) {
      return { ok: false, status: 404, code: 'not_found', error: 'User not found' };
    }
    if (user.auth_scheme !== 3) {
      return {
        ok: false,
        status: 409,
        code: 'scheme_unsupported',
        error: 'This account uses an older login scheme that is no longer supported.'
      };
    }
    if (user.is_active === 0) {
      return conflict('The account changed while the Secret Key was being changed. Try again.');
    }
    if (user.must_change_password) {
      return {
        ok: false,
        status: 403,
        code: 'password_change_required',
        error: 'Change your password first'
      };
    }
    if (user.password_hash !== currentAuthKeyHash) {
      return conflict('The credentials changed while the Secret Key was being changed. Try again.');
    }
    if (user.secret_key_enabled !== config.fromFlag) {
      return conflict('The Secret Key state changed. Reload and try again.');
    }
    if (newKdfSalt === user.kdf_salt) {
      return {
        ok: false,
        status: 400,
        code: 'salt_reuse',
        error: 'A fresh salt is required'
      };
    }

    const identityRow = db.prepare(`
      SELECT public_key, encrypted_private_key, version
      FROM identity_keys
      WHERE user_id = ?
    `).get(userId);

    if (!identityRow) {
      return {
        ok: false,
        status: 409,
        code: 'no_identity',
        error: 'Identity key does not exist'
      };
    }
    if (identityRow.version !== RECOVERY_IDENTITY_VERSION) {
      return {
        ok: false,
        status: 409,
        code: 'identity_v1',
        error: 'Log in again to upgrade this account first'
      };
    }

    const storedPublicKey = strictBase64ToBuffer(
      identityRow.public_key,
      RECOVERY_PUBLIC_KEY_BYTES
    );
    if (!samePublicKey(storedPublicKey, expectedPublicKey)) {
      return conflict('The identity key changed. Reload and try again.');
    }

    if (config.requiresRecoveryKey) {
      const recoveryRow = db.prepare(`
        SELECT public_key
        FROM recovery_keys
        WHERE user_id = ?
      `).get(userId);

      if (!recoveryRow) {
        return {
          ok: false,
          status: 409,
          code: 'recovery_key_required',
          error: 'Set up a Recovery Key before turning on or changing a Secret Key.'
        };
      }
      const recoveryPublicKey = strictBase64ToBuffer(
        recoveryRow.public_key,
        RECOVERY_PUBLIC_KEY_BYTES
      );
      if (!samePublicKey(recoveryPublicKey, expectedPublicKey)) {
        return conflict('The identity key changed. Reload and try again.');
      }
    }

    // The wrapper is re-validated inside the transaction too (defence in
    // depth behind the controller check): it must carry the NEW account KDF
    // parameters, which are exactly what this transaction is about to write.
    const txCheck = validateIdentityV3(identity, newKdfSalt, newKdfIterations);
    if (!txCheck.ok) {
      return { ok: false, status: 400, code: 'invalid_request', error: txCheck.error };
    }
    const txIdentity = txCheck.value;

    // CAS users: if the password, scheme, flag or KDF changed since the
    // precheck, this changes 0 rows and nothing is written.
    const userUpdate = db.prepare(`
      UPDATE users
      SET
        password_hash = ?,
        kdf_salt = ?,
        kdf_iterations = ?,
        secret_key_enabled = ?,
        token_version = token_version + 1,
        updated_at = ?
      WHERE id = ?
        AND auth_scheme = 3
        AND password_hash = ?
        AND secret_key_enabled = ?
    `).run(
      newPasswordHash,
      newKdfSalt,
      newKdfIterations,
      config.toFlag,
      effectiveSqlTimestamp(),
      userId,
      currentAuthKeyHash,
      config.fromFlag
    );

    if (userUpdate.changes !== 1) {
      return conflict('The account changed while the Secret Key was being changed. Try again.');
    }

    // CAS identity on public_key AND the old wrapper. A stale wrap means the
    // identity was re-wrapped concurrently; throwing here rolls the users
    // update (hash/salt/flag/token_version) back in the same transaction.
    const identityUpdate = db.prepare(`
      UPDATE identity_keys
      SET
        encrypted_private_key = ?,
        kdf = ?,
        kdf_params = ?,
        salt = ?,
        iv = ?,
        version = ?,
        updated_at = ?
      WHERE user_id = ?
        AND public_key = ?
        AND encrypted_private_key = ?
    `).run(
      txIdentity.encryptedPrivateKey,
      txIdentity.kdf,
      JSON.stringify(txIdentity.kdfParams),
      txIdentity.salt,
      txIdentity.iv,
      txIdentity.version,
      effectiveSqlTimestamp(),
      userId,
      identityRow.public_key,
      currentIdentityEncryptedPrivateKey
    );

    if (identityUpdate.changes !== 1) {
      throw new SecretKeyIdentityConflict();
    }

    // Lifecycle event: same transaction as the state it describes, so a
    // rollback leaves no event and a commit always has exactly one.
    recordSecurityEvent(db, userId, config.eventKind);
    revokeAllSessions(db, userId);

    const tokenRow = db.prepare(
      'SELECT token_version FROM users WHERE id = ?'
    ).get(userId);

    return {
      ok: true,
      status: 200,
      userId: user.id,
      username: user.username,
      email: user.email,
      email_verified: Boolean(user.email_verified),
      is_admin: Boolean(user.is_admin),
      accent_color: user.accent_color || null,
      tokenVersion: tokenRow.token_version
    };
  });

  try {
    return run();
  } catch (err) {
    if (err instanceof SecretKeyIdentityConflict) {
      return {
        ok: false,
        status: 409,
        code: 'conflict',
        error: 'The identity key changed. Reload and try again.'
      };
    }
    throw err;
  }
}

module.exports = {
  SECRET_KEY_MODES,
  changeSecretKey
};
