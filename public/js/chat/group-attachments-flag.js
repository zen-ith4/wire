// public/js/chat/group-attachments-flag.js
//
// STEP 3C: the feature flag for group attachments.
//
// The default is FALSE and that default is what the shipped tree uses: with
// the flag off the group page behaves exactly as before -- no attach button,
// no file input, no paste/drop of files, and the composer's file paths are
// inert (the group composer points its file ids at elements that do not
// exist, so composer.js's staging code no-ops).
//
// It is an OPERATOR switch, not a client-side one: .env's
// GROUP_ATTACHMENTS_UI_ENABLED=true (config/constants.js) is reported by
// GET /api/me as group_attachments_enabled, and core/auth.js applies it here
// via applyServerGroupAttachmentsFlag(). Nothing in the page can turn it on:
// the applier only ever accepts true from the server payload, the constant
// below stays false, and the test-only setter is gated on a global hook that
// ONLY a test harness sets (server.js never sets it, no page code sets it,
// and it is not reachable from the network).

export const GROUP_ATTACHMENTS_UI_ENABLED = false;

// Off until the server says otherwise (or a test harness overrides it below).
let serverEnabled = GROUP_ATTACHMENTS_UI_ENABLED;
let testOverride = null;

export function isGroupAttachmentsUiEnabled() {
    return testOverride === null ? serverEnabled : testOverride;
}

/**
 * Apply the operator's switch from GET /api/me. Only a literal `true` turns
 * the UI on: a missing key (older server, login response) or any other value
 * leaves it off, so a malformed payload can never enable the feature.
 */
export function applyServerGroupAttachmentsFlag(value) {
    serverEnabled = GROUP_ATTACHMENTS_UI_ENABLED || value === true;
}

/**
 * TEST ONLY. Enables/disables the group attachment UI for one test.
 * Throws unless the test harness set the hook global.
 */
export function setGroupAttachmentsUiEnabledForTests(value) {
    if (!globalThis.__WIRE_TEST_HOOK_GROUP_ATTACHMENTS__) {
        throw new Error('group attachment flag: the test-only setter is not available in production');
    }
    testOverride = !!value;
}
