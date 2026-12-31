// tests/groups/group-approvals.test.mjs
//
// Roadmap 15.1 approval records: active approval is per (own account, group,
// member) and fingerprint-bound; approval HISTORY is separate and survives
// removal. Removal clears only the active section. A re-add does not inherit
// an old approval. Approving one group never touches another group.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
    newDeviceStorage,
    useDeviceStorage,
} from './helpers.mjs';

const {
    approveGroupMember,
    approveGroupMembers,
    getActiveGroupApproval,
    listActiveGroupApprovals,
    listGroupApprovalHistory,
    listMemberApprovalHistory,
    reconcileGroupApprovalsWithRoster,
    clearActiveGroupApprovals,
} = await import('../../public/js/crypto/groups/group-approvals.js');

const OWN = 1;
const GROUP_A = 10;
const GROUP_B = 11;
const BOB = 2;
const CAROL = 3;
const FP_A = 'fingerprint-a';
const FP_B = 'fingerprint-b';
const FP_C = 'fingerprint-c';
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-01T00:01:00.000Z';

beforeEach(() => {
    useDeviceStorage(newDeviceStorage());
});

test('approval writes active + history; self is rejected; a changed fingerprint adds history but keeps the old row', async () => {
    const first = await approveGroupMember({
        ownUserId: OWN,
        groupId: GROUP_A,
        userId: BOB,
        fingerprint: FP_A,
        source: 'initial',
        at: T1,
    });
    assert.deepEqual(first, {
        ownUserId: OWN,
        groupId: GROUP_A,
        userId: BOB,
        fingerprint: FP_A,
        approvedAt: T1,
        source: 'initial',
    });

    let active = await getActiveGroupApproval(OWN, GROUP_A, BOB);
    assert.equal(active.fingerprint, FP_A);
    let history = await listMemberApprovalHistory(OWN, GROUP_A, BOB);
    assert.equal(history.length, 1);
    assert.equal(history[0].fingerprint, FP_A);
    assert.equal(history[0].firstApprovedAt, T1);
    assert.equal(history[0].lastApprovedAt, T1);
    assert.equal(history[0].removedAt, null);

    // Re-confirming the same fingerprint updates the active time and history's
    // lastApprovedAt, but does not duplicate the history row.
    await approveGroupMember({
        ownUserId: OWN,
        groupId: GROUP_A,
        userId: BOB,
        fingerprint: FP_A,
        source: 'added',
        at: T2,
    });
    history = await listMemberApprovalHistory(OWN, GROUP_A, BOB);
    assert.equal(history.length, 1);
    assert.equal(history[0].firstApprovedAt, T1);
    assert.equal(history[0].lastApprovedAt, T2);
    assert.equal((await getActiveGroupApproval(OWN, GROUP_A, BOB)).source, 'added');

    // A changed key is a second history row; the old fingerprint stays.
    await approveGroupMember({
        ownUserId: OWN,
        groupId: GROUP_A,
        userId: BOB,
        fingerprint: FP_B,
        source: 'changed-key',
        at: T2,
    });
    active = await getActiveGroupApproval(OWN, GROUP_A, BOB);
    assert.equal(active.fingerprint, FP_B);
    history = await listMemberApprovalHistory(OWN, GROUP_A, BOB);
    assert.deepEqual(history.map((row) => row.fingerprint), [FP_A, FP_B]);
    assert.equal(history[0].firstApprovedAt, T1);
    assert.equal(history[1].firstApprovedAt, T2);

    await assert.rejects(
        () => approveGroupMember({
            ownUserId: OWN,
            groupId: GROUP_A,
            userId: OWN,
            fingerprint: FP_C,
        }),
        /Self is not part of the confirmation list/
    );
    assert.equal(await getActiveGroupApproval(OWN, GROUP_A, OWN), null);
});

test('a batch confirmation is atomic and rejects conflicting fingerprints', async () => {
    await assert.rejects(
        () => approveGroupMembers({
            ownUserId: OWN,
            groupId: GROUP_A,
            members: [
                { userId: BOB, fingerprint: FP_A },
                { userId: BOB, fingerprint: FP_B },
            ],
        }),
        /Conflicting fingerprints/
    );
    assert.deepEqual(await listActiveGroupApprovals(OWN, GROUP_A), []);

    const records = await approveGroupMembers({
        ownUserId: OWN,
        groupId: GROUP_A,
        members: [
            { userId: CAROL, fingerprint: FP_C },
            { userId: BOB, fingerprint: FP_A },
        ],
        source: 'initial',
        at: T1,
    });
    assert.deepEqual(records.map((record) => record.userId), [BOB, CAROL]);
    assert.deepEqual(
        (await listActiveGroupApprovals(OWN, GROUP_A)).map((row) => row.userId),
        [BOB, CAROL]
    );
});

