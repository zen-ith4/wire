// public/js/chat/invite-join.js
//
// Roadmap R6.9 (docs/GROUP_INVITES_DESIGN.md §4): the join-by-link boot
// flow. An invite link is `https://<host>/?invite=<token>` — a QUERY
// parameter, not the hash router's fragment, so it survives the login
// redirect (the auth screen re-renders without touching location).
//
// Flow:
//   1. captureInviteEntry() runs early in bootstrap(): takes the token
//      out of the URL (replaceState) and parks it in sessionStorage
//      ('wire_pending_invite').
//   2. processPendingInvite() runs from startApplication() once the
//      session AND the router exist: consumes the stash — joined lands
//      in the group, requested lands on the groups list with a toast.
//      The stash is cleared on read, exactly once, so a refresh never
//      re-joins through a token the user already spent. The logged-out
//      case works without a reload: the stash survives login because
//      sessionStorage is per-tab and the login screen never navigates.
//
// This module must not touch crypto or the render chain: it is plain
// plumbing around api() + navigate(), imported by core/app.js only.

import { api } from '../core/api.js';
import { getCurrentUser } from '../core/auth.js';
import { showToast } from '../core/utils.js';
import { navigate } from '../core/router.js';
import { t } from '../core/i18n.js';

// Same 32-byte / 43 base64url shape the server generates and validates
// (services/groupInvite.service.js). A token that fails this shape is
// dropped silently — it is never presented to the server as-is.
const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

// Session-only stash (decision D1 family: nothing here may outlive the
// tab that received the link).
const PENDING_INVITE_KEY = 'wire_pending_invite';

let pendingToken = null;

function readPendingStash() {
    try {
        const stashed = window.sessionStorage.getItem(PENDING_INVITE_KEY);
        window.sessionStorage.removeItem(PENDING_INVITE_KEY);
        return stashed;
    } catch {
        return null;
    }
}

/**
 * Reads `?invite=` from the URL, strips it from the address bar with
 * replaceState (no history entry, no hashchange), and validates it.
 * Returns the token or null.
 */
function readAndStripInviteToken() {
    try {
        const url = new URL(window.location.href);
        const raw = url.searchParams.get('invite');
        url.searchParams.delete('invite');

        // Only rewrite when there is a parameter to remove; replaceState
        // on an identical URL would still push a no-op entry in some
        // engines' history handling, and this runs on every page load.
        if (raw !== null) {
            try {
                window.history.replaceState(
                    null,
                    '',
                    url.pathname + (url.search || '') + (url.hash || '')
                );
            } catch {
                // Non-fatal: the token below is still consumed correctly.
            }
        }

        return INVITE_TOKEN_RE.test(String(raw ?? '')) ? raw : null;
    } catch {
        return null;
    }
}

/**
 * Called once per page load, early in bootstrap(): takes the token off
 * the URL (replaceState, no history entry) and parks it in sessionStorage.
 * Consumption is deliberately NOT immediate — navigate() is not safe
 * until the router is initialized, and the logged-out case must survive
 * login without a reload. processPendingInvite() does the consuming.
 */
export function captureInviteEntry() {
    const token = readAndStripInviteToken();
    if (!token) return;

    try {
        window.sessionStorage.setItem(PENDING_INVITE_KEY, token);
    } catch {
        // Storage refused (private mode / Electron edge case): the token
        // is already off the URL, so dropping it here is the only safe
        // failure — never keep secrets outside the page.
    }
}

/**
 * Consumption point: called from startApplication() once the session AND
 * the router exist. Picks up whichever stash the current page produced —
 * a captured `?invite=` parameter or one a logged-out visitor left behind
 * before logging in. Without a session the stash is left untouched (this
 * function must never run in that case in production — startApplication
 * only runs for logged-in users — but a stray call must not eat the
 * token). The stash key is cleared on actual use, exactly once, so a
 * refresh never re-joins through a token the user already spent.
 */
export function processPendingInvite() {
    if (!getCurrentUser()) return;

    const token = readPendingStash();
    if (token) void consumeInviteToken(token);
}

/**
 * The single consumption path. POST /api/groups/invites/join is the
 * only wire call; the server decides joined / already_member /
 * requested and answers 404 with ONE indistinguishable error for
 * unknown / revoked / expired / used-up links (docs/GROUP_INVITES_DESIGN.md
 * §3), which lands here as the generic invalid-link toast.
 */
async function consumeInviteToken(token) {
    let result;
    try {
        result = await api('/api/groups/invites/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
        });
    } catch (e) {
        // api() throws on any non-2xx; a 404 is the invalid-link answer
        // and the only one worth telling the user about. Anything else
        // (network blip, 500) stays console-only: the join may still
        // land server-side, and retrying automatically could double-join
        // someone through an approve-mode link.
        console.error('[invite-join] join attempt failed:', e?.message || e);
        if (e && typeof e.status === 'number' && (e.status === 404 || e.status === 410)) {
            showToast(t('chat.group.invite_invalid'), 'error');
        }
        return;
    }

    if (result?.joined) {
        // showToast() assigns textContent: plain text, no <bdi> wrapper.
        showToast(t('chat.group.joined_toast', { name: result.group_name || '' }), 'success');
        // Deep-link straight into the group; the group is in the fresh
        // list by now either way (the added event or the list load
        // above brought it in).
        await navigate('groups', { groupId: result.group_id });
        return;
    }

    if (result?.requested) {
        showToast(t('chat.group.request_sent_toast'), 'success');
        await navigate('groups');
        return;
    }

    // Unexpected shape: say nothing rather than guess.
}