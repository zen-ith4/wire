'use strict';

/**
 * E2EE "Remember me on this device" — cached unlock key handlers.
 *
 * This module holds the REAL handler logic that backs the
 * `identity:store-unlock-key` / `identity:get-unlock-key` /
 * `identity:clear-unlock-key` IPC channels. Everything Electron- or
 * filesystem-specific is injected by the caller (see main.js, which wires
 * in safeStorage, the userData store path and the trusted-sender check),
 * so the handlers can be exercised directly by unit tests with in-memory
 * storage and a fake platform.
 *
 * Stores only the PBKDF2-derived AES unlock key (base64), never the
 * account password and never the raw private key. Scoped per (origin,
 * userId) so multiple accounts/servers on this install never collide.
 *
 * Every handler independently re-derives the calling page's real origin
 * from the WebContents that sent the IPC message (never trusts a
 * caller-supplied origin string alone), so a compromised or malicious page
 * can only ever read/write the cache entry for the server it is actually
 * currently loaded from. The trusted-sender check and the current origin
 * come from the caller; the record id is always derived from THAT origin,
 * never from claimedOrigin.
 */

const { pruneUnprotectedRecords, hasV10Prefix } = require('./security-policy');

const SECURE_STORAGE_UNAVAILABLE =
  'OS-level secure storage is not available on this system.';

function unlockKeyRecordId(origin, userId) {
  return `${origin}::${userId}`;
}

/**
 * Delete every cached unlock-key record for one server origin.
 *
 * Roadmap 10.3 "Forget and erase local data": records are keyed
 * `<origin>::<userId>`; the origin may itself contain ':' (port, IPv6), so
 * match the exact `<origin>::` prefix rather than splitting on '::'.
 * Returns how many records were removed. Pure: the caller owns persistence.
 *
 * @param {Record<string,string>} store
 * @param {string} origin
 * @returns {number}
 */
