// scripts/tui/lib/admin-ops.mjs
//
// The state-changing operations the admin screens perform, kept in one
// place so every path is auditable and mirrors scripts/admin-cli.mjs:
//
//   set-admin <user>          transfer the single site admin
//   create-user <user>        temporary password, must change at login
//   delete-user <user>        refuses the current admin
//   add-folder <path>         validateNewFolderPath + createFolder
//   clock reset-last-seen     moves last_seen, backwards allowed, audited
//   reports                   list + dismiss (services/report.service.js);
//                             the dismissal's report_dismissed audit row is
//                             written inside the service's own transaction
//
// Every mutation runs in the same transaction as its recordAdminAction row,
// with adminId null and details.source = "tui" (the CLI writes "cli").
//
// The module takes its dependencies as arguments so tests can drive it
// against a temporary database without touching the process-wide services.

import path from 'node:path';

export const MIN_PASSWORD_LENGTH = 12;
export const TUI_SOURCE = Object.freeze({ source: 'tui' });

export class AdminError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AdminError';
  }
}

function fail(message) {
  throw new AdminError(message);
}

// Used before first-run setup has produced a schema: every action reports
// why instead of crashing the screen.
export function unavailableOps() {
  const unavailable = () => fail('The database is not ready (first-run setup has not completed).');
  return {
    listUsers: unavailable,
    listFolders: unavailable,
    listAudit: unavailable,
    listReports: unavailable,
    clockStatus: unavailable,
    setAdmin: unavailable,
    createUser: async () => unavailable(),
    deleteUser: unavailable,
    addFolder: unavailable,
    resetLastSeen: unavailable,
    dismissReport: unavailable,
  };
}

// Same query as the CLI's list-users, so both views agree on every column.
export function listUsersForAdmin(db) {
  return db
    .prepare(`
      SELECT id, username, email, is_admin, is_active, auth_scheme, created_at
      FROM users
      ORDER BY id
    `)
    .all();
}

