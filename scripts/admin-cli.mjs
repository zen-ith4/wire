#!/usr/bin/env node
// Server-side admin commands (recovery and setup). Run on the server shell,
// with the same .env and DB as the app:
//
//   npm run admin -- list-users
//   npm run admin -- set-admin <username>          (recovery: no login needed)
//   npm run admin -- create-user <username> --email <email>
//   npm run admin -- delete-user <username>
//   npm run admin -- add-folder <path> [--name <display name>]
//   npm run admin -- invite create [--label <label>] [--max-uses <n>] [--expires <iso>]
//   npm run admin -- invite list
//   npm run admin -- invite revoke <id>
//   npm run admin -- registration-mode get
//   npm run admin -- registration-mode set <open|invite|closed>
//   npm run admin -- tls fingerprint [--json]
//   npm run admin -- tls connection-string [--origin <https origin>] [--json]
//   npm run admin -- tls backup --to <dir> [--yes]
//   npm run admin -- tls rotate --yes [--ip <ip>] [--allow-bad-clock]
//
// The tls commands are the exception to "same DB as the app": they only read
// and write tls/cert.pem + tls/key.pem and work without a database at all.
//
// Anyone who can run this already controls the server, so these commands
// take no web password. Every change is recorded in admin_audit_log with
// admin_id = NULL and details.source = "cli".
//
// The CLI calls the same service functions as the API. It contains no SQL
// of its own, and it never prints password hashes.

import { createRequire } from 'node:module';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import path from 'node:path';

const require = createRequire(import.meta.url);

require('dotenv').config({ path: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '.env') });

const tlsSetup = require('../utils/tlsSetup');
const connectionString = require('../utils/connectionString');

// Roadmap 10.4: the database/service modules are loaded LAZILY, only for
// non-tls commands (see loadServiceModules in main()). They transitively
// require config/constants.js, which fatals at import time when application
// secrets are missing — so importing them at the top made every `tls ...`
// command die with the KDF_FAKE_SALT_SECRET fatal even though tls commands
// touch only tls/cert.pem + tls/key.pem and need no database or secrets.
// Server startup validation is unchanged: the server entry point still
// imports config/constants directly. tlsSetup/connectionString import no
// application config, so the tls path stays importable with no .env at all.
let initDatabase;
let getDb;
let KDF_ITERATIONS;
let newKdfSalt;
let deriveCredentialsNode;
let hashPassword;
let validateNewFolderPath;
let recordAdminAction;
let userService;
let clockStatus;
let loadLastSeen;
let resetLastSeenInDb;
let totpService;
let fileService;
let registrationAdmin;
let REGISTRATION_MODES;
let isEmailEnabled;

function loadServiceModules() {
  ({ initDatabase, getDb } = require('../config/database'));
  ({ KDF_ITERATIONS, newKdfSalt, deriveCredentialsNode } = require('../utils/credentials'));
  ({ hashPassword } = require('../utils/password'));
  ({ validateNewFolderPath } = require('../utils/folderPolicy'));
  ({ recordAdminAction } = require('../services/adminAudit.service'));
  userService = require('../services/user.service');
  ({ clockStatus, loadLastSeen, resetLastSeenInDb } = require('../utils/clock'));
  totpService = require('../services/totp.service');
  fileService = require('../services/file.service');
  registrationAdmin = require('../services/registrationAdmin.service');
  ({ REGISTRATION_MODES } = require('../services/serverSettings.service'));
  ({ isEmailEnabled } = require('../services/email.service'));
}

const MIN_PASSWORD_LENGTH = 12;
const CLI_SOURCE = { source: 'cli' };

