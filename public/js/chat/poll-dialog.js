// ============================================================
// Poll creation dialog (group-only)
// ------------------------------------------------------------
// Question + 2–10 options, plus mode switches stored in the
// encrypted poll payload: anonymous, locked, quiz (quiz forces
// locked and requires exactly one correct option).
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
        <input type="radio" name="poll-correct" class="poll-correct-radio" aria-label="${t('chat.poll.mark_correct')}">
        <input type="text" class="poll-option-input" maxlength="${POLL_MAX_OPTION}"
          placeholder="${t('chat.poll.option_placeholder')}" value="${escapeHtml(value)}" aria-label="${t('chat.poll.option_placeholder')}">
        <button type="button" class="btn btn-ghost btn-icon poll-option-move-up" aria-label="↑">↑</button>
        <button type="button" class="btn btn-ghost btn-icon poll-option-move-down" aria-label="↓">↓</button>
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
            <label class="poll-toggle"><input type="checkbox" class="poll-mode-anonymous"> <span>${t('chat.poll.anonymous')} — ${t('chat.poll.anonymous_help')}</span></label>
            <label class="poll-toggle"><input type="checkbox" class="poll-mode-locked"> <span>${t('chat.poll.locked')} — ${t('chat.poll.locked_help')}</span></label>
            <label class="poll-toggle"><input type="checkbox" class="poll-mode-quiz"> <span>${t('chat.poll.quiz')} — ${t('chat.poll.quiz_help')}</span></label>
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
    const quizEl = dialogEl.querySelector('.poll-mode-quiz');
    const dirty = () => questionInput.value.trim() || [...optionsEl.querySelectorAll('.poll-option-input')].some((i) => i.value.trim());
    let releaseTrap = null;
    const close = () => { releaseTrap?.(); dialogEl?.remove(); dialogEl = null; };
    const requestClose = () => { if (dirty() && !confirm(t('chat.poll.discard_confirm'))) return; close(); };
    releaseTrap = trapFocus(dialogEl, { onEscape: requestClose });

    const showError = (msg) => { errorEl.textContent = msg; errorEl.hidden = false; };
    const syncQuizRadios = () => {
        optionsEl.querySelectorAll('.poll-correct-radio').forEach((r) => { r.disabled = !quizEl.checked; });
    };
    syncQuizRadios();
    quizEl.addEventListener('change', syncQuizRadios);

    dialogEl.querySelector('.poll-cancel').addEventListener('click', requestClose);
    dialogEl.addEventListener('click', (e) => { if (e.target === dialogEl) requestClose(); });
    dialogEl.addEventListener('keydown', (e) => { if (e.key === 'Escape') requestClose(); });

    optionsEl.addEventListener('click', (e) => {
        const row = e.target.closest('.poll-option-row');
        if (!row) return;
        if (e.target.closest('.poll-option-remove')) {
            if (optionsEl.querySelectorAll('.poll-option-row').length <= POLL_MIN_OPTIONS) return;
            row.remove();
        } else if (e.target.closest('.poll-option-move-up') && row.previousElementSibling) {
            row.parentNode.insertBefore(row, row.previousElementSibling);
        } else if (e.target.closest('.poll-option-move-down') && row.nextElementSibling) {
            row.parentNode.insertBefore(row.nextElementSibling, row);
        }
    });

    dialogEl.querySelector('.poll-add-option').addEventListener('click', () => {
        if (optionsEl.querySelectorAll('.poll-option-row').length >= POLL_MAX_OPTIONS) return;
        optionsEl.insertAdjacentHTML('beforeend', optionRow());
        optionsEl.querySelector('.poll-option-input')?.focus();
    });

    dialogEl.querySelector('.poll-submit').addEventListener('click', () => {
        const question = questionInput.value.trim();
        const rows = [...optionsEl.querySelectorAll('.poll-option-row')];
        const options = rows.map((r) => r.querySelector('.poll-option-input').value.trim()).filter(Boolean);
        if (!question) return showError(t('chat.poll.error_question'));
        if (options.length < POLL_MIN_OPTIONS) return showError(t('chat.poll.error_options'));
        if (new Set(options).size !== options.length) return showError(t('chat.poll.error_duplicate'));
        let correct = null;
        if (quizEl.checked) {
            const checked = rows.findIndex((r) => r.querySelector('.poll-correct-radio')?.checked);
            if (checked < 0) return showError(t('chat.poll.error_quiz_correct'));
            correct = checked;
        }
        const modes = {
            anonymous: dialogEl.querySelector('.poll-mode-anonymous')?.checked,
            locked: dialogEl.querySelector('.poll-mode-locked')?.checked,
            quiz: quizEl.checked, correct,
        };
        close();
        composer.setInputText(buildPollContent(question, options, modes));
        composer.send();
    });

    questionInput.focus();
}
