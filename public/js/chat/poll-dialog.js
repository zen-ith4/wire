// ============================================================
// Poll creation dialog (roadmap R6.8)
// ------------------------------------------------------------
// Question + 2–10 options. On submit the composer sends
// `question + ⟦poll⟧{options}` through the normal send path — the
// pending preview strips the marker (chat/pending-send.js) and the
// confirmed row renders the card (chat/thread.js / chat/dm.js).
// ============================================================

import { t } from '../core/i18n.js';
import { escapeHtml } from '../core/utils.js';
import {
    POLL_MIN_OPTIONS, POLL_MAX_OPTIONS, POLL_MAX_QUESTION, POLL_MAX_OPTION,
    buildPollContent,
} from './poll.js';
import { trapFocus } from '../ui/focus-trap.js';

let dialogEl = null;

function optionRow(value = '') {
    return `<div class="poll-option-row">
        <input type="text" class="poll-option-input" maxlength="${POLL_MAX_OPTION}"
          placeholder="${t('chat.poll.option_placeholder')}" value="${escapeHtml(value)}" aria-label="${t('chat.poll.option_placeholder')}">
        <button type="button" class="btn btn-ghost btn-icon poll-option-remove" aria-label="${t('chat.poll.remove_option')}">×</button>
    </div>`;
}

export function openPollDialog(composer) {
    if (!composer || dialogEl) return;
    dialogEl = document.createElement('div');
    dialogEl.className = 'poll-dialog-backdrop';
    dialogEl.innerHTML = `
        <div class="poll-dialog" role="dialog" aria-modal="true" aria-label="${t('chat.poll.title')}">
            <h3>${t('chat.poll.title')}</h3>
            <input type="text" class="poll-question-input" maxlength="${POLL_MAX_QUESTION}"
              placeholder="${t('chat.poll.question_placeholder')}" aria-label="${t('chat.poll.question_placeholder')}">
            <div class="poll-options">${optionRow()}${optionRow()}</div>
            <button type="button" class="btn btn-ghost poll-add-option">${t('chat.poll.add_option')}</button>
            <div class="poll-dialog-error" role="alert" hidden></div>
            <div class="poll-dialog-actions">
                <button type="button" class="btn btn-ghost poll-cancel">${t('chat.poll.cancel')}</button>
                <button type="button" class="btn btn-primary poll-submit">${t('chat.poll.create')}</button>
            </div>
        </div>`;
    document.body.appendChild(dialogEl);

    const questionInput = dialogEl.querySelector('.poll-question-input');
    const optionsEl = dialogEl.querySelector('.poll-options');
    const errorEl = dialogEl.querySelector('.poll-dialog-error');
    let releaseTrap = null;
    const close = () => { releaseTrap?.(); dialogEl?.remove(); dialogEl = null; };
    releaseTrap = trapFocus(dialogEl, { onEscape: close });

    const showError = (msg) => { errorEl.textContent = msg; errorEl.hidden = false; };

    dialogEl.querySelector('.poll-cancel').addEventListener('click', close);
    dialogEl.addEventListener('click', (e) => { if (e.target === dialogEl) close(); });
    dialogEl.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

    optionsEl.addEventListener('click', (e) => {
        const removeBtn = e.target.closest('.poll-option-remove');
        if (!removeBtn) return;
        if (optionsEl.querySelectorAll('.poll-option-row').length <= POLL_MIN_OPTIONS) return;
        removeBtn.closest('.poll-option-row')?.remove();
    });

    dialogEl.querySelector('.poll-add-option').addEventListener('click', () => {
        if (optionsEl.querySelectorAll('.poll-option-row').length >= POLL_MAX_OPTIONS) return;
        optionsEl.insertAdjacentHTML('beforeend', optionRow());
        optionsEl.querySelector('.poll-option-input')?.focus();
    });

    dialogEl.querySelector('.poll-submit').addEventListener('click', () => {
        const question = questionInput.value.trim();
        const options = [...optionsEl.querySelectorAll('.poll-option-input')]
            .map((i) => i.value.trim())
            .filter(Boolean);
        if (!question) return showError(t('chat.poll.error_question'));
        if (options.length < POLL_MIN_OPTIONS) return showError(t('chat.poll.error_options'));
        if (new Set(options).size !== options.length) return showError(t('chat.poll.error_duplicate'));
        close();
        composer.setInputText(buildPollContent(question, options));
        composer.send();
    });

    questionInput.focus();
}
