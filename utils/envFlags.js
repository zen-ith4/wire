// utils/envFlags.js
//
// ROADMAP 13.2c: strict parsing for the Secret Key kill switch
// (SECRET_KEY_UPGRADE_ENABLED). Dependency-free so it can be loaded by
// server.js BEFORE config/constants.js runs its fatal secret checks, and by
// config/constants.js directly.
//
// Contract:
//   * unset or empty/whitespace-only -> false
//   * exactly "true" or "false" after trimming -> that boolean
//   * anything else -> FATAL (exit 1), naming the variable and accepted
//     values. The value is NEVER printed, so an accidentally-pasted secret
//     cannot leak through the startup error.
//   * any other environment variable whose uppercased name with
//     non-alphanumerics removed starts with "SECRETKEYUPGRADE" -> FATAL,
//     naming the offending variable and the one correct name. This catches
//     near-misses (SECRET_KEY_UPGRADE_ENABLE, SECRET_KEY_UPGRADE_ENABLEDD,
//     lowercase or hyphenated variants, ...) that would otherwise be
//     silently ignored while the canonical variable stayed unset/false.
//   * unrelated environment variables are never inspected beyond their
//     name by the near-miss check.

const SECRET_KEY_UPGRADE_FLAG = 'SECRET_KEY_UPGRADE_ENABLED';
const SECRET_KEY_UPGRADE_FLAG_PREFIX = 'SECRETKEYUPGRADE';

function fatal(message) {
  console.error('❌ FATAL: ' + message);
  process.exit(1);
}

function normalizedEnvName(name) {
  return String(name).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Pure strict-boolean parser for one environment value.
 * Returns { ok: true, value: boolean } or { ok: false }.
 * Never includes the raw value in the result.
 */
function parseStrictBooleanEnv(raw) {
  if (raw === undefined) {
    return { ok: true, value: false };
  }
  if (typeof raw !== 'string') {
    return { ok: false };
  }

  const trimmed = raw.trim();

  if (trimmed === '' || trimmed === 'false') {
    return { ok: true, value: false };
  }
  if (trimmed === 'true') {
    return { ok: true, value: true };
  }

  return { ok: false };
}

/**
 * Environment variable names that look like the Secret Key flag but are not
 * the exact canonical name (checked without touching their values).
 */
function nearMissSecretKeyUpgradeEnvNames(env = process.env) {
  return Object.keys(env)
    .filter((name) => (
      name !== SECRET_KEY_UPGRADE_FLAG
      && normalizedEnvName(name).startsWith(SECRET_KEY_UPGRADE_FLAG_PREFIX)
    ))
    .sort();
}

/**
 * Validate the flag and its environment-variable name, exiting fatally on a
 * near-miss name or an unrecognized value. Returns the parsed boolean.
 */
function readSecretKeyUpgradeEnabled(env = process.env) {
  const nearMisses = nearMissSecretKeyUpgradeEnvNames(env);

  if (nearMisses.length > 0) {
    const listed = nearMisses.map((name) => `"${name}"`).join(', ');
    fatal(
      `Near-miss environment variable(s) ${listed} found. `
      + `The only accepted name is ${SECRET_KEY_UPGRADE_FLAG}; rename it `
      + `(accepted values: "true", "false", or unset/empty for false).`
    );
  }

  const parsed = parseStrictBooleanEnv(env[SECRET_KEY_UPGRADE_FLAG]);

  if (!parsed.ok) {
    fatal(
      `${SECRET_KEY_UPGRADE_FLAG} must be exactly "true" or "false" after `
      + `trimming (unset or empty means false); any other value is refused.`
    );
  }

  return parsed.value;
}

module.exports = {
  SECRET_KEY_UPGRADE_FLAG,
  SECRET_KEY_UPGRADE_FLAG_PREFIX,
  parseStrictBooleanEnv,
  nearMissSecretKeyUpgradeEnvNames,
  readSecretKeyUpgradeEnabled,
};
