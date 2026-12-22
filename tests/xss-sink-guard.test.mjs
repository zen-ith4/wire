// tests/xss-sink-guard.test.mjs
//
// Fast, browserless guard (roadmap 09): scans the same trees inventoried in
// docs/XSS_SINK_INVENTORY.md for HTML sinks and fails when a sink appears
// that is not in the approved allowlist below (keyed by file + enclosing
// function + sink kind, with an expected count and a one-line reason per
// entry). Adding a sink to an existing function changes its count and also
// fails. To approve a new sink deliberately: classify it in
// docs/XSS_SINK_INVENTORY.md, add/adjust the entry here with its reason.
//
// Attribution is the last named function declared before the sink. For a sink
// that lives inside an anonymous callback (or another site the heuristic
// cannot name), put `// xss-sink-owner: <function>` on the line immediately
// before the sink; the marker takes precedence over the heuristic.
//
// Scope: public/js (excluding vendor/), public/sw.js,
// public/sw-media-bundle.js, electron-client/ (excluding node_modules).
// Vendor bundles are summarised in the inventory and excluded here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SINK_RE = /(\.innerHTML\s*(?:\+=|=)|\.outerHTML\s*=|insertAdjacentHTML\s*\(|document\.write(?:ln)?\s*\(|DOMParser\s*\(|createContextualFragment\s*\(|\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*['"]|setInterval\s*\(\s*['"]|\.href\s*=|\.src\s*=|setAttribute\s*\(\s*['"](?:on\w+|href|src|srcdoc)['"])/g;
const FUNC_RE = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()|^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm;
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do']);
const SINK_OWNER_RE = /^\s*(?:\/\/|\/\*)\s*xss-sink-owner:\s*([A-Za-z_$][\w$]*)\s*(?:\*\/)?\s*$/;

function kindOf(raw) {
    if (raw.includes('innerHTML')) return 'innerHTML';
    if (raw.includes('outerHTML')) return 'outerHTML';
    if (raw.includes('insertAdjacentHTML')) return 'insertAdjacentHTML';
    if (raw.includes('.href')) return 'href';
    if (raw.includes('.src')) return 'src';
    return 'dangerous-other';
}

function enclosingFunction(source, pos) {
    let best = '(top-level)';
    FUNC_RE.lastIndex = 0;
    let m;
    const head = source.slice(0, pos);
    while ((m = FUNC_RE.exec(head)) !== null) {
        const name = m[1] || m[2] || m[3];
        if (name && !KEYWORDS.has(name)) best = name;
    }
    return best;
}

function explicitSinkOwner(source, pos) {
    const lineStart = source.lastIndexOf('\n', pos - 1) + 1;
    const beforeLine = source.slice(0, lineStart).replace(/\r?\n$/, '');
    const prevLine = beforeLine.slice(beforeLine.lastIndexOf('\n') + 1);
    const m = SINK_OWNER_RE.exec(prevLine);
    return m ? m[1] : null;
}

function scanRoots() {
    const out = [];
    const walk = (abs) => {
        for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
            const p = path.join(abs, ent.name);
            if (ent.isDirectory()) {
                if (ent.name === 'node_modules' || ent.name === 'vendor') continue;
                walk(p);
            } else if (ent.name.endsWith('.js')) {
                out.push(p);
            }
        }
    };
    walk(path.join(ROOT, 'public/js'));
    walk(path.join(ROOT, 'electron-client'));
    for (const f of ['public/sw.js', 'public/sw-media-bundle.js']) out.push(path.join(ROOT, f));
    return out.sort();
}

function scanSinks(overrides = {}) {
    const groups = new Map();
    for (const abs of scanRoots()) {
        const rel = path.relative(ROOT, abs).split(path.sep).join('/');
        const source = overrides[rel] ?? fs.readFileSync(abs, 'utf8');
        SINK_RE.lastIndex = 0;
        let m;
        while ((m = SINK_RE.exec(source)) !== null) {
            const owner = explicitSinkOwner(source, m.index) ?? enclosingFunction(source, m.index);
            const key = `${rel}|${owner}|${kindOf(m[1])}`;
            groups.set(key, (groups.get(key) || 0) + 1);
        }
    }
    return groups;
}

function allowlistProblems(found) {
    const approved = new Map(ALLOWLIST.map((e) => [`${e.file}|${e.fn}|${e.kind}`, e.count]));
    const unapproved = [];
    for (const [key, count] of found) {
        if (!approved.has(key)) unapproved.push(`NEW SINK ${key} x${count}`);
        else if (approved.get(key) !== count) unapproved.push(`COUNT CHANGED ${key}: allowlisted ${approved.get(key)}, found ${count}`);
    }
    const stale = [];
    for (const key of approved.keys()) {
        if (!found.has(key)) stale.push(`STALE ALLOWLIST ENTRY (sink gone?) ${key}`);
    }
    return [...unapproved, ...stale];
}

