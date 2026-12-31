// public/js/crypto/groups/group-approvals.js
//
// Per-group member-key approvals (roadmap 15.1). This is the local record of
// which identity-key fingerprint the user has confirmed for each member of a
// group, plus a SEPARATE history of every fingerprint ever approved.
//
// Two stores in the wire-group-crypto IndexedDB (sender-key-store.js):
//
//   group-approvals-active   key [ownUserId, groupId, userId]
//       At most one active confirmation per member per group:
//       { ownUserId, groupId, userId, fingerprint, approvedAt, source }
//
//   group-approval-history    key [ownUserId, groupId, userId, fingerprint]
//       Every fingerprint ever approved, kept after removal or key change:
//       { ownUserId, groupId, userId, fingerprint,
//         firstApprovedAt, lastApprovedAt, removedAt }
//
// Rules this module enforces:
//   - NEVER a self approval. The current user's own member row is always bound
//     to the LOCAL identity key and is not part of the confirmation list.
//   - Everything is scoped to (ownUserId, groupId, userId): approving a member
//     in one group never writes another group's active record, and a different
//     account on the same browser profile sees none of it.
//   - Removal clears ONLY the active record. History stays (removedAt is set).
//     Re-adding a member does not restore approval: a new confirmation is
//     required.
//   - A changed key is a new fingerprint. Accepting it replaces the active
//     fingerprint for that group and adds a history row; the old fingerprint's
//     history row stays.
//
// Transactions are single IndexedDB transactions so an active record and its
// history row are written together (or neither is).

import {
    openGroupCryptoDatabase,
    GROUP_APPROVALS_ACTIVE_STORE,
    GROUP_APPROVAL_HISTORY_STORE,
} from './sender-key-store.js';

const ACTIVE = GROUP_APPROVALS_ACTIVE_STORE;
const HISTORY = GROUP_APPROVAL_HISTORY_STORE;

function normalizePositiveInteger(value, label) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`Invalid ${label}`);
    }
    return n;
}

function normalizeFingerprint(value) {
    if (typeof value !== 'string') {
        throw new Error('Invalid approval fingerprint');
    }
    const normalized = value.trim();
    if (!normalized || normalized.length > 512 || /\s/.test(normalized)) {
        throw new Error('Invalid approval fingerprint');
    }
    return normalized;
}

function normalizeTimestamp(value) {
    if (typeof value !== 'string' || !value) {
        throw new Error('Invalid approval timestamp');
    }
    return value;
}

function normalizeSource(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 64) {
        throw new Error('Invalid approval source');
    }
    return value.trim();
}

function requestToPromise(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function withStores(storeNames, mode, fn) {
    const db = await openGroupCryptoDatabase();
    const tx = db.transaction(storeNames, mode);
    const completed = new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('group approval transaction failed'));
        tx.onabort = () => reject(tx.error || new Error('group approval transaction aborted'));
    });

    let result;
    try {
        result = await fn(tx);
    } catch (error) {
        try {
            tx.abort();
        } catch {
            // Already finished; nothing to abort.
        }
        try {
            await completed;
        } catch {
            // The original error is the useful one.
        }
        throw error;
    }

    await completed;
    return result;
}

function activeKey(ownUserId, groupId, userId) {
    return [ownUserId, groupId, userId];
}

function historyKey(ownUserId, groupId, userId, fingerprint) {
    return [ownUserId, groupId, userId, fingerprint];
}

async function putHistoryIfMissing(historyStore, active, at) {
    const key = historyKey(
        Number(active.ownUserId),
        Number(active.groupId),
        Number(active.userId),
        normalizeFingerprint(active.fingerprint)
    );
    const existing = await requestToPromise(historyStore.get(key));
    if (existing) return existing;

    const record = {
        ownUserId: Number(active.ownUserId),
        groupId: Number(active.groupId),
        userId: Number(active.userId),
        fingerprint: normalizeFingerprint(active.fingerprint),
        firstApprovedAt: active.approvedAt || at,
        lastApprovedAt: active.approvedAt || at,
        removedAt: null,
    };
    await requestToPromise(historyStore.put(record));
    return record;
}

async function retireActive(activeStore, historyStore, active, at) {
    await requestToPromise(activeStore.delete(activeKey(
        Number(active.ownUserId),
        Number(active.groupId),
        Number(active.userId)
    )));
    const history = await putHistoryIfMissing(historyStore, active, at);
    await requestToPromise(historyStore.put({ ...history, removedAt: at }));
}

