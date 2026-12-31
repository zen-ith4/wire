// public/js/crypto/groups/group-send-gate.js
//
// The group send gate (roadmap 15.1). Called INSIDE the sender-key Web Lock by
// messages/group-message-crypto.js ensureSenderKeyForGroup(), before any Sender
// Key is minted, any KDM is wrapped/uploaded, or any message is encrypted.
//
// It always:
//   1. fetches the member roster FRESH from the server (never the UI's cached
//      list and never a previously passed epoch), even when the local key's
//      epoch already equals the new one;
//   2. takes the caller's own key_epoch from that fresh roster;
//   3. retires active approvals for anyone absent from the roster (history
//      stays), or all active approvals if the caller is no longer a member;
//   4. requires an active, fingerprint-matching approval for EVERY present
//      non-self member;
//   5. resolves each such member's current identity key through the TOFU pin
//      gate and uses those exact bytes for the KDM wrap;
//   6. binds self to the LOCAL identity key (never the server's, and self is
//      never in the confirmation list);
//   7. fails closed: roster fetch/parse problems, missing self, missing
//      approvals, changed keys, unavailable keys and pin/store failures all
//      raise GroupSendBlockedError (or another error) before the caller can
//      rotate or encrypt.
//
// All-or-nothing: if ANY present member is unapproved, has a changed key or
// cannot be resolved, the gate throws and nobody receives a new Sender Key.

import { api } from '../../core/api.js';
import { fingerprintPeerPublicKey } from '../keys/peer-trust.js';
import { resolveGroupPeerKey } from '../keys/peer-key-gate.js';
import {
    listActiveGroupApprovals,
    reconcileGroupApprovalsWithRoster,
    clearActiveGroupApprovals,
} from './group-approvals.js';
import { GroupSendBlockedError } from './group-send-blocked-error.js';

const MESSAGES = {
    rosterUnavailable: 'Could not verify who is in this group. Sending is paused until the member list can be checked.',
    invalidRoster: 'Could not verify who is in this group. Sending is paused until the member list can be checked.',
    notAMember: 'You are not a current member of this group.',
    ownIdentityUnavailable: 'Your encryption key could not be checked. Sending is paused.',
    approvalStoreUnavailable: 'Could not check your group member confirmations. Sending is paused.',
    unapproved: 'Sending is paused until you confirm the current group members.',
    changedKey: 'Sending is paused until you review a changed member key.',
    keyUnavailable: 'Sending is paused because a member key could not be verified.',
    mixed: 'Sending is paused until group membership and member keys are confirmed.',
};

function normalizeGroupId(groupId) {
    const id = Number(groupId);
    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new GroupSendBlockedError('Invalid group id', {
            groupId: Number.isSafeInteger(id) ? id : null,
            reason: 'invalid-roster',
        });
    }
    return id;
}

function invalidRoster(groupId, cause = null) {
    return new GroupSendBlockedError(MESSAGES.invalidRoster, {
        groupId,
        reason: 'invalid-roster',
        cause,
    });
}

/**
 * GET the group roster fresh and validate the part the gate relies on.
 * Never uses the browser/UI's cached member list.
 *
 * @param {number} groupId
 * @returns {Promise<{parsed: Array<{userId: number, rawEpoch: unknown}>, userIds: number[]}>}
 */
export async function fetchFreshGroupRoster(groupId) {
    const id = normalizeGroupId(groupId);
    let rows;

    try {
        rows = await api(`/api/groups/${id}/members`, { cache: 'no-store' });
    } catch (e) {
        throw new GroupSendBlockedError(MESSAGES.rosterUnavailable, {
            groupId: id,
            reason: 'roster-unavailable',
            cause: e,
        });
    }

    if (!Array.isArray(rows)) {
        throw invalidRoster(id);
    }

    const seen = new Set();
    const parsed = [];

    for (const row of rows) {
        if (!row || typeof row !== 'object') throw invalidRoster(id);
        const userId = row.user_id;
        if (!Number.isSafeInteger(userId) || userId <= 0 || seen.has(userId)) {
            throw invalidRoster(id);
        }
        seen.add(userId);
        parsed.push({ userId, rawEpoch: row.key_epoch });
    }

    parsed.sort((a, b) => a.userId - b.userId);
    return { parsed, userIds: parsed.map((row) => row.userId) };
}