function clearUnlockKeysForOrigin(store, origin) {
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

function createUnlockKeyHandlers({
  safeStorage,
  platform,
  loadStore,
  saveStore,
  getStoreOrigin,
  isTrustedSender,
  hasUnprotectedStorage,
  debugLog = null,
}) {
  // Remove records encrypted with the unprotected "v10" format. Called whenever
  // the app detects that the current backend cannot protect them (and on read,
  // so a stale record cannot be served even after the keyring comes back).
  function dropUnprotectedRecords() {
    try {
      const store = loadStore();
      if (pruneUnprotectedRecords(store, platform) > 0) {
        saveStore(store);
        console.warn('Removed unprotected identity unlock key records');
      }
    } catch (e) {
      // best effort; never fail an IPC call because cleanup failed
    }
  }

  function trustedOrigin(event) {
    const origin = getStoreOrigin();
    if (!origin || !isTrustedSender(event)) return null;
    return origin;
  }

  function trustedEvent(event) {
    return !!trustedOrigin(event);
  }

  function recordId(userId) {
    return unlockKeyRecordId(getStoreOrigin(), userId);
  }

  async function storeUnlockKey(event, claimedOrigin, userId, unlockKey) {
    const storeOrigin = trustedOrigin(event);
    if (!storeOrigin) {
      return { success: false, error: 'Origin mismatch' };
    }

    if (typeof unlockKey !== 'string' || !unlockKey) {
      return { success: false, error: 'Invalid unlock key' };
    }

    if (userId == null) {
      return { success: false, error: 'Invalid user id' };
    }

    // Without an OS keyring, safeStorage still reports the *async* API as
    // available and encrypts with Chromium's public hardcoded password ("v10"),
    // which anyone can decrypt. Refuse exactly like the pre-Phase-2 sync check
    // did, and delete any such records already on disk.
    if (hasUnprotectedStorage()) {
      dropUnprotectedRecords();
      return { success: false, error: SECURE_STORAGE_UNAVAILABLE };
    }

    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      return { success: false, error: SECURE_STORAGE_UNAVAILABLE };
    }

    try {
      // Encrypt FIRST. Loading the store before this await would let the
      // save below write a stale copy over a clear/erase that completed while
      // encryption was pending.
      const encrypted = await safeStorage.encryptStringAsync(unlockKey);

      // Re-run the trust/origin check after the await: the sender/origin may
      // no longer be trusted, in which case nothing is loaded or written.
      // From here through loadStore/prune/set/saveStore there is NO await, so
      // a concurrent clear/erase cannot be undone.
      if (trustedOrigin(event) !== storeOrigin) {
        return { success: false, error: 'Origin mismatch' };
      }

      const store = loadStore();
      // Any record that is already unprotected must not survive a successful
      // keyring store either: prune before writing the new one.
      const pruned = pruneUnprotectedRecords(store, platform);

      // Second line of defence: never persist the unprotected v10 format on
      // Linux, even if the backend check above was fooled.
      if (platform === 'linux' && hasV10Prefix(encrypted)) {
        if (pruned > 0) {
          try { saveStore(store); } catch (e) { /* ignore */ }
        }
        return { success: false, error: SECURE_STORAGE_UNAVAILABLE };
      }

      store[unlockKeyRecordId(storeOrigin, userId)] = encrypted.toString('base64');
      saveStore(store);
      return { success: true };
    } catch (err) {
      console.error('Failed to persist identity unlock key:', err);
      return { success: false, error: 'Failed to persist unlock key' };
    }
  }

  async function getUnlockKey(event, claimedOrigin, userId) {
    if (!trustedEvent(event)) {
      if (typeof debugLog === 'function') debugLog('identity-unlock-key-null reason=untrusted-sender');
      return null;
    }

    if (hasUnprotectedStorage()) {
      dropUnprotectedRecords();
      if (typeof debugLog === 'function') debugLog('identity-unlock-key-null reason=unprotected-storage');
      return null;
    }

    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      if (typeof debugLog === 'function') {
        debugLog('identity-unlock-key-null reason=async-unavailable available=false');
      }
      return null;
    }

    const id = recordId(userId);
    const store = loadStore();

    // A record written by an unprotected backend is not safe to return, even if
    // the keyring is available now. Drop every v10 record and ask the user to
    // log in again.
    if (pruneUnprotectedRecords(store, platform) > 0) {
      try { saveStore(store); } catch (e) { /* ignore */ }
    }

    const record = store[id];

    if (!record) {
      if (typeof debugLog === 'function') debugLog('identity-unlock-key-null reason=no-record');
      return null;
    }

    try {
      // decryptStringAsync resolves to { result, shouldReEncrypt }.
      const { result: unlockKey, shouldReEncrypt } = await safeStorage.decryptStringAsync(
        Buffer.from(record, 'base64')
      );

      if (shouldReEncrypt) {
        // A failed re-encrypt must not lose the key we just decrypted: keep the
        // old record and return the key. A re-encrypt that would produce the
        // unprotected v10 format is also refused.
        try {
          const reEncrypted = await safeStorage.encryptStringAsync(unlockKey);
          if (!(platform === 'linux' && hasV10Prefix(reEncrypted))) {
            const latest = loadStore();
            // Never recreate a record that was cleared while re-encryption
            // was pending, and never overwrite a record another operation
            // replaced: write only if latest[id] is still the exact
            // ciphertext that was read before decrypting.
            if (latest[id] === record) {
              latest[id] = reEncrypted.toString('base64');
              saveStore(latest);
            }
          }
        } catch (reEncryptErr) {
          console.error('Failed to re-encrypt identity unlock key:', reEncryptErr);
        }
      }

      return { unlockKey };
    } catch (err) {
      console.error('Failed to decrypt identity unlock key:', err);
      if (typeof debugLog === 'function') {
        // Error names only: never the message, stack, or unvalidated name text.
        const errorName = err && typeof err.name === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(err.name)
          ? err.name
          : 'unknown';
        debugLog('identity-unlock-key-null reason=decrypt-error error=' + errorName);
      }
      return null;
    }
  }

  async function clearUnlockKey(event, claimedOrigin, userId) {
    if (!trustedEvent(event)) {
      if (typeof debugLog === 'function') debugLog('identity-clear-unlock-key-false reason=untrusted-sender');
      return false;
    }

    try {
      const store = loadStore();
      delete store[recordId(userId)];
      saveStore(store);
      return true;
    } catch (err) {
      console.error('Failed to clear identity unlock key:', err);
      if (typeof debugLog === 'function') {
        // Error names only: never the message, stack, or unvalidated name text.
        const errorName = err && typeof err.name === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(err.name)
          ? err.name
          : 'unknown';
        debugLog('identity-clear-unlock-key-false reason=clear-error error=' + errorName);
      }
      return false;
    }
  }

  return {
    storeUnlockKey,
    getUnlockKey,
    clearUnlockKey,
    dropUnprotectedRecords,
  };
}

module.exports = {
  createUnlockKeyHandlers,
  unlockKeyRecordId,
  clearUnlockKeysForOrigin,
  SECURE_STORAGE_UNAVAILABLE,
};
