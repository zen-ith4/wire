// public/js/media/attachment-cache.js
//
// Persistent on-device cache of DECRYPTED attachment bytes.
//
// Why: an attachment this device has already downloaded, verified and
// decrypted must not be re-downloaded from the server again — not on
// re-render, not when the chat is reopened, not after a page reload.
// The in-memory caches (attachment-e2ee.js's decryptedCache,
// attachments.js's imageBlobCache) die with the page; this module is
// the disk-backed tier behind them.
//
// What goes in: bytes the client has already AUTHENTICATED and
// DECRYPTED — a tampered file never reaches the store, because
// decryption throws before any write happens. The cache key is the
// message it belongs to (`${scope}:${id}`), so deleting the message
// deletes the entry (see forgetAttachmentSecret and
// forgetGroupAttachmentRow), and a message sent BY this device is
// cached at upload time so its own echo render never re-downloads it.
//
// Security boundary: like every other session-boundary cache in this
// app, this store is WIPED ON LOGOUT (clearAllAttachmentSecrets). It
// holds decrypted content of the signed-in identity and must not
// outlive the session.
//
// Bounds: the store holds at most ATTACHMENT_CACHE_MAX_BYTES in
// total. Every write evicts the least recently written entries until
// the total fits under the cap again, so the cache never grows without
// limit. An entry larger than the cap is never stored (it could never
// fit under eviction anyway).
//
// All operations are best-effort: IndexedDB unavailable (old browsers,
// some test environments) or any error degrades to a no-op — a cache
// miss just means the normal network path runs.

const DB_NAME = 'wire-attachment-cache';
const DB_VERSION = 1;
const STORE = 'entries';

/** The maximum total number of decrypted bytes this cache may hold. */
export const ATTACHMENT_CACHE_MAX_BYTES = 256 * 1024 * 1024;

// The cap the running code uses. Tests shrink it (a unit test cannot
// fill 256 MB); production never calls __setCacheMaxBytesForTests.
let cacheMaxBytes = ATTACHMENT_CACHE_MAX_BYTES;

let dbPromise = null;
let writeChain = Promise.resolve();

function hasIndexedDB() {
  // Read at call time, not import time: tests swap globalThis.indexedDB.
  return typeof globalThis.indexedDB !== 'undefined';
}

function cacheKey(scope, id) {
  return `${scope}:${id}`;
}

function openDatabase() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      // Do not cache a failed open: the next call tries again.
      dbPromise = null;
      reject(request.error);
    };
  });

  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

/**
 * The decrypted bytes stored for one attachment, or null. A miss is
 * indistinguishable from "IndexedDB unavailable" — both just mean
 * "fetch from the server as usual".
 *
 * @returns {Promise<Blob|null>}
 */
export async function readPersistedAttachment(scope, id) {
  if (!hasIndexedDB()) return null;

  try {
    const db = await openDatabase();
    const tx = db.transaction(STORE, 'readonly');
    const record = await new Promise((resolve, reject) => {
      const req = tx.objectStore(STORE).get(cacheKey(scope, id));
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });

    return record && record.blob instanceof Blob ? record.blob : null;
  } catch {
    return null;
  }
}

/**
 * Stores the decrypted bytes of one attachment and evicts the least
 * recently written entries until the total is under the cap again.
 *
 * Writes are serialized through one chain: two concurrent writes each
 * evicting against a stale total could overshoot the cap by one entry.
 * Never throws and never rejects — a failed write only costs a future
 * download.
 *
 * @param {string} scope 'dm' | 'group'
 * @param {number|string} id the message id
 * @param {Blob} blob the DECRYPTED bytes
 */
export function persistAttachment(scope, id, blob) {
  const next = writeChain
    .then(() => persistOne(scope, id, blob))
    .catch(() => {});

  writeChain = next;
  return next;
}

async function persistOne(scope, id, blob) {
  if (!hasIndexedDB()) return;
  if (!blob || typeof blob.size !== 'number' || blob.size <= 0) return;
  // An entry this large can never fit under the cap; storing it would
  // only evict everything else and still blow the bound.
  if (blob.size > cacheMaxBytes) return;

  const db = await openDatabase();
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);

  store.put({
    key: cacheKey(scope, id),
    blob,
    size: blob.size,
    at: Date.now(),
  });

  await evictOverCap(store);

  await done(tx);
}

/**
 * Same transaction as the write: the cursor sees the fresh entry, and
 * the entry just written carries the newest `at`, so it is never the
 * first to go. "Least recently written" is the eviction order — reads
 * do not touch entries, keeping every read a single cheap get.
 */
async function evictOverCap(store) {
  const entries = [];
  let total = 0;

  await new Promise((resolve, reject) => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return resolve();

      const size = Number(cursor.value?.size) || 0;
      entries.push({
        key: cursor.key,
        size,
        at: Number(cursor.value?.at) || 0,
      });
      total += size;
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });

  if (total <= cacheMaxBytes) return;

  entries.sort((a, b) => a.at - b.at);
  for (const entry of entries) {
    if (total <= cacheMaxBytes) break;
    store.delete(entry.key);
    total -= entry.size;
  }
}

/**
 * Drops one attachment's bytes: the message it belongs to is gone
 * (deleted, or replaced by an edit that removed it), so its decrypted
 * bytes must not outlive the message on disk either.
 */
export function forgetPersistedAttachment(scope, id) {
  const next = writeChain
    .then(async () => {
      if (!hasIndexedDB()) return;
      const db = await openDatabase();
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(cacheKey(scope, id));
      await done(tx);
    })
    .catch(() => {});

  writeChain = next;
  return next;
}

/**
 * Wipes the whole store — the logout boundary. Session-boundary
 * content must not outlive the session it was decrypted under.
 */
export function clearPersistedAttachments() {
  const next = writeChain
    .then(async () => {
      if (!hasIndexedDB()) return;
      const db = await openDatabase();
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).clear();
      await done(tx);
    })
    .catch(() => {});

  writeChain = next;
  return next;
}

/* =========================================================
 * Test-only escape hatches (sender-key-store.js's
 * __resetForTests convention). Not part of the app's API:
 * a unit test cannot fill a 256 MB cap, and a test swapping
 * IndexedDB implementations needs the cached connection gone.
 * ========================================================= */

/** Shrinks the byte cap so eviction is observable in a test. */
export function __setCacheMaxBytesForTests(bytes) {
  cacheMaxBytes = Number(bytes) > 0 ? Number(bytes) : ATTACHMENT_CACHE_MAX_BYTES;
}

/** Restores the default cap and drops the cached connection/chain. */
export function __resetCacheForTests() {
  cacheMaxBytes = ATTACHMENT_CACHE_MAX_BYTES;
  dbPromise = null;
  writeChain = Promise.resolve();
}