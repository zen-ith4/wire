'use strict';

/**
 * Bundled-client Secret Key storage handlers (ROADMAP 13.3a).
 *
 * This module holds the real logic behind the
 * `identity:store-secret-key` / `identity:get-secret-key` /
 * `identity:clear-secret-key` IPC channels. Everything Electron- or
 * filesystem-specific is injected by main.js (safeStorage, the userData
 * store accessors, the trusted-sender check and the current server origin),
 * so the handlers can be exercised directly by unit tests with in-memory
 * storage and fake safeStorage implementations.
 *
 * Storage rules (SECRET_KEY_DESIGN.md §10.2):
 *   - One record per (server origin, trimmed/lowercased username), stored in
 *     `identity-secret-keys.json` under Electron's userData (never reuse
 *     `identity-unlock-keys.json`). The record id is `<origin>::<username>`
 *     and the value is base64 of the protected safeStorage ciphertext of
 *     the Secret Key text.
 *   - Protected safeStorage backends only. When hasUnprotectedStorage() is
 *     true (Linux `basic_text`/`unknown`), store and get refuse and no new
 *     record is written. Records carrying the Linux v10 prefix are pruned on
 *     load/read via pruneUnprotectedRecords, exactly like the unlock-key
 *     handlers. There is no weak fallback.
 *   - Main-process validation is shape-only: the Secret Key text must be a
 *     non-empty string of at most 64 characters in [A-Za-z0-9-]. Checksum and
 *     format parsing stay in the renderer's public/js/crypto/secret-key.js;
 *     this layer does not duplicate that parser.
 *   - Trust: main.js passes a bundled-mode-only trusted-sender check that
 *     accepts only the top frame at the exact bundled app origin. The
 *     claimed origin must also exactly equal getStoreOrigin() (the server
 *     origin main is connected to); the record id is always derived from the
 *     current store origin, never from the claimed value.
 *   - No debug log, error return or console line contains the Secret Key
 *     text, username, origin or ciphertext. Debug tokens are fixed reason
 *     strings; error logs include only a sanitized error name.
 */

const { pruneUnprotectedRecords, hasV10Prefix } = require('./security-policy');

const SECURE_STORAGE_UNAVAILABLE =
  'OS-level secure storage is not available on this system.';
const MAX_SECRET_KEY_TEXT_LENGTH = 64;
const SECRET_KEY_TEXT_SHAPE = /^[A-Za-z0-9-]+$/;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/**
 * Server login looks usernames up after trim + lowercase
 * (utils/username.js normalizeUsername). The Secret Key store uses the same
 * normalisation so a typed username finds the record before login.
 */
function normalizeSecretKeyUsername(username) {
  if (typeof username !== 'string') return '';
  return username.trim().toLowerCase();
}

/** Record id for one (server origin, normalised username) pair. */
function secretKeyRecordId(origin, username) {
  return `${origin}::${normalizeSecretKeyUsername(username)}`;
}

/**
 * Main-process shape check only (design §10.2/§13.3): do NOT parse the CRC,
 * Crockford alphabet or grouping here. The renderer's parser is authoritative.
 */
function isValidSecretKeyText(keyText) {
  return (
    typeof keyText === 'string' &&
    keyText.length > 0 &&
    keyText.length <= MAX_SECRET_KEY_TEXT_LENGTH &&
    SECRET_KEY_TEXT_SHAPE.test(keyText)
  );
}

/**
 * Delete every stored Secret Key record for one server origin.
 *
 * Match the exact `<origin>::` prefix rather than splitting on '::': an
 * origin can itself contain ':' (ports, IPv6). Returns the number of records
 * removed. Pure: the caller owns persistence.
 *
 * @param {Record<string,string>} store
 * @param {string} origin
 * @returns {number}
 */
function clearSecretKeysForOrigin(store, origin) {
  if (!store || typeof store !== 'object' || typeof origin !== 'string' || !origin) return 0;
  const prefix = `${origin}::`;
  let removed = 0;
  for (const key of Object.keys(store)) {
    if (key.startsWith(prefix)) {
      delete store[key];
      removed += 1;
    }
  }
  return removed;
}

function safeErrorName(err) {
  return err && typeof err.name === 'string' && SAFE_ERROR_NAME.test(err.name)
    ? err.name
    : 'unknown';
}

