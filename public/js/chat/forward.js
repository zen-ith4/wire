// public/js/chat/forward.js
//
// Roadmap R3.3: forwarding, text only. One source message -> the
// picker (people + groups, multi-select) -> the client decrypts the
// original text once, then re-encrypts it per target through the
// existing DM and group send paths. No backend change, no key reuse.
//
// ---------- The "Forwarded" label (decision D2) ----------
// The user-facing label carries NO information about where the
// message came from (no original author, no original conversation).
// It lives inside the encrypted content itself, as a fixed prefix
// marker, rather than as an envelope field:
//
// - A new AAD-bound envelope field would change the wire format, so
//   every older client would fail to decrypt every forwarded message
//   (the AAD is a fixed-order byte layout; see dm-v2.js). Unbound
//   envelope fields are forgeable by the server, which is strictly
//   worse.
// - Inside the ciphertext only the sender can set the marker, and
//   forwards are re-encrypted per recipient, so the label travels
//   with the message through the real E2EE path.
// - Older clients that don't know the marker simply display it as
//   text before the message ("⟦forwarded⟧hello") — informative,
//   harmless, and gone as soon as they update.
//
// The label is presentation, not provenance: anyone can type the
// marker text themselves, and it asserts nothing about authenticity.
// Do not upgrade it to a security claim.

import { t } from '../core/i18n.js';
import { api } from '../core/api.js';
import { getCurrentUser } from '../core/auth.js';
import { showToast, escapeHtml } from '../core/utils.js';
import { pushOverlay, closeOverlay } from '../core/navigation.js';
import { ICONS } from '../icons.js';
import { avatarHtml } from '../ui/avatar.js';
import { assertCanSendTo } from './dm-key-trust.js';
import { encryptDmText } from '../crypto/messages/message-crypto.js';
import {
    encryptOutgoingGroupMessage,
    ensureSenderKeyForGroup,
} from '../crypto/messages/group-message-crypto.js';
import { FORWARD_MARKER } from './forward-marker.js';
import {
    describeForwardableAttachment,
    downloadSourceAttachment,
    forwardAttachmentToTarget,
} from './forward-attachment.js';

// ---------- Picker ----------

let pickerOpen = false;
let pickerState = null;

function forwardPickerRowHtml(u) {
    const sel = pickerState.selected.has(`${u.kind}:${u.id}`);
    return `
        <button type="button"
                class="forward-picker-row${sel ? ' selected' : ''}"
                role="option"
                aria-selected="${sel ? 'true' : 'false'}"
                data-kind="${u.kind}"
                data-id="${u.id}">
            ${u.saved
                ? `<div class="conv-avatar conv-avatar--saved" aria-hidden="true">${ICONS.bookmark}</div>`
                : avatarHtml(u.id, u.name, 'chat-avatar', false, true)}
            <span class="forward-picker-name">${escapeHtml(u.name)}</span>
            <span class="forward-picker-kind">${u.saved ? '' : (u.kind === 'group' ? 'Group' : 'Person')}</span>
            <span class="forward-picker-check" aria-hidden="true">${sel ? ICONS.check : ''}</span>
        </button>
    `;
}

function renderForwardPickerList() {
    const list = document.getElementById('forward-picker-list');
    if (!list || !pickerState) return;

    const q = pickerState.filter.trim().toLowerCase();
    const all = [...pickerState.users, ...pickerState.groups];
    const filtered = q
        ? all.filter((u) => String(u.name || '').toLowerCase().includes(q))
        : all;

    if (filtered.length === 0) {
        list.innerHTML = `<div class="text-muted u-pc-pad">${
            q ? t('chat.dm.no_one_found', { query: escapeHtml(pickerState.filter.trim()) }) : t('chat.forward.empty')
        }</div>`;
        updateForwardSendButton();
        return;
    }

    list.innerHTML = filtered.map(forwardPickerRowHtml).join('');
    updateForwardSendButton();
}

function updateForwardSendButton() {
    const btn = document.getElementById('forward-send-btn');
    const count = document.getElementById('forward-selected-count');
    if (!btn || !pickerState) return;

    const n = pickerState.selected.size;
    btn.disabled = n === 0;
    btn.textContent = pickerState.sending ? t('chat.forward.forwarding') : (n > 1 ? t('chat.forward.button_count', { count: n }) : t('chat.forward.button'));
    if (count) {
        count.textContent = n > 0 ? `${n} selected` : '';
    }
}

function toggleForwardTarget(kind, id) {
    const key = `${kind}:${id}`;
    if (pickerState.selected.has(key)) pickerState.selected.delete(key);
    else pickerState.selected.add(key);
    renderForwardPickerList();
}

