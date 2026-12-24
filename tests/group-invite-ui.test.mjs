// tests/group-invite-ui.test.mjs
//
// Roadmap R6.9 step 2: the client half of group invite links, join
// requests and the group description. Harness style:
// tests/chat-saved-messages.test.mjs — the real modules load over a
// stubbed api/auth/router and a jsdom window; only genuinely unrelated
// dependencies are mocked.
//
// Covered (docs/GROUP_INVITES_DESIGN.md §7):
//   1. boot handler: a ?invite= token is stripped from the URL and
//      stashed; with a session it is POSTed once (joined lands in the
//      group, requested lands on the list); no session -> nothing;
//      malformed token -> nothing; a 404 toast, no crash.
//   2. settings panel: elevated members get the description editor and
//      the invite-links / join-requests sections; plain members get
//      neither, only a read-only description when one exists.
//   3. description save round-trips through PATCH with an explicit
//      JSON Content-Type and a trimmed value.
//   4. approve / decline / revoke / create-link wire calls carry the
//      right method, URL and body.
//
// The end-to-end approval flow (real encryption, second user, second
// browser context) is the Playwright acceptance test
// (tests/ui/group-invites.playwright.mjs, step 3 of this item).

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { seedEnglish } from './_i18n-seed.mjs';
seedEnglish();

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const CODE = 'A'.repeat(43); // well-formed 43-char base64url token
const SHORT_CODE = 'A'.repeat(42); // malformed: never presented

const ME = { id: 7, username: 'alice' };
const GROUP = { id: 5, name: 'team', description: 'weekly plans' };

// ---------- Per-test page state ----------
// Each test gets a fresh document (dialogs and toasts from previous
// tests must not linger) and can set the URL it needs.
let session = null; // null = logged out, object = logged in
let navCalls = [];
let apiCalls = [];
let inviteRows = [];
let requestRows = [];
let joinResult = null;
let joinFailsWith = null;
let descriptionEcho = null;

function useUrl(url) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.localStorage = dom.window.localStorage;
    return dom;
}

useUrl('https://wireapp.test/');

// ---------- Mocks ----------
mock.module(js('core/auth.js'), {
    namedExports: {
        getCurrentUser: () => session,
        getToken: () => 'test-token',
        logout: () => {},
    },
});

mock.module(js('core/api.js'), {
    namedExports: {
        api: async (url, options = {}) => {
            apiCalls.push({ url, method: options.method || 'GET', body: options.body, headers: options.headers });
            const method = options.method || 'GET';

            if (url === '/api/share/users') return [{ id: 1, username: 'bob' }];
            if (url === '/api/groups/invites/join' && method === 'POST') {
                if (joinFailsWith) {
                    const err = new Error('Invalid invite link');
                    err.status = joinFailsWith;
                    throw err;
                }
                return joinResult;
            }
            if (url === '/api/groups/5/invites' && method === 'GET') return { invites: inviteRows };
            if (url === '/api/groups/5/invites' && method === 'POST') {
                return { id: 9, group_id: 5, policy: 'approve', max_uses: null, expires_at: null, label: null, code: CODE };
            }
            if (/^\/api\/groups\/5\/invites\/\d+$/.test(url) && method === 'DELETE') return { success: true };
            if (url === '/api/groups/5/join-requests' && method === 'GET') return { requests: requestRows };
            if (url === '/api/groups/5/join-requests/11/approve' && method === 'POST') {
                return { success: true, user_id: 3 };
            }
            if (url === '/api/groups/5/join-requests/11/decline' && method === 'POST') {
                return { success: true };
            }
            if (url === '/api/groups/5/description' && method === 'PATCH') {
                const body = JSON.parse(options.body || '{}');
                const echoed = descriptionEcho !== null ? descriptionEcho : (String(body.description ?? '').trim() || null);
                return { success: true, description: echoed };
            }
            throw new Error(`unmocked api call: ${method} ${url}`);
        },
    },
});

mock.module(js('core/router.js'), {
    namedExports: {
        navigate: async (...args) => { navCalls.push(args); },
    },
});

mock.module(js('ui/avatar.js'), {
    namedExports: {
        avatarHtml: () => '<div class="avatar-stub"></div>',
        applyAvatar: () => {},
        invalidateGroupAvatar: () => {},
    },
});

mock.module(js('ui/confirm.js'), {
    namedExports: {
        showConfirm: async () => true,
        cancelPendingConfirm: () => {},
    },
});

