// public/js/crypto/groups/group-send-blocked-error.js
//
// The error every layer uses to say "this send is blocked before any key was
// minted, any KDM was uploaded and any plaintext was encrypted". Kept in its
// own tiny module so group-message-crypto.js, the gate and chat/group.js can
// all import it without pulling the gate (and peer-trust) into every caller.

export const GROUP_SEND_BLOCKED_CODE = 'GROUP_SEND_BLOCKED';

/**
 * Raised by the group send gate when the fresh roster and member approvals do
 * not allow sending. Nothing was rotated, wrapped, encrypted, persisted or
 * uploaded.
 *
 * `blocked` lists every present non-self member that stopped the send:
 *   { userId, reason: 'unapproved' | 'changed-key' | 'key-unavailable',
 *     fingerprint?, approvedFingerprint? }
 * `reason` on the error is 'unapproved-members', 'changed-member-key',
 * 'member-key-unavailable', 'membership-review-required' or one of the roster/
 * store failures ('roster-unavailable', 'invalid-roster', 'not-a-member',
 * 'own-identity-unavailable', 'approval-store-unavailable').
 */
export class GroupSendBlockedError extends Error {
    constructor(message, { groupId = null, reason = 'blocked', blocked = [], cause = null } = {}) {
        super(message, cause ? { cause } : undefined);
        this.name = 'GroupSendBlockedError';
        this.code = GROUP_SEND_BLOCKED_CODE;
        this.groupId = groupId;
        this.reason = reason;
        this.blocked = blocked;
    }
}
