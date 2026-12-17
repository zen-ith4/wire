import { api } from '../core/api.js';
import { ICONS } from '../icons.js';
import { showToast, emptyState, loadingState, escapeHtml } from '../core/utils.js';
import { getCurrentUser } from '../core/auth.js';   // to protect self-deletion
import { showConfirm } from '../ui/confirm.js';
import { avatarHtml } from '../ui/avatar.js';
import { claimRender } from '../core/view-session.js';
import { deriveCredentials, generateKdfSalt, KDF_ITERATIONS } from '../crypto/credentials.js';
import { registerActions } from '../ui/actions.js';
import { MIN_PASSWORD_LENGTH, deriveOwnAuthKey } from '../crypto/account-kdf.js';
// R4.2: the report reason labels live with the report dialog; the
// admin list renders the same labels for the same reason values.
import { REPORT_REASONS, reportReasonLabel } from '../chat/report-user.js';

// Wording mirror of REPORT_RETENTION_DAYS in
// services/report.service.js — the server enforces the actual sweep,
// this only tells the admin what to expect on screen.
const REPORT_RETENTION_DAYS_TEXT = '30 days';

/* ==================== USERS ==================== */
export async function renderAdminUsers() {
  const isCurrent = claimRender('admin-users');
  if (!isCurrent()) return;

  const main = document.getElementById('content-area');
  main.innerHTML = `<div class="card">${loadingState()}</div>`;

  try {
    const users = await api('/api/admin/users');
    if (!isCurrent()) return;

    // Usernames stay out of HTML attributes (CSP/escape rules): look them up by id.
    const usernameById = new Map(users.map((u) => [Number(u.id), u.username]));

    const currentUser = getCurrentUser();

    let rows = users.map(u => {
      const isSelf = !!currentUser && Number(u.id) === Number(currentUser.id);

      // The signed-in admin can neither delete nor demote themselves.
      // (The backend enforces this too; this just avoids offering it.)
      // Only one admin exists, so the role moves by transfer: the current
      // admin hands it to another user and becomes a normal user.
      const actions = isSelf
        ? '<span class="text-muted">You (admin)</span>'
        : `<div class="u-inline-flex-gap8">
            <button class="btn btn-sm" data-transfer-admin="${Number(u.id)}">Transfer admin role</button>
            <button class="btn btn-danger btn-sm" data-delete-user="${Number(u.id)}">Delete</button>
          </div>`;

      // F12: where this account is in the credential migration.
      let signIn;
      if (Number(u.auth_scheme) === 2) {
        signIn = u.must_change_password
          ? '<span class="badge"><span class="badge-dot"></span>Must change password</span>'
          : '<span class="badge badge-green"><span class="badge-dot"></span>Upgraded</span>';
      } else if (u.legacy_login_closed) {
        signIn = '<span class="badge"><span class="badge-dot"></span>Legacy login closed</span>';
      } else {
        signIn = '<span class="badge"><span class="badge-dot"></span>Not upgraded yet</span>';
      }

      let legacyAction = '';
      if (!isSelf && Number(u.auth_scheme) !== 2) {
        legacyAction = u.legacy_login_closed
          ? `<button class="btn btn-sm" data-legacy-toggle="${Number(u.id)}" data-legacy-close="0">Reopen legacy login</button>`
          : `<button class="btn btn-sm" data-legacy-toggle="${Number(u.id)}" data-legacy-close="1">Close legacy login</button>`;
      }

      return `
      <tr class="file-row">
        <td>
          <div class="u-flex-center-gap10">
            ${avatarHtml(u.id, u.username, 'chat-avatar', false, true)}
            <span>${escapeHtml(u.username)}</span>
          </div>
        </td>
        <td>${u.email ? escapeHtml(u.email) : '<span class="text-muted">—</span>'}</td>
        <td>${u.is_admin ? '<span class="badge badge-green"><span class="badge-dot"></span>Admin</span>' : '<span class="text-muted">User</span>'}</td>
        <td>${signIn} ${legacyAction}</td>
        <td class="col-right">${actions}</td>
      </tr>
    `;
    }).join('');

    main.innerHTML = `
      <div class="card" id="admin-clock-card">
        <div class="card-head"><div class="card-title">${ICONS.key} Server clock</div></div>
        <table class="file-table">
          <tbody>
            <tr><td class="text-muted">Raw time</td><td id="clock-raw">…</td></tr>
            <tr><td class="text-muted">Effective time</td><td id="clock-effective">…</td></tr>
            <tr><td class="text-muted">Persisted last seen</td><td id="clock-last-seen">…</td></tr>
            <tr><td class="text-muted">Status</td><td id="clock-status">…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="card">
      <div class="card-head"><div class="card-title">${ICONS.users} Users</div></div>

      <div class="toolbar">
        <input
          type="text"
          id="new-username"
          placeholder="Username"
          autocomplete="username"
        >

        <input
          type="email"
          id="new-email"
          placeholder="Email"
          autocomplete="email"
        >

        <input
          type="password"
          id="new-password"
          placeholder="Temporary password (user must change it)"
          autocomplete="new-password"
        >

        <button
          class="btn btn-primary btn-sm"
          data-action="admin-add-user"
        >
          + Add user
        </button>
      </div>

      <div id="admin-user-error" class="field-error"></div>

      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>Username</th>
              <th>Email</th>
              <th>Role</th>
              <th>Sign-in</th>
              <th></th>
            </tr>
          </thead>

          <tbody>
            ${
              rows ||
              `<tr>
                <td colspan="5">
                  ${emptyState(ICONS.users, 'No users yet')}
                </td>
              </tr>`
            }
          </tbody>
        </table>
      </div>

      <div class="toolbar">
        <button class="btn btn-sm" id="close-inactive-legacy">
          Close inactive legacy logins…
        </button>
      </div>
    </div>`;

    // No inline handlers (CSP): wire the F12 migration controls here.
    main.querySelectorAll('[data-legacy-toggle]').forEach((btn) => {
      btn.addEventListener('click', () =>
        setLegacyLogin(
          Number(btn.dataset.legacyToggle),
          btn.dataset.legacyClose === '1',
          btn
        )
      );
    });

    document
      .getElementById('close-inactive-legacy')
      ?.addEventListener('click', closeInactiveLegacyLogins);

    main.querySelectorAll('[data-transfer-admin]').forEach((btn) => {
      btn.addEventListener('click', () =>
        transferAdminFlow(Number(btn.dataset.transferAdmin), usernameById.get(Number(btn.dataset.transferAdmin)))
      );
    });

    main.querySelectorAll('[data-delete-user]').forEach((btn) => {
      btn.addEventListener('click', () =>
        deleteUserFlow(Number(btn.dataset.deleteUser), usernameById.get(Number(btn.dataset.deleteUser)))
      );
    });

    // Server clock block (roadmap 07.1): read-only, filled via textContent.
    try {
      const clock = await api('/api/admin/clock');
      if (!isCurrent()) return;
      const setText = (id, value) => {
        const el = main.querySelector(`#${id}`);
        if (el) el.textContent = value;
      };
      setText('clock-raw', clock.raw_iso || String(clock.raw_ms));
      setText('clock-effective', clock.effective_iso || String(clock.effective_ms));
      setText('clock-last-seen', clock.last_seen_iso || '(none)');
      setText('clock-status',
        clock.behind_ms > 0
          ? `Raw clock behind last seen by ${clock.behind_ms} ms`
          : clock.ahead_ms > 0
            ? `Raw clock ahead of last seen by ${clock.ahead_ms} ms`
            : 'In sync');
    } catch {
      // The clock card is informational; never block the users view on it.
    }
  } catch (e) {
    if (!isCurrent()) return;

    main.innerHTML = `<div class="card">
      ${emptyState(
        ICONS.empty,
        'Failed to load',
        e.message
      )}
    </div>`;
  }
}

