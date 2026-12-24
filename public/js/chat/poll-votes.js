// ============================================================
// Poll results view — lists who voted for each option.
// Anonymous polls have no view (the card omits the button).
// ============================================================

import { t } from '../core/i18n.js';
import { escapeHtml } from '../core/utils.js';
import { trapFocus } from '../ui/focus-trap.js';

export function openPollVotes(entry) {
    if (!entry || entry.anonymous) return;
    const el = document.createElement('div');
    el.className = 'poll-dialog-backdrop';
    const groups = entry.options.map((opt, i) => {
        const voters = [...entry.votes.entries()]
            .filter(([, o]) => o === i)
            .map(([id]) => escapeHtml(entry.voterNames?.get(id) || `#${id}`));
        return `<div class="poll-votes-group"><div class="poll-votes-option">${escapeHtml(opt)} (${voters.length})</div>${voters.map((v) => `<div class="poll-votes-voter">${v}</div>`).join('') || `<div class="poll-votes-voter">${escapeHtml(t('chat.poll.no_votes'))}</div>`}</div>`;
    }).join('');
    el.innerHTML = `<div class="poll-dialog poll-votes-dialog" role="dialog" aria-modal="true" aria-label="${escapeHtml(t('chat.poll.view_votes'))}">
        <h3>${escapeHtml(t('chat.poll.view_votes'))}</h3>
        <div class="poll-votes-question">${escapeHtml(entry.question)}</div>
        ${groups}
        <div class="poll-dialog-actions"><button type="button" class="btn btn-primary poll-votes-close">${escapeHtml(t('chat.poll.cancel'))}</button></div>
    </div>`;
    document.body.appendChild(el);
    let release;
    const close = () => { release?.(); el.remove(); };
    release = trapFocus(el, { onEscape: close });
    el.querySelector('.poll-votes-close').addEventListener('click', close);
    el.addEventListener('click', (e) => { if (e.target === el) close(); });
}
