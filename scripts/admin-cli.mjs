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

const { initDatabase, getDb } = require('../config/database');
const { KDF_ITERATIONS, newKdfSalt, deriveCredentialsNode } = require('../utils/credentials');
const { hashPassword } = require('../utils/password');
const { validateNewFolderPath } = require('../utils/folderPolicy');
const { recordAdminAction } = require('../services/adminAudit.service');
const userService = require('../services/user.service');
const { clockStatus, loadLastSeen, resetLastSeenInDb } = require('../utils/clock');
const totpService = require('../services/totp.service');
const fileService = require('../services/file.service');
const registrationAdmin = require('../services/registrationAdmin.service');
const { REGISTRATION_MODES } = require('../services/serverSettings.service');
const { isEmailEnabled } = require('../services/email.service');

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
  console.log(`  link: /#invite=${invite.code}`);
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
  invite create [--label <label>] [--max-uses <n>] [--expires <iso>]
  invite list
  invite revoke <id>
  registration-mode get
  registration-mode set <open|invite|closed>`);
    return;
  }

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