/**
 * Record active confirmation for one or more members of ONE group. The active
 * record and its history row are written in a single transaction.
 *
 * The confirmation list must not contain the current user: self is always bound
 * to the local identity key and has no approval record. Duplicate user ids with
 * conflicting fingerprints are rejected.
 *
 * @param {object} input
 * @param {number} input.ownUserId
 * @param {number} input.groupId
 * @param {Array<{userId: number, fingerprint: string}>} input.members
 * @param {string} [input.source] short provenance label, e.g. 'initial', 'added', 'changed-key'
 * @param {string} [input.at] ISO timestamp (defaults to now)
 * @returns {Promise<Array<{ownUserId:number, groupId:number, userId:number, fingerprint:string, approvedAt:string, source:string}>>}
 */
export async function approveGroupMembers({
    ownUserId,
    groupId,
    members,
    source = 'manual',
    at = new Date().toISOString(),
} = {}) {
    const own = normalizePositiveInteger(ownUserId, 'own user id');
    const group = normalizePositiveInteger(groupId, 'group id');
    const timestamp = normalizeTimestamp(at);
    const provenance = normalizeSource(source);

    if (!Array.isArray(members) || members.length === 0) {
        throw new Error('At least one member is required');
    }

    const byUser = new Map();
    for (const entry of members) {
        const userId = normalizePositiveInteger(entry?.userId, 'member user id');
        const fingerprint = normalizeFingerprint(entry?.fingerprint);
        if (userId === own) {
            throw new Error('Self is not part of the confirmation list');
        }
        const existing = byUser.get(userId);
        if (existing && existing !== fingerprint) {
            throw new Error(`Conflicting fingerprints for member ${userId}`);
        }
        byUser.set(userId, fingerprint);
    }

    const normalized = [...byUser.entries()]
        .map(([userId, fingerprint]) => ({ userId, fingerprint }))
        .sort((a, b) => a.userId - b.userId);

    return withStores([ACTIVE, HISTORY], 'readwrite', async (tx) => {
        const activeStore = tx.objectStore(ACTIVE);
        const historyStore = tx.objectStore(HISTORY);
        const records = [];

        for (const { userId, fingerprint } of normalized) {
            const previous = await requestToPromise(activeStore.get(activeKey(own, group, userId)));

            if (previous && previous.fingerprint !== fingerprint) {
                // Keep the superseded approval in history even if a legacy row
                // was missing its history entry.
                await putHistoryIfMissing(historyStore, previous, timestamp);
            }

            const record = {
                ownUserId: own,
                groupId: group,
                userId,
                fingerprint,
                approvedAt: timestamp,
                source: provenance,
            };
            await requestToPromise(activeStore.put(record));

            const histKey = historyKey(own, group, userId, fingerprint);
            const existingHistory = await requestToPromise(historyStore.get(histKey));
            const historyRecord = existingHistory
                ? { ...existingHistory, lastApprovedAt: timestamp, removedAt: null }
                : {
                    ownUserId: own,
                    groupId: group,
                    userId,
                    fingerprint,
                    firstApprovedAt: timestamp,
                    lastApprovedAt: timestamp,
                    removedAt: null,
                };
            await requestToPromise(historyStore.put(historyRecord));
            records.push(record);
        }

        return records;
    });
}

/**
 * Record active confirmation for ONE member of ONE group.
 * Group-scoped by construction: there is no way to express "all groups" here.
 */
export async function approveGroupMember({
    ownUserId,
    groupId,
    userId,
    fingerprint,
    source = 'manual',
    at = new Date().toISOString(),
} = {}) {
    const records = await approveGroupMembers({
        ownUserId,
        groupId,
        members: [{ userId, fingerprint }],
        source,
        at,
    });
    return records[0];
}

export async function getActiveGroupApproval(ownUserId, groupId, userId) {
    const own = normalizePositiveInteger(ownUserId, 'own user id');
    const group = normalizePositiveInteger(groupId, 'group id');
    const user = normalizePositiveInteger(userId, 'member user id');

    return withStores([ACTIVE], 'readonly', async (tx) => {
        const record = await requestToPromise(tx.objectStore(ACTIVE).get(activeKey(own, group, user)));
        return record || null;
    });
}

