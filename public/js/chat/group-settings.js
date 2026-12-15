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
import { avatarHtml } from '../ui/avatar.js';
import { AVATAR_MAX_BYTES, validateImageFile } from '../ui/image-validation.js';
import { showConfirm } from '../ui/confirm.js';
import { openDialog } from '../files/dialog.js';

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

    const membership = getMembership(groupId);
    const canManage = membership && isElevated(membership.role);
    const meId = Number(getCurrentUser()?.id);

    // The dialog owns this draft; the list and thread catch up from the
    // server's group:updated event (handleGroupUpdated in group.js).
    let currentName = getGroup(groupId)?.name || 'Group';
    let currentAvatarPath = getGroup(groupId)?.avatar_path || '';
    let renaming = false;
    let nameDraft = '';

    const { panel, close } = openDialog({ label: 'Group settings', className: 'grp-dialog' });
    panel.classList.add('grp-dialog-panel');

    const KNOWN_ROLES = new Set(['owner', 'admin', 'member']);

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
            <h3 class="grp-dialog-title">Group members <span class="grp-dialog-sub">${members.length}</span></h3>
            <div class="member-list grp-member-list">
                ${members
                    .map((m) => `
                        <div class="member-row grp-member-row">
                            ${avatarHtml(m.user_id, m.username, 'conv-avatar', false, true)}
                            <div class="grp-member-main">
                                <div class="grp-member-name">${escapeHtml(m.username)}${Number(m.user_id) === meId ? ' <span class="grp-you">you</span>' : ''}</div>
                            </div>
                            <span class="grp-member-role grp-role-badge grp-role-${KNOWN_ROLES.has(m.role) ? m.role : 'other'}">${escapeHtml(m.role)}</span>
                            ${canManage && m.role !== 'owner'
                                ? `<button type="button" class="btn btn-ghost btn-sm grp-remove-btn" data-remove-user="${Number(m.user_id)}" aria-label="Remove ${escapeHtml(m.username)}">Remove</button>`
                                : ''}
                        </div>
                    `)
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

        panel.querySelectorAll('[data-remove-user]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const userId = btn.dataset.removeUser;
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

    renderPanel();
}