// Approved sinks. Regenerate deliberately when a sink is added on purpose:
// classify it in docs/XSS_SINK_INVENTORY.md first, then update count/reason.
const ALLOWLIST = [
  {
    "file": "electron-client/e2e/run-e2e-test.js",
    "fn": "backend",
    "kind": "href",
    "count": 2,
    "reason": "constant (test-only): e2e harness URL literals / test server URLs"
  },
  {
    "file": "electron-client/e2e/run-e2e-test.js",
    "fn": "installMonitors",
    "kind": "href",
    "count": 1,
    "reason": "constant (test-only): e2e harness URL literals / test server URLs"
  },
  {
    "file": "electron-client/e2e/run-e2e-test.js",
    "fn": "setV",
    "kind": "src",
    "count": 1,
    "reason": "constant (test-only): e2e harness URL literals / test server URLs"
  },
  {
    "file": "electron-client/public/js/chat/composer.js",
    "fn": "renderEditPreview",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: constant template; stagingId internal literal (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/composer.js",
    "fn": "renderReplyPreview",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: replyPreviewText() escapes content; username via escapeHtml; stagingId internal literal (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/composer.js",
    "fn": "renderStaging",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: filename via escapeHtml; item.key is a numeric counter; stagingId is an internal literal config (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "addDmMessage",
    "kind": "innerHTML",
    "count": 3,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "buildDmMessageEl",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: sender/preview via escapeHtml/linkifyHtml + builders; ids numeric (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "cancel",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: peer name escaped in template; peerId numeric id (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "copyDmMessageText",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "handleDmPickerListKeydown",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "loadDmConversations",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "loadRecentDm",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: subtitle goes through emptyState(), which escapes title/subtitle (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "markDmMessagesSeen",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "paintConvRows",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "refreshUnreadBadge",
    "kind": "innerHTML",
    "count": 4,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "renderDmMessagesFromCache",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: subtitle goes through emptyState(), which escapes title/subtitle (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "renderDmPickerRows",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: username via escapeHtml; ids numeric (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "renderDm",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "renderPendingDmSend",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "siblingRow",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: username is in an emptyState() subtitle, escaped by emptyState (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/dm.js",
    "fn": "updateDmMessage",
    "kind": "outerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/forward.js",
    "fn": "openForwardPicker",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal modal shell, ICONS constants only (R3.3 forward picker) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/forward.js",
    "fn": "renderForwardPickerList",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: name via escapeHtml, ids numeric, kind enum, ICONS; empty state escapes the filter (R3.3 forward picker) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/group-attachments.js",
    "fn": "container",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/group-attachments.js",
    "fn": "fallback",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group-attachments.js",
    "fn": "file",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group-attachments.js",
    "fn": "renderGroupVoice",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/group-attachments.js",
    "fn": "saveGroupAttachment",
    "kind": "href",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group-management.js",
    "fn": "paintInviteListBody",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group-management.js",
    "fn": "paintInvites",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group-management.js",
    "fn": "paintRequests",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group-management.js",
    "fn": "wireCreateLink",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group-settings.js",
    "fn": "renderPanel",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: group name/avatar_path, rename/transfer input values and transfer username via escapeHtml; avatar markup via groupAvatarHtml builder (escaped); usernames/roles/actions via escapeHtml; ids Number() (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/group.js",
    "fn": "fail",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group.js",
    "fn": "paintChips",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group.js",
    "fn": "paint",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group.js",
    "fn": "q",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: group name via escapeHtml; role is a literal ternary; id Number() (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/group.js",
    "fn": "renderActiveGroupShell",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/group.js",
    "fn": "setListbox",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/group.js",
    "fn": "showGroups",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/mentions.js",
    "fn": "render",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/mute-menu.js",
    "fn": "refreshControl",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: RHS is ICONS.bellOff || ICONS.bell, internal constant icons, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/pending-send.js",
    "fn": "buildPendingSendRow",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: username via escapeHtml/avatarHtml, preview text via the shared linkifyHtml, reply quote via buildReplyQuoteHtml; times/icons are constants (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/pending-send.js",
    "fn": "setPendingSendState",
    "kind": "innerHTML",
    "count": 3,
    "reason": "constant: failure labels come from the seeded catalog via t(), retry glyph is an ICONS constant; no user-data interpolation (R0.2) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/poll-dialog.js",
    "fn": "openPollDialog",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/poll-dialog.js",
    "fn": "showError",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/reactions.js",
    "fn": "updateMessageReactions",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/reactions.js",
    "fn": "updateMessageReactions",
    "kind": "outerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/report-user.js",
    "fn": "openReportUserDialog",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/search.js",
    "fn": "buildBar",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped + constant: title via escapeHtml, ICONS constants only; match marks wrap text nodes, never rewrite HTML (R3.4 search bar) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/swipe-reply.js",
    "fn": "buildIndicator",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/thread.js",
    "fn": "addLiveMessageInner",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/thread.js",
    "fn": "buildMessageEl",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: sender via escapeHtml; bubble via linkifyHtml; quote/reactions builders escape (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/thread.js",
    "fn": "copyMessageText",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/chat/thread.js",
    "fn": "loadRecent",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/thread.js",
    "fn": "paintFromCache",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/thread.js",
    "fn": "placeholderEl",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (at producers): html is a constant placeholder (UNVERIFIED_HTML) from onDecorateError sites (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/chat/thread.js",
    "fn": "renderEmptyState",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/app.js",
    "fn": "buildNav",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: nav item label/icon are internal NAV_ITEMS literals (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/app.js",
    "fn": "hideApp",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/app.js",
    "fn": "showRemoteModeErrorScreen",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderAuthCard",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: ternary branches are literal markup (the 07.3 closed-registration card is a literal too); dynamic fields escaped (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderForcedPasswordChange",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: MIN_PASSWORD_LENGTH is an imported numeric constant; username escaped (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderRecoveryNewKey",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: new-key download anchor href is a locally created object URL for the one-time key text file (download handler inside renderRecoveryNewKey, attributed by xss-sink-owner marker) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderRecoveryNewKey",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal markup only; all dynamic text goes through textContent/value (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderRecoveryNewPassword",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal markup only; all dynamic text goes through textContent/value (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderRecoveryStart",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal markup only; all dynamic text goes through textContent/value (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderRecoveryTwoFactor",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: ternary picks one of two literal hint sentences; no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderTwoFactor",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderUnlock",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: ternary branches are literal markup; username escaped (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/auth.js",
    "fn": "renderVerification",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/core/view-session.js",
    "fn": "(top-level)",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/crypto/identity-passphrase.js",
    "fn": "createModal",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant (at callers): title/description/confirmText are string literals at both call sites (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/crypto/messages/attachment-crypto.js",
    "fn": "computeImageDimensions",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/audio-ui.js",
    "fn": "buildAudioPlayer",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: SEEK_STEPS is a module numeric constant (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/download.js",
    "fn": "downloadWeb",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/download.js",
    "fn": "saveTextAsFile",
    "kind": "href",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/files/files.js",
    "fn": "group",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/files.js",
    "fn": "mountShell",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/files.js",
    "fn": "paintHeader",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/files.js",
    "fn": "paintList",
    "kind": "innerHTML",
    "count": 5,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/files.js",
    "fn": "paintSidebar",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/files.js",
    "fn": "renderFiles",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/links.js",
    "fn": "openLinkDialog",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: file via escapeHtml; kind is the tileKind() enum (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/links.js",
    "fn": "renderLinks",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/share-view.js",
    "fn": "goToFiles",
    "kind": "innerHTML",
    "count": 4,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/share.js",
    "fn": "load",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/share.js",
    "fn": "openShareDialog",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/share.js",
    "fn": "render",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): rows built by the share-row builder, which escapes usernames (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/viewer.js",
    "fn": "buildAudio",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/viewer.js",
    "fn": "buildImage",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/viewer.js",
    "fn": "buildVideo",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/viewer.js",
    "fn": "openViewer",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/viewer.js",
    "fn": "recover",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/viewer.js",
    "fn": "showError",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/files/viewer.js",
    "fn": "showLoading",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/attachments.js",
    "fn": "downloadAttachmentWeb",
    "kind": "href",
    "count": 2,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/attachments.js",
    "fn": "downloadEncryptedAttachment",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/attachments.js",
    "fn": "fallbackToPlainCard",
    "kind": "outerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/media/attachments.js",
    "fn": "loadChatImage",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (blob URL): cachedUrl is a URL.createObjectURL blob URL; id numeric (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/attachments.js",
    "fn": "loadPromise",
    "kind": "innerHTML",
    "count": 3,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/attachments.js",
    "fn": "loadPromise",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/attachments.js",
    "fn": "renderTextPreviewBody",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/media/audio-player.js",
    "fn": "onRetryMetadata",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/audio-player.js",
    "fn": "renderAudio",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/image-viewer.js",
    "fn": "applyNavImage",
    "kind": "src",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/media/image-viewer.js",
    "fn": "nextIndex",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/media/image-viewer.js",
    "fn": "openImageViewer",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/image-viewer.js",
    "fn": "openImageViewer",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/image-viewer.js",
    "fn": "updateThumb",
    "kind": "src",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/media/lazy-e2ee-media.js",
    "fn": "applyBlobSource",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/lazy-e2ee-media.js",
    "fn": "onMediaError",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/lazy-e2ee-media.js",
    "fn": "restore",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/preview.js",
    "fn": "closePreview",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/preview.js",
    "fn": "createVideoPoster",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/preview.js",
    "fn": "openPreview",
    "kind": "innerHTML",
    "count": 6,
    "reason": "escaped (blob URL): objectURL is a created blob URL; file via escapeHtml (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/sw-stream-client.js",
    "fn": "purge",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/video-player.js",
    "fn": "renderVideo",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/voice-message.js",
    "fn": "diagnoseAndShowError",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/voice-message.js",
    "fn": "renderVoiceMessage",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/media/voice-message.js",
    "fn": "startAnalysis",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "renderAdminAudit",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "renderAdminFolders",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "renderAdminPermissions",
    "kind": "innerHTML",
    "count": 4,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "renderAdminRegistration",
    "kind": "innerHTML",
    "count": 4,
    "reason": "escaped: invite mode/label/creator/expiry escaped, numeric ids and counts (the in-place rows refresh reuses the escaped builder); the one-time invite code and link are NOT interpolated into HTML (rendered with textContent/createElement) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "renderAdminRegistration",
    "kind": "src",
    "count": 1,
    "reason": "constant: img.src is the server-generated data:image/svg+xml QR payload from the pinned qrcode dependency (no remote URL, blackout-safe) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "renderAdminReports",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "renderAdminUsers",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output; the catch-block error card (attributed by xss-sink-owner marker) passes e.message through emptyState subtitle escaping (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "renderConnectCard",
    "kind": "src",
    "count": 1,
    "reason": "constant: img.src is the server-generated data:image/svg+xml QR payload from the pinned qrcode dependency (local data URL, no remote URL, blackout-safe) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/admin.js",
    "fn": "revokeInviteFlow",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: re-renders the invite table body through inviteRowsHtml(), every field escaped or numeric (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/custom-background.js",
    "fn": "activate",
    "kind": "src",
    "count": 2,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/custom-background.js",
    "fn": "attachVideo",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/custom-background.js",
    "fn": "close",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/custom-background.js",
    "fn": "naturalSize",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/custom-background.js",
    "fn": "syncVars",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-appearance-custom.js",
    "fn": "buildPreview",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-appearance-custom.js",
    "fn": "buildPreview",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-appearance-custom.js",
    "fn": "start",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-bubble-gradient.js",
    "fn": "syncStops",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-message-sounds.js",
    "fn": "repaint",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-nav.js",
    "fn": "openSettingsCategory",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-security.js",
    "fn": "createRecoveryEnrolmentFlow",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: Recovery Key download anchor href is a locally created object URL for the one-time key text file (download handler inside createRecoveryEnrolmentFlow, attributed by xss-sink-owner marker) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-security.js",
    "fn": "createTotpController",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: recovery-codes download anchor href is a locally created object URL (download handler inside createTotpController, attributed by xss-sink-owner marker) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-security.js",
    "fn": "createTotpController",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: QR <img> src is the server-generated SVG data URL from the totp enrollment response (enrollment handler inside createTotpController, attributed by xss-sink-owner marker) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings-shortcuts.js",
    "fn": "repaint",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings.js",
    "fn": "bindCategory",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/settings/settings.js",
    "fn": "data",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/ui/avatar.js",
    "fn": "validateImageBlob",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/ui/emoji-picker.js",
    "fn": "buildPicker",
    "kind": "innerHTML",
    "count": 3,
    "reason": "constant (bundled data): category/skin data is bundled emoji-mart data, not user input (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/ui/emoji-picker.js",
    "fn": "renderBody",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/ui/emoji-picker.js",
    "fn": "renderLazySection",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/ui/mobile-shell.js",
    "fn": "renderMobileNav",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: tab label/icon are internal literals (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/ui/mobile-shell.js",
    "fn": "renderMoreMenu",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/ui/profile-card.js",
    "fn": "openProfileCard",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/ui/profile-card.js",
    "fn": "renderProfileCard",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/public/js/wireguard/wireguard.js",
    "fn": "renderWireguard",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) (electron-client/public copy)"
  },
  {
    "file": "electron-client/renderer/connect.js",
    "fn": "renderStatus",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: message via the pinned unified escaper copy; kind allowlisted info/ok/error"
  },
  {
    "file": "public/js/chat/composer.js",
    "fn": "renderEditPreview",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: constant template; stagingId internal literal"
  },
  {
    "file": "public/js/chat/composer.js",
    "fn": "renderReplyPreview",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: replyPreviewText() escapes content; username via escapeHtml; stagingId internal literal"
  },
  {
    "file": "public/js/chat/composer.js",
    "fn": "renderStaging",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: filename via escapeHtml; item.key is a numeric counter; stagingId is an internal literal config"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "addDmMessage",
    "kind": "innerHTML",
    "count": 3,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "buildDmMessageEl",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: sender/preview via escapeHtml/linkifyHtml + builders; ids numeric"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "cancel",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: peer name escaped in template; peerId numeric id"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "copyDmMessageText",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "handleDmPickerListKeydown",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "loadDmConversations",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "loadRecentDm",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: subtitle goes through emptyState(), which escapes title/subtitle"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "scrollToBottom",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: subtitle goes through emptyState(), which escapes title/subtitle (scrollToBottom closure inside loadRecentDm)"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "markDmMessagesSeen",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "paintConvRows",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "refreshUnreadBadge",
    "kind": "innerHTML",
    "count": 4,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "renderDmMessagesFromCache",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: subtitle goes through emptyState(), which escapes title/subtitle"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "renderDmPickerRows",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: username via escapeHtml; ids numeric"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "renderDm",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "renderPendingDmSend",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "siblingRow",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: username is in an emptyState() subtitle, escaped by emptyState"
  },
  {
    "file": "public/js/chat/dm.js",
    "fn": "updateDmMessage",
    "kind": "outerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/forward.js",
    "fn": "openForwardPicker",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal modal shell, ICONS constants only (R3.3 forward picker)"
  },
  {
    "file": "public/js/chat/forward.js",
    "fn": "renderForwardPickerList",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: name via escapeHtml, ids numeric, kind enum, ICONS; empty state escapes the filter (R3.3 forward picker)"
  },
  {
    "file": "public/js/chat/group-attachments.js",
    "fn": "container",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/chat/group-attachments.js",
    "fn": "fallback",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group-attachments.js",
    "fn": "file",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group-attachments.js",
    "fn": "renderGroupVoice",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/chat/group-attachments.js",
    "fn": "saveGroupAttachment",
    "kind": "href",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group-management.js",
    "fn": "paintInviteListBody",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group-management.js",
    "fn": "paintInvites",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group-management.js",
    "fn": "paintRequests",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group-management.js",
    "fn": "wireCreateLink",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group-settings.js",
    "fn": "renderPanel",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: group name/avatar_path, rename/transfer input values and transfer username via escapeHtml; avatar markup via groupAvatarHtml builder (escaped); usernames/roles/actions via escapeHtml; ids Number()"
  },
  {
    "file": "public/js/chat/group.js",
    "fn": "fail",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group.js",
    "fn": "paintChips",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group.js",
    "fn": "paint",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group.js",
    "fn": "q",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: group name via escapeHtml; role is a literal ternary; id Number()"
  },
  {
    "file": "public/js/chat/group.js",
    "fn": "renderActiveGroupShell",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/chat/group.js",
    "fn": "setListbox",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/group.js",
    "fn": "showGroups",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/chat/mentions.js",
    "fn": "render",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/mute-menu.js",
    "fn": "refreshControl",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: RHS is ICONS.bellOff || ICONS.bell, internal constant icons, no interpolation"
  },
  {
    "file": "public/js/chat/pending-send.js",
    "fn": "buildPendingSendRow",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: username via escapeHtml/avatarHtml, preview text via the shared linkifyHtml, reply quote via buildReplyQuoteHtml; times/icons are constants"
  },
  {
    "file": "public/js/chat/pending-send.js",
    "fn": "setPendingSendState",
    "kind": "innerHTML",
    "count": 3,
    "reason": "constant: failure labels come from the seeded catalog via t(), retry glyph is an ICONS constant; no user-data interpolation (R0.2)"
  },
  {
    "file": "public/js/chat/poll-dialog.js",
    "fn": "openPollDialog",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/poll-dialog.js",
    "fn": "showError",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/reactions.js",
    "fn": "updateMessageReactions",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/chat/reactions.js",
    "fn": "updateMessageReactions",
    "kind": "outerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/chat/report-user.js",
    "fn": "openReportUserDialog",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/search.js",
    "fn": "buildBar",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped + constant: title via escapeHtml, ICONS constants only; match marks wrap text nodes, never rewrite HTML (R3.4 search bar)"
  },
  {
    "file": "public/js/chat/swipe-reply.js",
    "fn": "buildIndicator",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/thread.js",
    "fn": "addLiveMessageInner",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/thread.js",
    "fn": "buildMessageEl",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: sender via escapeHtml; bubble via linkifyHtml; quote/reactions builders escape"
  },
  {
    "file": "public/js/chat/thread.js",
    "fn": "copyMessageText",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/chat/thread.js",
    "fn": "loadRecent",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/thread.js",
    "fn": "paintFromCache",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/chat/thread.js",
    "fn": "placeholderEl",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (at producers): html is a constant placeholder (UNVERIFIED_HTML) from onDecorateError sites"
  },
  {
    "file": "public/js/chat/thread.js",
    "fn": "renderEmptyState",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/core/app.js",
    "fn": "buildNav",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: nav item label/icon are internal NAV_ITEMS literals"
  },
  {
    "file": "public/js/core/app.js",
    "fn": "hideApp",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/core/app.js",
    "fn": "showRemoteModeErrorScreen",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderAuthCard",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: ternary branches are literal markup (the 07.3 closed-registration card is a literal too); dynamic fields escaped"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderForcedPasswordChange",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: MIN_PASSWORD_LENGTH is an imported numeric constant; username escaped"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderRecoveryNewKey",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: new-key download anchor href is a locally created object URL for the one-time key text file (download handler inside renderRecoveryNewKey, attributed by xss-sink-owner marker)"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderRecoveryNewKey",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal markup only; all dynamic text goes through textContent/value"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderRecoveryNewPassword",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal markup only; all dynamic text goes through textContent/value"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderRecoveryStart",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal markup only; all dynamic text goes through textContent/value"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderRecoveryTwoFactor",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: ternary picks one of two literal hint sentences; no interpolation"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderTwoFactor",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderUnlock",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: ternary branches are literal markup; username escaped"
  },
  {
    "file": "public/js/core/auth.js",
    "fn": "renderVerification",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/core/view-session.js",
    "fn": "(top-level)",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/crypto/identity-passphrase.js",
    "fn": "createModal",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant (at callers): title/description/confirmText are string literals at both call sites"
  },
  {
    "file": "public/js/crypto/messages/attachment-crypto.js",
    "fn": "computeImageDimensions",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/files/audio-ui.js",
    "fn": "buildAudioPlayer",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: SEEK_STEPS is a module numeric constant"
  },
  {
    "file": "public/js/files/download.js",
    "fn": "downloadWeb",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/files/download.js",
    "fn": "saveTextAsFile",
    "kind": "href",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/files/files.js",
    "fn": "group",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/files/files.js",
    "fn": "mountShell",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/files.js",
    "fn": "paintHeader",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/files.js",
    "fn": "paintList",
    "kind": "innerHTML",
    "count": 5,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/files.js",
    "fn": "paintSidebar",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/files.js",
    "fn": "renderFiles",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/files/links.js",
    "fn": "openLinkDialog",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: file via escapeHtml; kind is the tileKind() enum"
  },
  {
    "file": "public/js/files/links.js",
    "fn": "renderLinks",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/share-view.js",
    "fn": "goToFiles",
    "kind": "innerHTML",
    "count": 4,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/files/share.js",
    "fn": "load",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/share.js",
    "fn": "openShareDialog",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/share.js",
    "fn": "render",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): rows built by the share-row builder, which escapes usernames"
  },
  {
    "file": "public/js/files/viewer.js",
    "fn": "buildAudio",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/files/viewer.js",
    "fn": "buildImage",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/files/viewer.js",
    "fn": "buildVideo",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/files/viewer.js",
    "fn": "openViewer",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/viewer.js",
    "fn": "recover",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/files/viewer.js",
    "fn": "showError",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/files/viewer.js",
    "fn": "showLoading",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/media/attachments.js",
    "fn": "downloadAttachmentWeb",
    "kind": "href",
    "count": 2,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/attachments.js",
    "fn": "downloadEncryptedAttachment",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/attachments.js",
    "fn": "fallbackToPlainCard",
    "kind": "outerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/media/attachments.js",
    "fn": "loadChatImage",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (blob URL): cachedUrl is a URL.createObjectURL blob URL; id numeric"
  },
  {
    "file": "public/js/media/attachments.js",
    "fn": "loadPromise",
    "kind": "innerHTML",
    "count": 3,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/media/attachments.js",
    "fn": "loadPromise",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/attachments.js",
    "fn": "renderTextPreviewBody",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/media/audio-player.js",
    "fn": "onRetryMetadata",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/audio-player.js",
    "fn": "renderAudio",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/media/image-viewer.js",
    "fn": "applyNavImage",
    "kind": "src",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/media/image-viewer.js",
    "fn": "nextIndex",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/media/image-viewer.js",
    "fn": "openImageViewer",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/media/image-viewer.js",
    "fn": "openImageViewer",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/image-viewer.js",
    "fn": "updateThumb",
    "kind": "src",
    "count": 1,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/media/lazy-e2ee-media.js",
    "fn": "applyBlobSource",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/lazy-e2ee-media.js",
    "fn": "onMediaError",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/lazy-e2ee-media.js",
    "fn": "restore",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/preview.js",
    "fn": "closePreview",
    "kind": "innerHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/media/preview.js",
    "fn": "createVideoPoster",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/preview.js",
    "fn": "openPreview",
    "kind": "innerHTML",
    "count": 6,
    "reason": "escaped (blob URL): objectURL is a created blob URL; file via escapeHtml"
  },
  {
    "file": "public/js/media/sw-stream-client.js",
    "fn": "purge",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/video-player.js",
    "fn": "renderVideo",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/media/voice-message.js",
    "fn": "diagnoseAndShowError",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/media/voice-message.js",
    "fn": "renderVoiceMessage",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/media/voice-message.js",
    "fn": "startAnalysis",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "renderAdminAudit",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "renderAdminFolders",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "renderAdminPermissions",
    "kind": "innerHTML",
    "count": 4,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "renderAdminRegistration",
    "kind": "innerHTML",
    "count": 4,
    "reason": "escaped: invite mode/label/creator/expiry escaped, numeric ids and counts (the in-place rows refresh reuses the escaped builder); the one-time invite code and link are NOT interpolated into HTML (rendered with textContent/createElement)"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "renderAdminRegistration",
    "kind": "src",
    "count": 1,
    "reason": "constant: img.src is the server-generated data:image/svg+xml QR payload from the pinned qrcode dependency (no remote URL, blackout-safe)"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "renderAdminReports",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: reviewed during allowlist regeneration (docs/XSS_SINK_INVENTORY.md)"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "renderAdminUsers",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output; the catch-block error card (attributed by xss-sink-owner marker) passes e.message through emptyState subtitle escaping"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "renderConnectCard",
    "kind": "src",
    "count": 1,
    "reason": "constant: img.src is the server-generated data:image/svg+xml QR payload from the pinned qrcode dependency (local data URL, no remote URL, blackout-safe)"
  },
  {
    "file": "public/js/settings/admin.js",
    "fn": "revokeInviteFlow",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: re-renders the invite table body through inviteRowsHtml(), every field escaped or numeric"
  },
  {
    "file": "public/js/settings/custom-background.js",
    "fn": "activate",
    "kind": "src",
    "count": 2,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/settings/custom-background.js",
    "fn": "attachVideo",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/settings/custom-background.js",
    "fn": "close",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/settings/custom-background.js",
    "fn": "naturalSize",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/settings/custom-background.js",
    "fn": "syncVars",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/settings/settings-appearance-custom.js",
    "fn": "buildPreview",
    "kind": "insertAdjacentHTML",
    "count": 1,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/settings/settings-appearance-custom.js",
    "fn": "buildPreview",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/settings/settings-appearance-custom.js",
    "fn": "start",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/settings/settings-bubble-gradient.js",
    "fn": "syncStops",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/settings/settings-message-sounds.js",
    "fn": "repaint",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/settings/settings-nav.js",
    "fn": "openSettingsCategory",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/settings/settings-security.js",
    "fn": "createRecoveryEnrolmentFlow",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: Recovery Key download anchor href is a locally created object URL for the one-time key text file (download handler inside createRecoveryEnrolmentFlow, attributed by xss-sink-owner marker)"
  },
  {
    "file": "public/js/settings/settings-security.js",
    "fn": "createTotpController",
    "kind": "href",
    "count": 1,
    "reason": "blob/media URL: recovery-codes download anchor href is a locally created object URL (download handler inside createTotpController, attributed by xss-sink-owner marker)"
  },
  {
    "file": "public/js/settings/settings-security.js",
    "fn": "createTotpController",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: QR <img> src is the server-generated SVG data URL from the totp enrollment response (enrollment handler inside createTotpController, attributed by xss-sink-owner marker)"
  },
  {
    "file": "public/js/settings/settings-shortcuts.js",
    "fn": "repaint",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/settings/settings.js",
    "fn": "bindCategory",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/settings/settings.js",
    "fn": "data",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/ui/avatar.js",
    "fn": "validateImageBlob",
    "kind": "src",
    "count": 1,
    "reason": "blob/media URL: assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text"
  },
  {
    "file": "public/js/ui/emoji-picker.js",
    "fn": "buildPicker",
    "kind": "innerHTML",
    "count": 3,
    "reason": "constant (bundled data): category/skin data is bundled emoji-mart data, not user input"
  },
  {
    "file": "public/js/ui/emoji-picker.js",
    "fn": "renderBody",
    "kind": "innerHTML",
    "count": 2,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/ui/emoji-picker.js",
    "fn": "renderLazySection",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped (via builder): RHS is a builder result; builder audited (see builder sinks in same file)"
  },
  {
    "file": "public/js/ui/mobile-shell.js",
    "fn": "renderMobileNav",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: tab label/icon are internal literals"
  },
  {
    "file": "public/js/ui/mobile-shell.js",
    "fn": "renderMoreMenu",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/ui/profile-card.js",
    "fn": "openProfileCard",
    "kind": "innerHTML",
    "count": 2,
    "reason": "constant: literal/empty/icon-only RHS, no interpolation"
  },
  {
    "file": "public/js/ui/profile-card.js",
    "fn": "renderProfileCard",
    "kind": "innerHTML",
    "count": 1,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  },
  {
    "file": "public/js/wireguard/wireguard.js",
    "fn": "renderWireguard",
    "kind": "innerHTML",
    "count": 3,
    "reason": "escaped: all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence)"
  }
];

test('xss sink guard: every HTML sink is allowlisted by file + function + kind + count', () => {
    assert.deepEqual(allowlistProblems(scanSinks()), [], 'unapproved or stale HTML sinks (see docs/XSS_SINK_INVENTORY.md)');
});

test('xss sink guard: a new unlisted href or innerHTML sink is rejected (negative control)', () => {
    const authRel = 'public/js/core/auth.js';
    const authSource = fs.readFileSync(path.join(ROOT, authRel), 'utf8');

    // The marker attributes the real new-key download sink to the enclosing
    // named function instead of the preceding helper.
    const base = scanSinks();
    assert.ok(base.has(`${authRel}|renderRecoveryNewKey|href`), 'existing blob href is attributed by its explicit marker');
    assert.ok(!base.has(`${authRel}|clearKeyDisplay|href`), 'the old heuristic misattribution is gone');
    assert.deepEqual(allowlistProblems(base), []);

    // Negative control 1: a new unlisted href sink in an anonymous callback
    // inside the same function (no marker) is rejected.
    const hrefMarker = "    a.href = url;\n    a.download = 'wire-recovery-key.txt';";
    assert.ok(authSource.includes(hrefMarker), 'anchor for the href negative control exists');
    const withHref = authSource.replace(
        hrefMarker,
        "    a.href = url;\n    const extra = document.createElement('a');\n    extra.href = '/unlisted';\n    a.download = 'wire-recovery-key.txt';"
    );
    assert.notEqual(withHref, authSource, 'href negative control changed the source');
    const hrefProblems = allowlistProblems(scanSinks({ [authRel]: withHref }));
    assert.equal(hrefProblems.length, 1, `one new href sink should be reported: ${JSON.stringify(hrefProblems)}`);
    assert.ok(hrefProblems[0].startsWith(`NEW SINK ${authRel}|`) && hrefProblems[0].endsWith('|href x1'), `unexpected href problem: ${hrefProblems[0]}`);

    // Negative control 2: a new unlisted innerHTML sink in a nested helper
    // (no marker, no allowlist entry) is rejected as a brand-new key.
    const innerMarker = '  function clearKeyDisplay() {';
    assert.ok(authSource.includes(innerMarker), 'anchor for the innerHTML negative control exists');
    const withInner = authSource.replace(
        innerMarker,
        "  function clearKeyDisplay() {\n    document.getElementById('recovery-new-key-error').innerHTML = '';"
    );
    assert.notEqual(withInner, authSource, 'innerHTML negative control changed the source');
    const innerProblems = allowlistProblems(scanSinks({ [authRel]: withInner }));
    assert.deepEqual(innerProblems, [`NEW SINK ${authRel}|clearKeyDisplay|innerHTML x1`]);
});

// emptyState(icon, title, sub) inserts `icon` RAW (it is trusted inline SVG
// from ICONS) while title/sub are escaped text. A caller that accidentally
// passes data (e.g. an error message) in the icon slot therefore injects
// markup even though every other interpolation is escaped. Pin the slot:
// its first argument must be an ICONS.* member (or the passthrough
// identifier `icon` in thread.js's renderEmptyState / emptyState's own
// definition), never a value.
function stripComments(source) {
    let out = '';
    let state = null; // "'", '"', '`', 'line', 'block'
    let escaped = false;
    const tplDepths = [];
    for (let i = 0; i < source.length; i++) {
        const c = source[i];
        const n = source[i + 1] || '';
        if (state === 'line') {
            if (c === '\n') { state = null; out += c; } else out += ' ';
            continue;
        }
        if (state === 'block') {
            if (c === '*' && n === '/') { out += '  '; state = null; i++; } else out += c === '\n' ? '\n' : ' ';
            continue;
        }
        if (state === "'" || state === '"') {
            out += c;
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === state) state = null;
            continue;
        }
        if (state === '`') {
            out += c;
            if (escaped) { escaped = false; continue; }
            if (c === '\\') { escaped = true; continue; }
            if (c === '`') { state = null; continue; }
            if (c === '$' && n === '{') { tplDepths.push(0); state = null; out += n; i++; continue; }
            continue;
        }
        if (c === '/' && n === '/') { state = 'line'; out += '  '; i++; continue; }
        if (c === '/' && n === '*') { state = 'block'; out += '  '; i++; continue; }
        if (c === "'" || c === '"' || c === '`') { state = c; out += c; continue; }
        if (c === '}' && tplDepths.length) { tplDepths.pop(); state = '`'; out += c; continue; }
        out += c;
    }
    return out;
}

function firstArgument(source, openParenIdx) {
    let depth = 0;
    let state = null;
    let escaped = false;
    for (let i = openParenIdx + 1; i < source.length; i++) {
        const c = source[i];
        if (state === "'" || state === '"' || state === '`') {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === state) state = null;
            continue;
        }
        if (c === "'" || c === '"' || c === '`') { state = c; continue; }
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' && depth === 0) return source.slice(openParenIdx + 1, i);
        else if (c === ')' || c === ']' || c === '}') depth--;
        else if (c === ',' && depth === 0) return source.slice(openParenIdx + 1, i);
    }
    return source.slice(openParenIdx + 1);
}

test('xss sink guard: emptyState icon slot only ever receives ICONS.* or the passthrough icon', () => {
    const offenders = [];
    for (const abs of scanRoots()) {
        if (!path.dirname(abs).includes(`${path.sep}public${path.sep}js`)) continue;
        const rel = path.relative(ROOT, abs).split(path.sep).join('/');
        const source = stripComments(fs.readFileSync(abs, 'utf8'));
        const re = /\bemptyState\s*\(/g;
        let m;
        while ((m = re.exec(source)) !== null) {
            const first = firstArgument(source, m.index + m[0].length - 1).trim().replace(/\s+/g, ' ');
            if (!/^icon$/.test(first) && !/^ICONS\.[A-Za-z_$][\w$]*(\s*\|\|\s*ICONS\.[A-Za-z_$][\w$]*)*$/.test(first)) {
                offenders.push(`${rel}: emptyState(${first.slice(0, 60)})`);
            }
        }
    }
    assert.deepEqual(offenders, [], 'emptyState(icon, …) first argument must be ICONS.* (or passthrough `icon`)');
});

test('xss sink guard: no code-execution sinks anywhere in scope', () => {
    const found = scanSinks();
    const bad = [...found.keys()].filter((k) => k.endsWith('|dangerous-other'));
    assert.deepEqual(bad, [], 'document.write / DOMParser / createContextualFragment / eval / new Function / string timers / dangerous setAttribute must not appear');
});
