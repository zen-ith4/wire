// public/js/chat/group-settings.js
//
// The group settings dialog: members list with role badges, add/remove,
// leave. Extracted from chat/group.js without behavior change (roadmap
// R1.0) so the group-management items (R1.1-R1.3) can grow here instead
// of in the group.js monolith.
//
// State that still belongs to group.js -- the open group's members, the
// membership map, the thread map, the active group id -- is passed in as
// `deps`, so this module imports nothing from group.js and there is no
// import cycle. Call sites are unchanged: group.js keeps the
// window.openGroupSettings entry point and hands it these deps.

import { t } from '../core/i18n.js';
import { api } from '../core/api.js';
import { getCurrentUser } from '../core/auth.js';
import { escapeHtml, showToast } from '../core/utils.js';
import { ICONS } from '../icons.js';
import { avatarHtml } from '../ui/avatar.js';
import { AVATAR_MAX_BYTES, validateImageFile } from '../ui/image-validation.js';
import { showConfirm, cancelPendingConfirm } from '../ui/confirm.js';
import { openDialog } from '../files/dialog.js';
// R6.9: invite links + join requests sections (docs/GROUP_INVITES_DESIGN.md).
// That module imports nothing from here, so there is no cycle.
import { refreshManagement } from './group-management.js';

// Open settings dialogs registered for live role/membership refreshes. Each
// client keeps its own module instance, so this is per tab/device; group.js
// calls refreshOpenGroupSettings() after a group:membership-changed event
// reloads that group's members (badges and own-role controls update without
// reopening the dialog).
const openSettingsDialogs = new Set();

export function refreshOpenGroupSettings(groupId, details = null) {
    const id = Number(groupId);
    for (const entry of [...openSettingsDialogs]) {
        if (!entry.panel.isConnected) {
            openSettingsDialogs.delete(entry);
            continue;
        }
        if (entry.groupId === id) entry.refresh(details || null);
    }
}

// R6.9: does an open settings dialog exist for this group? The join-
// request toast suppresses itself when the dialog is already on screen —
// the requests section refresh is the notification in that case.
export function hasOpenGroupSettings(groupId) {
    const id = Number(groupId);
    for (const entry of openSettingsDialogs) {
        if (entry.panel.isConnected && entry.groupId === id) return true;
    }
    return false;
}

// Close every registered settings dialog for one group. group.js calls this
// when the current user's membership for the group is gone (removed, or the
// group was deleted): a dialog left open would keep offering actions the
// server now refuses. If confirmInDialog() has moved #confirm-modal into a
// closed dialog, settle that confirmation as cancelled (exactly once) and
// return the modal to <body> BEFORE closing the dialog, so the pending
// promise cannot leak and the shared modal is not destroyed with the dialog
// subtree.
export function closeOpenGroupSettings(groupId) {
    const id = Number(groupId);
    for (const entry of [...openSettingsDialogs]) {
        if (entry.groupId !== id) continue;
        openSettingsDialogs.delete(entry);
        if (!entry.panel?.isConnected) continue;
        const modal = document.getElementById('confirm-modal');
        if (modal && entry.dialog?.contains?.(modal)) {
            cancelPendingConfirm();
            document.body.appendChild(modal);
        }
        entry.close?.();
    }
}

// showConfirm() renders #confirm-modal, a plain element in the page. Group
// settings live in a native modal <dialog> (files/dialog.js -> showModal()),
// which puts everything outside it -- #confirm-modal included -- inert and
// UNDER the dialog's top layer. Called from inside that dialog, the
// confirmation is therefore invisible and unclickable, its promise never
// settles, and "Remove member" / "Leave group" silently do nothing. A child of
// the open <dialog> is in the top layer too, so move the confirm modal into it
// for the duration of the question and put it back afterwards. Outside a
// dialog this is exactly showConfirm().
export async function confirmInDialog(panel, message, opts) {
    const dialog = panel?.closest?.('dialog');
    const modal = document.getElementById('confirm-modal');

    if (!dialog || !modal) {
        return showConfirm(message, opts);
    }

    const home = modal.parentNode;
    const next = modal.nextSibling;
    dialog.appendChild(modal);

    try {
        return await showConfirm(message, opts);
    } finally {
        // If this dialog closed while the question was pending (its user
        // lost membership and closeOpenGroupSettings() settled it as
        // cancelled), the modal is already back in <body>; do not re-attach
        // it to a panel that is detached along with the dialog.
        if (home.isConnected) home.insertBefore(modal, next);
    }
}

