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

    const { panel, close } = openDialog({ label: 'Group settings', className: 'grp-dialog' });
    panel.classList.add('grp-dialog-panel');

    const KNOWN_ROLES = new Set(['owner', 'admin', 'member']);

    function renderPanel() {
        const members = getMembers();
        const memberIds = new Set(members.map((m) => Number(m.user_id)));
        const addable = allUsers.filter((u) => !memberIds.has(Number(u.id)));

        panel.innerHTML = `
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
