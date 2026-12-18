import { t } from '../core/i18n.js';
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
        ? `<span class="text-muted">${t('settings.admin.you_admin')}</span>`
        : `<div class="u-inline-flex-gap8">
            <button class="btn btn-sm" data-transfer-admin="${Number(u.id)}">${t('settings.admin.transfer_admin_role')}</button>
            <button class="btn btn-danger btn-sm" data-delete-user="${Number(u.id)}">${t('settings.admin.delete')}</button>
          </div>`;

      // F12: where this account is in the credential migration.
      let signIn;
      if (Number(u.auth_scheme) === 2) {
        signIn = u.must_change_password
          ? `<span class="badge"><span class="badge-dot"></span>${t('settings.admin.must_change_password')}</span>`
          : `<span class="badge badge-green"><span class="badge-dot"></span>${t('settings.admin.upgraded')}</span>`;
      } else if (u.legacy_login_closed) {
        signIn = `<span class="badge"><span class="badge-dot"></span>${t('settings.admin.legacy_login_closed')}</span>`;
      } else {
        signIn = `<span class="badge"><span class="badge-dot"></span>${t('settings.admin.not_upgraded_yet')}</span>`;
      }

      let legacyAction = '';
      if (!isSelf && Number(u.auth_scheme) !== 2) {
        legacyAction = u.legacy_login_closed
          ? `<button class="btn btn-sm" data-legacy-toggle="${Number(u.id)}" data-legacy-close="0">${t('settings.admin.reopen_legacy_login')}</button>`
          : `<button class="btn btn-sm" data-legacy-toggle="${Number(u.id)}" data-legacy-close="1">${t('settings.admin.close_legacy_login')}</button>`;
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
        <td>${u.is_admin ? `<span class="badge badge-green"><span class="badge-dot"></span>${t('settings.admin.role_admin')}</span>` : `<span class="text-muted">${t('settings.admin.role_user')}</span>`}</td>
        <td>${signIn} ${legacyAction}</td>
        <td class="col-right">${actions}</td>
      </tr>
    `;
    }).join('');

    main.innerHTML = `
      <div class="card" id="admin-clock-card">
        <div class="card-head"><div class="card-title">${ICONS.key} ${t('settings.admin.server_clock')}</div></div>
        <table class="file-table">
          <tbody>
            <tr><td class="text-muted">${t('settings.admin.clock_raw')}</td><td id="clock-raw">…</td></tr>
            <tr><td class="text-muted">${t('settings.admin.clock_effective')}</td><td id="clock-effective">…</td></tr>
            <tr><td class="text-muted">${t('settings.admin.clock_last_seen')}</td><td id="clock-last-seen">…</td></tr>
            <tr><td class="text-muted">${t('settings.admin.clock_status')}</td><td id="clock-status">…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="card">
      <div class="card-head"><div class="card-title">${ICONS.users} ${t('settings.admin.users')}</div></div>

      <div class="toolbar">
        <input
          type="text"
          id="new-username"
          placeholder="${t('settings.admin.username')}"
          autocomplete="username"
        >

        <input
          type="email"
          id="new-email"
          placeholder="${t('settings.admin.email')}"
          autocomplete="email"
        >

        <input
          type="password"
          id="new-password"
          placeholder="${t('settings.admin.temp_password_placeholder')}"
          autocomplete="new-password"
        >

        <button
          class="btn btn-primary btn-sm"
          data-action="admin-add-user"
        >
          + ${t('settings.admin.add_user')}
        </button>
      </div>

      <div id="admin-user-error" class="field-error"></div>

      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>${t('settings.admin.username')}</th>
              <th>${t('settings.admin.email')}</th>
              <th>${t('settings.admin.table_role')}</th>
              <th>${t('settings.admin.table_signin')}</th>
              <th></th>
            </tr>
          </thead>

          <tbody>
            ${
              rows ||
              `<tr>
                <td colspan="5">
                  ${emptyState(ICONS.users, t('settings.admin.no_users_yet'))}
                </td>
              </tr>`
            }
          </tbody>
        </table>
      </div>

      <div class="toolbar">
        <button class="btn btn-sm" id="close-inactive-legacy">
          ${t('settings.admin.close_inactive_legacy_btn')}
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
          ? t('settings.admin.clock_behind', { ms: clock.behind_ms })
          : clock.ahead_ms > 0
            ? t('settings.admin.clock_ahead', { ms: clock.ahead_ms })
            : t('settings.admin.in_sync'));
    } catch {
      // The clock card is informational; never block the users view on it.
    }
  } catch (e) {
    if (!isCurrent()) return;

    // xss-sink-owner: renderAdminUsers
    main.innerHTML = `<div class="card">
      ${emptyState(
        ICONS.empty,
        t('settings.admin.failed_to_load'),
        e.message
      )}
    </div>`;
  }
}

