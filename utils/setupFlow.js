// utils/setupFlow.js
//
// The non-interactive half of first-run setup, shared by the readline
// wizard (utils/setupWizard.js) and the TUI Setup screen
// (scripts/tui/screens/Setup.mjs):
//
//   validation      one place decides what a valid domain/IP/port/username/
//                   e-mail/password looks like; the callers only decide what
//                   to print
//   HTTPS           configureTls() generates the self-signed certificate or
//                   the Caddyfile and says what Express should bind to
//   .env            applyEnvConfig() writes SETUP_COMPLETED plus the
//                   addressing keys and guarantees one usable secret per
//                   SECRET_KEYS entry
//   admin account   createAdminUser() derives exactly what a browser derives
//                   (PBKDF2 + HKDF, fresh salt) and inserts the single admin
//
// Nothing here reads from stdin or prints: behaviour that a user sees stays in
// the caller, so the readline wizard is byte-for-byte the same as before and
// the TUI can render the same steps with ink. tests/tui/setup-flow.test.mjs
// covers the validators, the env writer and admin creation against a
// temporary database; tests/setup-wizard-secrets.test.mjs keeps covering the
// wizard's updateEnvFile().

const fs = require('fs');
const path = require('path');

const { hashPassword } = require('./password');
const {
  SECRET_KEYS,
  ensureSecretEnvLines,
  isUsableSecret,
} = require('./envSecrets');
const {
  deriveCredentialsNode,
  newKdfSalt,
  KDF_ITERATIONS,
} = require('./credentials');
const tlsSetup = require('./tlsSetup');

const DEFAULT_ENV_PATH = path.join(__dirname, '..', '.env');

const MIN_PASSWORD_LENGTH = 12;
const MIN_USERNAME_LENGTH = 3;

const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RE = /^[a-z0-9.-]+\.[a-z]{2,}$/;

function isValidIPv4(ip) {
  return IPV4_RE.test(String(ip ?? ''));
}

function isValidEmail(email) {
  return EMAIL_RE.test(String(email ?? ''));
}

function isValidDomain(domain) {
  return DOMAIN_RE.test(String(domain ?? '').trim().toLowerCase());
}

function normalizeUsername(username) {
  return String(username ?? '').trim().toLowerCase();
}

function validateUsername(username) {
  const value = normalizeUsername(username);
  if (value.length < MIN_USERNAME_LENGTH) {
    return { ok: false, value, error: `Username must be at least ${MIN_USERNAME_LENGTH} characters.` };
  }
  return { ok: true, value };
}

function validateEmail(email) {
  const value = String(email ?? '').trim().toLowerCase();
  if (!isValidEmail(value)) {
    return { ok: false, value, error: 'Invalid email address.' };
  }
  return { ok: true, value };
}

function validatePort(port, fallback = '3000') {
  const value = String(port ?? '').trim() || String(fallback);
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) {
    return { ok: false, value: String(fallback), error: 'Invalid port number.' };
  }
  return { ok: true, value: String(numeric) };
}

function validatePassword(password, confirmation = password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (password !== confirmation) {
    return { ok: false, error: 'Passwords do not match. Try again.' };
  }
  return { ok: true };
}

// Generate whatever TLS the chosen deployment needs. Returns
//   { httpsMode, expressHost, tlsFingerprint }
// where httpsMode is what goes in .env ('domain' | 'self-signed' | 'none')
// and expressHost is what Express itself binds to: 127.0.0.1 whenever Caddy
// fronts the app, the public host when there is no TLS at all.
async function configureTls({ mode, host, port, domain = null }) {
  const portValue = String(port);

  if (mode === 'domain') {
    if (!isValidDomain(domain)) {
      throw new Error('A valid domain is required for HTTPS via Caddy.');
    }
    tlsSetup.writeCaddyfileForDomain(domain, portValue);
    return { httpsMode: 'domain', expressHost: '127.0.0.1', tlsFingerprint: null };
  }

  if (mode === 'self-signed') {
    if (!isValidIPv4(host)) {
      throw new Error('A valid IPv4 address is required for a self-signed certificate.');
    }
    const result = await tlsSetup.generateSelfSignedCert(host);
    tlsSetup.writeCaddyfileForSelfSigned(host, portValue, result.certPath, result.keyPath);
    return { httpsMode: 'self-signed', expressHost: '127.0.0.1', tlsFingerprint: result.fingerprint };
  }

  if (mode === 'none') {
    return { httpsMode: 'none', expressHost: host, tlsFingerprint: null };
  }

  throw new Error(`Unknown HTTPS mode: ${mode}`);
}

