// tests/client-report-dialog.test.mjs
//
// Roadmap R4.2 / decision D4: the report dialog is the consent step
// — it renders the reason list and the free-text box, and nothing
// leaves the device until that form is explicitly submitted. These
// tests drive the real chat/report-user.js over a jsdom DOM with the
// API call captured (the same harness style as client-blocks.test.mjs;
// navigation.js, icons.js and utils.js's escaper are real — the only
// thing stubbed is the network and the toast surface).

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { JSDOM } from 'jsdom';

// R5.3 wave 4c: report-user.js resolves its toasts through t();
// seed the English catalog so the toast assertions match.
import { seedEnglish } from './_i18n-seed.mjs';
seedEnglish();

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;

let apiCalls = [];
let apiFail = null;

mock.module(js('core/api.js'), {
    namedExports: {
        api: async (path, options) => {
            apiCalls.push({ path, options });
            if (apiFail) {
                const e = apiFail;
                apiFail = null;
                throw e;
            }
            return { ok: true };
        },
    },
});

let toasts = [];

mock.module(js('core/utils.js'), {
    namedExports: {
        escapeHtml: (s) => String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;'),
        showToast: (message, kind) => { toasts.push({ message, kind }); },
    },
});

const { openReportUserDialog, REPORT_REASONS, REPORT_MAX_DETAILS } =
    await import(js('chat/report-user.js'));

beforeEach(() => {
    apiCalls = [];
    apiFail = null;
    toasts = [];
    document.body.innerHTML = '';
});

function open() {
    openReportUserDialog(7, 'bob');
    return document.getElementById('report-user-modal');
}

function submit(modal) {
    modal.querySelector('#report-user-form').dispatchEvent(
        new window.Event('submit', { bubbles: true, cancelable: true })
    );
}

function pick(modal, value) {
    const radio = modal.querySelector(`input[value="${value}"]`);
    radio.checked = true;
}

// ---------- rendering ----------

test('the dialog renders every reason and none of them is pre-checked', () => {
    const modal = open();

    assert.ok(modal, 'no dialog element');
    assert.ok(modal.classList.contains('active'));
    assert.equal(modal.getAttribute('role'), 'dialog');
    assert.equal(modal.getAttribute('aria-modal'), 'true');

    const radios = modal.querySelectorAll('input[name="report-reason"]');
    assert.equal(radios.length, REPORT_REASONS.length);

    const values = [...radios].map((r) => r.value);
    assert.deepEqual(
        values,
        REPORT_REASONS.map((r) => r.value)
    );

    assert.ok(
        [...radios].every((r) => !r.checked),
        'a reason was pre-selected — submission must be a deliberate act'
    );

    const textarea = modal.querySelector('#report-user-details');
    assert.equal(textarea.getAttribute('maxlength'), String(REPORT_MAX_DETAILS));

    // The D4 note names exactly what the admin receives. (Whitespace
    // is normalized — the markup wraps the sentence across lines.)
    const note = modal.querySelector('.report-user-note');
    assert.ok(note, 'no D4 wording note');
    assert.match(
        note.textContent.replace(/\s+/g, ' '),
        /No messages, attachments or account details are shared/
    );
});

test('an invalid user id opens nothing', () => {
    openReportUserDialog(0, 'x');
    openReportUserDialog('abc', 'x');
    openReportUserDialog(null, 'x');

    assert.equal(document.getElementById('report-user-modal'), null);
});

// ---------- the consent flow ----------

test('submitting without a reason sends nothing and says why', async () => {
    const modal = open();

    submit(modal);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(apiCalls.length, 0, 'a reasonless submit hit the network');
    assert.ok(
        toasts.some((t) => /reason/i.test(t.message)),
        'the user was not told to choose a reason'
    );

    assert.ok(document.getElementById('report-user-modal'), 'the dialog closed on a failed submit');
});

test('submitting posts the reason and the reporter’s trimmed text — nothing else', async () => {
    const modal = open();

    pick(modal, 'spam');
    modal.querySelector('#report-user-details').value = '  sells me things  ';

    submit(modal);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0].path, '/api/reports');
    assert.equal(apiCalls[0].options.method, 'POST');

    const body = JSON.parse(apiCalls[0].options.body);
    assert.deepEqual(body, {
        reported_id: 7,
        reason: 'spam',
        details: 'sells me things',
    });

    assert.ok(
        !document.getElementById('report-user-modal'),
        'the dialog stayed open after a successful submit'
    );
    assert.ok(toasts.some((t) => /bob/i.test(t.message)), 'no success toast named the user');
});

test('blank details are omitted from the payload, not sent as an empty string', async () => {
    const modal = open();

    pick(modal, 'other');
    modal.querySelector('#report-user-details').value = '   ';

    submit(modal);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(apiCalls.length, 1);
    const body = JSON.parse(apiCalls[0].options.body);
    assert.ok(!('details' in body), 'an empty details key was sent');
    assert.equal(body.reason, 'other');
});

test('a failed submit keeps the dialog and the words open', async () => {
    apiFail = new Error('network down');

    const modal = open();
    pick(modal, 'harassment');
    modal.querySelector('#report-user-details').value = 'keep my words';

    submit(modal);
    await new Promise((r) => setTimeout(r, 10));

    assert.ok(document.getElementById('report-user-modal'), 'the dialog closed on a failed submit');
    assert.equal(
        modal.querySelector('#report-user-details').value,
        'keep my words',
        'the reporter’s text was cleared on failure'
    );
    assert.ok(toasts.some((t) => t.kind === 'error'), 'no error toast');
});

// ---------- closing ----------

test('Escape, the backdrop and Cancel all close without submitting', async () => {
    {
        const modal = open();
        // The dialog listens on its own element, so the key event has
        // to start there (bubbling up, not down).
        modal.dispatchEvent(
            new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
        );
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(document.getElementById('report-user-modal'), null, 'Escape did not close');
    }

    {
        open();
        const modal = document.getElementById('report-user-modal');
        modal.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(document.getElementById('report-user-modal'), null, 'backdrop click did not close');
    }

    {
        open();
        const modal = document.getElementById('report-user-modal');
        modal.querySelector('[data-report-close]').dispatchEvent(
            new window.MouseEvent('click', { bubbles: true })
        );
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(document.getElementById('report-user-modal'), null, 'Cancel did not close');
    }

    assert.equal(apiCalls.length, 0, 'a close path hit the network');
});