// public/js/chat/group-management.js
//
// Roadmap R6.9 (docs/GROUP_INVITES_DESIGN.md): the invite-links and
// join-requests sections of the group settings dialog, for elevated
// members only. Both sections are plain metadata surfaces — no crypto,
// no wire-format change; joining rides the ordinary membership events
// that group.js already handles.
//
// group-settings.js owns the dialog and passes a small `ctx` (the same
// deps pattern it uses for group.js): confirmInDialog, loadMembers,
// renderMemberBar. This module imports nothing from group-settings.js,
// so there is no import cycle.
//
// Render model: group-settings.js puts a titled section skeleton into
// its panel HTML and calls refreshManagement() after every
// renderPanel(). The fetches land behind a per-panel generation
// counter, so a response superseded by a newer render never paints
// stale rows over fresh ones.

import { t } from '../core/i18n.js';
import { api } from '../core/api.js';
import { escapeHtml, showToast } from '../core/utils.js';
import { avatarHtml } from '../ui/avatar.js';

// Which generation of this panel's section refresh is current. Keyed by
// the panel element, which SURVIVES renderPanel (only its innerHTML is
// replaced), so generation — not element identity — is what decides
// whether a response is still the newest one.
const generations = new WeakMap();

function bumpGeneration(panel) {
    const next = (generations.get(panel) || 0) + 1;
    generations.set(panel, next);
    return next;
}

function isCurrent(panel, gen) {
    return panel?.isConnected && generations.get(panel) === gen;
}

// Expiry options in seconds from now; the server converts to an
// effective-clock timestamp. Reuses the files.expiry_* / files.never
// label keys so the option text matches everywhere else in the app.
const EXPIRY_OPTIONS = [
    { seconds: '', labelKey: 'files.never' },
    { seconds: 3600, labelKey: 'files.expiry_1_hour' },
    { seconds: 86400, labelKey: 'files.expiry_1_day' },
    { seconds: 604800, labelKey: 'files.expiry_7_days' },
    { seconds: 2592000, labelKey: 'files.expiry_30_days' },
];

// The invite-link URL rides the QUERY string (not the hash router's
// fragment) so it survives the login redirect for logged-out visitors —
// public/js/chat/invite-join.js picks it up at boot.
export function buildInviteUrl(token) {
    const base = window.location.origin + window.location.pathname;
    return `${base}?invite=${encodeURIComponent(token)}`;
}

// ---------- invites section ----------

function inviteState(invite) {
    if (invite.revoked_at) return 'revoked';
    if (Number(invite.max_uses) > 0 && Number(invite.uses) >= Number(invite.max_uses)) return 'used_up';
    if (Number(invite.expires_at) > 0 && Number(invite.expires_at) <= Date.now()) return 'expired';
    return 'active';
}

function inviteRowHtml(invite) {
    const state = inviteState(invite);
    const uses = `${Number(invite.uses)}/${Number(invite.max_uses) > 0 ? Number(invite.max_uses) : '∞'}`;
    return `
        <div class="grp-mgmt-row">
            <div class="grp-mgmt-main">
                <div class="grp-mgmt-title"><bdi>${escapeHtml(invite.label || '—')}</bdi></div>
                <div class="grp-mgmt-meta">
                    <span class="grp-mgmt-state grp-mgmt-state-${state}">${t(`chat.group.state_${state}`)}</span>
                    <span class="grp-mgmt-sep" aria-hidden="true">·</span>
                    <span>${escapeHtml(uses)}</span>
                    <span class="grp-mgmt-sep" aria-hidden="true">·</span>
                    <span><bdi>${escapeHtml(invite.created_by_username || '')}</bdi></span>
                </div>
            </div>
            ${state === 'active'
                ? `<button type="button" class="btn btn-ghost btn-sm grp-mgmt-revoke" data-revoke-invite="${Number(invite.id)}">${t('files.revoke')}</button>`
                : ''}
        </div>
    `;
}

function createLinkFormHtml() {
    return `
        <div class="grp-mgmt-create">
            <div class="grp-field">
                <label class="grp-picker-label" for="grp-link-policy">${t('chat.group.policy_label')}</label>
                <select id="grp-link-policy" class="input">
                    <option value="approve" selected>${t('chat.group.policy_approve')}</option>
                    <option value="direct">${t('chat.group.policy_direct')}</option>
                </select>
            </div>
            <div class="grp-field">
                <label class="grp-picker-label" for="grp-link-label">${t('chat.group.link_label_placeholder')}</label>
                <input type="text" id="grp-link-label" class="input" maxlength="100" autocomplete="off">
            </div>
            <div class="grp-field-row">
                <div class="grp-field">
                    <label class="grp-picker-label" for="grp-link-max-uses">${t('chat.group.link_max_uses_placeholder')}</label>
                    <input type="number" id="grp-link-max-uses" class="input" min="1" max="10000" step="1" autocomplete="off">
                </div>
                <div class="grp-field">
                    <label class="grp-picker-label" for="grp-link-expiry">${t('chat.group.link_expiry_label')}</label>
                    <select id="grp-link-expiry" class="input">
                        ${EXPIRY_OPTIONS.map((o) => `<option value="${o.seconds === '' ? '' : o.seconds}">${t(o.labelKey)}</option>`).join('')}
                    </select>
                </div>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="grp-link-create">${t('chat.group.create_link')}</button>
        </div>
    `;
}