function fail(message, code = 1) {
  console.error(`Error: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

// One shared line reader for all prompts. Works in a terminal (input is not
// echoed) and with piped input. Lines that arrive before they are asked for
// are queued, so two prompts can be answered from one pipe. If input ends
// before an answer, the prompt resolves to '' (and the caller fails).
const lineQueue = [];
const lineWaiters = [];
let inputRl = null;
let inputEnded = false;

function ensureInput() {
  if (inputRl) return;

  const muted = new Writable({ write(_chunk, _enc, cb) { cb(); } });

  inputRl = readline.createInterface({
    input: process.stdin,
    output: process.stdin.isTTY ? muted : undefined,
    terminal: !!process.stdin.isTTY,
  });

  inputRl.on('line', (line) => {
    if (lineWaiters.length) lineWaiters.shift()(line);
    else lineQueue.push(line);
  });

  inputRl.on('close', () => {
    inputEnded = true;
    while (lineWaiters.length) lineWaiters.shift()('');
  });
}

function askHidden(question) {
  ensureInput();
  process.stdout.write(question);

  return new Promise((resolve) => {
    const done = (value) => {
      process.stdout.write('\n');
      resolve(value);
    };

    if (lineQueue.length) done(lineQueue.shift());
    else if (inputEnded) done('');
    else lineWaiters.push(done);
  });
}

function closeInput() {
  if (inputRl) inputRl.close();
  inputRl = null;
}

function findUserByName(username) {
  const user = userService.findUserByUsername(username);
  if (!user) fail(`No user named "${username}".`);
  return user;
}

function currentAdmin() {
  return getDb()
    .prepare('SELECT id, username FROM users WHERE is_admin = 1')
    .get() || null;
}

function cmdListUsers() {
  const rows = getDb()
    .prepare(`
      SELECT id, username, email, is_admin, is_active, auth_scheme, created_at
      FROM users
      ORDER BY id
    `)
    .all();

  console.log('id\tusername\temail\tadmin\tactive\tscheme\tcreated_at');
  for (const r of rows) {
    console.log([
      r.id,
      r.username,
      r.email || '-',
      r.is_admin ? 'yes' : 'no',
      r.is_active ? 'yes' : 'no',
      r.auth_scheme,
      r.created_at,
    ].join('\t'));
  }
}

function cmdSetAdmin(username) {
  const target = findUserByName(username);

  if (!target.is_active) {
    fail(`"${target.username}" is inactive. Activate the account first.`);
  }

  const previous = currentAdmin();

  if (previous && previous.id === target.id) {
    console.log(`"${target.username}" is already the admin. Nothing changed.`);
    return;
  }

  getDb().transaction(() => {
    if (previous) {
      userService.transferAdmin(previous.id, target.id);
    } else {
      // No admin at all (for example after a manual DB edit): just promote.
      getDb()
        .prepare('UPDATE users SET is_admin = 1 WHERE id = ? AND is_active = 1')
        .run(target.id);
    }

    recordAdminAction({
      adminId: null,
      action: 'transfer_admin',
      targetType: 'user',
      targetId: target.id,
      details: { ...CLI_SOURCE, from: previous ? previous.username : null, to: target.username },
    });
  })();

  console.log(previous
    ? `Admin role moved from "${previous.username}" (now a normal user) to "${target.username}".`
    : `"${target.username}" is now the admin.`);
}

async function cmdCreateUser(username, email) {
  // Roadmap 07.3: the address is only required while the email feature is on.
  if (!email && isEmailEnabled()) {
    fail('create-user needs --email <address> (the email feature is enabled).');
  }

  const password = await askHidden('Temporary password: ');
  const confirm = await askHidden('Repeat temporary password: ');
  closeInput();

  if (!password || !confirm) fail('Input ended before the password was entered twice.');
  if (password !== confirm) fail('Passwords do not match.');
  if (password.length < MIN_PASSWORD_LENGTH) {
    fail(`Temporary password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }

  // Same derivation the browser does for normal accounts (PBKDF2 + HKDF), so
  // the new account logs in like any other. It must change the password first.
  const kdfSalt = newKdfSalt();
  const { authKey } = deriveCredentialsNode(password, kdfSalt, KDF_ITERATIONS);

  try {
    const user = await userService.createUser(
      username,
      email,
      { authKey, kdfSalt, kdfIterations: KDF_ITERATIONS },
      false
    );

    recordAdminAction({
      adminId: null,
      action: 'create_user',
      targetType: 'user',
      targetId: user.id,
      details: { ...CLI_SOURCE, username: user.username },
    });

    console.log(`Created user "${user.username}" (id ${user.id}). They must change the password at first login.`);
  } catch (err) {
    fail(err.message);
  }
}