function closeForwardPicker() {
    pickerState?.abortController?.abort();
    pickerOpen = false;
    pickerState = null;
    document.getElementById('forward-picker-modal')?.remove();
    closeOverlay('forward-picker');
}

function handleForwardPickerKeydown(e) {
    if (e.key === 'Escape') {
        e.preventDefault();
        closeForwardPicker();
    }
}

function handleForwardPickerSearch(e) {
    if (!pickerState) return;
    pickerState.filter = e.target.value;
    renderForwardPickerList();
}

function handleForwardPickerListClick(e) {
    const row = e.target.closest('.forward-picker-row');
    if (!row || !pickerState) return;
    toggleForwardTarget(row.dataset.kind, Number(row.dataset.id));
}

async function sendForwards() {
    if (!pickerState || pickerState.sending) return;
    if (pickerState.selected.size === 0) return;

    const state = pickerState;
    const targets = [...state.selected].map((key) => {
        const [kind, id] = key.split(':');
        const u = [...state.users, ...state.groups].find(
            (x) => x.kind === kind && Number(x.id) === Number(id)
        );
        return { kind, id: Number(id), name: u ? u.name : kind === 'group' ? 'group' : 'user' };
    });

    state.sending = true;
    updateForwardSendButton();

    let results;
    if (state.sourceAttachment) {
        // Download + decrypt the source once, then re-upload per target
        // through the normal send path (fresh key per recipient).
        const controller = new AbortController();
        state.abortController = controller;
        let file;
        try {
            file = await downloadSourceAttachment(state.sourceAttachment, { signal: controller.signal });
        } catch (e) {
            showToast(t('chat.forward.download_failed'), 'error');
            state.sending = false;
            return;
        }
        results = await Promise.allSettled(targets.map((t) =>
            forwardAttachmentToTarget(t, file, state.sourceAttachment, { signal: controller.signal })
        ));
    } else {
        results = await Promise.allSettled(targets.map((t) => forwardOne(t, state.sourceText)));
    }

    state.sending = false;

    const failures = results
        .filter((r) => r.status === 'rejected')
        .map((r) => r.reason);
    const succeeded = results.length - failures.length;

    if (failures.length === 0) {
        showToast(
            succeeded === 1
                ? 'Forwarded.'
                : t('chat.forward.forwarded_many', { count: succeeded }),
            'success'
        );
    } else {
        // Show the reason the user cares about (the R0.2 no-key
        // explanation first), never a raw stack.
        failures.sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1));
        const shown = failures.slice(0, 2).map((f) => f.message).join(' ');
        const more = failures.length > 2 ? ` (+${failures.length - 2} more)` : '';
        const head =
            succeeded > 0
                ? t('chat.forward.forwarded_partial', { count: succeeded }) + ' '
                : '';
        showToast(head + shown + more, 'error');
    }

    closeForwardPicker();
}

/**
 * One target. DMs go through the key gate + v2 envelope exactly as the
 * composer does; groups re-wrap the Sender Key for this epoch (the
 * Web Lock inside ensureSenderKeyForGroup collapses concurrent
 * callers into a single rotation) and POST the signed envelope.
 * Rejected with a user-facing Error; `priority` orders the summary
 * toast (key explanations before generic failures).
 */