function createdLinkBoxHtml(link) {
    const url = buildInviteUrl(link.code);
    return `
        <div class="grp-mgmt-created" role="status">
            <div class="grp-mgmt-title">${t('chat.group.link_created_title')}</div>
            <p class="grp-mgmt-hint">${t('chat.group.link_created_hint')}</p>
            <div class="grp-mgmt-link-row">
                <input type="text" class="input grp-mgmt-link-input" readonly value="${escapeHtml(url)}" aria-label="${t('chat.group.copy_link')}">
                <button type="button" class="btn btn-ghost btn-sm" id="grp-link-copy">${t('files.copy')}</button>
            </div>
        </div>
    `;
}

function wireCreateLink(slot, panel, groupId, ctx, gen) {
    const createBtn = slot.querySelector('#grp-link-create');
    if (!createBtn) return;

    createBtn.addEventListener('click', async () => {
        if (createBtn.disabled) return;

        const body = {};
        body.policy = slot.querySelector('#grp-link-policy')?.value === 'direct' ? 'direct' : 'approve';

        const label = String(slot.querySelector('#grp-link-label')?.value ?? '').trim();
        if (label) body.label = label.slice(0, 100);

        const maxUses = Number(slot.querySelector('#grp-link-max-uses')?.value ?? '');
        if (Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 10000) body.max_uses = maxUses;

        const expiry = String(slot.querySelector('#grp-link-expiry')?.value ?? '');
        if (expiry !== '') body.expires_in_seconds = Number(expiry);

        createBtn.disabled = true;
        try {
            const created = await api(`/api/groups/${groupId}/invites`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            // The code is shown exactly once, here. The box replaces the
            // create form in the slot — deliberately NOT via a full
            // refreshManagement(), which would repaint the slot with a
            // fresh form and eat the one-time box before it is copied.
            // Only the list underneath refreshes; a later panel refresh
            // (or a join-request event) resets the slot, and by then the
            // code has had its one showing.
            slot.innerHTML = createdLinkBoxHtml(created);
            slot.querySelector('#grp-link-copy')?.addEventListener('click', async () => {
                const input = slot.querySelector('.grp-mgmt-link-input');
                try {
                    await navigator.clipboard.writeText(input?.value ?? '');
                    showToast(t('settings.admin.copied'), 'success');
                } catch {
                    input?.select();
                    showToast(t('chat.group.copy_failed_manual'), 'error');
                }
            });
            showToast(t('chat.group.link_created_toast'), 'success');

            const rows = await loadInviteRows(groupId);
            if (isCurrent(panel, gen)) await paintInviteListBody(panel, gen, rows, groupId, ctx);
        } catch (e) {
            if (isCurrent(panel, gen)) createBtn.disabled = false;
            showToast(e.message, 'error');
        }
    });
}

async function paintInvites(panel, groupId, gen, invites, ctx) {
    const body = panel.querySelector('#grp-invites-body');
    if (!body || !isCurrent(panel, gen)) return;

    await paintInviteListBody(panel, gen, invites, groupId, ctx);

    // Keep the create form mounted above the list; the one-time link box
    // replaces its own slot only after a successful create.
    const createSlot = panel.querySelector('#grp-link-create-slot');
    if (createSlot) {
        createSlot.innerHTML = createLinkFormHtml();
        wireCreateLink(createSlot, panel, groupId, ctx, gen);
    }
}

async function paintInviteListBody(panel, gen, invites, groupId, ctx) {
    const body = panel.querySelector('#grp-invites-body');
    if (!body || !isCurrent(panel, gen)) return;

    body.innerHTML = invites.length
        ? invites.map(inviteRowHtml).join('')
        : `<div class="grp-mgmt-empty">${t('chat.group.no_links')}</div>`;

    body.querySelectorAll('[data-revoke-invite]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const inviteId = Number(btn.dataset.revokeInvite);
            if (!Number.isInteger(inviteId) || inviteId <= 0 || btn.disabled) return;
            btn.disabled = true;
            try {
                const confirmed = await ctx.confirmInDialog(panel, t('chat.group.confirm_revoke_link'), { title: t('chat.group.revoke_link') });
                if (!confirmed) {
                    if (isCurrent(panel, gen)) btn.disabled = false;
                    return;
                }
                await api(`/api/groups/${groupId}/invites/${inviteId}`, { method: 'DELETE' });
                showToast(t('chat.group.link_revoked'), 'success');
                // List-only refresh: the one-time link box (if any) stays
                // up until the panel is refreshed some other way.
                const rows = await loadInviteRows(groupId);
                if (isCurrent(panel, gen)) await paintInviteListBody(panel, gen, rows, groupId, ctx);
            } catch (e) {
                if (isCurrent(panel, gen)) btn.disabled = false;
                showToast(e.message, 'error');
            }
        });
    });
}