function cmdDeleteUser(username) {
  const target = findUserByName(username);

  if (target.is_admin) {
    fail(`"${target.username}" is the admin. Run "set-admin <another user>" first.`);
  }

  const { groupChanges } = getDb().transaction(() => {
    const result = userService.deleteUser(target.id);
    recordAdminAction({
      adminId: null,
      action: 'delete_user',
      targetType: 'user',
      targetId: target.id,
      details: {
        ...CLI_SOURCE,
        username: target.username,
        groups_changed: result.groupChanges.map(g => ({
          group_id: g.groupId,
          group_deleted: g.groupDeleted,
          successor_id: g.successorId,
        })),
      },
    });
    return result;
  })();

  console.log(`Deleted "${target.username}".${groupChanges.length ? ` Changed ${groupChanges.length} group(s).` : ''}`);
}

function cmdAddFolder(folderPath, displayName) {
  const checked = validateNewFolderPath(folderPath);
  if (!checked.ok) fail(checked.message);

  const name = displayName || path.basename(checked.realPath);

  try {
    getDb().transaction(() => {
      const info = fileService.createFolder(checked.realPath, name, null);
      recordAdminAction({
        adminId: null,
        action: 'create_folder',
        targetType: 'folder',
        targetId: Number(info.lastInsertRowid),
        details: { ...CLI_SOURCE, path: checked.realPath, display_name: name },
      });
    })();
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT' || err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      fail('That folder is already shared.');
    }
    throw err;
  }

  console.log(`Shared "${checked.realPath}" as "${name}".`);
}

function cmdClockStatus() {
  const s = clockStatus();
  const iso = (ms) => (ms > 0 ? new Date(ms).toISOString() : '(none)');
  console.log(`raw: ${iso(s.rawMs)} (${s.rawMs})`);
  console.log(`effective: ${iso(s.effectiveMs)} (${s.effectiveMs})`);
  console.log(`last_seen: ${iso(s.lastSeenMs)} (${s.lastSeenMs})`);
  console.log(`behind_by_ms: ${s.behindMs}`);
  console.log(`ahead_by_ms: ${s.aheadMs}`);
}

function cmdClockResetLastSeen(flags) {
  if (flags.yes !== true) {
    fail('clock reset-last-seen needs --yes (it moves last_seen, possibly backwards).');
  }
  const to = flags.to;
  if (typeof to !== 'string' || !to) {
    fail('clock reset-last-seen needs --to <iso|now>.');
  }
  const toMs = to === 'now' ? Date.now() : Date.parse(to);
  if (!Number.isFinite(toMs) || toMs < 0) {
    fail(`clock reset-last-seen: cannot parse --to ${JSON.stringify(to)} (expected an ISO timestamp or "now").`);
  }
  const db = getDb();
  const previous = loadLastSeen(db);
  resetLastSeenInDb(db, toMs);
  recordAdminAction({
    adminId: null,
    action: 'clock_reset_last_seen',
    targetType: 'server_clock',
    targetId: 1,
    details: { ...CLI_SOURCE, from_last_seen: previous, to_last_seen: Math.floor(toMs) },
  });
  console.log(`last_seen reset from ${previous} to ${Math.floor(toMs)} (${new Date(toMs).toISOString()}). Restart the server after fixing the OS clock if it was stuck.`);
}

function cmdTotpReset(username, flags) {
  if (flags.yes !== true) {
    fail('totp reset needs --yes (it clears the account\'s TOTP and recovery codes).');
  }
  const user = findUserByName(username);
  if (!user) fail(`No user named "${username}".`);
  const result = totpService.resetTotpForUser(user.id);
  recordAdminAction({
    adminId: null,
    action: 'totp_reset',
    targetType: 'user',
    targetId: user.id,
    details: { ...CLI_SOURCE, username: user.username, was_totp: result.wasTotp, was_email_2fa: result.wasEmail },
  });
  console.log(`TOTP reset for "${user.username}": two-factor authentication cleared (sessions revoked). The user can sign in with their password and re-enroll.`);
}

/* =========================================================
 * Roadmap 07.3: registration invites + registration mode
 * ========================================================= */

function requireAdminAccount() {
  const admin = currentAdmin();
  if (!admin) {
    fail('No admin account exists yet. Finish first-run setup (or "set-admin <username>") and try again.');
  }
  return admin;
}

function publicOriginFromFlags(flags) {
  const raw = typeof flags.origin === 'string' && flags.origin
    ? flags.origin
    : process.env.PUBLIC_BASE_URL || process.env.CLIENT_URL || null;
  if (!raw) return null;
  try {
    return connectionString.normalizeConnectionOrigin(String(raw).trim().replace(/\/+$/, ''));
  } catch (err) {
    fail(`cannot use the public origin ${JSON.stringify(String(raw))}: ${err.message}`);
  }
}