test('approvals are scoped to one group and one account', async () => {
    await approveGroupMember({
        ownUserId: OWN,
        groupId: GROUP_A,
        userId: BOB,
        fingerprint: FP_A,
        at: T1,
    });

    // Same member in another group is not approved.
    assert.equal(await getActiveGroupApproval(OWN, GROUP_B, BOB), null);
    assert.deepEqual(await listGroupApprovalHistory(OWN, GROUP_B), []);

    // Approving a new fingerprint for GROUP_B leaves GROUP_A alone.
    await approveGroupMember({
        ownUserId: OWN,
        groupId: GROUP_B,
        userId: BOB,
        fingerprint: FP_B,
        at: T2,
    });
    assert.equal((await getActiveGroupApproval(OWN, GROUP_A, BOB)).fingerprint, FP_A);
    assert.equal((await getActiveGroupApproval(OWN, GROUP_B, BOB)).fingerprint, FP_B);
    assert.deepEqual(
        (await listGroupApprovalHistory(OWN, GROUP_A)).map((row) => row.fingerprint),
        [FP_A]
    );
    assert.deepEqual(
        (await listGroupApprovalHistory(OWN, GROUP_B)).map((row) => row.fingerprint),
        [FP_B]
    );

    // Same group, different account on this browser profile: nothing leaks.
    assert.equal(await getActiveGroupApproval(99, GROUP_A, BOB), null);
    assert.deepEqual(await listActiveGroupApprovals(99, GROUP_A), []);
    assert.deepEqual(await listGroupApprovalHistory(99, GROUP_A), []);
});

test('reconcile retires only absent members, keeps history, and re-adding does not restore approval', async () => {
    await approveGroupMembers({
        ownUserId: OWN,
        groupId: GROUP_A,
        members: [
            { userId: BOB, fingerprint: FP_A },
            { userId: CAROL, fingerprint: FP_C },
        ],
        at: T1,
    });

    const removed = await reconcileGroupApprovalsWithRoster({
        ownUserId: OWN,
        groupId: GROUP_A,
        presentUserIds: [OWN, CAROL],
        at: T2,
    });
    assert.deepEqual(removed, [BOB]);

    assert.equal(await getActiveGroupApproval(OWN, GROUP_A, BOB), null);
    assert.equal((await getActiveGroupApproval(OWN, GROUP_A, CAROL)).fingerprint, FP_C);

    // History survives removal; the active section alone was cleared.
    const bobHistory = await listMemberApprovalHistory(OWN, GROUP_A, BOB);
    assert.equal(bobHistory.length, 1);
    assert.equal(bobHistory[0].fingerprint, FP_A);
    assert.equal(bobHistory[0].firstApprovedAt, T1);
    assert.equal(bobHistory[0].removedAt, T2);

    // Re-adding Bob to the roster restores nothing: a new confirmation is required.
    const removedOnReadd = await reconcileGroupApprovalsWithRoster({
        ownUserId: OWN,
        groupId: GROUP_A,
        presentUserIds: [OWN, BOB, CAROL],
        at: T2,
    });
    assert.deepEqual(removedOnReadd, []);
    assert.equal(await getActiveGroupApproval(OWN, GROUP_A, BOB), null);
    assert.equal((await listMemberApprovalHistory(OWN, GROUP_A, BOB)).length, 1);

    // Only an explicit confirmation makes Bob active again.
    await approveGroupMember({
        ownUserId: OWN,
        groupId: GROUP_A,
        userId: BOB,
        fingerprint: FP_A,
        source: 'added',
        at: T2,
    });
    assert.equal((await getActiveGroupApproval(OWN, GROUP_A, BOB)).fingerprint, FP_A);
    const reapplied = await listMemberApprovalHistory(OWN, GROUP_A, BOB);
    assert.equal(reapplied.length, 1, 'same fingerprint re-approval does not duplicate history');
    assert.equal(reapplied[0].firstApprovedAt, T1);
    assert.equal(reapplied[0].lastApprovedAt, T2);
    assert.equal(reapplied[0].removedAt, null);
});

test('clearing a group after self-removal retires all active approvals and keeps history', async () => {
    await approveGroupMembers({
        ownUserId: OWN,
        groupId: GROUP_A,
        members: [
            { userId: BOB, fingerprint: FP_A },
            { userId: CAROL, fingerprint: FP_C },
        ],
        at: T1,
    });

    const removed = await clearActiveGroupApprovals({
        ownUserId: OWN,
        groupId: GROUP_A,
        at: T2,
    });
    assert.deepEqual(removed, [BOB, CAROL]);
    assert.deepEqual(await listActiveGroupApprovals(OWN, GROUP_A), []);

    const history = await listGroupApprovalHistory(OWN, GROUP_A);
    assert.equal(history.length, 2);
    assert.ok(history.every((row) => row.removedAt === T2));
});