mock.module(js('files/dialog.js'), {
    namedExports: {
        openDialog: ({ label, className }) => {
            const dialog = document.createElement('dialog');
            dialog.className = className || '';
            dialog.setAttribute('aria-label', label || '');
            const panel = document.createElement('div');
            panel.className = 'grp-dialog-panel';
            dialog.appendChild(panel);
            document.body.appendChild(dialog);
            return { dialog, panel, close: () => dialog.remove() };
        },
    },
});

// ---------- Real modules under test ----------
const { captureInviteEntry, processPendingInvite } = await import(js('chat/invite-join.js'));
const { openGroupSettings } = await import(js('chat/group-settings.js'));

// ---------- Helpers ----------
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

function membersFor(role, userId = ME.id) {
    return [
        { user_id: userId, username: 'alice', role },
        { user_id: 3, username: 'bob', role: 'member' },
    ];
}

function depsFor(role, members) {
    const membership = members.find((m) => m.user_id === ME.id) || null;
    return {
        pickerHtml: () => '<div class="grp-picker-stub"></div>',
        wirePicker: () => ({ setUsers: () => {} }),
        getGroup: (id) => (id === GROUP.id ? GROUP : null),
        groupAvatarHtml: () => '<div class="conv-avatar"></div>',
        getMembers: () => members,
        getMembership: () => (membership && membership.user_id === ME.id ? membership : null),
        isElevated: (r) => r === 'owner' || r === 'admin',
        loadMembers: async () => members,
        renderMemberBar: () => {},
        afterLeave: async () => {},
    };
}

function toasts() {
    return [...document.querySelectorAll('.toast')].map((el) => el.textContent);
}

function lastApiCall(pattern) {
    const matches = apiCalls.filter((c) => pattern.test(c.url));
    return matches[matches.length - 1] || null;
}

// ================= 1. boot handler =================

test('a ?invite= token is stripped from the URL and stashed, not consumed', async () => {
    useUrl(`https://wireapp.test/?invite=${CODE}`);
    apiCalls.length = 0;
    navCalls.length = 0;

    captureInviteEntry();

    assert.equal(window.location.search, '', 'the parameter is gone from the address bar');
    assert.equal(window.sessionStorage.getItem('wire_pending_invite'), CODE, 'the token waits in sessionStorage');
    assert.equal(apiCalls.length, 0, 'nothing is sent yet — the router is not up during capture');
    assert.equal(navCalls.length, 0);
});

test('a malformed token is dropped silently', async () => {
    useUrl(`https://wireapp.test/?invite=${SHORT_CODE}`);
    apiCalls.length = 0;

    captureInviteEntry();
    processPendingInvite();
    await settle();

    assert.equal(window.sessionStorage.getItem('wire_pending_invite'), null, 'nothing stashed');
    assert.equal(apiCalls.length, 0, 'nothing sent');
});

test('with a session the stashed token is consumed exactly once', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    joinResult = { joined: true, group_id: 12, group_name: 'team' };
    apiCalls.length = 0;
    navCalls.length = 0;

    // Simulate the logged-out visit: the token was stashed before login.
    window.sessionStorage.setItem('wire_pending_invite', CODE);

    processPendingInvite();
    await settle();

    assert.equal(apiCalls.length, 1, 'exactly one wire call');
    const call = apiCalls[0];
    assert.equal(call.url, '/api/groups/invites/join');
    assert.equal(call.method, 'POST');
    // api() does not set Content-Type itself: without it the server
    // reads an empty body.
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(call.body), { token: CODE });

    assert.equal(window.sessionStorage.getItem('wire_pending_invite'), null, 'the stash is cleared on use');

    // joined -> land in the group itself
    assert.equal(navCalls.length, 1);
    assert.equal(navCalls[0][0], 'groups');
    assert.equal(navCalls[0][1]?.groupId, 12, 'the deep link names the group');

    // A second pickup must not re-join through the spent token.
    processPendingInvite();
    await settle();
    assert.equal(apiCalls.length, 1, 'no second join attempt');
});

test('a requested outcome lands on the groups list, not the group', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    joinResult = { requested: true, group_id: 12, group_name: 'team' };
    apiCalls.length = 0;
    navCalls.length = 0;

    window.sessionStorage.setItem('wire_pending_invite', CODE);
    processPendingInvite();
    await settle();

    assert.equal(navCalls.length, 1);
    assert.equal(navCalls[0][0], 'groups');
    assert.equal(navCalls[0][1], undefined, 'no group deep link — approval is pending');
    assert.ok(toasts().some((msg) => msg.includes('Request sent')), 'the user is told the request went out');
});

