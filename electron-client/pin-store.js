'use strict';

/**
 * Persistent SPKI-pin store for the bundled Electron client (roadmap 10.2).
 *
 * Format of `<userData>/pins.json` — a flat map keyed by the normalized server
 * origin (same value server-endpoint.js produces):
 *
 *   {
 *     "https://192.168.1.5": {
 *       "spki": "sha256/<44-char base64>",
 *       "pinnedAt": "2026-01-01T00:00:00.000Z",
 *       "source": "manual"
 *     }
 *   }
 *
 * Security rules:
 *  - A missing file means "no pins" (normal first run).
 *  - A CORRUPT or unreadable file means NO PINS — never a permissive default.
 *    The error is logged; every connection then needs normal CA validation or
 *    a freshly pasted pin.
 *  - Invalid individual entries are dropped (and logged), never repaired by
 *    guessing and never treated as a wildcard.
 *  - Writes are atomic (temp file in the same directory + rename), so a crash
 *    can never leave a half-written file that the next start would have to
 *    interpret.
 *  - Pins are PUBLIC data: they contain no secret. That is why the file is
 *    mode 0644 rather than being encrypted. Treating them as secret would add
 *    no security: the same value is printed by the admin and visible on the
 *    wire.
 *
 * Pure-ish module: takes the file path plus injectable fs/clock/logger, so it
 * is unit-testable without Electron.
 */

const fs = require('fs');
const path = require('path');
const {
  PIN_SOURCE_MANUAL,
  isValidSpkiPin,
  normalizeOrigin,
} = require('./pin-decision.js');

const PINS_FILE_NAME = 'pins.json';
/** Pins are public data (see module comment) — not secret. */
const PINS_FILE_MODE = 0o644;

const ERROR_INVALID_ORIGIN = 'PIN_STORE_INVALID_ORIGIN';
const ERROR_INSECURE_ORIGIN = 'PIN_STORE_INSECURE_ORIGIN';
const ERROR_INVALID_SPKI = 'PIN_STORE_INVALID_SPKI';
const ERROR_WRITE_FAILED = 'PIN_STORE_WRITE_FAILED';

class PinStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PinStoreError';
    this.code = code;
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isValidPinnedAt(value) {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function validatePinEntry(entry) {
  if (!isPlainObject(entry)) return null;
  if (!isValidSpkiPin(entry.spki)) return null;
  if (!isValidPinnedAt(entry.pinnedAt)) return null;
  if (entry.source !== PIN_SOURCE_MANUAL) return null;
  return {
    spki: entry.spki,
    pinnedAt: entry.pinnedAt,
    source: PIN_SOURCE_MANUAL,
  };
}

/**
 * @param {object} opts
 * @param {string} opts.filePath - absolute path of pins.json
 * @param {object} [opts.fsImpl] - fs implementation (unit tests)
 * @param {(line: string) => void} [opts.log] - log sink for load problems
 * @param {() => string} [opts.now] - ISO timestamp source (unit tests)
 */
function createPinStore({ filePath, fsImpl = fs, log, now } = {}) {
  if (typeof filePath !== 'string' || !filePath) {
    throw new Error('pin store requires a file path');
  }
  const io = fsImpl;
  const logger = typeof log === 'function' ? log : (line) => console.error(line);
  const clock = typeof now === 'function' ? now : () => new Date().toISOString();

  /** @type {Map<string, {spki: string, pinnedAt: string, source: string}>} */
  let pins = new Map();
  let loaded = false;

  function load() {
    loaded = true;
    pins = new Map();
    let raw;
    try {
      raw = io.readFileSync(filePath, 'utf-8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return; // first run: no pins
      logger('pins: could not read ' + path.basename(filePath) + ' (' +
        (err && err.code ? err.code : 'unknown') + '); treating as NO PINS');
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      logger('pins: ' + path.basename(filePath) +
        ' is not valid JSON; treating as NO PINS');
      return;
    }
    if (!isPlainObject(parsed)) {
      logger('pins: ' + path.basename(filePath) +
        ' does not contain a pin map; treating as NO PINS');
      return;
    }

    for (const [rawOrigin, rawEntry] of Object.entries(parsed)) {
      let origin;
      try {
        origin = normalizeOrigin(rawOrigin);
      } catch {
        logger('pins: ignoring entry with an invalid origin');
        continue;
      }
      if (origin !== rawOrigin) {
        logger('pins: ignoring entry whose origin is not normalized');
        continue;
      }
      const entry = validatePinEntry(rawEntry);
      if (!entry) {
        logger('pins: ignoring invalid pin entry for ' + origin);
        continue;
      }
      pins.set(origin, entry);
    }
  }

  function ensureLoaded() {
    if (!loaded) load();
  }

  function snapshot() {
    const out = {};
    for (const [origin, entry] of pins) out[origin] = { ...entry };
    return out;
  }

  function persist() {
    const dir = path.dirname(filePath);
    const tmp = path.join(
      dir,
      '.' + path.basename(filePath) + '.tmp-' + process.pid + '-' +
        Math.random().toString(36).slice(2, 10)
    );
    const data = JSON.stringify(snapshot(), null, 2) + '\n';
    try {
      io.mkdirSync(dir, { recursive: true });
      io.writeFileSync(tmp, data, { encoding: 'utf-8', mode: PINS_FILE_MODE });
      io.renameSync(tmp, filePath);
      try {
        io.chmodSync(filePath, PINS_FILE_MODE);
      } catch {
        // chmod is best effort (e.g. Windows); the file is public data.
      }
    } catch (err) {
      // Never leave a temp file behind, and make the failure visible: the
      // in-memory entry is still kept for this run, but the user must know
      // the pin will not survive a restart.
      try {
        io.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      logger('pins: could not save ' + path.basename(filePath) + ' (' +
        (err && err.code ? err.code : 'unknown') + ')');
      throw new PinStoreError(
        ERROR_WRITE_FAILED,
        'Could not save the server fingerprint: ' +
          (err && err.message ? err.message : 'write failed')
      );
    }
  }

  function assertSecureOrigin(rawOrigin) {
    let origin;
    try {
      origin = normalizeOrigin(rawOrigin);
    } catch (err) {
      throw new PinStoreError(ERROR_INVALID_ORIGIN, err.message);
    }
    if (!origin.startsWith('https://')) {
      throw new PinStoreError(
        ERROR_INSECURE_ORIGIN,
        'Server fingerprints can only be stored for https:// servers'
      );
    }
    return origin;
  }

  return {
    filePath,
    /** Re-read the file (used at startup and by tests). */
    reload: load,

    /** @returns {{spki, pinnedAt, source}|null} */
    get(rawOrigin) {
      ensureLoaded();
      let origin;
      try {
        origin = normalizeOrigin(rawOrigin);
      } catch {
        return null;
      }
      const entry = pins.get(origin);
      return entry ? { ...entry } : null;
    },

    has(rawOrigin) {
      return this.get(rawOrigin) !== null;
    },

    /** @returns {Array<{origin: string, spki: string, pinnedAt: string, source: string}>} */
    list() {
      ensureLoaded();
      return [...pins.entries()].map(([origin, entry]) => ({ origin, ...entry }));
    },

    /**
     * Pin (or re-pin) an origin. Strictly validates the pin before writing.
     * @returns {{origin: string, spki: string, pinnedAt: string, source: string}}
     */
    set(rawOrigin, rawSpki, { source = PIN_SOURCE_MANUAL } = {}) {
      ensureLoaded();
      const origin = assertSecureOrigin(rawOrigin);
      if (!isValidSpkiPin(rawSpki)) {
        throw new PinStoreError(
          ERROR_INVALID_SPKI,
          'The server fingerprint must look like sha256/<44 base64 characters>'
        );
      }
      if (source !== PIN_SOURCE_MANUAL) {
        throw new PinStoreError(ERROR_INVALID_SPKI, 'Unsupported pin source');
      }
      const entry = {
        spki: rawSpki,
        pinnedAt: clock(),
        source: PIN_SOURCE_MANUAL,
      };
      pins.set(origin, entry);
      persist();
      return { origin, ...entry };
    },

    /**
     * Remove the pin for an origin (forget server / re-pin).
     * @returns {boolean} whether an entry was removed
     */
    remove(rawOrigin) {
      ensureLoaded();
      let origin;
      try {
        origin = normalizeOrigin(rawOrigin);
      } catch {
        return false;
      }
      if (!pins.delete(origin)) return false;
      persist();
      return true;
    },
  };
}

module.exports = {
  PINS_FILE_NAME,
  PINS_FILE_MODE,
  ERROR_INVALID_ORIGIN,
  ERROR_INSECURE_ORIGIN,
  ERROR_INVALID_SPKI,
  ERROR_WRITE_FAILED,
  PinStoreError,
  createPinStore,
};
