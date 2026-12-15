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

import { api } from '../core/api.js';
import { getCurrentUser } from '../core/auth.js';
import { escapeHtml, showToast } from '../core/utils.js';
import { ICONS } from '../icons.js';
import { avatarHtml } from '../ui/avatar.js';
import { AVATAR_MAX_BYTES, validateImageFile } from '../ui/image-validation.js';
import { showConfirm } from '../ui/confirm.js';
import { openDialog } from '../files/dialog.js';

// Open settings dialogs registered for live role/membership refreshes. Each
// client keeps its own module instance, so this is per tab/device; group.js
// calls refreshOpenGroupSettings() after a group:membership-changed event
// reloads that group's members (badges and own-role controls update without
// reopening the dialog).
const openSettingsDialogs = new Set();

export function refreshOpenGroupSettings(groupId) {
    const id = Number(groupId);
    for (const entry of [...openSettingsDialogs]) {
        if (!entry.panel.isConnected) {
            openSettingsDialogs.delete(entry);
            continue;
        }
        if (entry.groupId === id) entry.refresh();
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
        home.insertBefore(modal, next);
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
    let transferTarget = null;
    let transferDraft = '';

    let liveEntry = null;
    const { panel, close } = openDialog({
        label: 'Group settings',
        className: 'grp-dialog',
        onClose: () => { if (liveEntry) openSettingsDialogs.delete(liveEntry); },
    });
    panel.classList.add('grp-dialog-panel');

    const KNOWN_ROLES = new Set(['owner', 'admin', 'member']);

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
            actions.push({ key: 'promote', label: 'Make admin' });
        } else if (targetRole === 'admin') {
            actions.push({ key: 'demote', label: 'Remove admin' });
        }
        if (targetRole === 'member' || targetRole === 'admin') {
            actions.push({ key: 'transfer', label: 'Transfer ownership' });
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
                <h3 class="grp-dialog-title" id="grp-transfer-title">Transfer ownership</h3>
                <p class="grp-transfer-help">
                    Make <strong>${escapeHtml(transferTarget.username)}</strong> the group owner? You will become an admin.
                    Type <strong>${escapeHtml(currentName)}</strong> to confirm.
                </p>
                <label class="grp-picker-label" for="grp-transfer-input">Group name</label>
                <input type="text" id="grp-transfer-input" class="input grp-name-input" autocomplete="off" value="${escapeHtml(transferDraft)}" aria-describedby="grp-transfer-error">
                <div class="grp-field-error" id="grp-transfer-error" role="alert" hidden>Type the group name to confirm.</div>
                <div class="grp-rename-actions">
                    <button type="button" class="btn btn-ghost" id="grp-transfer-cancel">Cancel</button>
                    <button type="button" class="btn btn-danger" id="grp-transfer-confirm">Transfer ownership</button>
                </div>
            </div>
        `;
    }

    function renameFormHtml() {
        return `
            <div class="grp-field grp-rename-field">
                <div class="grp-field-head">
                    <label class="grp-picker-label" for="grp-rename-input">Group name</label>
                    <span class="grp-char-count" id="grp-rename-count">${nameDraft.length}/100</span>
                </div>
                <input type="text" id="grp-rename-input" class="input grp-name-input" maxlength="100" autocomplete="off" value="${escapeHtml(nameDraft)}" aria-describedby="grp-rename-error">
                <div class="grp-field-error" id="grp-rename-error" role="alert" hidden>Give your group a name.</div>
                <div class="grp-rename-actions">
                    <button type="button" class="btn btn-ghost" id="grp-rename-cancel">Cancel</button>
                    <button type="button" class="btn btn-primary" id="grp-rename-save">Save</button>
                </div>
            </div>
        `;
    }

    function renderPanel() {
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

        panel.innerHTML = `
            <div class="grp-settings-header">
                ${groupAvatarHtml({ id: groupId, name: currentName, avatar_path: currentAvatarPath }, 'conv-avatar grp-settings-avatar')}
                <div class="grp-settings-head">
                    ${renaming
                        ? renameFormHtml()
                        : `<h3 class="grp-dialog-title" id="grp-settings-name">${escapeHtml(currentName)}</h3>`}
                    ${canManage && !renaming
                        ? `<div class="grp-settings-actions">
                            <button type="button" class="btn btn-ghost btn-sm grp-rename-start" id="grp-rename-start">Rename</button>
                            <button type="button" class="btn btn-ghost btn-sm grp-avatar-change" id="grp-avatar-change" aria-label="Change group photo">Change photo</button>
                            <input type="file" id="grp-avatar-input" class="hidden" accept="image/jpeg,image/png,image/webp,image/gif">
                        </div>`
                        : ''}
                </div>
            </div>
            ${transferTarget ? transferConfirmHtml() : ''}
            <h3 class="grp-dialog-title">Group members <span class="grp-dialog-sub">${members.length}</span></h3>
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
                                <div class="grp-member-name">${escapeHtml(m.username)}${uid === meId ? ' <span class="grp-you">you</span>' : ''}</div>
                            </div>
                            <span class="grp-member-role grp-role-badge grp-role-${KNOWN_ROLES.has(m.role) ? m.role : 'other'}">${escapeHtml(m.role)}</span>
                            ${actions.length ? `
                                <button type="button" class="btn btn-ghost btn-icon grp-member-actions-btn" data-member-actions="${uid}" aria-label="More actions for ${escapeHtml(m.username)}" aria-haspopup="menu" aria-expanded="false" aria-controls="${menuId}" title="More actions">${ICONS.more}</button>
                                <div class="grp-member-menu" id="${menuId}" role="menu" data-member-menu="${uid}" aria-label="Actions for ${escapeHtml(m.username)}" hidden>
                                    ${actions.map((action) => `<button type="button" class="grp-member-menu-item${action.danger ? ' is-danger' : ''}" role="menuitem" data-member-action="${action.key}" data-user-id="${uid}">${action.label}</button>`).join('')}
                                </div>`
                            : ''}
                            ${removable
                                ? `<button type="button" class="btn btn-ghost btn-sm grp-remove-btn" data-remove-user="${uid}" aria-label="Remove ${escapeHtml(m.username)}">Remove</button>`
                                : ''}
                        </div>
                    `;
                    })
                    .join('')}
            </div>
            ${canManage
                ? `
                    <div class="grp-section">
                        <div class="grp-picker-label">Add people <span class="grp-picker-count" id="add-member-count"></span></div>
                        ${pickerHtml('add-member')}
                        <button type="button" class="btn btn-primary grp-add-btn" id="add-member-btn" disabled${addable.length ? '' : ' hidden'}>Add</button>
                    </div>
                `
                : ''}
            <div class="grp-settings-footer">
                <button type="button" class="btn btn-danger" id="leave-group-btn">Leave group</button>
                <button type="button" class="btn btn-ghost" id="group-settings-close">Close</button>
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

                const previewUrl = URL.createObjectURL(file);
                const avatarEl = panel.querySelector('.grp-settings-avatar');
                const initialsEl = avatarEl?.querySelector('.avatar-initials');
                const previousBackground = avatarEl?.style.backgroundImage || '';
                const previousInitials = initialsEl ? initialsEl.textContent : '';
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
                    URL.revokeObjectURL(previewUrl);
                    avatarInput.value = '';
                    showToast('Photo updated', 'success');
                    renderPanel();
                } catch (e) {
                    if (avatarEl) {
                        avatarEl.style.backgroundImage = previousBackground;
                        avatarEl.style.backgroundSize = previousBackground ? 'cover' : '';
                        avatarEl.style.backgroundPosition = previousBackground ? 'center' : '';
                        if (initialsEl) initialsEl.textContent = previousInitials;
                    }
                    URL.revokeObjectURL(previewUrl);
                    avatarInput.value = '';
                    avatarChangeBtn.disabled = false;
                    avatarChangeBtn.textContent = 'Change photo';
                    showToast(e.message, 'error');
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

                    item.disabled = true;
                    try {
                        await api(`/api/groups/${groupId}/admins/${userId}`, {
                            method: action === 'promote' ? 'POST' : 'DELETE',
                        });
                        await loadMembers(groupId);
                        renderMemberBar();
                        renderPanel();
                    } catch (e) {
                        item.disabled = false;
                        showToast(e.message, 'error');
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
                    showToast('Ownership transferred', 'success');
                    await loadMembers(groupId);
                    renderMemberBar();
                    renderPanel();
                } catch (e) {
                    transferConfirm.disabled = false;
                    transferConfirm.textContent = 'Transfer ownership';
                    showToast(e.message, 'error');
                }
            });
        }

        panel.querySelectorAll('[data-remove-user]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const userId = Number(btn.dataset.removeUser);
                const confirmed = await confirmInDialog(panel, 'Remove this member from the group?', { title: 'Remove member' });
                if (!confirmed) return;
                try {
                    await api(`/api/groups/${groupId}/members/${userId}`, { method: 'DELETE' });
                    await loadMembers(groupId);
                    renderMemberBar();
                    renderPanel();
                } catch (e) {
                    showToast(e.message, 'error');
                }
            });
        });

        const addBtn = panel.querySelector('#add-member-btn');
        if (addBtn) {
            const picker = wirePicker(panel, 'add-member', {
                emptyTitle: 'Everyone is already here',
                emptySubtitle: 'There is no one left to add.',
                onChange: (sel) => {
                    addBtn.disabled = sel.size === 0;
                    addBtn.textContent = sel.size > 1 ? `Add ${sel.size} people` : 'Add';
                },
            });
            picker.setUsers(addable);

            addBtn.addEventListener('click', async () => {
                const ids = [...picker.selected.keys()].filter((n) => Number.isInteger(n) && n > 0);
                if (!ids.length) return;
                addBtn.disabled = true;
                addBtn.textContent = 'Adding…';
                const failed = [];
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
                if (failed.length) showToast(failed.length === ids.length ? failed[0] : `Couldn't add ${failed.length} of ${ids.length} people`, 'error');
                try {
                    await loadMembers(groupId);
                    renderMemberBar();
                } catch (e) {
                    showToast(e.message, 'error');
                }
                renderPanel();
            });
        }

        const leaveBtn = panel.querySelector('#leave-group-btn');
        leaveBtn.addEventListener('click', async () => {
            const confirmed = await confirmInDialog(panel, 'Leave this group?', { title: 'Leave group', confirmText: 'Leave' });
            if (!confirmed) return;
            try {
                await api(`/api/groups/${groupId}/leave`, { method: 'POST' });
                close();
                await afterLeave(groupId);
            } catch (e) {
                showToast(e.message, 'error');
            }
        });
    }

    liveEntry = { groupId: Number(groupId), panel, refresh: () => renderPanel() };
    openSettingsDialogs.add(liveEntry);
    renderPanel();
}