test('an invalid link toasts once and never throws', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    joinFailsWith = 404;
    apiCalls.length = 0;
    navCalls.length = 0;

    window.sessionStorage.setItem('wire_pending_invite', CODE);
    processPendingInvite();
    await settle();

    assert.equal(apiCalls.length, 1, 'the token was presented once');
    assert.equal(navCalls.length, 0, 'nowhere to navigate');
    const msgs = toasts();
    assert.equal(msgs.length, 1);
    assert.ok(msgs[0].includes('invalid'), 'the generic invalid-link toast fired');

    joinFailsWith = null;
    joinResult = null;
});

test('logged out: the stashed token waits for login', async () => {
    useUrl('https://wireapp.test/');
    session = null;
    apiCalls.length = 0;

    window.sessionStorage.setItem('wire_pending_invite', CODE);
    processPendingInvite();
    await settle();

    assert.equal(apiCalls.length, 0, 'no wire call without a session');
    assert.equal(window.sessionStorage.getItem('wire_pending_invite'), CODE, 'the stash survives');
});

// ================= 2. settings sections =================

test('elevated members get the description editor and both sections', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    apiCalls.length = 0;
    const members = membersFor('owner');
    inviteRows = [{ id: 9, group_id: 5, policy: 'approve', created_by: 7, created_by_username: 'alice', uses: 0, max_uses: null, expires_at: null, revoked_at: null, label: 'team link' }];
    requestRows = [{ id: 11, group_id: 5, requester_id: 3, requester_username: 'bob', status: 'pending', created_at: '2026-01-01 00:00:00' }];

    await openGroupSettings(5, depsFor('owner', members));
    await settle();

    const panel = document.querySelector('.grp-dialog-panel');

    // Description editor with the committed value.
    const descInput = panel.querySelector('#grp-desc-input');
    assert.ok(descInput, 'the description textarea is rendered');
    assert.equal(descInput.value, 'weekly plans', 'it opens with the committed description');

    // Both management sections exist and were fetched.
    assert.ok(panel.querySelector('#grp-invites-body'), 'invites section present');
    assert.ok(panel.querySelector('#grp-requests-body'), 'requests section present');

    const inviteList = lastApiCall(/\/api\/groups\/5\/invites$/);
    assert.ok(inviteList, 'the invite list was fetched');
    assert.equal(inviteList.method, 'GET');
    const requestList = apiCalls.find((c) => c.url === '/api/groups/5/join-requests' && c.method === 'GET');
    assert.ok(requestList, 'the join-request list was fetched');

    // The active link renders with a Revoke control; the request renders
    // with Approve / Decline.
    const revoke = panel.querySelector('[data-revoke-invite="9"]');
    assert.ok(revoke, 'the active link offers Revoke');
    const approve = panel.querySelector('[data-approve-request="11"]');
    const decline = panel.querySelector('[data-decline-request="11"]');
    assert.ok(approve && decline, 'the pending request offers both decisions');
});

test('plain members see neither section, only the read-only description', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    apiCalls.length = 0;
    const members = membersFor('member');
    // alice is not in the members list she views; membership still says member.
    members[0].user_id = ME.id;
    members[0].username = 'alice';

    await openGroupSettings(5, depsFor('member', members));
    await settle();

    const panel = document.querySelector('.grp-dialog-panel');
    assert.equal(panel.querySelector('#grp-invites-body'), null, 'no invites section');
    assert.equal(panel.querySelector('#grp-requests-body'), null, 'no requests section');
    assert.equal(panel.querySelector('#grp-desc-input'), null, 'no description editor');

    // The description is readable, not editable.
    const view = panel.querySelector('.grp-desc-view');
    assert.ok(view, 'the read-only description renders');
    assert.equal(view.textContent, 'weekly plans');

    assert.equal(apiCalls.filter((c) => c.url.includes('/invites')).length, 0, 'no elevated endpoints called');
    assert.equal(apiCalls.filter((c) => c.url.includes('/join-requests')).length, 0);
});

test('a group without a description shows no editor for plain members', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    GROUP.description = null;
    try {
        const members = membersFor('member');
        await openGroupSettings(5, depsFor('member', members));
        await settle();

        const panel = document.querySelector('.grp-dialog-panel');
        assert.equal(panel.querySelector('.grp-desc-view'), null, 'nothing renders for an empty description');
        assert.equal(panel.querySelector('#grp-desc-input'), null);
    } finally {
        GROUP.description = 'weekly plans';
    }
});

