const bcrypt = require('bcryptjs');
const constants = require('../config/constants');

// Async on purpose: bcryptjs's async hash/compare yields to the event loop
// between chunks instead of blocking it for the whole operation (its *Sync
// variants do block). bcryptjs is pure JS, so it still uses CPU on the JS
// thread and is slower than the native package, but other in-flight requests
// (chat, downloads, sockets) keep running between chunks. At 12 rounds
// expect roughly 0.3 s per hash/compare on current hardware; see the timing
// note in docs/TEST_BASELINE_2026-12.md. Do not switch to hashSync/compareSync.
async function hashPassword(password) {

  if (!password || password.length < 6) {
    throw new Error(
      'Password must be at least 6 characters'
    );
  }

  return bcrypt.hash(
    password,
    constants.BCRYPT_ROUNDS || 12
  );
}


async function comparePassword(password, hash) {

  if (!password || !hash) {
    return false;
  }

  // bcryptjs reads the standard bcrypt hash format ($2a$/$2b$/$2y$
  // prefixes), so hashes created by the native bcrypt package (including
  // $2b$ hashes and the $2a$ hashes in the legacy fixture) still verify
  // here. bcryptjs writes $2a$ hashes, which native bcrypt also accepts.
  // No migration or rehashing of existing passwords is needed.
  return bcrypt.compare(
    password,
    hash
  );
}


module.exports = {
  hashPassword,
  comparePassword
};