function cmdInviteCreate(flags) {
  const admin = requireAdminAccount();

  const maxUses = flags['max-uses'] === undefined ? 1 : Number(flags['max-uses']);
  if (!Number.isInteger(maxUses) || maxUses < 1) {
    fail('invite create: --max-uses must be a positive integer.');
  }

  let expiresAtMs = null;
  if (flags.expires !== undefined) {
    if (typeof flags.expires !== 'string' || !flags.expires) {
      fail('invite create: --expires needs an ISO-8601 timestamp.');
    }
    expiresAtMs = Date.parse(flags.expires);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs < 0) {
      fail(`invite create: cannot parse --expires ${JSON.stringify(flags.expires)} (expected an ISO timestamp).`);
    }
  }

  const label = typeof flags.label === 'string' && flags.label ? flags.label : null;

  // Resolve the deployment mode and public origin BEFORE creating the invite:
  // in self-signed mode a missing origin is a usage error, and it must not
  // leave a freshly created (and already printed) invite behind.
  let tlsMode = null;
  try {
    tlsMode = tlsSetup.detectTlsMode();
  } catch (err) {
    console.log(`warning: could not inspect the TLS certificate: ${err.message}`);
  }
  const origin = publicOriginFromFlags(flags);
  if (tlsMode && tlsMode.selfSigned && !origin) {
    fail('invite create: this server uses a self-signed certificate, so the invite link must include the server fingerprint and needs an origin. Pass --origin <https://host[:port]> (or set PUBLIC_BASE_URL).');
  }

  let invite;
  try {
    invite = registrationAdmin.createInviteAsAdmin({
      adminId: null,
      createdBy: admin.id,
      label,
      maxUses,
      expiresAtMs,
      source: CLI_SOURCE,
    });
  } catch (err) {
    fail(err.message);
  }

  console.log(`Created invite #${invite.id}${invite.label ? ` "${invite.label}"` : ''} (max uses ${invite.max_uses}, uses 0${invite.expires_at ? `, expires ${new Date(invite.expires_at).toISOString()}` : ''}).`);
  console.log(`  code: ${invite.code}`);

  // Roadmap 10.3: on a self-signed deployment the invite link also carries the
  // SPKI pin, so the new member's FIRST connection shows no certificate
  // warning. On a domain (public-CA) deployment there is no pin to add.
  let link;
  if (tlsMode && tlsMode.selfSigned) {
    link = connectionString.buildConnectionString({
      origin,
      pin: tlsMode.spki.base64,
      invite: invite.code,
    });
  } else {
    link = `${origin || ''}/#invite=${invite.code}`;
  }
  console.log(`  link: ${link}`);
  if (tlsMode && tlsMode.selfSigned) {
    const readable = connectionString.formatReadableSpkiPin(tlsMode.spki.base64);
    console.log('  the link carries the server fingerprint, so Electron clients pin it on the first connection.');
    console.log(`  server fingerprint: ${readable.lines[0]}`);
    console.log(`                      ${readable.lines[1]}`);
  }
  console.log('The code is shown ONLY once; only its SHA-256 hash is stored. Copy it now.');
}

function isoOrNone(ms) {
  return ms ? new Date(ms).toISOString() : '(never)';
}

function cmdInviteList() {
  const invites = registrationAdmin.listInvitesForAdmin();

  if (invites.length === 0) {
    console.log('No invites.');
    return;
  }

  for (const invite of invites) {
    const state = invite.revoked_at
      ? 'revoked'
      : invite.uses >= invite.max_uses
        ? 'used up'
        : 'active';
    console.log(
      `#${invite.id}  ${state}  uses ${invite.uses}/${invite.max_uses}` +
      `  created ${invite.created_at} by ${invite.created_by_username || invite.created_by}` +
      `  expires ${isoOrNone(invite.expires_at)}` +
      `  revoked ${isoOrNone(invite.revoked_at)}` +
      `  label ${invite.label ? JSON.stringify(invite.label) : '(none)'}`
    );
  }

  console.log('Codes are not recoverable: only hashes are stored.');
}

