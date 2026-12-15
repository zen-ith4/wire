// public/js/chat/group-avatar.js
//
// HTML builder for a group avatar badge (initials fallback + the cached
// server image loaded through ui/avatar.js). Kept out of group.js (roadmap
// rule: don't grow the monolith) and shared by the list, chat header and
// settings dialog. Every interpolation is escaped; ids are numeric.

import { escapeHtml } from '../core/utils.js';
import { applyGroupAvatar } from '../ui/avatar.js';

let groupAvatarSeq = 0;

export function groupAvatarHtml(group, className = 'conv-avatar') {
    const id = `group-avatar-${groupAvatarSeq++}`;
    const name = group?.name || 'Group';
    const initial = name.charAt(0).toUpperCase();
    const groupId = Number(group?.id) || 0;
    const avatarPath = group?.avatar_path || '';

    queueMicrotask(() => {
        applyGroupAvatar(id, groupId, avatarPath);
    });

    return `
        <div class="${escapeHtml(className)} group-avatar-badge" id="${id}" data-group-avatar-group="${groupId}" data-group-avatar-path="${escapeHtml(avatarPath)}" title="${escapeHtml(name)}">
            <span class="avatar-initials">${escapeHtml(initial)}</span>
        </div>
    `;
}