function blockedErrorForDetails(groupId, blocked) {
    const kinds = new Set(blocked.map((entry) => entry.reason));
    let reason;
    let message;

    if (kinds.size === 1 && kinds.has('unapproved')) {
        reason = 'unapproved-members';
        message = MESSAGES.unapproved;
    } else if (kinds.size === 1 && kinds.has('changed-key')) {
        reason = 'changed-member-key';
        message = MESSAGES.changedKey;
    } else if (kinds.size === 1 && kinds.has('key-unavailable')) {
        reason = 'member-key-unavailable';
        message = MESSAGES.keyUnavailable;
    } else {
        reason = 'membership-review-required';
        message = MESSAGES.mixed;
    }

    return new GroupSendBlockedError(message, {
        groupId,
        reason,
        blocked,
    });
}

/**
 * Evaluate everything a send needs, under the caller's sender-key lock.
 *
 * Returns only when every present member (including self) is confirmed and
 * resolved. On any failure it throws GroupSendBlockedError; it never returns a
 * partial recipient list and never writes a Sender Key.
 *
 * @param {{userId: number, publicKey: string, privateKey: CryptoKey}} identity
 * @param {number} groupId
 * @returns {Promise<{
 *   groupId: number,
 *   ownEpoch: number,
 *   presentUserIds: number[],
 *   recipientUserIds: number[],
 *   recipientList: Array<{userId: number, fingerprint: string}>,
 *   resolvedPeerKeys: Map<number, {publicKey: string, fingerprint: string}>,
 *   selfFingerprint: string
 * }>}
 */