function cmdInviteRevoke(id) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    fail('invite revoke needs a numeric invite id (see "invite list").');
  }

  try {
    const invite = registrationAdmin.revokeInviteAsAdmin({
      adminId: null,
      id: numeric,
      source: CLI_SOURCE,
    });
    console.log(`Revoked invite #${invite.id}. Registrations using it are refused from now on.`);
  } catch (err) {
    fail(err.message);
  }
}

function cmdRegistrationModeGet() {
  const status = registrationAdmin.getRegistrationStatus();
  console.log(`registration_mode: ${status.registration_mode}`);
  console.log(`allowed: ${status.registration_modes.join(', ')}`);
}

function cmdRegistrationModeSet(mode) {
  if (!mode) {
    fail(`registration-mode set needs a mode (${REGISTRATION_MODES.join('|')}).`);
  }

  try {
    const result = registrationAdmin.setRegistrationModeAsAdmin({
      adminId: null,
      mode,
      source: CLI_SOURCE,
    });
    console.log(`registration_mode: ${result.from} -> ${result.to}`);
  } catch (err) {
    fail(err.message);
  }
}

// ---------------------------------------------------------------------------
// TLS commands (roadmap 10.1). These never open the database and never need
// the server running: they only read/write tls/cert.pem + tls/key.pem.
// ---------------------------------------------------------------------------

function tlsFingerprintText(info) {
  const lines = [];
  lines.push(`tls directory: ${info.tlsDir}`);
  lines.push(`certificate:   ${info.certPath}`);
  lines.push('');
  lines.push('SPKI pin (SHA-256 of the public key - stable across certificate renewals;');
  lines.push('this is the value the Electron client will pin in roadmap 10.2):');
  lines.push(`  ${info.spki.base64}`);
  lines.push(`  ${info.spki.hex}`);
  lines.push('');
  lines.push('Certificate SHA-256 (what a browser certificate dialog shows; changes on');
  lines.push('every renewal even when the key - and the SPKI pin - stays the same):');
  lines.push(`  ${info.certFingerprint}`);
  lines.push('');
  lines.push(`subject alternative names: ${info.subjectAltNames.map((s) => `${s.type}:${s.value}`).join(', ') || '(none)'}`);
  lines.push(`valid: ${info.notBefore} .. ${info.notAfter}${info.expired ? '  (EXPIRED)' : ''}`);
  if (info.notYetValid) {
    lines.push('warning: the system clock is earlier than notBefore - the certificate itself is valid; set the OS clock');
  }
  lines.push(`private key: ${info.keyPath}${info.keyPresent ? '' : ' (MISSING)'}${info.keyMode !== null ? ` mode ${info.keyMode.toString(8).padStart(4, '0')}` : ''}`);
  if (info.keyMatchesCert === false) lines.push('private key DOES NOT MATCH the certificate');
  for (const warning of info.warnings) lines.push(`warning: ${warning}`);
  return lines.join('\n');
}

function cmdTlsFingerprint(flags) {
  let info;
  try {
    info = tlsSetup.inspectTls();
  } catch (err) {
    fail(err.message);
  }

  if (flags.json) {
    console.log(JSON.stringify({
      tlsDir: info.tlsDir,
      certPath: info.certPath,
      keyPath: info.keyPath,
      spkiPin: info.spki.base64,
      spkiPinHex: info.spki.hex,
      certFingerprintSha256: info.certFingerprint,
      subjectAltNames: info.subjectAltNames,
      notBefore: info.notBefore,
      notAfter: info.notAfter,
      expired: info.expired,
      notYetValid: info.notYetValid,
      keyPresent: info.keyPresent,
      keyMode: info.keyMode === null ? null : info.keyMode.toString(8),
      keyMatchesCert: info.keyMatchesCert,
      warnings: info.warnings,
    }, null, 2));
    return;
  }

  console.log(tlsFingerprintText(info));
}

