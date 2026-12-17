// public/js/chat/report-user.js
//
// Roadmap R4.2: report a user. A self-contained dialog built on the
// chat/forward.js dynamic-modal pattern (own element, role="dialog",
// pushOverlay for Android Back, Escape/backdrop close, direct
// listeners — no inline handlers, CSP-safe).
//
// ---------- Decision D4: what leaves the device ----------
// A report carries NO message content — no attachments, no quoted
// messages, no "last N messages" evidence step, no message metadata.
// Only two things are submitted:
//
//   1. a reason chosen from the fixed list below, and
//   2. the reporter's OWN optional free text.
//
// The dialog shows both before submitting, so the reporter sees
// exactly what the admin will receive; that display IS the explicit
// consent D4 asks for (there is no second confirmation dialog — the
// form itself is the confirmation, and Cancel walks away with
// nothing sent).
//
// The reported user never learns a report exists: nothing here is
// echoed back over the socket, and the server has no endpoint that
// lists reports about a user.

import { t } from '../core/i18n.js';
import { api } from '../core/api.js';
import { showToast, escapeHtml } from '../core/utils.js';
import { pushOverlay, closeOverlay } from '../core/navigation.js';
import { ICONS } from '../icons.js';

// Must mirror REPORT_REASONS in services/report.service.js — the
// server validates against that list and answers 400 on anything
// else, so a value missing here can never be submitted.
export const REPORT_REASONS = [
    { value: 'spam', labelKey: 'chat.report.reason_spam' },
    { value: 'harassment', labelKey: 'chat.report.reason_harassment' },
    { value: 'impersonation', labelKey: 'chat.report.reason_impersonation' },
    { value: 'illegal', labelKey: 'chat.report.reason_illegal' },
    { value: 'other', labelKey: 'chat.report.reason_other' },
];

/** The localized reason label for a value (falls back to the value
 *  itself when it is not one of the known reasons). */
export function reportReasonLabel(value) {
    const reason = REPORT_REASONS.find((r) => r.value === value);
    return reason ? t(reason.labelKey) : value;
}

// Mirror of REPORT_MAX_DETAILS in services/report.service.js; the
// textarea's maxlength enforces it client-side and the server
// re-checks it.
export const REPORT_MAX_DETAILS = 2000;

let dialogOpen = false;

function closeReportUserDialog() {
    if (!dialogOpen) return;
    dialogOpen = false;
    document.getElementById('report-user-modal')?.remove();
    closeOverlay('report-user');
}

function reasonLabel(value) {
    return reportReasonLabel(value);
}

/**
 * Opens the report dialog for one user. The caller passes the peer
 * id and (for the title only) their username.
 */
export function openReportUserDialog(userId, username) {
    const id = Number(userId);

    if (!Number.isInteger(id) || id <= 0) return;

    if (dialogOpen) closeReportUserDialog();

    dialogOpen = true;

    const name = username ? String(username) : t('chat.report.user_fallback', { id });

    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.id = 'report-user-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'report-user-title');
    modal.innerHTML = `
        <div class="modal-content report-user-content">
            <div class="report-user-header">
                <span class="card-title u-m0" id="report-user-title">${ICONS.alert} Report <bdi>${escapeHtml(name)}</bdi></span>
                <button type="button" class="icon-btn report-user-close" title="Close" aria-label="Close" data-report-close>${ICONS.close}</button>
            </div>

            <div class="report-user-note">
                The admin will see the reason you choose and any
                text you write below. No messages, attachments or
                account details are shared.
            </div>

            <form id="report-user-form" novalidate>
                <fieldset class="report-user-reasons">
                    <legend class="u-m0">What happened?</legend>
                    ${REPORT_REASONS.map(
                        (r, i) => `
                        <label class="report-user-reason" for="report-reason-${i}">
                            <input type="radio" name="report-reason" id="report-reason-${i}"
                                   value="${r.value}">
                            <span>${escapeHtml(t(r.labelKey))}</span>
                        </label>
                    `
                    ).join('')}
                </fieldset>

                <label class="report-user-details-label" for="report-user-details">
                    Details (optional)
                </label>
                <textarea id="report-user-details" class="report-user-textarea"
                          rows="4" maxlength="${REPORT_MAX_DETAILS}"
                          placeholder="Tell the admin what happened…"></textarea>

                <div class="report-user-footer">
                    <button type="button" class="btn btn-ghost" data-report-close>Cancel</button>
                    <button type="submit" class="btn btn-danger" id="report-user-submit">Submit report</button>
                </div>
            </form>
        </div>
    `;

    document.body.appendChild(modal);
    modal.classList.add('active');

    const form = modal.querySelector('#report-user-form');
    const textarea = modal.querySelector('#report-user-details');
    const submit = modal.querySelector('#report-user-submit');
    const firstReason = modal.querySelector('input[name="report-reason"]');

    const close = (e) => {
        if (e && e.target === modal) {
            closeReportUserDialog();
            return;
        }
        if (e && e.target.closest('[data-report-close]')) {
            closeReportUserDialog();
            return;
        }
    };

    modal.addEventListener('click', close);

    modal.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            closeReportUserDialog();
        }
    });

    form.addEventListener('submit', async (e) => {
        e.preventDefault();

        const reason = form
            .querySelector('input[name="report-reason"]:checked')
            ?.value;

        if (!reason) {
            showToast(t('chat.report.choose_reason'), 'error');
            firstReason?.focus();
            return;
        }

        const details = textarea?.value.trim() || null;

        submit.disabled = true;

        try {
            await api('/api/reports', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    reported_id: id,
                    reason,
                    ...(details ? { details } : {}),
                }),
            });

            closeReportUserDialog();
            showToast(
                t('chat.report.sent', { name }),
                'success'
            );
        } catch (err) {
            showToast(err.message || t('chat.report.failed'), 'error');
            submit.disabled = false;
        }
    });

    pushOverlay('report-user', closeReportUserDialog);

    // Keyboard entry point: the first radio, so arrow keys move
    // through the reason list natively and Tab reaches the textarea.
    firstReason?.focus();
}