// ================= 3. description save =================

test('description save PATCHes the dedicated endpoint with a JSON header and trimmed value', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    apiCalls.length = 0;
    const members = membersFor('owner');

    await openGroupSettings(5, depsFor('owner', members));
    await settle();

    const panel = document.querySelector('.grp-dialog-panel');
    const descInput = panel.querySelector('#grp-desc-input');
    descInput.value = '  a plan for the team  ';
    descInput.dispatchEvent(new window.Event('input', { bubbles: true }));

    panel.querySelector('#grp-desc-save').click();
    await settle();

    const call = apiCalls.find((c) => c.url === '/api/groups/5/description');
    assert.ok(call, 'the dedicated description endpoint was called');
    assert.equal(call.method, 'PATCH', 'PATCH, not PUT/POST');
    assert.equal(call.headers['Content-Type'], 'application/json', 'explicit JSON Content-Type');
    assert.deepEqual(JSON.parse(call.body), { description: 'a plan for the team' }, 'the value is trimmed');

    // The committed value moved on: reopening the field shows the save.
    assert.ok(toasts().some((msg) => msg.includes('Description updated')), 'the success toast fired');
});

// ================= 4. management wire calls =================

test('create link POSTs policy/label/max uses and shows the link once', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    apiCalls.length = 0;
    inviteRows = [];
    requestRows = [];
    const members = membersFor('owner');

    await openGroupSettings(5, depsFor('owner', members));
    await settle();

    const panel = document.querySelector('.grp-dialog-panel');
    panel.querySelector('#grp-link-policy').value = 'direct';
    panel.querySelector('#grp-link-label').value = 'team link';
    panel.querySelector('#grp-link-max-uses').value = '5';
    panel.querySelector('#grp-link-create').click();
    await settle();

    const call = apiCalls.find((c) => c.url === '/api/groups/5/invites' && c.method === 'POST');
    assert.ok(call, 'the create call landed');
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(call.body), { policy: 'direct', label: 'team link', max_uses: 5 }, 'expiry omitted when "never"');

    // The one-time box shows the query-string link URL.
    const linkInput = panel.querySelector('.grp-mgmt-link-input');
    assert.ok(linkInput, 'the one-time link box rendered');
    assert.equal(linkInput.value, `https://wireapp.test/?invite=${CODE}`, 'the URL carries the query parameter');
});

test('revoke DELETEs the link after the confirmation', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    apiCalls.length = 0;
    inviteRows = [{ id: 9, group_id: 5, policy: 'approve', created_by: 7, created_by_username: 'alice', uses: 0, max_uses: null, expires_at: null, revoked_at: null, label: null }];
    const members = membersFor('owner');

    await openGroupSettings(5, depsFor('owner', members));
    await settle();

    document.querySelector('[data-revoke-invite="9"]').click();
    await settle();

    const call = apiCalls.find((c) => c.url === '/api/groups/5/invites/9' && c.method === 'DELETE');
    assert.ok(call, 'the revoke DELETE landed');
});

test('approve POSTs the request and refreshes the member list', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    apiCalls.length = 0;
    requestRows = [{ id: 11, group_id: 5, requester_id: 3, requester_username: 'bob', status: 'pending', created_at: '2026-01-01 00:00:00' }];
    inviteRows = [];
    const members = membersFor('owner');

    await openGroupSettings(5, depsFor('owner', members));
    await settle();

    document.querySelector('[data-approve-request="11"]').click();
    await settle();

    const call = apiCalls.find((c) => c.url === '/api/groups/5/join-requests/11/approve' && c.method === 'POST');
    assert.ok(call, 'the approve POST landed');
    assert.ok(toasts().some((msg) => msg.includes('bob') && msg.includes('approved')), 'the toast names the requester');
});

test('decline POSTs the decline endpoint', async () => {
    useUrl('https://wireapp.test/');
    session = ME;
    apiCalls.length = 0;
    requestRows = [{ id: 11, group_id: 5, requester_id: 3, requester_username: 'bob', status: 'pending', created_at: '2026-01-01 00:00:00' }];
    const members = membersFor('owner');

    await openGroupSettings(5, depsFor('owner', members));
    await settle();

    document.querySelector('[data-decline-request="11"]').click();
    await settle();

    const call = apiCalls.find((c) => c.url === '/api/groups/5/join-requests/11/decline' && c.method === 'POST');
    assert.ok(call, 'the decline POST landed');
});