function cmdTlsConnectionString(flags) {
  let mode;
  try {
    mode = tlsSetup.detectTlsMode();
  } catch (err) {
    fail(err.message);
  }
  if (mode.mode === 'unknown') {
    fail(`cannot build a connection string: ${mode.warning || 'the certificate could not be read'}`);
  }

  const origin = publicOriginFromFlags(flags);
  if (!origin) {
    fail('tls connection-string needs --origin <https://host[:port]> (or PUBLIC_BASE_URL) because this machine cannot know the address clients use.');
  }

  const pin = mode.selfSigned ? mode.spki.base64 : null;
  let value;
  try {
    value = pin ? connectionString.buildConnectionString({ origin, pin }) : origin;
  } catch (err) {
    fail(err.message);
  }
  const readable = pin ? connectionString.formatReadableSpkiPin(pin) : null;

  if (flags.json) {
    console.log(JSON.stringify({
      tlsDir: mode.tlsDir,
      mode: mode.mode,
      selfSigned: mode.selfSigned,
      origin,
      connectionString: value,
      spkiPin: pin,
      spkiPinHex: pin ? readable.hex : null,
      spkiPinReadable: pin ? readable.lines : null,
      certFingerprintSha256: mode.certFingerprint,
      subjectAltNames: mode.subjectAltNames,
      warnings: mode.warning ? [mode.warning] : [],
    }, null, 2));
    return;
  }

  const lines = [];
  lines.push('Connection string (not a secret - share it in person or by QR):');
  lines.push(`  ${value}`);
  if (pin) {
    lines.push('  It contains the SPKI pin, so the Electron client expects no certificate warning');
    lines.push('  on the first connection. Add an invite with "invite create".');
    lines.push('');
    lines.push('Readable server fingerprint (compare through a second channel - a');
    lines.push('connection string delivered over a tampered channel defeats the pin):');
    lines.push(`  ${readable.lines[0]}`);
    lines.push(`  ${readable.lines[1]}`);
  } else {
    lines.push('  This deployment uses a publicly trusted certificate (domain mode), so there');
    lines.push('  is no pin to advertise. Browsers and Electron verify it normally.');
  }
  lines.push('');
  if (mode.certFingerprint) {
    lines.push('Certificate SHA-256 (what a browser certificate dialog shows; changes on');
    lines.push('every renewal even when the key - and the SPKI pin - stays the same):');
    lines.push(`  ${mode.certFingerprint}`);
    lines.push('');
  } else {
    lines.push('Certificate: not present in the TLS directory (Caddy-managed domain certificate).');
    lines.push('');
  }
  lines.push(`mode: ${mode.mode}${mode.selfSigned ? ' (self-signed; pinning enabled)' : ' (public CA; no pin)'}`);
  for (const warning of mode.warning ? [mode.warning] : []) lines.push(`warning: ${warning}`);
  console.log(lines.join('\n'));
}

function cmdTlsBackup(flags) {
  if (!flags.to || flags.to === true) {
    fail('tls backup needs --to <dir>.');
  }

  let result;
  try {
    result = tlsSetup.backupTls({ to: flags.to, yes: flags.yes === true });
  } catch (err) {
    fail(err.message);
  }

  console.log(`Copied the TLS files to: ${result.to}`);
  console.log(`  ${result.certPath}`);
  console.log(`  ${result.keyPath} (mode 0600)`);
  for (const warning of result.warnings) console.log(`warning: ${warning}`);
  console.log('');
  console.log('SENSITIVE: key.pem is the server\'s private key. Anyone who has it can');
  console.log('impersonate this server to every client until the key is rotated. Keep the');
  console.log('backup on encrypted media and treat it like a password - it is not a');
  console.log('"public certificate" file.');
}

