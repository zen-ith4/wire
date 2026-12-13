// services/registrationAdmin.service.js
//
// Roadmap 07.3: admin-facing orchestration for registration invites and the
// registration mode. Each function changes the database and writes its
// admin_audit_log row inside ONE transaction, so an invite can never exist
// (or a mode change take effect) without its audit entry.
//
// The audit rows never contain an invite code: only the invite id, its
// label and its limits. recordAdminAction() additionally strips any
// secret-looking key, so a code could not be stored even by mistake.
//
// CLI callers pass adminId = null (the documented convention) and spread
// CLI_SOURCE into `source`; API callers pass the acting admin's id.

const { getDb } = require('../config/database');
const { recordAdminAction } = require('./adminAudit.service');
const inviteService = require('./invite.service');
const serverSettings = require('./serverSettings.service');

/**
 * Create an invite for the admin. Returns { id, label, max_uses,
 * expires_at, code } — `code` is the ONLY time the plaintext code exists
 * outside the caller's response; it is never stored or logged.
 */
function createInviteAsAdmin({
  adminId = null,
  createdBy,
  label = null,
  maxUses = 1,
  expiresAtMs = null,
  source = null,
} = {}) {
  const db = getDb();

  return db.transaction(() => {
    const invite = inviteService.createInvite({
      adminUserId: createdBy,
      label,
      maxUses,
      expiresAtMs,
    });

    recordAdminAction({
      adminId,
      action: 'invite_create',
      targetType: 'invite',
      targetId: invite.id,
      details: {
        ...(source || {}),
        label: invite.label,
        max_uses: invite.max_uses,
        expires_at: invite.expires_at,
      },
    });

    return invite;
  })();
}

/** Revoke an invite. `id` is the invite id, never the code. */
function revokeInviteAsAdmin({ adminId = null, id, source = null } = {}) {
  const db = getDb();

  return db.transaction(() => {
    const invite = inviteService.revokeInvite(id);

    recordAdminAction({
      adminId,
      action: 'invite_revoke',
      targetType: 'invite',
      targetId: invite.id,
      details: {
        ...(source || {}),
        label: invite.label,
        uses: invite.uses,
        max_uses: invite.max_uses,
      },
    });

    return invite;
  })();
}

function listInvitesForAdmin() {
  return inviteService.listInvites();
}

/** Current mode plus the state the admin UI needs to explain it. */
function getRegistrationStatus() {
  return {
    registration_mode: serverSettings.getRegistrationMode(),
    registration_modes: serverSettings.REGISTRATION_MODES.slice(),
  };
}

/** Change the registration mode (audited with from/to). */
function setRegistrationModeAsAdmin({
  adminId = null,
  mode,
  source = null,
} = {}) {
  const db = getDb();

  return db.transaction(() => {
    const from = serverSettings.getRegistrationMode();

    serverSettings.setRegistrationMode(mode);

    recordAdminAction({
      adminId,
      action: 'registration_mode_set',
      targetType: 'server_settings',
      targetId: 1,
      details: { ...(source || {}), from, to: mode },
    });

    return { from, to: mode };
  })();
}

module.exports = {
  createInviteAsAdmin,
  revokeInviteAsAdmin,
  listInvitesForAdmin,
  getRegistrationStatus,
  setRegistrationModeAsAdmin,
};