export async function openGroupSettings(groupId, {
    pickerHtml,
    wirePicker,
    getGroup,
    groupAvatarHtml,
    getMembers,
    getMembership,
    isElevated,
    loadMembers,
    renderMemberBar,
    afterLeave,
}) {
    if (!groupId) return;

    let allUsers = null;
    try {
        allUsers = await api('/api/share/users');
    } catch {
        allUsers = [];
    }

    const meId = Number(getCurrentUser()?.id);

    // The dialog owns this draft; the list and thread catch up from the
    // server's group:updated event (handleGroupUpdated in group.js).
    let currentName = getGroup(groupId)?.name || 'Group';
    let currentAvatarPath = getGroup(groupId)?.avatar_path || '';
    let renaming = false;
    let nameDraft = '';
    // R6.9 description: elevated members edit it (same trust level as
    // the name); everyone else reads it when it exists. The draft is a
    // closure variable exactly like nameDraft, so a live refresh that
    // re-renders the panel mid-edit does not eat the typed text.
    let currentDescription = String(getGroup(groupId)?.description ?? '');
    let descriptionDraft = currentDescription;
    let transferTarget = null;
    let transferDraft = '';
    let deleting = false;
    let deleteDraft = '';

    let liveEntry = null;
    const { dialog, panel, close } = openDialog({
        label: t('chat.group.settings_title'),
        className: 'grp-dialog',
        onClose: () => { if (liveEntry) openSettingsDialogs.delete(liveEntry); },
    });
    panel.classList.add('grp-dialog-panel');

    // Per-dialog in-flight action state. renderPanel() replaces the panel's
    // HTML on every live refresh, and an element's disabled state dies with
    // it; the flags below live in this closure instead, so a re-rendered
    // control stays disabled while its request is still in flight (no
    // duplicate requests) and comes back usable on success, failure or
    // cancel. Each handler sets its flag before the first await and clears
    // it in a finally, so every exit path releases it.
    const pending = {
        role: new Set(),    // user ids with an in-flight promote/demote
        transfer: false,
        avatar: false,
        add: false,
        remove: new Set(),  // user ids with an in-flight remove
        leave: false,
        delete: false,      // owner deleting the whole group
        desc: false,        // R6.9: description save in flight
    };

    const KNOWN_ROLES = new Set(['owner', 'admin', 'member']);

    function roleLabel(role) {
        if (role === 'owner') return t('chat.group.role_owner');
        if (role === 'admin') return t('chat.group.role_admin');
        if (role === 'member') return t('chat.group.role_member');
        return role;
    }

    function myRole() {
        return getMembership(groupId)?.role || '';
    }

    function canManageNow() {
        return isElevated(myRole());
    }

    function closeMemberMenus() {
        panel.querySelectorAll('[data-member-menu]').forEach((menu) => {
            if (menu.hidden) return;
            menu.hidden = true;
            const trigger = panel.querySelector(`[data-member-actions="${Number(menu.dataset.memberMenu)}"]`);
            if (trigger) trigger.setAttribute('aria-expanded', 'false');
        });
    }

    // Outside click closes any open member menu. Delegated on the panel once
    // (renderPanel replaces innerHTML, not the panel element).
    panel.addEventListener('click', (e) => {
        if (e.target.closest?.('[data-member-menu], [data-member-actions]')) return;
        closeMemberMenus();
    });

    // Mirror the server's role rules (groups.controller.js): promote,
    // demote and transfer are owner-only. Removal stays the existing
    // visible Remove button so the role-specific overflow menu only holds
    // actions for an owner acting on someone else's row.
    function memberActionsFor(member) {
        const uid = Number(member.user_id);
        if (!Number.isInteger(uid) || uid <= 0 || uid === meId) return [];
        if (myRole() !== 'owner') return [];
        const targetRole = member.role;
        const actions = [];
        if (targetRole === 'member') {
            actions.push({ key: 'promote', label: t('chat.group.make_admin') });
        } else if (targetRole === 'admin') {
            actions.push({ key: 'demote', label: t('chat.group.remove_admin') });
        }
        if (targetRole === 'member' || targetRole === 'admin') {
            actions.push({ key: 'transfer', label: t('chat.group.transfer_ownership') });
        }
        return actions;
    }

    // Existing canRemove semantics (groups.controller.js / group.js): owner
    // removes anyone except self; admin removes plain members only.
    function canRemoveMember(member) {
        const uid = Number(member.user_id);
        if (!Number.isInteger(uid) || uid <= 0 || uid === meId) return false;
        const actorRole = myRole();
        if (actorRole === 'owner') return member.role === 'member' || member.role === 'admin';
        if (actorRole === 'admin') return member.role === 'member';
        return false;
    }

    function transferConfirmHtml() {
        if (!transferTarget) return '';
        return `
            <div class="grp-transfer-confirm" role="group" aria-labelledby="grp-transfer-title">
                <h3 class="grp-dialog-title" id="grp-transfer-title">${t('chat.group.transfer_ownership')}</h3>
                <p class="grp-transfer-help">
                    ${t('chat.group.transfer_confirm_body', { name: `<strong><bdi>${escapeHtml(transferTarget.username)}</bdi></strong>` })}
                    ${t('chat.group.confirm_type', { name: `<strong><bdi>${escapeHtml(currentName)}</bdi></strong>` })}
                </p>
                <label class="grp-picker-label" for="grp-transfer-input">${t('chat.group.name_label')}</label>
                <input type="text" id="grp-transfer-input" class="input grp-name-input" autocomplete="off" value="${escapeHtml(transferDraft)}" aria-describedby="grp-transfer-error">
                <div class="grp-field-error" id="grp-transfer-error" role="alert" hidden>${t('chat.group.type_name_to_confirm')}</div>
                <div class="grp-rename-actions">
                    <button type="button" class="btn btn-ghost" id="grp-transfer-cancel">${t('settings.cancel')}</button>
                    <button type="button" class="btn btn-danger" id="grp-transfer-confirm"${pending.transfer ? ' disabled' : ''}>${pending.transfer ? t('chat.group.transferring') : t('chat.group.transfer_ownership')}</button>
                </div>
            </div>
        `;
    }

    // Owner-only typed-name confirmation for DELETE /api/groups/:id. Same
    // visual language as the transfer confirmation (red-bordered panel),
    // same rules: exact group name, Enter confirms, Escape cancels. On
    // success the server tells every member -- this client included --
    // via group:membership-changed {type: 'removed', group_deleted: true};
    // that event owns the cleanup (forget keys, drop the thread, back to
    // the list), so the handler only closes this dialog.
    function deleteConfirmHtml() {
        if (!deleting) return '';
        return `
            <div class="grp-transfer-confirm" role="group" aria-labelledby="grp-delete-title">
                <h3 class="grp-dialog-title" id="grp-delete-title">${t('chat.group.delete_group')}</h3>
                <p class="grp-transfer-help">
                    ${t('chat.group.delete_confirm_body', { name: `<strong><bdi>${escapeHtml(currentName)}</bdi></strong>` })}
                    ${t('chat.group.confirm_type', { name: `<strong><bdi>${escapeHtml(currentName)}</bdi></strong>` })}
                </p>
                <label class="grp-picker-label" for="grp-delete-input">${t('chat.group.name_label')}</label>
                <input type="text" id="grp-delete-input" class="input grp-name-input" autocomplete="off" value="${escapeHtml(deleteDraft)}" aria-describedby="grp-delete-error">
                <div class="grp-field-error" id="grp-delete-error" role="alert" hidden>${t('chat.group.type_name_to_confirm')}</div>
                <div class="grp-rename-actions">
                    <button type="button" class="btn btn-ghost" id="grp-delete-cancel">${t('settings.cancel')}</button>
                    <button type="button" class="btn btn-danger" id="grp-delete-confirm"${pending.delete ? ' disabled' : ''}>${pending.delete ? t('chat.group.deleting') : t('chat.group.delete_group')}</button>
                </div>
            </div>
        `;
    }

    function renameFormHtml() {
        return `
            <div class="grp-field grp-rename-field">
                <div class="grp-field-head">
                    <label class="grp-picker-label" for="grp-rename-input">${t('chat.group.name_label')}</label>
                    <span class="grp-char-count" id="grp-rename-count">${nameDraft.length}/100</span>
                </div>
                <input type="text" id="grp-rename-input" class="input grp-name-input" maxlength="100" autocomplete="off" value="${escapeHtml(nameDraft)}" aria-describedby="grp-rename-error">
                <div class="grp-field-error" id="grp-rename-error" role="alert" hidden>${t('chat.group.name_required')}</div>
                <div class="grp-rename-actions">
                    <button type="button" class="btn btn-ghost" id="grp-rename-cancel">${t('settings.cancel')}</button>
                    <button type="button" class="btn btn-primary" id="grp-rename-save">${t('chat.group.save')}</button>
                </div>
            </div>
        `;
    }

    // R6.9: group description. Elevated members edit it (the same trust
    // level as renaming); plain members only read it when one exists —
    // the description is group metadata, not an access control surface.
    function descriptionSectionHtml() {
        if (canManageNow()) {
            return `
                <div class="grp-section grp-desc-section">
                    <div class="grp-field">
                        <div class="grp-field-head">
                            <label class="grp-picker-label" for="grp-desc-input">${t('chat.group.description_label')}</label>
                            <span class="grp-char-count" id="grp-desc-count">${descriptionDraft.length}/500</span>
                        </div>
                        <textarea id="grp-desc-input" class="input grp-desc-input" rows="3" maxlength="500" placeholder="${t('chat.group.description_placeholder')}" aria-describedby="grp-desc-count">${escapeHtml(descriptionDraft)}</textarea>
                        <div class="grp-rename-actions">
                            <button type="button" class="btn btn-primary btn-sm" id="grp-desc-save"${pending.desc ? ' disabled' : ''}>${t('chat.group.save')}</button>
                        </div>
                    </div>
                </div>
            `;
        }
        return currentDescription
            ? `<p class="grp-desc-view" dir="auto">${escapeHtml(currentDescription)}</p>`
            : '';
    }

    // R6.9: invite links + join requests sections, elevated members only.
    // group-management.js fetches and paints both containers after this
    // panel's HTML is in place (refreshManagement, called at the end of
    // renderPanel below).
    function managementSectionsHtml() {
        return `
            <div class="grp-section">
                <div class="grp-section-head">
                    <h4 class="grp-section-title">${t('chat.group.invites_title')}</h4>
                </div>
                <p class="grp-transfer-help">${t('chat.group.invites_hint')}</p>
                <div id="grp-link-create-slot"></div>
                <div id="grp-invites-body" class="grp-mgmt-list"></div>
            </div>
            <div class="grp-section">
                <div class="grp-section-head">
                    <h4 class="grp-section-title">${t('chat.group.requests_title')}</h4>
                </div>
                <div id="grp-requests-body" class="grp-mgmt-list"></div>
            </div>
        `;
    }

    function renderPanel(details = null) {
        // A group:updated refresh (a remote rename / avatar change) feeds
        // the committed name and avatar back into this dialog, so the
        // header and the typed transfer confirmation never compare against
        // a stale snapshot. An unsaved rename draft (nameDraft) is never
        // overwritten here -- only the committed fields move.
        if (details?.name) currentName = String(details.name);
        if (details?.avatar_path) currentAvatarPath = String(details.avatar_path);
        // Same rule as the rename draft: a remote description change only
        // reaches an untouched draft — text the user is typing wins.
        if (details && 'description' in details) {
            const incoming = String(details.description ?? '');
            if (descriptionDraft === currentDescription) descriptionDraft = incoming;
            currentDescription = incoming;
        }

        const members = getMembers();
        const memberIds = new Set(members.map((m) => Number(m.user_id)));
        const addable = allUsers.filter((u) => !memberIds.has(Number(u.id)));
        const canManage = canManageNow();

        // A live role change (e.g. this owner's own transfer landed before
        // the POST response) must not leave a stale transfer prompt open.
        if (transferTarget) {
            const stillMember = members.some((m) => Number(m.user_id) === Number(transferTarget.userId));
            if (myRole() !== 'owner' || !stillMember) {
                transferTarget = null;
                transferDraft = '';
            }
        }

        // Same rule for the delete prompt: an owner who is no longer owner
        // (transferred ownership, or the group vanished) never keeps the
        // confirmation box open.
        if (deleting && myRole() !== 'owner') {
            deleting = false;
            deleteDraft = '';
        }

        panel.innerHTML = `
            <div class="grp-settings-header">
                ${groupAvatarHtml({ id: groupId, name: currentName, avatar_path: currentAvatarPath }, 'conv-avatar grp-settings-avatar')}
                <div class="grp-settings-head">
                    ${renaming
                        ? renameFormHtml()
                        : `<h3 class="grp-dialog-title" id="grp-settings-name">${escapeHtml(currentName)}</h3>`}
                    ${canManage && !renaming
                        ? `<div class="grp-settings-actions">
                            <button type="button" class="btn btn-ghost btn-sm grp-rename-start" id="grp-rename-start">${t('chat.group.rename')}</button>
                            <button type="button" class="btn btn-ghost btn-sm grp-avatar-change" id="grp-avatar-change"${pending.avatar ? ' disabled' : ''} aria-label="${t('chat.group.change_photo_aria')}">${pending.avatar ? t('chat.group.uploading') : t('chat.group.change_photo')}</button>
                            <input type="file" id="grp-avatar-input" class="hidden" accept="image/jpeg,image/png,image/webp,image/gif">
                        </div>`
                        : ''}
                </div>
            </div>
            ${transferTarget ? transferConfirmHtml() : ''}
            ${descriptionSectionHtml()}
            <div class="grp-section grp-members-section">
            <div class="grp-section-head">
                <h3 class="grp-section-title">${t('chat.group.members')} <span class="grp-dialog-sub">${members.length}</span></h3>
            </div>
            <div class="member-list grp-member-list">
                ${members
                    .map((m) => {
                        const uid = Number(m.user_id);
                        const actions = memberActionsFor(m);
                        const menuId = `grp-member-menu-${uid}`;
                        const removable = canRemoveMember(m);
                        return `
                        <div class="member-row grp-member-row">
                            ${avatarHtml(m.user_id, m.username, 'conv-avatar', false, true)}
                            <div class="grp-member-main">
                                <div class="grp-member-name"><bdi>${escapeHtml(m.username)}</bdi>${uid === meId ? ` <span class="grp-you">${t('files.you')}</span>` : ''}</div>
                            </div>
                            <span class="grp-member-role grp-role-badge grp-role-${KNOWN_ROLES.has(m.role) ? m.role : 'other'}">${escapeHtml(roleLabel(m.role))}</span>
                            ${actions.length ? `
                                <button type="button" class="btn btn-ghost btn-icon grp-member-actions-btn" data-member-actions="${uid}" aria-label="${t('chat.group.more_actions_for', { name: escapeHtml(m.username) })}" aria-haspopup="menu" aria-expanded="false" aria-controls="${menuId}" title="${t('chat.group.more_actions')}">${ICONS.more}</button>
                                <div class="grp-member-menu" id="${menuId}" role="menu" data-member-menu="${uid}" aria-label="${t('chat.group.actions_for', { name: escapeHtml(m.username) })}" hidden>
                                    ${actions.map((action) => `<button type="button" class="grp-member-menu-item${action.danger ? ' is-danger' : ''}" role="menuitem" data-member-action="${action.key}" data-user-id="${uid}"${pending.role.has(uid) ? ' disabled' : ''}>${action.label}</button>`).join('')}
                                </div>`
                            : ''}
                            ${removable
                                ? `<button type="button" class="btn btn-ghost btn-sm grp-remove-btn" data-remove-user="${uid}"${pending.remove.has(uid) ? ' disabled' : ''} aria-label="${t('chat.group.remove_user_aria', { name: escapeHtml(m.username) })}">${t('files.remove')}</button>`
                                : ''}
                        </div>
                    `;
                    })
                    .join('')}
            </div>
            </div>
            ${canManage
                ? `
                    <div class="grp-section">
                        <div class="grp-section-head">
                            <h4 class="grp-section-title">${t('chat.group.add_people_label')} <span class="grp-picker-count" id="add-member-count"></span></h4>
                        </div>
                        ${pickerHtml('add-member')}
                        <button type="button" class="btn btn-primary grp-add-btn" id="add-member-btn" disabled${addable.length ? '' : ' hidden'}>${pending.add ? t('chat.group.adding') : t('files.add')}</button>
                    </div>
                    ${managementSectionsHtml()}
                `
                : ''}
            ${myRole() === 'owner' && !deleting
                ? `
                    <div class="grp-section grp-danger-zone">
                        <div class="grp-section-head">
                            <h4 class="grp-section-title">${t('chat.group.danger_zone')}</h4>
                        </div>
                        <p class="grp-transfer-help">${t('chat.group.danger_hint')}</p>
                        <button type="button" class="btn btn-danger" id="grp-delete-start"${pending.delete ? ' disabled' : ''}>${t('chat.group.delete_group')}</button>
                    </div>
                `
                : ''}
            ${deleteConfirmHtml()}
            <div class="grp-settings-footer">
                <button type="button" class="btn btn-danger" id="leave-group-btn"${pending.leave ? ' disabled' : ''}>${pending.leave ? t('chat.group.leaving') : t('chat.group.leave')}</button>
                <button type="button" class="btn btn-ghost" id="group-settings-close">${t('files.close')}</button>
            </div>
        `;

        panel.querySelector('#group-settings-close').addEventListener('click', close);

        const renameStart = panel.querySelector('#grp-rename-start');
        if (renameStart) {
            renameStart.addEventListener('click', () => {
                renaming = true;
                nameDraft = currentName;
                renderPanel();
                const input = panel.querySelector('#grp-rename-input');
                input.focus();
                input.select();
            });
        }

        const renameInput = panel.querySelector('#grp-rename-input');
        if (renameInput) {
            const countEl = panel.querySelector('#grp-rename-count');
            const errEl = panel.querySelector('#grp-rename-error');
            const saveBtn = panel.querySelector('#grp-rename-save');

            renameInput.addEventListener('input', () => {
                // Keep the closure draft in step with every keystroke so a
                // live refresh (renderPanel) re-renders this form with the
                // unsaved text instead of the stale snapshot.
                nameDraft = renameInput.value;
                countEl.textContent = `${renameInput.value.length}/100`;
                if (renameInput.value.trim()) {
                    errEl.hidden = true;
                    renameInput.classList.remove('has-error');
                }
            });

            renameInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    saveBtn.click();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    renaming = false;
                    renderPanel();
                }
            });

            panel.querySelector('#grp-rename-cancel').addEventListener('click', () => {
                renaming = false;
                renderPanel();
            });

            saveBtn.addEventListener('click', async () => {
                const name = renameInput.value.trim();
                if (!name) {
                    errEl.hidden = false;
                    renameInput.classList.add('has-error');
                    renameInput.focus();
                    return;
                }
                if (name === currentName) {
                    renaming = false;
                    renderPanel();
                    return;
                }
                saveBtn.disabled = true;
                saveBtn.textContent = 'Saving…';
                try {
                    const saved = await api(`/api/groups/${groupId}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name }),
                    });
                    currentName = saved?.name || name;
                    renaming = false;
                    renderPanel();
                } catch (e) {
                    saveBtn.disabled = false;
                    saveBtn.textContent = 'Save';
                    showToast(e.message, 'error');
                }
            });
        }

        const avatarChangeBtn = panel.querySelector('#grp-avatar-change');
        const avatarInput = panel.querySelector('#grp-avatar-input');
        if (avatarChangeBtn && avatarInput) {
            avatarChangeBtn.addEventListener('click', () => avatarInput.click());

            avatarInput.addEventListener('change', async () => {
                const file = avatarInput.files?.[0];
                if (!file) return;

                const validationError = validateImageFile(file, AVATAR_MAX_BYTES);
                if (validationError) {
                    showToast(validationError, 'error');
                    avatarInput.value = '';
                    return;
                }

                if (pending.avatar) return;
                pending.avatar = true;

                const previewUrl = URL.createObjectURL(file);
                const avatarEl = panel.querySelector('.grp-settings-avatar');
                const initialsEl = avatarEl?.querySelector('.avatar-initials');
                if (avatarEl) {
                    avatarEl.style.backgroundImage = `url("${previewUrl}")`;
                    avatarEl.style.backgroundSize = 'cover';
                    avatarEl.style.backgroundPosition = 'center';
                    if (initialsEl) initialsEl.textContent = '';
                }

                avatarChangeBtn.disabled = true;
                avatarChangeBtn.textContent = 'Uploading…';

                try {
                    const form = new FormData();
                    form.append('avatar', file);
                    const saved = await api(`/api/groups/${groupId}/avatar`, {
                        method: 'POST',
                        body: form,
                    });
                    if (saved?.avatar_path) currentAvatarPath = saved.avatar_path;
                    showToast(t('chat.group.photo_updated'), 'success');
                } catch (e) {
                    showToast(e.message, 'error');
                } finally {
                    pending.avatar = false;
                    URL.revokeObjectURL(previewUrl);
                    // Rebuild the header avatar from the committed path (the
                    // new one on success, the old one on failure) with the
                    // control enabled again. renderPanel also replaces the
                    // file input, so any stale selection dies with it.
                    renderPanel();
                }
            });
        }

        panel.querySelectorAll('[data-member-actions]').forEach((trigger) => {
            const userId = Number(trigger.dataset.memberActions);
            const menu = panel.querySelector(`[data-member-menu="${Number(userId)}"]`);
            if (!menu) return;

            trigger.addEventListener('click', (e) => {
                e.stopPropagation();
                const opening = menu.hidden;
                closeMemberMenus();
                if (opening) {
                    menu.hidden = false;
                    trigger.setAttribute('aria-expanded', 'true');
                    menu.querySelector('.grp-member-menu-item')?.focus();
                }
            });

            menu.addEventListener('keydown', (e) => {
                if (e.key !== 'Escape') return;
                e.preventDefault();
                e.stopPropagation();
                closeMemberMenus();
                trigger.focus();
            });

            menu.querySelectorAll('[data-member-action]').forEach((item) => {
                item.addEventListener('click', async () => {
                    const action = item.dataset.memberAction;
                    closeMemberMenus();
                    const member = getMembers().find((m) => Number(m.user_id) === userId);
                    if (!member) return;

                    if (action === 'transfer') {
                        transferTarget = {
                            userId: Number(member.user_id),
                            username: String(member.username ?? ''),
                        };
                        transferDraft = '';
                        renderPanel();
                        panel.querySelector('#grp-transfer-input')?.focus();
                        return;
                    }

                    if (action !== 'promote' && action !== 'demote') return;

                    if (pending.role.has(userId)) return;
                    pending.role.add(userId);
                    try {
                        await api(`/api/groups/${groupId}/admins/${userId}`, {
                            method: action === 'promote' ? 'POST' : 'DELETE',
                        });
                        await loadMembers(groupId);
                        renderMemberBar();
                    } catch (e) {
                        showToast(e.message, 'error');
                    } finally {
                        pending.role.delete(userId);
                        // Re-render either way: success repaints the new
                        // badges and controls, failure rebuilds the menu
                        // item enabled again (a live refresh may already
                        // have replaced this element).
                        renderPanel();
                    }
                });
            });
        });

        const transferInput = panel.querySelector('#grp-transfer-input');
        if (transferInput && transferTarget) {
            const transferErr = panel.querySelector('#grp-transfer-error');
            const transferCancel = panel.querySelector('#grp-transfer-cancel');
            const transferConfirm = panel.querySelector('#grp-transfer-confirm');

            const clearTransferError = () => {
                if (transferInput.value.trim()) {
                    transferErr.hidden = true;
                    transferInput.classList.remove('has-error');
                }
            };

            transferInput.addEventListener('input', () => {
                transferDraft = transferInput.value;
                clearTransferError();
            });

            transferInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    transferConfirm.click();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    transferTarget = null;
                    transferDraft = '';
                    renderPanel();
                }
            });

            transferCancel.addEventListener('click', () => {
                transferTarget = null;
                transferDraft = '';
                renderPanel();
            });

            transferConfirm.addEventListener('click', async () => {
                const typed = transferInput.value.trim();
                if (typed !== currentName) {
                    transferErr.hidden = false;
                    transferInput.classList.add('has-error');
                    transferInput.focus();
                    return;
                }
                const target = transferTarget;
                if (!target) return;
                if (pending.transfer) return;
                pending.transfer = true;
                transferConfirm.disabled = true;
                transferConfirm.textContent = 'Transferring…';
                try {
                    await api(`/api/groups/${groupId}/transfer-ownership`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ userId: Number(target.userId) }),
                    });
                    transferTarget = null;
                    transferDraft = '';
                    showToast(t('chat.group.ownership_transferred'), 'success');
                    await loadMembers(groupId);
                    renderMemberBar();
                    renderPanel();
                } catch (e) {
                    showToast(e.message, 'error');
                } finally {
                    pending.transfer = false;
                    // Success closed the prompt already; on failure re-render
                    // it enabled again (a live refresh may have replaced the
                    // button while the request was in flight).
                    if (transferTarget) renderPanel();
                }
            });
        }

        const deleteStart = panel.querySelector('#grp-delete-start');
        if (deleteStart) {
            deleteStart.addEventListener('click', () => {
                if (pending.delete) return;
                deleting = true;
                deleteDraft = '';
                renderPanel();
                panel.querySelector('#grp-delete-input')?.focus();
            });
        }

        const deleteInput = panel.querySelector('#grp-delete-input');
        if (deleteInput && deleting) {
            const deleteErr = panel.querySelector('#grp-delete-error');
            const deleteCancel = panel.querySelector('#grp-delete-cancel');
            const deleteConfirm = panel.querySelector('#grp-delete-confirm');

            const clearDeleteError = () => {
                if (deleteInput.value.trim()) {
                    deleteErr.hidden = true;
                    deleteInput.classList.remove('has-error');
                }
            };

            deleteInput.addEventListener('input', () => {
                deleteDraft = deleteInput.value;
                clearDeleteError();
            });

            deleteInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    deleteConfirm.click();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    deleting = false;
                    deleteDraft = '';
                    renderPanel();
                }
            });

            deleteCancel.addEventListener('click', () => {
                deleting = false;
                deleteDraft = '';
                renderPanel();
            });

            deleteConfirm.addEventListener('click', async () => {
                const typed = deleteInput.value.trim();
                if (typed !== currentName) {
                    deleteErr.hidden = false;
                    deleteInput.classList.add('has-error');
                    deleteInput.focus();
                    return;
                }
                if (pending.delete) return;
                pending.delete = true;
                deleteConfirm.disabled = true;
                deleteConfirm.textContent = 'Deleting…';
                try {
                    await api(`/api/groups/${groupId}`, { method: 'DELETE' });
                    // Cleanup belongs to the server's removed/group_deleted
                    // event (it reaches every member, this client included);
                    // just stop offering controls for a group that is gone.
                    close();
                } catch (e) {
                    showToast(e.message, 'error');
                } finally {
                    pending.delete = false;
                    // Success closed the dialog already; on failure (or a
                    // cancel of the prompt while the request was in flight)
                    // the confirmation box comes back usable.
                    if (deleting && panel.isConnected) renderPanel();
                }
            });
        }

        panel.querySelectorAll('[data-remove-user]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const userId = Number(btn.dataset.removeUser);
                if (pending.remove.has(userId)) return;
                pending.remove.add(userId);
                try {
                    const confirmed = await confirmInDialog(panel, t('chat.group.remove_member_confirm'), { title: t('chat.group.remove_member') });
                    if (!confirmed) return;
                    await api(`/api/groups/${groupId}/members/${userId}`, { method: 'DELETE' });
                    await loadMembers(groupId);
                    renderMemberBar();
                } catch (e) {
                    showToast(e.message, 'error');
                } finally {
                    pending.remove.delete(userId);
                    // Re-render either way: a cancel, a failure and a live
                    // refresh all leave the row's controls rebuildable.
                    renderPanel();
                }
            });
        });

        const addBtn = panel.querySelector('#add-member-btn');
        if (addBtn) {
            const picker = wirePicker(panel, 'add-member', {
                emptyTitle: t('chat.group.everyone_here'),
                emptySubtitle: t('chat.group.nobody_left'),
                onChange: (sel) => {
                    addBtn.disabled = sel.size === 0;
                    addBtn.textContent = sel.size > 1 ? t('chat.group.add_people', { count: sel.size }) : 'Add';
                },
            });
            picker.setUsers(addable);

            addBtn.addEventListener('click', async () => {
                const ids = [...picker.selected.keys()].filter((n) => Number.isInteger(n) && n > 0);
                if (!ids.length) return;
                if (pending.add) return;
                pending.add = true;
                addBtn.disabled = true;
                addBtn.textContent = 'Adding…';
                const failed = [];
                try {
                    for (const userId of ids) {
                        try {
                            await api(`/api/groups/${groupId}/members`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ user_id: userId }),
                            });
                        } catch (e) {
                            failed.push(e.message);
                        }
                    }
                    if (failed.length) showToast(failed.length === ids.length ? failed[0] : t('chat.group.add_partial_failed', { failed: failed.length, total: ids.length }), 'error');
                    try {
                        await loadMembers(groupId);
                        renderMemberBar();
                    } catch (e) {
                        showToast(e.message, 'error');
                    }
                } finally {
                    pending.add = false;
                    renderPanel();
                }
            });
        }

        const leaveBtn = panel.querySelector('#leave-group-btn');
        leaveBtn.addEventListener('click', async () => {
            if (pending.leave) return;
            pending.leave = true;
            leaveBtn.disabled = true;
            leaveBtn.textContent = 'Leaving…';
            try {
                const confirmed = await confirmInDialog(panel, t('chat.group.leave_confirm'), { title: t('chat.group.leave'), confirmText: 'Leave' });
                if (!confirmed) return;
                await api(`/api/groups/${groupId}/leave`, { method: 'POST' });
                close();
                await afterLeave(groupId);
            } catch (e) {
                showToast(e.message, 'error');
            } finally {
                pending.leave = false;
                // On success the dialog is already closed (rendering is
                // moot); on failure or cancel, restore the button.
                if (panel.isConnected) renderPanel();
            }
        });

        // R6.9: description save. Dedicated endpoint — a rename request
        // never has to carry it. The draft lives in the closure so a live
        // refresh during typing does not eat the text; the commit updates
        // both the draft and the committed value.
        const descInput = panel.querySelector('#grp-desc-input');
        if (descInput) {
            const descCount = panel.querySelector('#grp-desc-count');
            const descSave = panel.querySelector('#grp-desc-save');

            descInput.addEventListener('input', () => {
                descriptionDraft = descInput.value;
                if (descCount) descCount.textContent = `${descInput.value.length}/500`;
            });

            descSave?.addEventListener('click', async () => {
                if (pending.desc) return;
                pending.desc = true;
                descSave.disabled = true;
                try {
                    const saved = await api(`/api/groups/${groupId}/description`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ description: descriptionDraft.trim() }),
                    });
                    currentDescription = String(saved?.description ?? '');
                    descriptionDraft = currentDescription;
                    showToast(t('chat.group.description_saved'), 'success');
                } catch (e) {
                    showToast(e.message, 'error');
                } finally {
                    pending.desc = false;
                    if (panel.isConnected) renderPanel();
                }
            });
        }

        // R6.9: fill the invite-links and join-requests sections. Fire and
        // forget — group-management.js guards against stale paints with a
        // per-panel generation counter, and both endpoints are
        // elevated-only server-side, so a role change mid-flight simply
        // fails the fetches and leaves the sections empty.
        if (canManage) {
            void refreshManagement(panel, groupId, { confirmInDialog, loadMembers, renderMemberBar });
        }
    }

    liveEntry = {
        groupId: Number(groupId),
        panel,
        dialog,
        close,
        refresh: (details = null) => renderPanel(details),
    };
    openSettingsDialogs.add(liveEntry);
    renderPanel();
}