async function forwardOne(target, plaintext) {
    const content = plaintext.startsWith(FORWARD_MARKER)
        ? plaintext
        : FORWARD_MARKER + plaintext;

    const me = getCurrentUser();
    const senderId = Number(me?.id);
    if (!Number.isInteger(senderId) || senderId <= 0) {
        throw Object.assign(new Error(t('chat.forward.sign_in_again')), { priority: 3 });
    }

    if (target.kind === 'dm') {
        // Forwarding to yourself (Saved messages) needs no peer-key gate.
        const state = Number(target.id) === senderId
            ? { state: 'ok' }
            : await assertCanSendTo(target.id);

        if (state.state === 'no-key') {
            // R0.2: explain instead of failing generic.
            throw Object.assign(
                new Error(t('chat.forward.target_no_signin', { name: target.name })),
                { priority: 0 }
            );
        }

        const enc = await encryptDmText(content, senderId, Number(target.id), 0);
        await api('/api/dm/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recipient_id: Number(target.id), content: enc.content }),
        });
        return;
    }

    // Group: the roster IS the key fan-out list, so fetch it fresh
    // rather than relying on whatever thread happens to be open.
    const members = await api(`/api/groups/${target.id}/members`);
    const mine = Array.isArray(members)
        ? members.find((m) => Number(m.user_id) === senderId)
        : null;
    if (!mine) {
        throw Object.assign(
            new Error(t('chat.forward.not_a_member', { name: target.name })),
            { priority: 1 }
        );
    }

    try {
        await ensureSenderKeyForGroup(
            target.id,
            members.map((m) => Number(m.user_id)),
            mine.key_epoch,
            {}
        );
    } catch {
        throw Object.assign(
            new Error(t('chat.forward.enc_setup_failed', { name: target.name })),
            { priority: 1 }
        );
    }

    const envelope = await encryptOutgoingGroupMessage(target.id, content, {});
    await api(`/api/groups/${target.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: envelope }),
    });
}

/**
 * Opens the picker for one decrypted text message. The caller
 * (dm.js / group.js) passes the message as it came from the thread —
 * content included, marker or not — plus a scope for logging.
 */
export async function openForwardPicker(msg, scope = 'dm') {
    if (pickerOpen) closeForwardPicker();

    const raw = msg && msg.content != null ? String(msg.content) : '';
    const sourceAttachment = describeForwardableAttachment(msg, scope);
    // An attachment with an empty caption still forwards (the caption
    // becomes the marker alone); a text message needs non-empty text.
    if (!sourceAttachment && !raw) return;

    pickerState = {
        sourceText: raw,
        sourceAttachment,
        scope,
        users: [],
        groups: [],
        selected: new Set(),
        filter: '',
        sending: false,
        abortController: null,
    };

    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.id = 'forward-picker-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'forward-picker-title');
    modal.innerHTML = `
        <div class="modal-content forward-picker-content">
            <div class="forward-picker-header">
                <span class="card-title u-m0" id="forward-picker-title">${ICONS.forward} ${t('chat.messages.forward')}</span>
                <button type="button" class="icon-btn forward-picker-close" title="${t('files.close')}" aria-label="${t('files.close')}" data-action="forward-picker-close">${ICONS.close}</button>
            </div>
            <div class="conv-search-wrap forward-picker-search">
                <span class="conv-search-icon">${ICONS.search}</span>
                <input type="text" class="conv-search-input" id="forward-picker-search"
                       placeholder="${t('chat.forward.search_placeholder')}" autocomplete="off"
                       aria-label="${t('chat.forward.search_aria')}">
            </div>
            <div class="forward-picker-list" id="forward-picker-list" role="listbox" aria-label="${t('chat.forward.targets_aria')}"></div>
            <div class="forward-picker-footer">
                <span class="text-muted u-m0" id="forward-selected-count"></span>
                <button type="button" class="btn btn-primary" id="forward-send-btn" disabled>${t('chat.forward.button')}</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);
    modal.classList.add('active');
    pickerOpen = true;

    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            closeForwardPicker();
            return;
        }
        const btn = e.target.closest('[data-action]');
        if (btn && modal.contains(btn)) {
            if (btn.dataset.action === 'forward-picker-close') closeForwardPicker();
            else if (btn.id === 'forward-send-btn' || btn.closest('#forward-send-btn')) void sendForwards();
        }
    });
    // The Send button carries an id, not data-action; the listener
    // above only fires for data-action elements, so bind it directly.
    modal.querySelector('#forward-send-btn')?.addEventListener('click', () => void sendForwards());
    modal.querySelector('#forward-picker-search')?.addEventListener('input', handleForwardPickerSearch);
    modal.querySelector('#forward-picker-list')?.addEventListener('click', handleForwardPickerListClick);
    modal.addEventListener('keydown', handleForwardPickerKeydown);

    pushOverlay('forward-picker', closeForwardPicker);

    renderForwardPickerList();
    document.getElementById('forward-picker-search')?.focus();

    const [users, groups] = await Promise.allSettled([
        api('/api/share/users'),
        api('/api/groups'),
    ]);

    if (!pickerState) return; // closed while loading

    const meId = Number(getCurrentUser()?.id);
    pickerState.users = (users.status === 'fulfilled' ? users.value : [])
        .filter((u) => Number(u.id) !== meId)
        .map((u) => ({ kind: 'dm', id: Number(u.id), name: u.username || t('chat.forward.user_fallback', { id: u.id }) }));
    // R6.7: Saved messages (the self-conversation) is a forward target —
    // forwarding to yourself re-encrypts to your own id, exactly like
    // any other DM target. Pinned first, matching the conversation list.
    if (Number.isInteger(meId) && meId > 0) {
        pickerState.users.unshift({
            kind: 'dm',
            id: meId,
            name: t('chat.saved.label'),
            saved: true,
        });
    }
    pickerState.groups = (groups.status === 'fulfilled' ? groups.value : [])
        .map((g) => ({ kind: 'group', id: Number(g.id), name: g.name || t('chat.forward.group_fallback', { id: g.id }) }));

    renderForwardPickerList();
}