export async function prepareGroupSendGate(identity, groupId) {
    const id = normalizeGroupId(groupId);
    const ownUserId = Number(identity?.userId);

    if (!Number.isSafeInteger(ownUserId) || ownUserId <= 0) {
        throw new GroupSendBlockedError(MESSAGES.ownIdentityUnavailable, {
            groupId: id,
            reason: 'own-identity-unavailable',
        });
    }

    // Self is always the LOCAL identity key. Compute its fingerprint before
    // touching the network or approvals so a missing/invalid local identity
    // fails closed rather than falling back to a server-provided key.
    let selfFingerprint;
    try {
        selfFingerprint = await fingerprintPeerPublicKey(identity.publicKey);
    } catch (e) {
        throw new GroupSendBlockedError(MESSAGES.ownIdentityUnavailable, {
            groupId: id,
            reason: 'own-identity-unavailable',
            cause: e,
        });
    }

    const { parsed, userIds } = await fetchFreshGroupRoster(id);
    const selfRow = parsed.find((row) => row.userId === ownUserId);

    if (!selfRow) {
        // Observed ourselves missing from the roster: retire every active
        // approval for this group (history stays). If the store cannot be
        // cleared, still block; the send must never proceed.
        try {
            await clearActiveGroupApprovals({ ownUserId, groupId: id });
        } catch (e) {
            throw new GroupSendBlockedError(MESSAGES.notAMember, {
                groupId: id,
                reason: 'not-a-member',
                cause: e,
            });
        }
        throw new GroupSendBlockedError(MESSAGES.notAMember, {
            groupId: id,
            reason: 'not-a-member',
        });
    }

    if (!Number.isSafeInteger(selfRow.rawEpoch) || selfRow.rawEpoch < 0) {
        throw invalidRoster(id);
    }
    const ownEpoch = selfRow.rawEpoch;

    // A present roster makes absent members' active approvals stale. Retire
    // those BEFORE checking the current list, so a removed-and-readded member
    // cannot keep using an old approval.
    let activeApprovals;
    try {
        await reconcileGroupApprovalsWithRoster({
            ownUserId,
            groupId: id,
            presentUserIds: userIds,
        });
        activeApprovals = await listActiveGroupApprovals(ownUserId, id);
    } catch (e) {
        throw new GroupSendBlockedError(MESSAGES.approvalStoreUnavailable, {
            groupId: id,
            reason: 'approval-store-unavailable',
            cause: e,
        });
    }

    const approvalsByUser = new Map(
        activeApprovals.map((record) => [Number(record.userId), record])
    );
    const resolvedPeerKeys = new Map([
        [ownUserId, { publicKey: identity.publicKey, fingerprint: selfFingerprint }],
    ]);
    const blocked = [];

    for (const member of parsed) {
        if (member.userId === ownUserId) continue;

        const approval = approvalsByUser.get(member.userId);
        if (!approval || typeof approval.fingerprint !== 'string' || !approval.fingerprint) {
            blocked.push({ userId: member.userId, reason: 'unapproved' });
            continue;
        }

        let resolved;
        try {
            resolved = await resolveGroupPeerKey(member.userId, ownUserId, identity.publicKey);
        } catch (e) {
            if (e?.code === 'GROUP_PEER_KEY_CHANGED') {
                blocked.push({
                    userId: member.userId,
                    reason: 'changed-key',
                    fingerprint: e.fingerprint ?? e.pending?.fingerprint ?? null,
                    approvedFingerprint: approval.fingerprint,
                });
            } else {
                blocked.push({ userId: member.userId, reason: 'key-unavailable' });
            }
            continue;
        }

        if (resolved.state === 'self' || resolved.fingerprint !== approval.fingerprint) {
            blocked.push({
                userId: member.userId,
                reason: 'changed-key',
                fingerprint: resolved.fingerprint ?? null,
                approvedFingerprint: approval.fingerprint,
            });
            continue;
        }

        resolvedPeerKeys.set(member.userId, {
            publicKey: resolved.publicKey,
            fingerprint: resolved.fingerprint,
        });
    }

    if (blocked.length > 0) {
        throw blockedErrorForDetails(id, blocked);
    }

    const recipientUserIds = parsed.map((row) => row.userId);
    const recipientList = recipientUserIds.map((userId) => {
        const resolved = resolvedPeerKeys.get(userId);
        if (!resolved || typeof resolved.fingerprint !== 'string' || !resolved.fingerprint) {
            // Defensive: should be impossible after the loop above.
            throw blockedErrorForDetails(id, [{ userId, reason: 'key-unavailable' }]);
        }
        return { userId, fingerprint: resolved.fingerprint };
    });

    return {
        groupId: id,
        ownEpoch,
        presentUserIds: [...userIds],
        recipientUserIds,
        recipientList,
        resolvedPeerKeys,
        selfFingerprint,
    };
}

function normalizeRecipientList(list) {
    if (!Array.isArray(list)) return null;
    const seen = new Set();
    const normalized = [];

    for (const entry of list) {
        if (!entry || typeof entry !== 'object') return null;
        const userId = Number(entry.userId);
        if (!Number.isSafeInteger(userId) || userId <= 0 || typeof entry.fingerprint !== 'string' || !entry.fingerprint) {
            return null;
        }
        if (seen.has(userId)) return null;
        seen.add(userId);
        normalized.push({ userId, fingerprint: entry.fingerprint });
    }

    normalized.sort((a, b) => a.userId - b.userId);
    return normalized;
}

/**
 * Exact comparison of the recipient list stored with a Sending Key against the
 * list the fresh gate just approved. Missing, malformed, longer, shorter or
 * fingerprint-different lists are all a mismatch and cause a rotation.
 */
export function recipientListsEqual(stored, desired) {
    const a = normalizeRecipientList(stored);
    const b = normalizeRecipientList(desired);

    if (!a || !b || a.length !== b.length) return false;
    return a.every((entry, index) => (
        entry.userId === b[index].userId && entry.fingerprint === b[index].fingerprint
    ));
}