async function cmdTlsRotate(flags) {
  if (flags.yes !== true) {
    console.error('tls rotate archives the current private key and certificate and generates a');
    console.error('NEW key pair. Every client that has pinned the current SPKI fingerprint will');
    console.error('have to pin the new one, and Caddy must be reloaded to serve the new files.');
    console.error('This command does not restart Caddy or the server itself.');
    fail('rotation needs --yes to confirm.');
  }

  let ip = typeof flags.ip === 'string' ? flags.ip : null;
  let previous = null;
  if (!ip) {
    // Take the address the current certificate was issued for, so a plain
    // `tls rotate --yes` keeps working for an installed server.
    try {
      previous = tlsSetup.inspectTls();
      const ips = previous.subjectAltNames
        .filter((s) => s.type === 'IP Address' && s.value !== '127.0.0.1');
      ip = ips.length ? ips[0].value : null;
    } catch (_err) {
      ip = null;
    }
    if (!ip) fail('tls rotate needs --ip <ip> because there is no existing certificate to take the address from.');
  }

  let result;
  try {
    result = await tlsSetup.rotateTls(ip, {
      yes: true,
      allowClockOverride: flags['allow-bad-clock'] === true,
    });
  } catch (err) {
    fail(err.message);
  }

  if (result.archiveDir) {
    console.log(`Archived the previous key and certificate to: ${result.archiveDir}`);
    for (const file of result.archived) console.log(`  ${file}`);
  } else {
    console.log('There was no previous key/certificate to archive.');
  }
  console.log('');
  if (previous) {
    console.log('Previous SPKI pin (NO LONGER VALID):');
    console.log(`  ${previous.spki.base64}`);
  }
  console.log('New SPKI pin (pin this on every client that pinned the old key):');
  console.log(`  ${result.spki.base64}`);
  console.log(`  ${result.spki.hex}`);
  console.log('');
  console.log('New certificate SHA-256 (browser certificate dialogs):');
  console.log(`  ${result.fingerprint}`);
  console.log('');
  console.log('WARNING: every pinned client must pin the new SPKI fingerprint again.');
  console.log('Reload Caddy now so it serves the new files (for example');
  console.log('"systemctl reload caddy"). This command did not restart anything.');
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [command, arg, arg2] = positional;

  if (!command || command === 'help') {
    console.log(`Usage: npm run admin -- <command>

  list-users
  set-admin <username>
  create-user <username> [--email <address>]   (email required while the email feature is ON)
  delete-user <username>
  add-folder <path> [--name <display name>]
  clock status
  clock reset-last-seen --to <iso|now> --yes
  totp reset <username> --yes
  tls fingerprint [--json]
  tls connection-string [--origin <https origin>] [--json]
  tls backup --to <dir> [--yes]
  tls rotate --yes [--ip <ip>] [--allow-bad-clock]
  invite create [--label <label>] [--max-uses <n>] [--expires <iso>]
  invite list
  invite revoke <id>
  registration-mode get
  registration-mode set <open|invite|closed>`);
    return;
  }

  // TLS commands work on plain files: no database, no running server, so they
  // are handled before initDatabase() (which would create/open the DB).
  if (command === 'tls') {
    if (arg === 'fingerprint') return cmdTlsFingerprint(flags);
    if (arg === 'connection-string') return cmdTlsConnectionString(flags);
    if (arg === 'backup') return cmdTlsBackup(flags);
    if (arg === 'rotate') return cmdTlsRotate(flags);
    fail('tls needs a subcommand: fingerprint [--json] | connection-string [--origin <https origin>] [--json] | backup --to <dir> [--yes] | rotate --yes [--ip <ip>].');
  }

  // Everything below this point needs the database (and therefore the full
  // application config, including its startup secret checks).
  loadServiceModules();
  initDatabase();

  switch (command) {
    case 'list-users':
      return cmdListUsers();
    case 'set-admin':
      if (!arg) fail('set-admin needs a username.');
      return cmdSetAdmin(arg);
    case 'create-user':
      if (!arg) fail('create-user needs a username.');
      return cmdCreateUser(arg, flags.email);
    case 'delete-user':
      if (!arg) fail('delete-user needs a username.');
      return cmdDeleteUser(arg);
    case 'add-folder':
      if (!arg) fail('add-folder needs a path.');
      return cmdAddFolder(arg, typeof flags.name === 'string' ? flags.name : null);
    case 'totp':
      if (arg !== 'reset') fail('totp needs a subcommand: reset <username> --yes.');
      if (!arg2) fail('totp reset needs a username.');
      return cmdTotpReset(arg2, flags);
    case 'clock':
      if (arg === 'status') return cmdClockStatus();
      if (arg === 'reset-last-seen') return cmdClockResetLastSeen(flags);
      fail('clock needs a subcommand: status | reset-last-seen --to <iso|now> --yes.');
    case 'invite':
      if (arg === 'create') return cmdInviteCreate(flags);
      if (arg === 'list') return cmdInviteList();
      if (arg === 'revoke') {
        if (!arg2) fail('invite revoke needs an invite id.');
        return cmdInviteRevoke(arg2);
      }
      fail('invite needs a subcommand: create [--label --max-uses --expires] | list | revoke <id>.');
    case 'registration-mode':
      if (arg === 'get') return cmdRegistrationModeGet();
      if (arg === 'set') return cmdRegistrationModeSet(arg2);
      fail('registration-mode needs a subcommand: get | set <open|invite|closed>.');
    default:
      fail(`Unknown command "${command}". Run "npm run admin -- help".`);
  }
}

main().catch((err) => fail(err.message || String(err)));