/** Active approvals for one owner in one group, sorted by member user id. */
export async function listActiveGroupApprovals(ownUserId, groupId) {
    const own = normalizePositiveInteger(ownUserId, 'own user id');
    const group = normalizePositiveInteger(groupId, 'group id');

    return withStores([ACTIVE], 'readonly', async (tx) => {
        const rows = await requestToPromise(
            tx.objectStore(ACTIVE).index('by_owner_group').getAll(IDBKeyRange.only([own, group]))
        );
        return rows.sort((a, b) => Number(a.userId) - Number(b.userId));
    });
}

/**
 * Every approval ever recorded for one member in one group (oldest first by
 * first approval; current active fingerprint included if still active).
 */
export async function listMemberApprovalHistory(ownUserId, groupId, userId) {
    const own = normalizePositiveInteger(ownUserId, 'own user id');
    const group = normalizePositiveInteger(groupId, 'group id');
    const user = normalizePositiveInteger(userId, 'member user id');

    return withStores([HISTORY], 'readonly', async (tx) => {
        const rows = await requestToPromise(
            tx.objectStore(HISTORY)
                .index('by_owner_group_user')
                .getAll(IDBKeyRange.only([own, group, user]))
        );
        return rows.sort((a, b) => {
            const byFirst = String(a.firstApprovedAt || '').localeCompare(String(b.firstApprovedAt || ''));
            return byFirst !== 0 ? byFirst : String(a.fingerprint).localeCompare(String(b.fingerprint));
        });
    });
}

/** All approval-history rows for one owner in one group. */
export async function listGroupApprovalHistory(ownUserId, groupId) {
    const own = normalizePositiveInteger(ownUserId, 'own user id');
    const group = normalizePositiveInteger(groupId, 'group id');

    return withStores([HISTORY], 'readonly', async (tx) => {
        const rows = await requestToPromise(
            tx.objectStore(HISTORY).index('by_owner_group').getAll(IDBKeyRange.only([own, group]))
        );
        return rows.sort((a, b) => {
            const byUser = Number(a.userId) - Number(b.userId);
            if (byUser !== 0) return byUser;
            return String(a.firstApprovedAt || '').localeCompare(String(b.firstApprovedAt || ''));
        });
    });
}

/**
 * Retire active approvals for members that are NOT in the fresh roster.
 * History stays (removedAt is set). Members still present keep their active
 * record untouched. Returns the retired member user ids.
 */
export async function reconcileGroupApprovalsWithRoster({
    ownUserId,
    groupId,
    presentUserIds,
    at = new Date().toISOString(),
} = {}) {
    const own = normalizePositiveInteger(ownUserId, 'own user id');
    const group = normalizePositiveInteger(groupId, 'group id');
    const timestamp = normalizeTimestamp(at);

    if (!Array.isArray(presentUserIds)) {
        throw new Error('presentUserIds must be an array');
    }
    const present = new Set(presentUserIds.map((id) => normalizePositiveInteger(id, 'present user id')));

    return withStores([ACTIVE, HISTORY], 'readwrite', async (tx) => {
        const activeStore = tx.objectStore(ACTIVE);
        const historyStore = tx.objectStore(HISTORY);
        const actives = await requestToPromise(
            activeStore.index('by_owner_group').getAll(IDBKeyRange.only([own, group]))
        );
        const removed = [];

        for (const active of actives) {
            if (present.has(Number(active.userId))) continue;
            await retireActive(activeStore, historyStore, active, timestamp);
            removed.push(Number(active.userId));
        }

        return removed.sort((a, b) => a - b);
    });
}

/**
 * Retire ALL active approvals for one owner in one group (used when the current
 * user is no longer in the fresh roster). History stays.
 */
export async function clearActiveGroupApprovals({
    ownUserId,
    groupId,
    at = new Date().toISOString(),
} = {}) {
    const own = normalizePositiveInteger(ownUserId, 'own user id');
    const group = normalizePositiveInteger(groupId, 'group id');
    const timestamp = normalizeTimestamp(at);

    return withStores([ACTIVE, HISTORY], 'readwrite', async (tx) => {
        const activeStore = tx.objectStore(ACTIVE);
        const historyStore = tx.objectStore(HISTORY);
        const actives = await requestToPromise(
            activeStore.index('by_owner_group').getAll(IDBKeyRange.only([own, group]))
        );
        const removed = [];

        for (const active of actives) {
            await retireActive(activeStore, historyStore, active, timestamp);
            removed.push(Number(active.userId));
        }

        return removed.sort((a, b) => a - b);
    });
}