async function setLegacyLogin(id, closed, btn) {
  if (
    closed &&
    !await showConfirm(
      'This account has not signed in with the upgraded login yet. Closing the legacy login means the user cannot sign in until you reopen it. Continue?',
      { title: 'Close legacy login', confirmText: 'Close' }
    )
  ) {
    return;
  }

  if (btn) btn.disabled = true;

  try {
    await api(`/api/admin/users/${id}/legacy-login`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ closed }),
    });

    await renderAdminUsers();

    showToast(closed ? 'Legacy login closed' : 'Legacy login reopened', 'success');
  } catch (e) {
    if (btn) btn.disabled = false;
    showToast(e.message, 'error');
  }
}

async function closeInactiveLegacyLogins() {
  const days = 90;

  try {
    const preview = await api(
      `/api/admin/credentials/legacy-login/inactive?days=${days}`
    );

    if (preview.count === 0) {
      showToast(`No inactive unupgraded accounts (over ${days} days)`, 'success');
      return;
    }

    const names = preview.users.map(u => u.username).join(', ');

    if (
      !await showConfirm(
        `Close the legacy login for ${preview.count} account(s) not upgraded and inactive for over ${days} days? ${names}`,
        { title: 'Close inactive legacy logins', confirmText: 'Close them' }
      )
    ) {
      return;
    }

    const result = await api(
      '/api/admin/credentials/legacy-login/close-inactive',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days, confirm_count: preview.count }),
      }
    );

    await renderAdminUsers();

    showToast(`Closed ${result.closed} account(s)`, 'success');
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function addUser() {
  const username =
    document.getElementById('new-username').value.trim();

  const email =
    document.getElementById('new-email').value.trim();

  // Keep password exactly as entered.
  const password =
    document.getElementById('new-password').value;

  const errEl =
    document.getElementById('admin-user-error');

  errEl.textContent = '';

  try {
    // Client-side policy: the server never sees the temporary password.
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(
        `Temporary password must be at least ${MIN_PASSWORD_LENGTH} characters`
      );
    }

    // F12: derive the new account's credentials here (fresh salt); only the
    // authKey and the salt are sent. The user must replace the password at
    // their first login.
    const kdfSalt = generateKdfSalt();

    const { authKey, wrapKeyBytes } =
      await deriveCredentials(
        password,
        kdfSalt,
        KDF_ITERATIONS
      );

    wrapKeyBytes.fill(0);

    await api('/api/admin/users', {
      method: 'POST',

      headers: {
        'Content-Type': 'application/json'
      },

      body: JSON.stringify({
        username,
        email,
        auth_key: authKey,
        kdf_salt: kdfSalt,
        kdf_iterations: KDF_ITERATIONS,
      }),
    });

    document.getElementById('new-username').value = '';
    document.getElementById('new-email').value = '';
    document.getElementById('new-password').value = '';

    await renderAdminUsers();

    showToast('User created', 'success');

  } catch (e) {
    errEl.textContent = e.message;
  }
};