async function loadInviteRows(groupId) {
    try {
        return (await api(`/api/groups/${groupId}/invites`))?.invites || [];
    } catch (e) {
        console.error('[group-management] invite list load failed:', e?.message || e);
        return [];
    }
}

// ---------- join requests section ----------

function requestRowHtml(request) {
    return `
        <div class="grp-mgmt-row">
            ${avatarHtml(request.requester_id, request.requester_username || '', 'conv-avatar', false, true)}
            <div class="grp-mgmt-main">
                <div class="grp-mgmt-title"><bdi>${escapeHtml(request.requester_username || '')}</bdi></div>
            </div>
            <div class="grp-mgmt-actions">
                <button type="button" class="btn btn-primary btn-sm" data-approve-request="${Number(request.id)}">${t('chat.group.approve')}</button>
                <button type="button" class="btn btn-ghost btn-sm" data-decline-request="${Number(request.id)}">${t('chat.group.decline')}</button>
            </div>
        </div>
    `;
}

async function paintRequests(panel, groupId, gen, requests, ctx) {
    const body = panel.querySelector('#grp-requests-body');
    if (!body || !isCurrent(panel, gen)) return;

    if (!requests.length) {
        body.innerHTML = `<div class="grp-mgmt-empty">${t('chat.group.no_requests')}</div>`;
        return;
    }

    body.innerHTML = requests.map(requestRowHtml).join('');

    body.querySelectorAll('[data-approve-request]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const requestId = Number(btn.dataset.approveRequest);
            const request = requests.find((r) => Number(r.id) === requestId);
            if (!Number.isInteger(requestId) || requestId <= 0 || btn.disabled) return;

            btn.disabled = true;
            const sibling = btn.parentElement?.querySelector('[data-decline-request]');
            if (sibling) sibling.disabled = true;

            try {
                await api(`/api/groups/${groupId}/join-requests/${requestId}/approve`, { method: 'POST' });
                // showToast() assigns textContent: plain text, no <bdi>.
                showToast(t('chat.group.request_approved', { name: request?.requester_username || '' }), 'success');
                // The approver's own client also receives the server's
                // 'added' event, but a dropped socket must not leave the
                // member list stale — refresh directly too.
                try {
                    await ctx.loadMembers(groupId);
                    ctx.renderMemberBar();
                } catch { /* membership refresh is best-effort here */ }
                await refreshManagement(panel, groupId, ctx);
            } catch (e) {
                if (isCurrent(panel, gen)) {
                    btn.disabled = false;
                    if (sibling) sibling.disabled = false;
                }
                showToast(e.message, 'error');
            }
        });
    });

    body.querySelectorAll('[data-decline-request]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const requestId = Number(btn.dataset.declineRequest);
            if (!Number.isInteger(requestId) || requestId <= 0 || btn.disabled) return;

            btn.disabled = true;
            const sibling = btn.parentElement?.querySelector('[data-approve-request]');
            if (sibling) sibling.disabled = true;

            try {
                await api(`/api/groups/${groupId}/join-requests/${requestId}/decline`, { method: 'POST' });
                await refreshManagement(panel, groupId, ctx);
            } catch (e) {
                if (isCurrent(panel, gen)) {
                    btn.disabled = false;
                    if (sibling) sibling.disabled = false;
                }
                showToast(e.message, 'error');
            }
        });
    });
}

// ---------- section refresh ----------

/**
 * Fetch and paint both sections. group-settings.js calls this after
 * every renderPanel(); revoke and create also call it directly so the
 * lists update without a full panel re-render.
 */
export async function refreshManagement(panel, groupId, ctx) {
    const id = Number(groupId);
    if (!panel?.isConnected || !Number.isInteger(id) || id <= 0) return;
    // No section skeletons in the panel => this member is not elevated
    // (or the dialog is mid-rebuild): do not fetch anything.
    if (!panel.querySelector('#grp-invites-body') || !panel.querySelector('#grp-requests-body')) return;

    // Each call gets its own generation: a newer refresh supersedes an
    // older one, so a slow response can never paint stale rows.
    const gen = bumpGeneration(panel);

    let invites;
    let requests;
    try {
        invites = (await api(`/api/groups/${id}/invites`))?.invites || [];
    } catch (e) {
        console.error('[group-management] invite list load failed:', e?.message || e);
        invites = [];
    }

    try {
        requests = (await api(`/api/groups/${id}/join-requests`))?.requests || [];
    } catch (e) {
        console.error('[group-management] join-request list load failed:', e?.message || e);
        requests = [];
    }

    if (!isCurrent(panel, gen)) return;

    await paintInvites(panel, id, gen, invites, ctx);
    await paintRequests(panel, id, gen, requests, ctx);
}