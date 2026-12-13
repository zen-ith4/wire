// services/serverSettings.service.js
//
// Roadmap 07.3: the server's first general-purpose settings mechanism
// (there was none before; this follows the `server_clock` singleton shape
// and is additive). Today it stores one thing: the registration mode.
//
//   open    – anyone may register (no invite needed; an invite code sent
//             on the link is ignored, not consumed)
//   invite  – registration requires a valid invite code
//   closed  – registration is refused; the response does not reveal that
//             invites exist
//
// Changes come from the admin panel and the admin CLI, and both go through
// setRegistrationMode() so every change is audited by the caller.

const { getDb } = require('../config/database');
const { effectiveSqlTimestamp } = require('../utils/clock');

const REGISTRATION_MODES = ['open', 'invite', 'closed'];
const DEFAULT_REGISTRATION_MODE = 'open';

function isValidRegistrationMode(mode) {
  return REGISTRATION_MODES.includes(mode);
}

/**
 * Read the registration mode, creating the singleton row (mode 'open') if
 * this server has never seen a setting. Cheap: one INSERT OR IGNORE plus
 * one SELECT, and reads run constantly on the register path.
 */
function getRegistrationMode() {
  const db = getDb();

  db.prepare(`
    INSERT OR IGNORE INTO server_settings (id, registration_mode)
    VALUES (1, ?)
  `).run(DEFAULT_REGISTRATION_MODE);

  const row = db.prepare(`
    SELECT registration_mode
    FROM server_settings
    WHERE id = 1
  `).get();

  // The CHECK constraint makes an out-of-range value impossible, but fall
  // back to the default rather than letting a corrupt row wedge the server.
  return row && isValidRegistrationMode(row.registration_mode)
    ? row.registration_mode
    : DEFAULT_REGISTRATION_MODE;
}

/**
 * Set the registration mode. Throws on an invalid mode so the API and the
 * CLI fail closed instead of silently accepting 'opne'.
 */
function setRegistrationMode(mode) {
  if (!isValidRegistrationMode(mode)) {
    const error = new Error('Invalid registration mode');
    error.code = 'INVALID_REGISTRATION_MODE';
    throw error;
  }

  const db = getDb();

  // updated_at is a bound EFFECTIVE timestamp, not CURRENT_TIMESTAMP: this is
  // a recorded setting stamp (the same rule settings.service.js follows for
  // 07.1), so a raw-clock jump must not make the row look older/newer.
  const updatedAt = effectiveSqlTimestamp();

  db.prepare(`
    INSERT INTO server_settings (id, registration_mode, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      registration_mode = excluded.registration_mode,
      updated_at = excluded.updated_at
  `).run(mode, updatedAt);

  return mode;
}

module.exports = {
  REGISTRATION_MODES,
  DEFAULT_REGISTRATION_MODE,
  isValidRegistrationMode,
  getRegistrationMode,
  setRegistrationMode,
};