// Password prompt for dangerous admin actions. Reuses the confirm modal's
// styling. Resolves with the typed password, or null if cancelled.
function askPassword({ title, message, confirmText }) {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'modal active';

    const box = document.createElement('div');
    box.className = 'modal-content confirm-modal-content';

    const h3 = document.createElement('h3');
    h3.textContent = title;

    const p = document.createElement('p');
    p.textContent = message;

    const input = document.createElement('input');
    input.type = 'password';
    input.autocomplete = 'current-password';
    input.placeholder = 'Your admin password';
    input.className = 'confirm-modal-input';

    const actions = document.createElement('div');
    actions.className = 'confirm-modal-actions';

    const cancel = document.createElement('button');
    cancel.className = 'btn btn-ghost btn-sm';
    cancel.textContent = 'Cancel';

    const ok = document.createElement('button');
    ok.className = 'btn btn-danger btn-sm';
    ok.textContent = confirmText;

    actions.append(cancel, ok);
    box.append(h3, p, input, actions);
    modal.append(box);
    document.body.append(modal);

    const finish = (value) => {
      document.removeEventListener('keydown', onKey);
      modal.remove();
      resolve(value);
    };

    const submit = () => {
      if (!input.value) {
        input.focus();
        return;
      }
      finish(input.value);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') finish(null);
      if (e.key === 'Enter') submit();
    };

    cancel.addEventListener('click', () => finish(null));
    ok.addEventListener('click', submit);
    document.addEventListener('keydown', onKey);
    input.focus();
  });
}