function createSecretKeyHandlers({
  safeStorage,
  platform,
  loadStore,
  saveStore,
  getStoreOrigin,
  isTrustedSender,
  hasUnprotectedStorage,
  debugLog = null,
}) {
  function emitDebug(line) {
    try {
      if (typeof debugLog === 'function') debugLog(line);
    } catch {
      // Diagnostics must never change an IPC result or cause a write.
    }
  }

  function currentStoreOrigin() {
    try {
      const origin = getStoreOrigin();
      return typeof origin === 'string' && origin ? origin : null;
    } catch {
      return null;
    }
  }

  /**
   * Fail closed on either half of the trust model: the injected
   * bundled-app-only sender check AND the claimed origin matching the
   * server origin main is currently connected to.
   */
  function trustRefusal(event, claimedOrigin) {
    let trusted = false;
    try {
      trusted = !!isTrustedSender(event);
    } catch {
      trusted = false;
    }
    if (!trusted) return 'untrusted-sender';

    const current = currentStoreOrigin();
    if (!current || typeof claimedOrigin !== 'string' || claimedOrigin !== current) {
      return 'origin-mismatch';
    }
    return null;
  }

  function isStorageUnprotected() {
    try {
      return !!hasUnprotectedStorage();
    } catch {
      // Cannot prove the backend protects data: fail closed.
      return true;
    }
  }

  // Remove records encrypted with the unprotected Linux "v10" format. Called
  // whenever the app detects an unprotected backend (and on read, so a stale
  // record cannot be served even after the keyring comes back).
  function dropUnprotectedRecords() {
    try {
      const store = loadStore();
      if (pruneUnprotectedRecords(store, platform) > 0) {
        saveStore(store);
        console.warn('Removed unprotected identity secret key records');
      }
    } catch {
      // Best effort; never fail an IPC call because cleanup failed.
    }
  }

  async function storeSecretKey(event, origin, username, secretKey) {
    const refusal = trustRefusal(event, origin);
    if (refusal) {
      emitDebug(`identity-store-secret-key-false reason=${refusal}`);
      return { success: false, error: 'Origin mismatch' };
    }

    const normalisedUsername = normalizeSecretKeyUsername(username);
    if (!normalisedUsername) {
      emitDebug('identity-store-secret-key-false reason=invalid-username');
      return { success: false, error: 'Invalid username' };
    }

    if (!isValidSecretKeyText(secretKey)) {
      emitDebug('identity-store-secret-key-false reason=invalid-secret-key');
      return { success: false, error: 'Invalid secret key' };
    }

    // Without an OS keyring, safeStorage's async API may still report
    // available while encrypting with a public hardcoded password. Refuse
    // exactly like the unlock-key handlers, and drop any stale v10 records.
    if (isStorageUnprotected()) {
      dropUnprotectedRecords();
      emitDebug('identity-store-secret-key-false reason=unprotected-storage');
      return { success: false, error: SECURE_STORAGE_UNAVAILABLE };
    }

    let available = false;
    try {
      available = await safeStorage.isAsyncEncryptionAvailable();
    } catch {
      available = false;
    }
    if (!available) {
      emitDebug('identity-store-secret-key-false reason=async-unavailable available=false');
      return { success: false, error: SECURE_STORAGE_UNAVAILABLE };
    }

    try {
      // Encrypt FIRST. Loading the store before this await would let the
      // save below write a stale copy over a clear/erase that completed while
      // encryption was pending.
      const encrypted = await safeStorage.encryptStringAsync(secretKey);
      if (!encrypted || typeof encrypted.length !== 'number' || encrypted.length === 0) {
        throw new Error('empty ciphertext');
      }
      const ciphertext = Buffer.from(encrypted);

      // Re-run the trust/origin check after the await: the server origin may
      // have changed while encryption was pending, in which case nothing is
      // loaded or written. From here through loadStore/prune/set/saveStore
      // there is NO await, so a concurrent clear/erase cannot be undone.
      const lateRefusal = trustRefusal(event, origin);
      if (lateRefusal) {
        emitDebug(`identity-store-secret-key-false reason=${lateRefusal}`);
        return { success: false, error: 'Origin mismatch' };
      }

      const store = loadStore();
      const target = store && typeof store === 'object' ? store : {};

      // Any record already in the unprotected v10 format must not survive a
      // successful store. This happens only in memory until the write below.
      const pruned = pruneUnprotectedRecords(target, platform);

      // Second line of defence: never persist the unprotected v10 format on
      // Linux, even if the backend check above was fooled.
      if (platform === 'linux' && hasV10Prefix(ciphertext)) {
        if (pruned > 0) {
          try { saveStore(target); } catch { /* stale-record cleanup only */ }
        }
        emitDebug('identity-store-secret-key-false reason=v10-ciphertext');
        return { success: false, error: SECURE_STORAGE_UNAVAILABLE };
      }

      target[secretKeyRecordId(origin, normalisedUsername)] = ciphertext.toString('base64');
      saveStore(target);
      return { success: true };
    } catch (err) {
      // Error names only: never the message, stack, key text, username,
      // origin or ciphertext. A failed store never writes a record.
      const errorName = safeErrorName(err);
      console.error('Failed to persist identity secret key:', errorName);
      emitDebug(`identity-store-secret-key-false reason=store-error error=${errorName}`);
      return { success: false, error: 'Failed to persist secret key' };
    }
  }

  async function getSecretKey(event, origin, username) {
    const refusal = trustRefusal(event, origin);
    if (refusal) {
      emitDebug(`identity-get-secret-key-null reason=${refusal}`);
      return null;
    }

    const normalisedUsername = normalizeSecretKeyUsername(username);
    if (!normalisedUsername) {
      emitDebug('identity-get-secret-key-null reason=invalid-username');
      return null;
    }

    if (isStorageUnprotected()) {
      dropUnprotectedRecords();
      emitDebug('identity-get-secret-key-null reason=unprotected-storage');
      return null;
    }

    let available = false;
    try {
      available = await safeStorage.isAsyncEncryptionAvailable();
    } catch {
      available = false;
    }
    if (!available) {
      emitDebug('identity-get-secret-key-null reason=async-unavailable available=false');
      return null;
    }

    let store;
    try {
      store = loadStore();
    } catch (err) {
      const errorName = safeErrorName(err);
      console.error('Failed to read identity secret key store:', errorName);
      emitDebug(`identity-get-secret-key-null reason=store-error error=${errorName}`);
      return null;
    }
    const target = store && typeof store === 'object' ? store : {};

    // A record written by an unprotected backend is not safe to return, even
    // if the keyring is available now. Drop every v10 record and ask the
    // user to type the Secret Key again.
    if (pruneUnprotectedRecords(target, platform) > 0) {
      try { saveStore(target); } catch { /* stale-record cleanup only */ }
    }

    const recordId = secretKeyRecordId(origin, normalisedUsername);
    const record = target[recordId];
    if (!record) {
      emitDebug('identity-get-secret-key-null reason=no-record');
      return null;
    }

    try {
      const decrypted = await safeStorage.decryptStringAsync(Buffer.from(record, 'base64'));
      // Electron's decryptStringAsync resolves result as a string. The
      // existing unit-test mock resolves a Buffer (the sync decryptString
      // shape); accept both and validate the resulting text with the same
      // shape check used before storing, so a corrupted record never reaches
      // the renderer as a key.
      let secretKey = decrypted && decrypted.result;
      if (Buffer.isBuffer(secretKey)) secretKey = secretKey.toString('utf8');
      if (!isValidSecretKeyText(secretKey)) {
        throw Object.assign(new Error('invalid decrypted secret key'), {
          name: 'InvalidDecryptedSecretKey',
        });
      }

      if (decrypted.shouldReEncrypt) {
        // A failed re-encrypt must not lose the key just decrypted: keep the
        // old record and return the key. A re-encrypt that would produce the
        // unprotected v10 format is also refused.
        try {
          const reEncrypted = await safeStorage.encryptStringAsync(secretKey);
          const ciphertext = Buffer.from(reEncrypted);
          if (ciphertext.length > 0 && !(platform === 'linux' && hasV10Prefix(ciphertext))) {
            const latest = loadStore();
            if (latest && typeof latest === 'object') {
              // Never recreate a record that was cleared while re-encryption
              // was pending, and never overwrite a record another operation
              // replaced: write only if latest[id] is still the exact
              // ciphertext that was read before decrypting.
              if (latest[recordId] === record) {
                latest[recordId] = ciphertext.toString('base64');
                saveStore(latest);
              }
            }
          }
        } catch (reEncryptErr) {
          console.error(
            'Failed to re-encrypt identity secret key:',
            safeErrorName(reEncryptErr)
          );
        }
      }

      return { secretKey };
    } catch (err) {
      const errorName = safeErrorName(err);
      console.error('Failed to decrypt identity secret key:', errorName);
      emitDebug(`identity-get-secret-key-null reason=decrypt-error error=${errorName}`);
      return null;
    }
  }

  async function clearSecretKey(event, origin, username) {
    const refusal = trustRefusal(event, origin);
    if (refusal) {
      emitDebug(`identity-clear-secret-key-false reason=${refusal}`);
      return false;
    }

    const normalisedUsername = normalizeSecretKeyUsername(username);
    if (!normalisedUsername) {
      emitDebug('identity-clear-secret-key-false reason=invalid-username');
      return false;
    }

    try {
      const store = loadStore();
      if (!store || typeof store !== 'object') return true;
      const id = secretKeyRecordId(origin, normalisedUsername);
      if (!Object.prototype.hasOwnProperty.call(store, id)) return true;
      delete store[id];
      saveStore(store);
      return true;
    } catch (err) {
      const errorName = safeErrorName(err);
      console.error('Failed to clear identity secret key:', errorName);
      emitDebug(`identity-clear-secret-key-false reason=clear-error error=${errorName}`);
      return false;
    }
  }

  return {
    storeSecretKey,
    getSecretKey,
    clearSecretKey,
    dropUnprotectedRecords,
  };
}

module.exports = {
  createSecretKeyHandlers,
  secretKeyRecordId,
  normalizeSecretKeyUsername,
  isValidSecretKeyText,
  clearSecretKeysForOrigin,
  SECURE_STORAGE_UNAVAILABLE,
  MAX_SECRET_KEY_TEXT_LENGTH,
};
