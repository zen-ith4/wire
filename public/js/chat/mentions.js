// ============================================================
// @mentions in group messages (roadmap R6.2)
// ------------------------------------------------------------
// Pure helpers (token detection, roster indexing, send-time resolution)
// plus the composer autocomplete popup. The send path resolves mentions
// from the outgoing text against the member roster (group.js's
// buildTextBody), so there is no position bookkeeping between the popup
// and the wire: the text is the source of truth. Rendering resolves
// @username tokens against the roster through formatting.js's memberIndex.
//
// The signed envelope field is produced in crypto (see
// docs/GROUP_MENTIONS_DESIGN.md); this module never touches crypto.
// ============================================================

import { escapeHtml } from '../core/utils.js';
import { t } from '../core/i18n.js';

export const MENTION_MAX_SUGGESTIONS = 8;

/** Builds the case-insensitive username -> {id, username} index used by rendering and resolution. */
export function buildMentionIndex(members) {
    if (!Array.isArray(members)) return null;
    const index = new Map();
    for (const m of members) {
        if (!m || typeof m.username !== 'string' || !m.username) continue;
        const id = Number(m.user_id);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        index.set(m.username.toLowerCase(), { id, username: m.username });
    }
    return index;
}

/**
 * Resolves every `@username` token in `text` against the roster and
 * returns the sorted, deduplicated user ids of real members. A token
 * preceded by a word character (e.g. `foo@bar`) is not a mention; an
 * unknown name resolves to nothing.
 */
export function resolveMentions(text, members) {
    const index = buildMentionIndex(members);
    if (!index || !text) return [];
    const ids = new Set();
    const re = /(?:^|[^\w])@([a-zA-Z0-9_]+)/g;
    let match;
    while ((match = re.exec(String(text))) !== null) {
        const hit = index.get(match[1].toLowerCase());
        if (hit) ids.add(hit.id);
    }
    return [...ids].sort((a, b) => a - b);
}

/**
 * The `@fragment` token ending exactly at `caret` (the fragment may be
 * empty), or null when the caret is not inside an at-token. The returned
 * `start` is the index of the `@`; `end` is the caret position.
 */
export function mentionTokenAtCaret(text, caret) {
    const before = String(text).slice(0, caret);
    const m = /(?:^|[^\w])@([a-zA-Z0-9_]*)$/.exec(before);
    if (!m) return null;
    return { fragment: m[1], start: before.length - m[1].length - 1, end: caret };
}

/** Members whose username starts with `fragment` (case-insensitive), excluding self, capped. */
export function filterMentionCandidates(fragment, members, { selfId = null, limit = MENTION_MAX_SUGGESTIONS } = {}) {
    if (!Array.isArray(members) || !fragment) return [];
    const needle = fragment.toLowerCase();
    const out = [];
    for (const m of members) {
        if (!m || typeof m.username !== 'string' || !m.username) continue;
        if (selfId !== null && Number(m.user_id) === Number(selfId)) continue;
        if (m.username.toLowerCase().startsWith(needle)) {
            out.push(m);
            if (out.length >= limit) break;
        }
    }
    return out;
}

let popupSeq = 0;

/**
 * Wires the @mention autocomplete popup for one composer. The popup
 * shows while the caret sits at the end of an `@fragment` and the
 * roster has prefix matches; ArrowUp/ArrowDown navigate, Enter/Tab
 * accept, Escape closes. Key handling lives on the input's parent in
 * the capture phase so Enter/Tab are intercepted before the composer's
 * own keydown can send the message. Purely presentational: acceptance
 * only edits the input's text, and resolution happens at send time.
 *
 * @param {object} opts
 * @param {string} opts.inputId textarea id (e.g. 'group-input')
 * @param {string} opts.areaId composer input-area id (popup host)
 * @param {() => Array} opts.getMembers live roster getter
 * @param {number|null} [opts.selfId] excluded from suggestions
 * @returns {{ destroy: () => void }}
 */
export function initMentionAutocomplete({ inputId, areaId, getMembers, selfId = null }) {
    const input = document.getElementById(inputId);
    const area = document.getElementById(areaId);
    if (!input || !area) return { destroy() {} };

    const popup = document.createElement('div');
    popup.className = 'mention-popup';
    popup.id = `mention-popup-${++popupSeq}`;
    popup.setAttribute('role', 'listbox');
    popup.setAttribute('aria-label', t('chat.mentions.listbox'));
    popup.hidden = true;
    area.appendChild(popup);

    let open = false;
    let candidates = [];
    let activeIndex = 0;
    let token = null;

    function close() {
        open = false;
        candidates = [];
        token = null;
        popup.hidden = true;
        input.removeAttribute('aria-expanded');
        input.removeAttribute('aria-controls');
        input.removeAttribute('aria-activedescendant');
    }

    function render() {
        popup.innerHTML = candidates
            .map((m, i) => `
                <div class="mention-popup-option${i === activeIndex ? ' is-active' : ''}"
                     role="option"
                     id="${popup.id}-opt-${i}"
                     aria-selected="${i === activeIndex}"
                     data-index="${i}"
                     data-username="${escapeHtml(m.username)}"
                >@${escapeHtml(m.username)}</div>`)
            .join('');
        input.setAttribute('aria-expanded', 'true');
        input.setAttribute('aria-controls', popup.id);
        const active = popup.querySelector('.mention-popup-option.is-active');
        if (active) input.setAttribute('aria-activedescendant', active.id);
        else input.removeAttribute('aria-activedescendant');
    }

    function acceptUsername(username) {
        if (!token || !username) {
            close();
            return;
        }
        const value = input.value;
        const next = `${value.slice(0, token.start)}@${username} ${value.slice(token.end)}`;
        input.value = next;
        const pos = token.start + username.length + 2;
        input.focus();
        input.setSelectionRange(pos, pos);
        close();
    }

    function accept() {
        const picked = candidates[activeIndex];
        if (picked) acceptUsername(picked.username);
        else close();
    }

    function onInput() {
        const caret = input.selectionStart ?? input.value.length;
        // Token continues past the caret (clicked mid-token): no popup.
        if (caret < input.value.length && /[a-zA-Z0-9_]/.test(input.value[caret])) {
            close();
            return;
        }
        const found = mentionTokenAtCaret(input.value, caret);
        if (!found || !found.fragment) {
            close();
            return;
        }
        const matches = filterMentionCandidates(found.fragment, getMembers(), { selfId });
        if (!matches.length) {
            close();
            return;
        }
        token = found;
        candidates = matches;
        activeIndex = 0;
        open = true;
        popup.hidden = false;
        render();
    }

    function onKeyDown(e) {
        if (e.target !== input || e.isComposing || !open) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            activeIndex = (activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + candidates.length) % candidates.length;
            render();
        } else if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            accept();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
        }
    }

    // mousedown, not click: the input's blur would close the popup (and its
    // state) before a click lands, so accept from the pointer-down event.
    function onMouseDown(e) {
        const option = e.target.closest('.mention-popup-option');
        if (!option) return;
        e.preventDefault();
        acceptUsername(option.dataset.username);
    }

    function onBlur() {
        close();
    }

    input.addEventListener('input', onInput);
    area.addEventListener('keydown', onKeyDown, true);
    popup.addEventListener('mousedown', onMouseDown);
    input.addEventListener('blur', onBlur);

    return {
        destroy() {
            input.removeEventListener('input', onInput);
            area.removeEventListener('keydown', onKeyDown, true);
            popup.removeEventListener('mousedown', onMouseDown);
            input.removeEventListener('blur', onBlur);
            popup.remove();
        },
    };
}
