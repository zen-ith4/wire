// public/js/crypto/groups/group-send-gate-config.js
//
// The client-only switch for the group membership approval gate (roadmap 15.1).
//
// It is a BUILD-TIME CONSTANT. It is deliberately not read from the server, a
// URL parameter, localStorage, a cookie, an environment variable, or any user
// setting: no server response and no user action can turn the gate on or off.
// Tests exercise the enforced path by mocking this module; roadmap 15.1 PR B
// flips this literal to true when the UI, receive-side checks and claims are
// ready. Until then the gate code is present but disabled, and no protection is
// claimed for it.
export const GROUP_MEMBER_APPROVALS_ENFORCED = false;