export function createAdminOps({
  db,
  userService,
  fileService,
  audit,
  clock,
  folderPolicy,
  credentials,
  reports,
} = {}) {
  function currentAdmin() {
    return db.prepare('SELECT id, username FROM users WHERE is_admin = 1').get() || null;
  }

  function findUserByName(username) {
    const user = userService.findUserByUsername(username);
    if (!user) fail(`No user named "${username}".`);
    return user;
  }

  return {
    listUsers() {
      return listUsersForAdmin(db);
    },

    listFolders() {
      return fileService.listAllFolders();
    },

    listAudit({ limit = 50, beforeId = null } = {}) {
      return audit.listAdminAudit({ limit, beforeId });
    },

    // Reports (R4.2/D4): the list is the service's own admin query (LEFT
    // JOINs so deleted accounts still render); dismissal runs inside the
    // service's transaction, which writes the report_dismissed audit row.
    // The TUI has no session user, so adminId is null like every other TUI
    // mutation. A report the sweeper already took out is an error, not a
    // silent no-op — the screen shows why the row vanished.
    listReports({ limit = 100 } = {}) {
      return reports.listReports({ limit });
    },

    dismissReport(reportId) {
      const removed = reports.dismissReport({ reportId, adminId: null });
      if (!removed) fail(`Report #${reportId} no longer exists (swept or already dismissed).`);
      return { message: `Dismissed report #${reportId}.` };
    },

    clockStatus() {
      return clock.clockStatus();
    },

    setAdmin(username) {
      const target = findUserByName(username);

      if (!target.is_active) {
        fail(`"${target.username}" is inactive. Activate the account first.`);
      }

      const previous = currentAdmin();
      if (previous && previous.id === target.id) {
        return { changed: false, message: `"${target.username}" is already the admin.` };
      }

      db.transaction(() => {
        if (previous) {
          userService.transferAdmin(previous.id, target.id);
        } else {
          db.prepare('UPDATE users SET is_admin = 1 WHERE id = ? AND is_active = 1').run(target.id);
        }

        audit.recordAdminAction({
          adminId: null,
          action: 'transfer_admin',
          targetType: 'user',
          targetId: target.id,
          details: { ...TUI_SOURCE, from: previous ? previous.username : null, to: target.username },
        });
      })();

      return {
        changed: true,
        message: previous
          ? `Admin role moved from "${previous.username}" to "${target.username}".`
          : `"${target.username}" is now the admin.`,
      };
    },

    async createUser({ username, email, password }) {
      if (!username) fail('Username is required.');
      if (!email) fail('Email is required.');
      if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
        fail(`Temporary password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      }

      // Same derivation the browser does for normal accounts, so the new
      // account logs in like any other and must change the password first.
      const kdfSalt = credentials.newKdfSalt();
      const { authKey } = credentials.deriveCredentialsNode(password, kdfSalt, credentials.KDF_ITERATIONS);

      let user;
      try {
        user = await userService.createUser(
          username,
          email,
          { authKey, kdfSalt, kdfIterations: credentials.KDF_ITERATIONS },
          false,
        );
      } catch (error) {
        fail(error?.message ?? String(error));
      }

      audit.recordAdminAction({
        adminId: null,
        action: 'create_user',
        targetType: 'user',
        targetId: user.id,
        details: { ...TUI_SOURCE, username: user.username },
      });

      return {
        user,
        message: `Created "${user.username}" (id ${user.id}). They must change the password at first login.`,
      };
    },

    deleteUser(username) {
      const target = findUserByName(username);

      if (target.is_admin) {
        fail(`"${target.username}" is the admin. Transfer the admin role first.`);
      }

      const { groupChanges } = db.transaction(() => {
        const result = userService.deleteUser(target.id);
        audit.recordAdminAction({
          adminId: null,
          action: 'delete_user',
          targetType: 'user',
          targetId: target.id,
          details: {
            ...TUI_SOURCE,
            username: target.username,
            groups_changed: result.groupChanges.map((g) => ({
              group_id: g.groupId,
              group_deleted: g.groupDeleted,
              successor_id: g.successorId,
            })),
          },
        });
        return result;
      })();

      return {
        message: `Deleted "${target.username}".${groupChanges.length ? ` Changed ${groupChanges.length} group(s).` : ''}`,
      };
    },

    addFolder({ folderPath, name = null }) {
      const checked = folderPolicy.validateNewFolderPath(folderPath);
      if (!checked.ok) fail(checked.message);

      const displayName = name || path.basename(checked.realPath);

      try {
        db.transaction(() => {
          const info = fileService.createFolder(checked.realPath, displayName, null);
          audit.recordAdminAction({
            adminId: null,
            action: 'create_folder',
            targetType: 'folder',
            targetId: Number(info.lastInsertRowid),
            details: { ...TUI_SOURCE, path: checked.realPath, display_name: displayName },
          });
        })();
      } catch (error) {
        if (error?.code === 'SQLITE_CONSTRAINT' || error?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          fail('That folder is already shared.');
        }
        fail(error?.message ?? String(error));
      }

      return { message: `Shared "${checked.realPath}" as "${displayName}".` };
    },

    resetLastSeen(toMs) {
      const value = Number(toMs);
      if (!Number.isFinite(value) || value < 0) {
        fail('Cannot parse the target time (expected an ISO timestamp or "now").');
      }

      const previous = clock.loadLastSeen(db);
      clock.resetLastSeenInDb(db, value);

      // The TUI is a long-lived process with its own clock flusher (it calls
      // initDatabase). Adopt the value just written or the next flush would
      // persist the pre-reset time and silently undo this.
      clock.reanchorFromDb?.(db);

      audit.recordAdminAction({
        adminId: null,
        action: 'clock_reset_last_seen',
        targetType: 'server_clock',
        targetId: 1,
        details: { ...TUI_SOURCE, from_last_seen: previous, to_last_seen: Math.floor(value) },
      });

      return {
        from: previous,
        to: Math.floor(value),
        message: `last_seen reset from ${previous} to ${Math.floor(value)} (${new Date(value).toISOString()}).`,
      };
    },
  };
}