async function setLegacyLogin(id, closed, btn) {
  if (
    closed &&
    !await showConfirm(
      t('settings.admin.confirm_close_legacy'),
      { title: t('settings.admin.close_legacy_login'), confirmText: t('settings.admin.close') }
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

    showToast(closed ? t('settings.admin.legacy_closed_toast') : t('settings.admin.legacy_reopened_toast'), 'success');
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
      showToast(t('settings.admin.no_inactive', { days }), 'success');
      return;
    }

    const names = preview.users.map(u => u.username).join(', ');

    if (
      !await showConfirm(
        t('settings.admin.confirm_close_inactive', { count: preview.count, days, names }),
        { title: t('settings.admin.close_inactive_legacy'), confirmText: t('settings.admin.close_them') }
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

    showToast(t('settings.admin.closed_count', { count: result.closed }), 'success');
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

    showToast(t('settings.admin.user_created'), 'success');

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
    input.placeholder = t('settings.admin.your_admin_password');
    input.className = 'confirm-modal-input';

    const actions = document.createElement('div');
    actions.className = 'confirm-modal-actions';

    const cancel = document.createElement('button');
    cancel.className = 'btn btn-ghost btn-sm';
    cancel.textContent = t('settings.cancel');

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
    t('settings.admin.confirm_transfer', { username }),
    { title: t('settings.admin.transfer_admin_role'), confirmText: t('settings.admin.transfer'), danger: true }
  );

  if (!confirmed) return;

  const password = await askPassword({
    title: t('settings.admin.ask_password_title'),
    message: t('settings.admin.transfer_password_message', { username }),
    confirmText: t('settings.admin.transfer_admin_role'),
  });

  if (password === null) return;

  try {
    const current_auth_key = await deriveOwnAuthKey(password);

    await api('/api/admin/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: id, current_auth_key }),
    });

    showToast(t('settings.admin.role_transferred', { username }), 'success');

    // This account is no longer an admin: reload so the admin navigation
    // and every cached admin view go away.
    window.location.reload();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function deleteUserFlow(id, username) {
  const confirmed = await showConfirm(
    t('settings.admin.confirm_delete_user', { username }),
    { title: t('settings.admin.delete_user') }
  );

  if (!confirmed) return;

  const password = await askPassword({
    title: t('settings.admin.ask_password_title'),
    message: t('settings.admin.delete_password_message', { username }),
    confirmText: t('settings.admin.delete_user'),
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

    showToast(t('settings.admin.user_deleted'), 'success');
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
            ${t('settings.admin.delete')}
          </button>
        </td>
      </tr>
    `).join('');

    main.innerHTML = `<div class="card">
      <div class="card-head">
        <div class="card-title">
          ${ICONS.folders} ${t('settings.admin.shared_folders')}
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
          placeholder="${t('settings.admin.display_name')}"
        >

        <button
          class="btn btn-primary btn-sm"
          data-action="admin-add-folder"
        >
          + ${t('settings.admin.add_folder')}
        </button>
      </div>

      <div id="admin-folder-error" class="field-error"></div>

      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>${t('settings.admin.display_name')}</th>
              <th>${t('settings.admin.path')}</th>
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
                    t('settings.admin.no_shared_folders')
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
        t('settings.admin.failed_to_load'),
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

    showToast(t('settings.admin.folder_added'), 'success');

  } catch (e) {
    errEl.textContent = e.message;
  }
};

async function deleteFolder(id) {
  if (
    !await showConfirm(
      t('settings.admin.confirm_remove_folder'),
      { title: t('settings.admin.remove_folder') }
    )
  ) {
    return;
  }

  try {
    await api(`/api/admin/folders/${id}`, {
      method: 'DELETE'
    });

    await renderAdminFolders();

    showToast(t('settings.admin.folder_removed'), 'success');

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
            ${ICONS.key} ${t('settings.admin.permissions')}
          </div>
        </div>

        ${emptyState(
          ICONS.key,
          t('settings.admin.create_users_folders_first'),
          t('settings.admin.then_grant')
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
              ? `<span class="badge badge-green"><span class="badge-dot"></span>${t('settings.admin.access_write')}</span>`
              : `<span class="text-muted">${t('settings.admin.access_read_only')}</span>`
          }
        </td>
        <td class="col-right">
          <button
            class="btn btn-danger btn-sm"
            data-action="admin-delete-permission"
            data-user-id="${p.user_id}"
            data-folder-id="${p.folder_id}"
          >
            ${t('settings.remove')}
          </button>
        </td>
      </tr>
    `).join('');

    main.innerHTML = `<div class="card">
      <div class="card-head">
        <div class="card-title">
          ${ICONS.key} ${t('settings.admin.permissions')}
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
          ${t('settings.admin.allow_write')}
        </label>

        <button
          class="btn btn-primary btn-sm"
          data-action="admin-add-permission"
        >
          + ${t('settings.admin.grant')}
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
              <th>${t('settings.admin.table_user')}</th>
              <th>${t('settings.admin.table_folder')}</th>
              <th>${t('settings.admin.table_access')}</th>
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
                    t('settings.admin.no_permissions')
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
        t('settings.admin.failed_to_load'),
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

    showToast(t('settings.admin.permission_granted'), 'success');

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

    showToast(t('settings.admin.permission_removed'), 'success');

  } catch (e) {
    showToast(e.message, 'error');
  }
};

/* ==================== AUDIT LOG (read-only) ==================== */
const AUDIT_ACTION_LABEL_KEYS = {
  create_user: 'settings.admin.audit_action_create_user',
  delete_user: 'settings.admin.audit_action_delete_user',
  transfer_admin: 'settings.admin.audit_action_transfer_admin',
  create_folder: 'settings.admin.audit_action_create_folder',
  delete_folder: 'settings.admin.audit_action_delete_folder',
  grant_permission: 'settings.admin.audit_action_grant_permission',
  revoke_permission: 'settings.admin.audit_action_revoke_permission',
  report_dismissed: 'settings.admin.audit_action_report_dismissed',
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
      const label = AUDIT_ACTION_LABEL_KEYS[e.action] ? t(AUDIT_ACTION_LABEL_KEYS[e.action]) : e.action;
      const who = e.admin_username ? escapeHtml(e.admin_username) : `<span class="text-muted">${t('settings.admin.audit_server_cli')}</span>`;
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
      <div class="card-head"><div class="card-title">${ICONS.key} ${t('settings.admin.audit_log')}</div></div>
      <p class="text-muted">${t('settings.admin.audit_hint')}</p>
      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>${t('settings.admin.table_when')}</th>
              <th>${t('settings.admin.table_admin')}</th>
              <th>${t('settings.admin.table_action')}</th>
              <th>${t('settings.admin.table_target')}</th>
              <th>${t('settings.admin.table_details')}</th>
            </tr>
          </thead>
          <tbody>
            ${rows || `<tr><td colspan="5">${emptyState(ICONS.key, t('settings.admin.no_audit'))}</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>`;
  } catch (e) {
    if (!isCurrent()) return;

    main.innerHTML = `<div class="card">
      ${emptyState(ICONS.empty, t('settings.admin.failed_to_load'), e.message)}
    </div>`;
  }
}

/* ==================== REGISTRATION (roadmap 07.3) ==================== */

const REGISTRATION_MODE_HELP_KEYS = {
  open: 'settings.admin.mode_help_open',
  invite: 'settings.admin.mode_help_invite',
  closed: 'settings.admin.mode_help_closed'
};

const MODE_LABELS = {
  open: 'settings.admin.mode_open',
  invite: 'settings.admin.mode_invite',
  closed: 'settings.admin.mode_closed'
};

const INVITE_STATE_LABELS = {
  active: 'settings.admin.state_active',
  revoked: 'settings.admin.state_revoked',
  used_up: 'settings.admin.state_used_up',
  expired: 'settings.admin.state_expired'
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
      <td>${escapeHtml(INVITE_STATE_LABELS[state] ? t(INVITE_STATE_LABELS[state]) : state)}</td>
      <td>${Number(invite.uses)}/${Number(invite.max_uses)}</td>
      <td>${escapeHtml(formatInviteTime(invite.expires_at))}</td>
      <td>${escapeHtml(invite.created_by_username || String(invite.created_by))}</td>
      <td class="col-right">
        ${
          canRevoke
            ? `<button class="btn btn-danger btn-sm" data-revoke-invite="${Number(invite.id)}">${t('settings.admin.revoke')}</button>`
            : ''
        }
      </td>
    </tr>
  `;
}

function inviteRowsHtml(invites) {
  return invites.map(inviteRowHtml).join('') ||
    `<tr><td colspan="7">${emptyState(ICONS.userPlus, t('settings.admin.no_invites'))}</td></tr>`;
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
    title: t('settings.admin.revoke_invite'),
    message: t('settings.admin.confirm_revoke_invite', { id }),
    confirmText: t('settings.admin.revoke')
  });

  if (!ok) return;

  try {
    await api(`/api/admin/invites/${id}/revoke`, { method: 'POST' });
    showToast(t('settings.admin.invite_revoked', { id }));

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
    showToast(t('settings.admin.copied'));
  } catch {
    showToast(t('settings.admin.copy_failed'), 'error');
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
    label.textContent = t('settings.admin.fingerprint_hint');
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
    note.textContent = t('settings.admin.no_fingerprint');
    body.appendChild(note);
  }

  if (info.cert_sha256) {
    const cert = document.createElement('div');
    cert.className = 'hint';
    cert.id = 'connect-cert-sha256';
    cert.textContent = t('settings.admin.cert_sha256', { hash: info.cert_sha256 });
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
  copy.textContent = t('settings.admin.copy_connection_string');
  copy.addEventListener('click', () => copyToClipboard(info.connection_string));
  toolbar.appendChild(copy);
  body.appendChild(toolbar);

  if (info.qr_data_url) {
    const qr = document.createElement('img');
    qr.className = 'admin-invite-qr';
    qr.id = 'connect-qr';
    qr.alt = t('settings.admin.qr_alt_connection');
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
        : `<span class="text-muted">${t('settings.admin.deleted_user')}</span>`;
      const reported = r.reported_username
        ? escapeHtml(r.reported_username)
        : `<span class="text-muted">${t('settings.admin.deleted_user')}</span>`;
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
            <button class="btn btn-danger btn-sm" data-dismiss-report="${Number(r.id)}">${t('settings.admin.dismiss')}</button>
          </td>
        </tr>`;
    }).join('');

    main.innerHTML = `<div class="card">
      <div class="card-head"><div class="card-title">${ICONS.alert} ${t('settings.admin.reports')}</div></div>
      <p class="text-muted">${t('settings.admin.reports_retention_hint', { days: REPORT_RETENTION_DAYS_TEXT })}</p>
      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>${t('settings.admin.table_when')}</th>
              <th>${t('settings.admin.table_reporter')}</th>
              <th>${t('settings.admin.table_reported')}</th>
              <th>${t('settings.admin.table_reason')}</th>
              <th>${t('settings.admin.table_details')}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${rows || `<tr><td colspan="6">${emptyState(ICONS.empty, t('settings.admin.no_reports'))}</td></tr>`}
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
      ${emptyState(ICONS.empty, t('settings.admin.failed_to_load'), e.message)}
    </div>`;
  }
}

async function dismissReport(id) {
  if (!Number.isInteger(id) || id <= 0) return;

  const confirmed = await showConfirm(
    t('settings.admin.confirm_dismiss'),
    {
      title: t('settings.admin.dismiss_report'),
      confirmText: t('settings.admin.dismiss'),
      cancelText: t('settings.admin.keep'),
      danger: true,
    }
  );

  if (!confirmed) return;

  try {
    await api(`/api/admin/reports/${id}`, {
      method: 'DELETE',
    });

    showToast(t('settings.admin.report_dismissed'), 'success');

    // Refresh in place — a full navigation re-render would bounce the
    // admin out of the list they are working through.
    await renderAdminReports();
  } catch (e) {
    showToast(e.message || t('settings.admin.dismiss_failed'), 'error');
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
      ${emptyState(ICONS.empty, t('settings.admin.failed_to_load'), e.message)}
    </div>`;
    return;
  }

  const mode = status.registration_mode;
  const modes = status.registration_modes || ['open', 'invite', 'closed'];

  const modeOptions = modes
    .map((m) => `<option value="${escapeHtml(m)}"${m === mode ? ' selected' : ''}>${escapeHtml(MODE_LABELS[m] ? t(MODE_LABELS[m]) : m)}</option>`)
    .join('');

  const inviteRows = inviteRowsHtml(invites);

  main.innerHTML = `
    <div class="card">
      <div class="card-head"><div class="card-title">${ICONS.shield} ${t('settings.admin.registration_mode')}</div></div>

      <p class="hint">
        ${t('settings.admin.registration_mode_help')}
      </p>

      <div class="toolbar">
        <select id="registration-mode">${modeOptions}</select>
        <button class="btn btn-primary btn-sm" id="save-registration-mode">${t('settings.admin.save')}</button>
      </div>

      <p class="hint" id="registration-mode-help">${escapeHtml(REGISTRATION_MODE_HELP_KEYS[mode] ? t(REGISTRATION_MODE_HELP_KEYS[mode]) : '')}</p>
      <div id="registration-mode-error" class="field-error"></div>
    </div>

    <div class="card" id="admin-connect-card">
      <div class="card-head"><div class="card-title">${ICONS.link} ${t('settings.admin.connect_desktop')}</div></div>

      <p class="hint">
        ${t('settings.admin.connect_hint')}
      </p>

      <div id="connect-card-body">${connectError
        ? emptyState(ICONS.alert, t('settings.admin.connect_unavailable'), connectError)
        : loadingState()}</div>
    </div>

    <div class="card">
      <div class="card-head"><div class="card-title">${ICONS.userPlus} ${t('settings.admin.invites')}</div></div>

      <p class="hint">
        ${t('settings.admin.invites_hint')}
      </p>

      <div class="toolbar">
        <input
          type="text"
          id="invite-label"
          placeholder="${t('settings.admin.invite_label_placeholder')}"
          maxlength="100"
        >

        <input
          type="number"
          id="invite-max-uses"
          placeholder="${t('settings.admin.invite_max_uses_placeholder')}"
          min="1"
          max="10000"
          value="1"
        >

        <input
          type="date"
          id="invite-expires"
          title="${t('settings.admin.invite_expiry_title')}"
        >

        <button class="btn btn-primary btn-sm" id="create-invite">+ ${t('settings.admin.create_invite')}</button>
      </div>

      <div id="invite-create-error" class="field-error"></div>
      <div id="invite-created"></div>

      <div class="table-scroll">
        <table class="file-table">
          <thead>
            <tr>
              <th>${t('settings.admin.table_invite')}</th>
              <th>${t('settings.admin.table_label')}</th>
              <th>${t('settings.admin.table_state')}</th>
              <th>${t('settings.admin.table_uses')}</th>
              <th>${t('settings.admin.table_expires')}</th>
              <th>${t('settings.admin.table_created_by')}</th>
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
      modeHelp.textContent = REGISTRATION_MODE_HELP_KEYS[modeSelect.value] ? t(REGISTRATION_MODE_HELP_KEYS[modeSelect.value]) : '';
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

      const modeLabel = MODE_LABELS[saved.registration_mode]
        ? t(MODE_LABELS[saved.registration_mode])
        : saved.registration_mode;
      showToast(t('settings.admin.registration_mode_saved', { mode: modeLabel }));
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
        title.textContent = t('settings.admin.invite_created_title', { id: invite.id });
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
          pinLabel.textContent = t('settings.admin.invite_fingerprint');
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
        copyCode.textContent = t('settings.admin.copy_code');
        copyCode.addEventListener('click', () => copyToClipboard(invite.code));
        actions.appendChild(copyCode);

        const copyLink = document.createElement('button');
        copyLink.className = 'btn btn-sm';
        copyLink.id = 'copy-invite-link';
        copyLink.textContent = t('settings.admin.copy_link');
        copyLink.addEventListener('click', () => copyToClipboard(invite.invite_link));
        actions.appendChild(copyLink);

        box.appendChild(actions);

        if (invite.qr_data_url) {
          const qr = document.createElement('img');
          qr.className = 'admin-invite-qr';
          qr.alt = t('settings.admin.qr_alt_invite');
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

      showToast(t('settings.admin.invite_created_toast'));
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