// Write the addressing keys and SETUP_COMPLETED into .env, and mirror them
// into process.env. The secret handling is deliberately exactly what the
// wizard has always done (see tests/setup-wizard-secrets.test.mjs): a usable
// existing value is kept, a placeholder/empty one is replaced with a fresh
// 32-byte hex secret, and the key is never duplicated.
function applyEnvConfig(config, { filePath = DEFAULT_ENV_PATH, env = process.env } = {}) {
  let envContent = '';

  if (fs.existsSync(filePath)) {
    envContent = fs.readFileSync(filePath, 'utf8');
  }

  const updates = {
    SETUP_COMPLETED: 'true',
    HOST: config.expressHost,
    PUBLIC_HOST: config.publicHost,
    PORT: config.port,
    HTTPS_MODE: config.httpsMode,
    DOMAIN: config.domain || '',
    TLS_CERT_FINGERPRINT: config.tlsFingerprint || '',
    // Enforced by default; an explicit CSP_ENFORCE=false in .env is the
    // report-only opt-out (middleware/csp.js).
    CSP_ENFORCE: 'true',
  };

  for (const [key, value] of Object.entries(updates)) {
    const regex = new RegExp(`^${key}=.*$`, 'm');

    if (regex.test(envContent)) {
      envContent = envContent.replace(regex, `${key}=${value}`);
    } else {
      envContent += `\n${key}=${value}`;
    }
  }

  const fallbacks = {};

  for (const secretKey of SECRET_KEYS) {
    if (isUsableSecret(env[secretKey])) {
      fallbacks[secretKey] = env[secretKey];
    }
  }

  const secrets = ensureSecretEnvLines(envContent, { fallbacks });
  envContent = secrets.content;

  fs.writeFileSync(filePath, envContent.trim() + '\n');

  env.SETUP_COMPLETED = 'true';
  env.HOST = config.expressHost;
  env.PUBLIC_HOST = config.publicHost;
  env.PORT = config.port;
  env.HTTPS_MODE = updates.HTTPS_MODE;
  env.DOMAIN = updates.DOMAIN;
  env.TLS_CERT_FINGERPRINT = updates.TLS_CERT_FINGERPRINT;
  env.CSP_ENFORCE = updates.CSP_ENFORCE;

  for (const secretKey of SECRET_KEYS) {
    if (isUsableSecret(env[secretKey])) {
      continue;
    }

    env[secretKey] = secrets.values[secretKey];
  }

  return { content: envContent, values: secrets.values };
}

function openSetupDatabase(dbPath) {
  const Database = require('better-sqlite3');
  return new Database(dbPath);
}

function findExistingAdmin(db) {
  return db
    .prepare('SELECT username FROM users WHERE is_admin = 1')
    .get() || null;
}

// Derive the browser's credentials and insert the single admin. The caller
// owns the connection and decides when .env says the setup is complete, so a
// failure here leaves SETUP_COMPLETED untouched.
async function createAdminUser(db, { username, email, password, emailEnabled = false }) {
  const kdfSalt = newKdfSalt();
  const { authKey } = deriveCredentialsNode(password, kdfSalt, KDF_ITERATIONS);
  const hashedPassword = await hashPassword(authKey);

  // If email verification is enabled the account starts unverified and the
  // caller runs the OTP step; otherwise it is immediately verified.
  const emailVerified = emailEnabled ? 0 : 1;

  const result = db
    .prepare(`
      INSERT INTO users (
        username,
        email,
        password_hash,
        email_verified,
        is_admin,
        auth_scheme,
        kdf_salt,
        kdf_iterations
      )
      VALUES (?, ?, ?, ?, 1, 3, ?, ?)
    `)
    .run(
      normalizeUsername(username),
      String(email).trim().toLowerCase(),
      hashedPassword,
      emailVerified,
      kdfSalt,
      KDF_ITERATIONS,
    );

  const user = db
    .prepare(`
      SELECT
        id,
        username,
        email,
        email_verified,
        is_admin,
        is_active
      FROM users
      WHERE id = ?
    `)
    .get(Number(result.lastInsertRowid));

  if (!user) {
    throw new Error('Failed to retrieve newly created admin user');
  }

  return user;
}

// Undo a partially created admin (email delivery or verification failure), so
// the next attempt starts clean.
function removeAdminUser(db, userId) {
  db.transaction(() => {
    db.prepare('DELETE FROM email_verification_codes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  })();
}

module.exports = {
  DEFAULT_ENV_PATH,
  MIN_PASSWORD_LENGTH,
  MIN_USERNAME_LENGTH,
  isValidIPv4,
  isValidEmail,
  isValidDomain,
  normalizeUsername,
  validateUsername,
  validateEmail,
  validatePort,
  validatePassword,
  configureTls,
  applyEnvConfig,
  openSetupDatabase,
  findExistingAdmin,
  createAdminUser,
  removeAdminUser,
};