async function transferAdminFlow(id, username) {
  const confirmed = await showConfirm(
    `Make "${username}" the admin? You will become a normal user and lose admin rights immediately. There is always exactly one admin.`,
    { title: 'Transfer admin role', confirmText: 'Transfer', danger: true }
  );

  if (!confirmed) return;

  const password = await askPassword({
    title: 'Confirm with your password',
    message: `Enter your password to transfer the admin role to "${username}".`,
    confirmText: 'Transfer admin role',
  });

  if (password === null) return;

  try {
    const current_auth_key = await deriveOwnAuthKey(password);

    await api('/api/admin/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: id, current_auth_key }),
    });

    showToast(`Admin role transferred to ${username}`, 'success');

    // This account is no longer an admin: reload so the admin navigation
    // and every cached admin view go away.
    window.location.reload();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function deleteUserFlow(id, username) {
  const confirmed = await showConfirm(
    `Delete "${username}"? This cannot be undone.`,
    { title: 'Delete user' }
  );

  if (!confirmed) return;

  const password = await askPassword({
    title: 'Confirm with your password',
    message: `Enter your password to delete "${username}".`,
    confirmText: 'Delete user',
  });

  if (password === null) return;

  try {
    const current_auth_key = await deriveOwnAuthKey(password);

    await api(`/api/admin/users/${id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current_auth_key }),
    });

    await renderAdminUsers();

    showToast('User deleted', 'success');
  } catch (e) {
    showToast(e.message, 'error');
  }
}

/* ==================== FOLDERS ==================== */
export async function renderAdminFolders() {
  const isCurrent = claimRender('admin-folders');
  if (!isCurrent()) return;

  const main = document.getElementById('content-area');
  main.innerHTML = `<div class="card">${loadingState()}</div>`;

  try {
    const folders = await api('/api/admin/folders');
    if (!isCurrent()) return;

    let rows = folders.map(f => `
      <tr class="file-row">
        <td>${escapeHtml(f.display_name)}</td>
        <td class="text-muted">${escapeHtml(f.path)}</td>
        <td class="col-right">
          <button
            class="btn btn-danger btn-sm"
            data-action="admin-delete-folder"
            data-folder-id="${f.id}"
          >
            Delete
          </button>
        </td>
      </tr>
    `).join('');

    main.innerHTML = `<div class="card">
      <div class="card-head">
        <div class="card-title">
          ${ICONS.folders} Shared Folders
        </div>
      </div>

      <div class="toolbar">
        <input class="u-min-w-220"
          type="text"
          id="new-folder-path"
          placeholder="/srv/media/Movies"
         
        >

        <input
          type="text"
          id="new-folder-name"
          placeholder="Display name"
        >

        <button
          class="btn btn-primary btn-sm"
          data-action="admin-add-folder"
        >
          + Add folder
        </button>
      </div>

      <div id="admin-folder-error" class="field-error"></div>

      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>Display name</th>
              <th>Path</th>
              <th></th>
            </tr>
          </thead>

          <tbody>
            ${
              rows ||
              `<tr>
                <td colspan="3">
                  ${emptyState(
                    ICONS.folders,
                    'No shared folders yet'
                  )}
                </td>
              </tr>`
            }
          </tbody>
        </table>
      </div>
    </div>`;
  } catch (e) {
    if (!isCurrent()) return;

    main.innerHTML = `<div class="card">
      ${emptyState(
        ICONS.empty,
        'Failed to load',
        e.message
      )}
    </div>`;
  }
}

async function addFolder() {
  const path =
    document.getElementById('new-folder-path').value.trim();

  const name =
    document.getElementById('new-folder-name').value.trim();

  const errEl =
    document.getElementById('admin-folder-error');

  errEl.textContent = '';

  try {
    await api('/api/admin/folders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        path,
        display_name: name || path
      }),
    });

    document.getElementById('new-folder-path').value = '';
    document.getElementById('new-folder-name').value = '';

    await renderAdminFolders();

    showToast('Folder added', 'success');

  } catch (e) {
    errEl.textContent = e.message;
  }
};

async function deleteFolder(id) {
  if (
    !await showConfirm(
      'Remove this shared folder? Files on disk are not deleted.',
      { title: 'Remove folder' }
    )
  ) {
    return;
  }

  try {
    await api(`/api/admin/folders/${id}`, {
      method: 'DELETE'
    });

    await renderAdminFolders();

    showToast('Folder removed', 'success');

  } catch (e) {
    showToast(e.message, 'error');
  }
};

/* ==================== PERMISSIONS ==================== */
export async function renderAdminPermissions() {
  const isCurrent = claimRender('admin-permissions');
  if (!isCurrent()) return;

  const main = document.getElementById('content-area');
  main.innerHTML = `<div class="card">${loadingState()}</div>`;

  try {
    const [users, folders, perms] = await Promise.all([
      api('/api/admin/users'),
      api('/api/admin/folders'),
      api('/api/admin/permissions'),
    ]);

    if (!isCurrent()) return;

    // Guard: no users or folders yet
    if (users.length === 0 || folders.length === 0) {
      main.innerHTML = `<div class="card">
        <div class="card-head">
          <div class="card-title">
            ${ICONS.key} Permissions
          </div>
        </div>

        ${emptyState(
          ICONS.key,
          'Create users and folders first',
          'You can then grant permissions.'
        )}
      </div>`;

      return;
    }

    let rows = perms.map(p => `
      <tr class="file-row">
        <td>${escapeHtml(p.username)}</td>
        <td>${escapeHtml(p.display_name)}</td>
        <td>
          ${
            p.can_write
              ? '<span class="badge badge-green"><span class="badge-dot"></span>Write</span>'
              : '<span class="text-muted">Read-only</span>'
          }
        </td>
        <td class="col-right">
          <button
            class="btn btn-danger btn-sm"
            data-action="admin-delete-permission"
            data-user-id="${p.user_id}"
            data-folder-id="${p.folder_id}"
          >
            Remove
          </button>
        </td>
      </tr>
    `).join('');

    main.innerHTML = `<div class="card">
      <div class="card-head">
        <div class="card-title">
          ${ICONS.key} Permissions
        </div>
      </div>

      <div class="toolbar">
        <select id="perm-user">
          ${
            users.map(u =>
              `<option value="${u.id}">
                ${escapeHtml(u.username)}
              </option>`
            ).join('')
          }
        </select>

        <select id="perm-folder">
          ${
            folders.map(f =>
              `<option value="${f.id}">
                ${escapeHtml(f.display_name)}
              </option>`
            ).join('')
          }
        </select>

        <label class="check">
          <input type="checkbox" id="perm-write">
          Allow write
        </label>

        <button
          class="btn btn-primary btn-sm"
          data-action="admin-add-permission"
        >
          + Grant
        </button>
      </div>

      <div
        id="admin-permission-error"
        class="field-error"
      ></div>

      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>User</th>
              <th>Folder</th>
              <th>Access</th>
              <th></th>
            </tr>
          </thead>

          <tbody>
            ${
              rows ||
              `<tr>
                <td colspan="4">
                  ${emptyState(
                    ICONS.key,
                    'No permissions granted yet'
                  )}
                </td>
              </tr>`
            }
          </tbody>
        </table>
      </div>
    </div>`;
  } catch (e) {
    if (!isCurrent()) return;

    main.innerHTML = `<div class="card">
      ${emptyState(
        ICONS.empty,
        'Failed to load',
        e.message
      )}
    </div>`;
  }
}

async function addPermission() {
  const user_id =
    document.getElementById('perm-user').value;

  const folder_id =
    document.getElementById('perm-folder').value;

  const can_write =
    document.getElementById('perm-write').checked;

  const errEl =
    document.getElementById('admin-permission-error');

  errEl.textContent = '';

  try {
    await api('/api/admin/permissions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        user_id,
        folder_id,
        can_write
      }),
    });

    await renderAdminPermissions();

    showToast('Permission granted', 'success');

  } catch (e) {
    errEl.textContent = e.message;
  }
};

async function deletePermission(
  user_id,
  folder_id
) {
  try {
    await api('/api/admin/permissions', {
      method: 'DELETE',

      headers: {
        'Content-Type': 'application/json'
      },

      body: JSON.stringify({
        user_id,
        folder_id
      }),
    });

    await renderAdminPermissions();

    showToast('Permission removed', 'success');

  } catch (e) {
    showToast(e.message, 'error');
  }
};

/* ==================== AUDIT LOG (read-only) ==================== */
const AUDIT_ACTION_LABELS = {
  create_user: 'Created user',
  delete_user: 'Deleted user',
  transfer_admin: 'Transferred admin role',
  create_folder: 'Added folder',
  delete_folder: 'Removed folder',
  grant_permission: 'Granted permission',
  revoke_permission: 'Revoked permission',
  report_dismissed: 'Dismissed report',
};

function auditDetailsText(details) {
  if (!details || typeof details !== 'object') return '';

  return Object.entries(details)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`)
    .join(' · ');
}

export async function renderAdminAudit() {
  const isCurrent = claimRender('admin-audit');
  if (!isCurrent()) return;

  const main = document.getElementById('content-area');
  main.innerHTML = `<div class="card">${loadingState()}</div>`;

  try {
    const entries = await api('/api/admin/audit?limit=100');
    if (!isCurrent()) return;

    const rows = entries.map((e) => {
      const label = AUDIT_ACTION_LABELS[e.action] || e.action;
      const who = e.admin_username ? escapeHtml(e.admin_username) : '<span class="text-muted">server (CLI)</span>';
      const target = e.target_type
        ? `${escapeHtml(e.target_type)} #${Number(e.target_id) || 0}`
        : '<span class="text-muted">—</span>';

      return `
        <tr class="file-row">
          <td class="text-muted">${escapeHtml(e.created_at)}</td>
          <td>${who}</td>
          <td>${escapeHtml(label)}</td>
          <td>${target}</td>
          <td class="text-muted">${escapeHtml(auditDetailsText(e.details))}</td>
        </tr>`;
    }).join('');

    main.innerHTML = `<div class="card">
      <div class="card-head"><div class="card-title">${ICONS.key} Audit log</div></div>
      <p class="text-muted">Admin actions, newest first. Message content is never logged.</p>
      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Admin</th>
              <th>Action</th>
              <th>Target</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            ${rows || `<tr><td colspan="5">${emptyState(ICONS.key, 'No admin actions yet')}</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>`;
  } catch (e) {
    if (!isCurrent()) return;

    main.innerHTML = `<div class="card">
      ${emptyState(ICONS.empty, 'Failed to load', e.message)}
    </div>`;
  }
}

/* ==================== REGISTRATION (roadmap 07.3) ==================== */

const REGISTRATION_MODE_HELP = {
  open: 'Anyone can create an account. Invite codes are ignored, not used up.',
  invite: 'A valid invite code is required to create an account.',
  closed: 'No new accounts. Registration is refused; the response does not reveal that invites exist.'
};

function inviteState(invite) {
  if (invite.revoked_at) return 'revoked';
  if (Number(invite.uses) >= Number(invite.max_uses)) return 'used up';
  if (invite.expires_at && Number(invite.expires_at) <= Date.now()) return 'expired';
  return 'active';
}

function formatInviteTime(ms) {
  if (!ms) return '—';
  try {
    return new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  } catch {
    return '—';
  }
}

/** One invite row. Every interpolation is escaped or numeric. */
function inviteRowHtml(invite) {
  const state = inviteState(invite);
  const canRevoke = state === 'active';

  return `
    <tr class="file-row">
      <td>#${Number(invite.id)}</td>
      <td>${invite.label ? escapeHtml(invite.label) : '<span class="text-muted">—</span>'}</td>
      <td>${escapeHtml(state)}</td>
      <td>${Number(invite.uses)}/${Number(invite.max_uses)}</td>
      <td>${escapeHtml(formatInviteTime(invite.expires_at))}</td>
      <td>${escapeHtml(invite.created_by_username || String(invite.created_by))}</td>
      <td class="col-right">
        ${
          canRevoke
            ? `<button class="btn btn-danger btn-sm" data-revoke-invite="${Number(invite.id)}">Revoke</button>`
            : ''
        }
      </td>
    </tr>
  `;
}

function inviteRowsHtml(invites) {
  return invites.map(inviteRowHtml).join('') ||
    `<tr><td colspan="7">${emptyState(ICONS.userPlus, 'No invites yet')}</td></tr>`;
}

/** Revoke buttons are re-wired after every in-place row refresh. */
function wireRevokeButtons(root) {
  root.querySelectorAll('[data-revoke-invite]').forEach((btn) => {
    btn.addEventListener('click', () => revokeInviteFlow(Number(btn.dataset.revokeInvite)));
  });
}

async function revokeInviteFlow(id) {
  if (!Number.isFinite(id)) return;

  const ok = await showConfirm({
    title: 'Revoke invite',
    message: `Revoke invite #${id}? Links using it stop working immediately.`,
    confirmText: 'Revoke'
  });

  if (!ok) return;

  try {
    await api(`/api/admin/invites/${id}/revoke`, { method: 'POST' });
    showToast(`Invite #${id} revoked`);

    const refreshed = await api('/api/admin/invites');
    const tbody = document.querySelector('#invite-rows');
    if (tbody) {
      tbody.innerHTML = inviteRowsHtml(refreshed.invites || []);
      wireRevokeButtons(tbody);
    }
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('Copied');
  } catch {
    showToast('Could not copy — select the text and copy it manually', 'error');
  }
}

function renderConnectCard(info) {
  const body = document.getElementById('connect-card-body');
  if (!body || !info) return;
  body.textContent = '';

  const value = document.createElement('code');
  value.id = 'connect-string';
  value.className = 'admin-connect-string';
  value.textContent = info.connection_string;
  body.appendChild(value);

  if (Array.isArray(info.pin_readable)) {
    const label = document.createElement('div');
    label.className = 'hint';
    label.textContent = 'Server fingerprint — read it aloud or compare it through a second channel (someone substituting this page could show their own):';
    body.appendChild(label);

    const fingerprint = document.createElement('div');
    fingerprint.id = 'connect-fingerprint';
    for (const line of info.pin_readable) {
      const row = document.createElement('code');
      row.className = 'admin-connect-fingerprint-line';
      row.textContent = line;
      fingerprint.appendChild(row);
    }
    body.appendChild(fingerprint);
  } else {
    const note = document.createElement('p');
    note.className = 'hint';
    note.id = 'connect-fingerprint-none';
    note.textContent = 'This server uses a publicly trusted certificate, so there is no fingerprint to compare.';
    body.appendChild(note);
  }

  if (info.cert_sha256) {
    const cert = document.createElement('div');
    cert.className = 'hint';
    cert.id = 'connect-cert-sha256';
    cert.textContent = `Certificate SHA-256 (shown by browsers; changes on renewal): ${info.cert_sha256}`;
    body.appendChild(cert);
  }

  for (const warning of Array.isArray(info.warnings) ? info.warnings : []) {
    const warn = document.createElement('div');
    warn.className = 'field-error';
    warn.textContent = warning;
    body.appendChild(warn);
  }

  const toolbar = document.createElement('div');
  toolbar.className = 'toolbar';

  const copy = document.createElement('button');
  copy.className = 'btn btn-sm';
  copy.id = 'copy-connect-string';
  copy.textContent = 'Copy connection string';
  copy.addEventListener('click', () => copyToClipboard(info.connection_string));
  toolbar.appendChild(copy);
  body.appendChild(toolbar);

  if (info.qr_data_url) {
    const qr = document.createElement('img');
    qr.className = 'admin-invite-qr';
    qr.id = 'connect-qr';
    qr.alt = 'Connection string QR code';
    qr.src = info.qr_data_url;
    body.appendChild(qr);
  }

  const source = document.createElement('p');
  source.className = 'hint';
  source.id = 'connect-source-note';
  source.textContent = info.source_of_truth;
  body.appendChild(source);
}

/* ==================== REPORTS (R4.2) ==================== */

// Decision D4, restated on the screen the admin actually reads: a
// report carries the reporter's chosen reason and optional text only
// — never message content — and is swept away REPORT_RETENTION_DAYS
// after filing (services/report.service.js).
export async function renderAdminReports() {
  const isCurrent = claimRender('admin-reports');
  if (!isCurrent()) return;

  const main = document.getElementById('content-area');
  main.innerHTML = `<div class="card">${loadingState()}</div>`;

  try {
    const reports = await api('/api/admin/reports?limit=100');
    if (!isCurrent()) return;

    const rows = reports.map((r) => {
      // Usernames stay out of HTML attributes (same rule as
      // renderAdminUsers): they are escaped into text nodes here.
      const reporter = r.reporter_username
        ? escapeHtml(r.reporter_username)
        : '<span class="text-muted">deleted user</span>';
      const reported = r.reported_username
        ? escapeHtml(r.reported_username)
        : '<span class="text-muted">deleted user</span>';
      // R5.3 wave 4c: REPORT_REASONS carries labelKey now, so the
      // label resolves through reportReasonLabel(); unknown reasons
      // keep the old escaped-fallback path.
      const reason = REPORT_REASONS.find((x) => x.value === r.reason)
        ? escapeHtml(reportReasonLabel(r.reason))
        : escapeHtml(String(r.reason ?? ''));
      const details = r.details
        ? escapeHtml(r.details)
        : '<span class="text-muted">—</span>';

      return `
        <tr class="file-row">
          <td class="text-muted">${escapeHtml(r.created_at)}</td>
          <td>${reporter}</td>
          <td>${reported}</td>
          <td>${reason}</td>
          <td class="text-muted">${details}</td>
          <td class="col-right">
            <button class="btn btn-danger btn-sm" data-dismiss-report="${Number(r.id)}">Dismiss</button>
          </td>
        </tr>`;
    }).join('');

    main.innerHTML = `<div class="card">
      <div class="card-head"><div class="card-title">${ICONS.alert} Reports</div></div>
      <p class="text-muted">User reports, newest first. A report carries the reporter's chosen reason and optional text only — never message content — and is removed ${REPORT_RETENTION_DAYS_TEXT} after filing.</p>
      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Reporter</th>
              <th>Reported</th>
              <th>Reason</th>
              <th>Details</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${rows || `<tr><td colspan="6">${emptyState(ICONS.empty, 'No reports')}</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>`;

    // Same per-render binding pattern as renderAdminUsers: the row
    // buttons carry their id in the attribute, the listener reads it.
    main.querySelectorAll('[data-dismiss-report]').forEach((btn) =>
      btn.addEventListener('click', () => dismissReport(Number(btn.dataset.dismissReport)))
    );
  } catch (e) {
    if (!isCurrent()) return;

    main.innerHTML = `<div class="card">
      ${emptyState(ICONS.empty, 'Failed to load', e.message)}
    </div>`;
  }
}

async function dismissReport(id) {
  if (!Number.isInteger(id) || id <= 0) return;

  const confirmed = await showConfirm(
    'Dismiss this report? It is removed for good and cannot be recovered.',
    {
      title: 'Dismiss report',
      confirmText: 'Dismiss',
      cancelText: 'Keep',
      danger: true,
    }
  );

  if (!confirmed) return;

  try {
    await api(`/api/admin/reports/${id}`, {
      method: 'DELETE',
    });

    showToast('Report dismissed', 'success');

    // Refresh in place — a full navigation re-render would bounce the
    // admin out of the list they are working through.
    await renderAdminReports();
  } catch (e) {
    showToast(e.message || 'Dismiss failed', 'error');
  }
}

export async function renderAdminRegistration() {
  const isCurrent = claimRender('admin-registration');
  if (!isCurrent()) return;

  const main = document.getElementById('content-area');
  main.innerHTML = `<div class="card">${loadingState()}</div>`;

  let status;
  let invites = [];
  let connectInfo = null;
  let connectError = null;

  try {
    status = await api('/api/admin/registration');
    invites = await api('/api/admin/invites').then((r) => r.invites || []);
    try {
      connectInfo = await api('/api/admin/connect');
    } catch (e) {
      connectError = e.message;
    }
    if (!isCurrent()) return;
  } catch (e) {
    if (!isCurrent()) return;
    main.innerHTML = `<div class="card">
      ${emptyState(ICONS.empty, 'Failed to load', e.message)}
    </div>`;
    return;
  }

  const mode = status.registration_mode;
  const modes = status.registration_modes || ['open', 'invite', 'closed'];

  const modeOptions = modes
    .map((m) => `<option value="${escapeHtml(m)}"${m === mode ? ' selected' : ''}>${escapeHtml(m)}</option>`)
    .join('');

  const inviteRows = inviteRowsHtml(invites);

  main.innerHTML = `
    <div class="card">
      <div class="card-head"><div class="card-title">${ICONS.shield} Registration mode</div></div>

      <p class="hint">
        Controls who may create an account. The first-run admin account never
        needs an invite and works in every mode.
      </p>

      <div class="toolbar">
        <select id="registration-mode">${modeOptions}</select>
        <button class="btn btn-primary btn-sm" id="save-registration-mode">Save</button>
      </div>

      <p class="hint" id="registration-mode-help">${escapeHtml(REGISTRATION_MODE_HELP[mode] || '')}</p>
      <div id="registration-mode-error" class="field-error"></div>
    </div>

    <div class="card" id="admin-connect-card">
      <div class="card-head"><div class="card-title">${ICONS.link} Connect a desktop client</div></div>

      <p class="hint">
        Paste this into the Electron client's address field (or scan the QR
        code). On a self-signed server it already contains the server
        fingerprint, so the first connection shows no certificate warning.
        Invite codes are separate: create one below and its link will carry
        both the fingerprint and the invite.
      </p>

      <div id="connect-card-body">${connectError
        ? emptyState(ICONS.alert, 'Connection string unavailable', connectError)
        : loadingState()}</div>
    </div>

    <div class="card">
      <div class="card-head"><div class="card-title">${ICONS.userPlus} Invites</div></div>

      <p class="hint">
        An invite code is shown once, when you create it, and only its hash is
        stored — it can never be looked up again. Share the link or QR code.
      </p>

      <div class="toolbar">
        <input
          type="text"
          id="invite-label"
          placeholder="Label (optional, for your own reference)"
          maxlength="100"
        >

        <input
          type="number"
          id="invite-max-uses"
          placeholder="Max uses"
          min="1"
          max="10000"
          value="1"
        >

        <input
          type="date"
          id="invite-expires"
          title="Expiry date (optional)"
        >

        <button class="btn btn-primary btn-sm" id="create-invite">+ Create invite</button>
      </div>

      <div id="invite-create-error" class="field-error"></div>
      <div id="invite-created"></div>

      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>Invite</th>
              <th>Label</th>
              <th>State</th>
              <th>Uses</th>
              <th>Expires</th>
              <th>Created by</th>
              <th></th>
            </tr>
          </thead>
          <tbody id="invite-rows">
            ${inviteRows}
          </tbody>
        </table>
      </div>
    </div>`;

  renderConnectCard(connectInfo);

  const modeSelect = document.getElementById('registration-mode');
  const modeHelp = document.getElementById('registration-mode-help');
  const modeError = document.getElementById('registration-mode-error');

  modeSelect?.addEventListener('change', () => {
    if (modeHelp) {
      modeHelp.textContent = REGISTRATION_MODE_HELP[modeSelect.value] || '';
    }
  });

  document.getElementById('save-registration-mode')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;

    if (modeError) modeError.textContent = '';

    try {
      const saved = await api('/api/admin/registration', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: modeSelect?.value })
      });

      if (!isCurrent()) return;

      showToast(`Registration mode: ${saved.registration_mode}`);
      renderAdminRegistration();
    } catch (e) {
      if (modeError) modeError.textContent = e.message;
      button.disabled = false;
    }
  });

  document.getElementById('create-invite')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const errorEl = document.getElementById('invite-create-error');
    const createdEl = document.getElementById('invite-created');
    const labelInput = document.getElementById('invite-label');
    const usesInput = document.getElementById('invite-max-uses');
    const expiresInput = document.getElementById('invite-expires');

    button.disabled = true;
    if (errorEl) errorEl.textContent = '';

    const maxUses = Number(usesInput?.value || 1);
    const expiresRaw = expiresInput?.value || '';

    try {
      const invite = await api('/api/admin/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: labelInput?.value.trim() || null,
          max_uses: Number.isFinite(maxUses) ? maxUses : 1,
          // End of the chosen day, local time.
          expires_at: expiresRaw ? new Date(`${expiresRaw}T23:59:59`).getTime() : null,
          // The QR/link point at this deployment.
          link_base: window.location.origin
        })
      });

      if (!isCurrent()) return;

      button.disabled = false;

      // Rendered with textContent/createElement: the code and link are the
      // one-time secret and are never interpolated into HTML.
      if (createdEl) {
        createdEl.textContent = '';

        const box = document.createElement('div');
        box.className = 'card admin-invite-created';

        const title = document.createElement('div');
        title.className = 'card-title';
        title.textContent = `Invite #${invite.id} — copy it now`;
        box.appendChild(title);

        const codeLine = document.createElement('div');
        codeLine.className = 'admin-invite-code';
        codeLine.textContent = invite.code;
        box.appendChild(codeLine);

        const linkLine = document.createElement('div');
        linkLine.className = 'text-muted';
        linkLine.textContent = invite.invite_link;
        box.appendChild(linkLine);

        if (Array.isArray(invite.pin_readable)) {
          const pinLabel = document.createElement('div');
          pinLabel.className = 'hint';
          pinLabel.textContent = 'This invite link carries the server fingerprint:';
          box.appendChild(pinLabel);
          for (const line of invite.pin_readable) {
            const row = document.createElement('code');
            row.className = 'admin-connect-fingerprint-line';
            row.textContent = line;
            box.appendChild(row);
          }
        }

        const actions = document.createElement('div');
        actions.className = 'toolbar';

        const copyCode = document.createElement('button');
        copyCode.className = 'btn btn-sm';
        copyCode.id = 'copy-invite-code';
        copyCode.textContent = 'Copy code';
        copyCode.addEventListener('click', () => copyToClipboard(invite.code));
        actions.appendChild(copyCode);

        const copyLink = document.createElement('button');
        copyLink.className = 'btn btn-sm';
        copyLink.id = 'copy-invite-link';
        copyLink.textContent = 'Copy link';
        copyLink.addEventListener('click', () => copyToClipboard(invite.invite_link));
        actions.appendChild(copyLink);

        box.appendChild(actions);

        if (invite.qr_data_url) {
          const qr = document.createElement('img');
          qr.className = 'admin-invite-qr';
          qr.alt = 'Invite link QR code';
          qr.id = 'invite-qr';
          qr.src = invite.qr_data_url;
          box.appendChild(qr);
        }

        createdEl.appendChild(box);
      }

      if (labelInput) labelInput.value = '';
      if (expiresInput) expiresInput.value = '';

      // Refresh the list IN PLACE: a full re-render would erase the one-time
      // code box above it, and that code can never be fetched again.
      try {
        const refreshed = await api('/api/admin/invites');
        const tbody = document.getElementById('invite-rows');
        if (tbody) {
          tbody.innerHTML = inviteRowsHtml(refreshed.invites || []);
          wireRevokeButtons(tbody);
        }
      } catch {
        // The invite exists either way; the list refreshes on the next visit.
      }

      showToast('Invite created — the code is shown only once');
    } catch (e) {
      if (!isCurrent()) return;
      if (errorEl) errorEl.textContent = e.message;
      button.disabled = false;
    }
  });

  wireRevokeButtons(main);
}

registerActions({
  'admin-add-user': () => addUser(),
  'admin-add-folder': () => addFolder(),
  'admin-delete-folder': (el) => {
    const id = Number(el.dataset.folderId);
    if (!Number.isFinite(id)) return;
    deleteFolder(id);
  },
  'admin-add-permission': () => addPermission(),
  'admin-delete-permission': (el) => {
    const userId = Number(el.dataset.userId);
    const folderId = Number(el.dataset.folderId);
    if (!Number.isFinite(userId) || !Number.isFinite(folderId)) return;
    deletePermission(userId, folderId);
  },
});
