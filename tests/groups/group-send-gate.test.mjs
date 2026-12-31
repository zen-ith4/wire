// tests/groups/group-send-gate.test.mjs
//
// Roadmap 15.1 PR A: the approval gate exercised with the client constant
// mocked ON (production ships it off). Real WebCrypto, real fake-indexeddb,
// real session/peer-key-gate/peer-trust/approval store; only the app singletons
// (current user, identity, server endpoint, HTTP) are mocked.
//
// The tests pin the gate's required behaviour:
//   - the fresh roster and own key_epoch are fetched under the lock on EVERY
//     ensure, including when the epoch matches and a cached member list is
//     passed;
//   - every present non-self member needs an active, fingerprint-matching
//     approval; unapproved / changed / unavailable members block ALL
//     recipients (no rotation, no KDM POST, no key persisted);
//   - self is never confirmed, is always wrapped to the LOCAL identity key and
//     never fetched from the server;
//   - a removed member is re-keyed out even when the epoch did not change; a
//     re-added member needs a fresh confirmation; a key with no stored
//     recipient list is rotated once;
//   - accepting a changed key for one group records approval for that group
//     only, re-wraps that group, and leaves another group blocked;
//   - roster fetch/parse/self/peer-key failures fail closed.

import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import {
    installWebLocksPolyfill,
    makeTestIdentity,
    newDeviceStorage,
    useDeviceStorage,
} from './helpers.mjs';

const js = (rel) => new URL(`../../public/js/${rel}`, import.meta.url).href;

/* --------------------------------------------------------- app-singleton mocks */

let currentUser = null;
let currentIdentity = null;
const serverEndpoint = 'https://wire.test';

let rosters = new Map();
const membersCalls = [];
const peerKeys = new Map();
const identityKeyFetches = [];
const kdmPosts = [];
let kdmPostError = null;

function resetMockState() {
    rosters = new Map();
    membersCalls.length = 0;
    peerKeys.clear();
    identityKeyFetches.length = 0;
    kdmPosts.length = 0;
    kdmPostError = null;
}

function setRoster(groupId, rowsOrError) {
    rosters.set(Number(groupId), rowsOrError);
}

function roster(epoch, ...memberSpecs) {
    return memberSpecs.map((spec) => {
        const [userId, rowEpoch] = Array.isArray(spec) ? spec : [spec, epoch];
        return { user_id: userId, key_epoch: rowEpoch };
    });
}

function membersCallsFor(groupId) {
    return membersCalls.filter((call) => call.groupId === Number(groupId));
}

function fetchesFor(userId) {
    return identityKeyFetches.filter((id) => id === Number(userId));
}

function postsFor(groupId) {
    return kdmPosts.filter((post) => post.groupId === Number(groupId));
}

async function apiMock(url, options = {}) {
    const path = String(url);

    const members = path.match(/^\/api\/groups\/(\d+)\/members$/);
    if (members) {
        const groupId = Number(members[1]);
        membersCalls.push({ groupId, options });
        const entry = rosters.get(groupId);
        if (entry instanceof Error) throw entry;
        return entry ?? [];
    }

    const kdms = path.match(/^\/api\/groups\/(\d+)\/kdms$/);
    if (kdms) {
        const groupId = Number(kdms[1]);
        if (kdmPostError) throw kdmPostError;
        const body = JSON.parse(options.body);
        kdmPosts.push({ groupId, body });
        return {};
    }

    const history = path.match(/^\/api\/me\/identity-key-history\/(\d+)$/);
    if (history) {
        const id = Number(history[1]);
        return {
            current: peerKeys.has(id) ? { publicKey: peerKeys.get(id) } : null,
            history: [],
        };
    }

    const current = path.match(/^\/api\/me\/identity-key\/(\d+)$/);
    if (current) {
        const id = Number(current[1]);
        identityKeyFetches.push(id);
        if (!peerKeys.has(id)) throw new Error(`no identity key for ${id}`);
        return { publicKey: peerKeys.get(id) };
    }

    throw new Error(`unexpected api call: ${path}`);
}

mock.module(js('core/auth.js'), {
    namedExports: {
        getCurrentUser: () => currentUser,
    },
});

mock.module(js('core/server.js'), {
    namedExports: {
        getServerEndpoint: () => serverEndpoint,
        isRemoteServerMode: () => false,
    },
});

mock.module(js('crypto/identity-service.js'), {
    namedExports: {
        getCurrentIdentity: () => currentIdentity,
    },
});

mock.module(js('core/api.js'), {
    namedExports: { api: apiMock },
});

// PR A ships GROUP_MEMBER_APPROVALS_ENFORCED = false; mocking it true lets this
// Node suite exercise the enforced path end-to-end without making production
// switchable.
mock.module(js('crypto/groups/group-send-gate-config.js'), {
    namedExports: { GROUP_MEMBER_APPROVALS_ENFORCED: true },
});

const gmc = await import(js('crypto/messages/group-message-crypto.js'));
const senderKey = await import(js('crypto/groups/sender-key.js'));
const senderKeyStore = await import(js('crypto/groups/sender-key-store.js'));
const approvals = await import(js('crypto/groups/group-approvals.js'));
const peerTrust = await import(js('crypto/keys/peer-trust.js'));
const peerGate = await import(js('crypto/keys/peer-key-gate.js'));
const session = await import(js('crypto/keys/session.js'));
const { receiveKdm } = await import(js('crypto/groups/kdm.js'));

/* --------------------------------------------------------- test helpers */

installWebLocksPolyfill();
const DEVICE = newDeviceStorage();
useDeviceStorage(DEVICE);

let nextId = 10_000;
function freshId() {
    return nextId++;
}

// Independent fingerprint formula (Base64(SHA-256(raw X25519 bytes))), so the
// tests do not take the implementation's word for what a fingerprint is.
async function fingerprint(publicKeyB64) {
    const bytes = Buffer.from(publicKeyB64, 'base64');
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Buffer.from(digest).toString('base64');
}

function activate(identity) {
    currentUser = { id: identity.userId };
    currentIdentity = { privateKey: identity.privateKey, publicKey: identity.publicKey };
}

function expectedList(entries) {
    return entries
        .map(([userId, fp]) => ({ userId, fingerprint: fp }))
        .sort((a, b) => a.userId - b.userId);
}

function isBlocked(reason) {
    return (error) => {
        assert.equal(error?.name, 'GroupSendBlockedError');
        assert.equal(error?.code, 'GROUP_SEND_BLOCKED');
        if (reason) assert.equal(error.reason, reason, `expected block reason ${reason}, got ${error.reason}`);
        return true;
    };
}

async function approve(ownUserId, groupId, userId, fp, source = 'initial') {
    return approvals.approveGroupMember({ ownUserId, groupId, userId, fingerprint: fp, source });
}

beforeEach(() => {
    resetMockState();
    currentUser = null;
    currentIdentity = null;
    peerGate.resetGroupPeerKeyState();
    session.clearSessionKeys();
    senderKey.clearSenderKeyCache();
});

/* --------------------------------------------------------- tests */

test('fresh roster + local self key: a send wraps approved members, stores the recipient list, and rechecks on the no-op path', async () => {
    const [aliceId, bobId, groupId] = [freshId(), freshId(), freshId()];
    const alice = await makeTestIdentity(aliceId);
    const bob = await makeTestIdentity(bobId);
    activate(alice);
    peerKeys.set(bobId, bob.publicKey);

    setRoster(groupId, roster(0, aliceId, bobId));
    const fpAlice = await fingerprint(alice.publicKey);
    const fpBob = await fingerprint(bob.publicKey);
    await approve(aliceId, groupId, bobId, fpBob);

    // Caller passes a stale/incomplete member list and epoch. The gate must
    // ignore them and use the fresh roster.
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId], 99), true);

    assert.equal(membersCallsFor(groupId).length, 1);
    assert.equal(membersCallsFor(groupId)[0].options?.cache, 'no-store', 'roster fetch must bypass browser cache');
    assert.equal(postsFor(groupId).length, 1);
    assert.equal(postsFor(groupId)[0].body.epoch, 0, 'fresh roster epoch is used, not the caller epoch');
    assert.deepEqual(
        postsFor(groupId)[0].body.recipients.map((r) => r.user_id).sort((a, b) => a - b),
        [aliceId, bobId].sort((a, b) => a - b)
    );
    assert.deepEqual(fetchesFor(aliceId), [], 'self key must never be fetched from the server');
    assert.equal(fetchesFor(bobId).length > 0, true, 'approved peer key is fetched and pinned');

    const mine = await senderKey.getMySenderKey(alice, groupId);
    assert.ok(mine);
    assert.equal(mine.epoch, 0);
    assert.deepEqual(mine.recipientList, expectedList([
        [aliceId, fpAlice],
        [bobId, fpBob],
    ]));

    // The self-KDM really opens with the LOCAL identity key.
    const selfRow = postsFor(groupId)[0].body.recipients.find((r) => r.user_id === aliceId);
    const received = await receiveKdm(alice, {
        id: 1,
        group_id: groupId,
        from_user_id: aliceId,
        to_user_id: aliceId,
        epoch: 0,
        wrapped_key: selfRow.wrapped_key,
    });
    assert.equal(received.senderKeyId, mine.senderKeyId);

    // Same epoch + matching stored list: no rotation, BUT the fresh roster is
    // still fetched (the gate runs before the no-op decision).
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId], 0), false);
    assert.equal(membersCallsFor(groupId).length, 2, 'no-op path still fetches the fresh roster');
    assert.equal(postsFor(groupId).length, 1, 'no new KDM on the no-op path');

    // force=true still rotates through the gate.
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId], 0, { force: true }), true);
    assert.equal(postsFor(groupId).length, 2);
    const forced = await senderKey.getMySenderKey(alice, groupId);
    assert.notEqual(forced.senderKeyId, mine.senderKeyId);
    assert.deepEqual(forced.recipientList, mine.recipientList);
});

test('a newly created group with only self needs no confirmation and wraps only the local identity', async () => {
    const [aliceId, groupId] = [freshId(), freshId()];
    const alice = await makeTestIdentity(aliceId);
    activate(alice);
    setRoster(groupId, roster(0, aliceId));

    // Group creation: self is the only member, so there is nothing to confirm.
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId], 0), true);
    assert.equal(membersCallsFor(groupId).length, 1);
    assert.equal(membersCallsFor(groupId)[0].options?.cache, 'no-store');
    assert.deepEqual(postsFor(groupId)[0].body.recipients.map((r) => r.user_id), [aliceId]);
    assert.deepEqual(fetchesFor(aliceId), [], 'self key must come from the local identity, never the server');

    const mine = await senderKey.getMySenderKey(alice, groupId);
    assert.ok(mine);
    assert.deepEqual(mine.recipientList, expectedList([[aliceId, await fingerprint(alice.publicKey)]]));

    // Re-check: the gate still fetches the fresh roster before reusing the key.
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId], 0), false);
    assert.equal(membersCallsFor(groupId).length, 2);
    assert.equal(postsFor(groupId).length, 1);
});

test('a present unapproved member blocks ALL recipients even when epoch and local key look current; confirming unlocks the send', async () => {
    const [aliceId, bobId, carolId, groupId] = [freshId(), freshId(), freshId(), freshId()];
    const alice = await makeTestIdentity(aliceId);
    const bob = await makeTestIdentity(bobId);
    const carol = await makeTestIdentity(carolId);
    activate(alice);
    peerKeys.set(bobId, bob.publicKey);
    peerKeys.set(carolId, carol.publicKey);

    const fpBob = await fingerprint(bob.publicKey);
    const fpCarol = await fingerprint(carol.publicKey);
    setRoster(groupId, roster(0, aliceId, bobId));
    await approve(aliceId, groupId, bobId, fpBob);
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    const firstKey = await senderKey.getMySenderKey(alice, groupId);

    // Carol is added; no approval exists. The epoch is unchanged and the local
    // key still matches it, yet the send must be blocked.
    setRoster(groupId, roster(0, aliceId, bobId, carolId));
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        (error) => {
            isBlocked('unapproved-members')(error);
            assert.deepEqual(error.blocked, [{ userId: carolId, reason: 'unapproved' }]);
            return true;
        }
    );
    assert.equal(postsFor(groupId).length, 1, 'no KDM may be uploaded while a member is unapproved');
    assert.equal((await senderKey.getMySenderKey(alice, groupId)).senderKeyId, firstKey.senderKeyId);
    assert.deepEqual(fetchesFor(carolId), [], 'an unapproved member key is not fetched or pinned');

    // Confirming Carol makes the same epoch's send proceed, with a new key that
    // includes her.
    await approve(aliceId, groupId, carolId, fpCarol, 'added');
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    assert.equal(postsFor(groupId).length, 2);
    assert.equal(postsFor(groupId)[1].body.epoch, 0);
    assert.deepEqual(
        postsFor(groupId)[1].body.recipients.map((r) => r.user_id).sort((a, b) => a - b),
        [aliceId, bobId, carolId].sort((a, b) => a - b)
    );
    const after = await senderKey.getMySenderKey(alice, groupId);
    assert.notEqual(after.senderKeyId, firstKey.senderKeyId);
    assert.deepEqual(after.recipientList, expectedList([
        [aliceId, await fingerprint(alice.publicKey)],
        [bobId, fpBob],
        [carolId, fpCarol],
    ]));
});

test('a changed approved key blocks; accepting it for one group re-wraps only that group and leaves another group blocked', async () => {
    const [aliceId, bobId, groupA, groupB] = [freshId(), freshId(), freshId(), freshId()];
    const alice = await makeTestIdentity(aliceId);
    const bobA = await makeTestIdentity(bobId);
    const bobB = await makeTestIdentity(bobId);
    activate(alice);
    peerKeys.set(bobId, bobA.publicKey);

    const fpAlice = await fingerprint(alice.publicKey);
    const fpBobA = await fingerprint(bobA.publicKey);
    const fpBobB = await fingerprint(bobB.publicKey);
    setRoster(groupA, roster(0, aliceId, bobId));
    setRoster(groupB, roster(0, aliceId, bobId));
    await approve(aliceId, groupA, bobId, fpBobA);
    await approve(aliceId, groupB, bobId, fpBobA);

    assert.equal(await gmc.ensureSenderKeyForGroup(groupA, [aliceId, bobId], 0), true);
    assert.equal(await gmc.ensureSenderKeyForGroup(groupB, [aliceId, bobId], 0), true);
    const keyABefore = await senderKey.getMySenderKey(alice, groupA);
    const keyBBefore = await senderKey.getMySenderKey(alice, groupB);

    // Bob's server key changes. Both groups must refuse.
    peerKeys.set(bobId, bobB.publicKey);
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupA, [aliceId, bobId], 0),
        (error) => {
            isBlocked('changed-member-key')(error);
            assert.equal(error.blocked.length, 1);
            assert.equal(error.blocked[0].userId, bobId);
            assert.equal(error.blocked[0].reason, 'changed-key');
            assert.equal(error.blocked[0].fingerprint, fpBobB);
            assert.equal(error.blocked[0].approvedFingerprint, fpBobA);
            return true;
        }
    );
    assert.equal(postsFor(groupA).length, 1, 'changed key must not cause a KDM upload');
    assert.equal(postsFor(groupB).length, 1);
    assert.equal((await senderKey.getMySenderKey(alice, groupA)).senderKeyId, keyABefore.senderKeyId);
    assert.ok(peerGate.getChangedGroupPeers().some((row) => row.peerId === bobId));

    // The group UI will accept the new peer key (updating the shared TOFU pin)
    // and record the approval for groupA ONLY.
    await peerTrust.acceptPeerKey(bobId, bobB.publicKey, {
        origin: serverEndpoint,
        ownUserId: aliceId,
    });
    await approve(aliceId, groupA, bobId, fpBobB, 'changed-key');

    assert.equal((await approvals.getActiveGroupApproval(aliceId, groupB, bobId)).fingerprint, fpBobA);
    assert.deepEqual(
        (await approvals.listMemberApprovalHistory(aliceId, groupB, bobId)).map((row) => row.fingerprint),
        [fpBobA]
    );

    // Group A now re-wraps (same epoch!) to Bob's accepted key.
    assert.equal(await gmc.ensureSenderKeyForGroup(groupA, [aliceId, bobId], 0), true);
    assert.equal(postsFor(groupA).length, 2);
    assert.equal(postsFor(groupA)[1].body.epoch, 0);
    const keyAAfter = await senderKey.getMySenderKey(alice, groupA);
    assert.notEqual(keyAAfter.senderKeyId, keyABefore.senderKeyId);
    assert.deepEqual(keyAAfter.recipientList, expectedList([
        [aliceId, fpAlice],
        [bobId, fpBobB],
    ]));

    // Group B still has the old approval, so even though the shared pin now
    // accepts Bob's new key, group B must not send until the user confirms it
    // there too.
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupB, [aliceId, bobId], 0),
        (error) => {
            isBlocked('changed-member-key')(error);
            assert.equal(error.blocked[0].reason, 'changed-key');
            assert.equal(error.blocked[0].fingerprint, fpBobB);
            assert.equal(error.blocked[0].approvedFingerprint, fpBobA);
            return true;
        }
    );
    assert.equal(postsFor(groupB).length, 1, 'group B must not upload a KDM');
    assert.equal((await senderKey.getMySenderKey(alice, groupB)).senderKeyId, keyBBefore.senderKeyId);
});

test('a removed member is re-keyed out at the same epoch; re-adding needs confirmation; a legacy key with no list is rotated once', async () => {
    const [aliceId, bobId, groupId] = [freshId(), freshId(), freshId()];
    const alice = await makeTestIdentity(aliceId);
    const bob = await makeTestIdentity(bobId);
    activate(alice);
    peerKeys.set(bobId, bob.publicKey);

    const fpAlice = await fingerprint(alice.publicKey);
    const fpBob = await fingerprint(bob.publicKey);
    setRoster(groupId, roster(0, aliceId, bobId));
    await approve(aliceId, groupId, bobId, fpBob);
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    const first = await senderKey.getMySenderKey(alice, groupId);

    // Bob is removed; the roster epoch stays 0 and the caller still passes the
    // old cached member list. The fresh roster must win.
    setRoster(groupId, roster(0, aliceId));
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    assert.equal(postsFor(groupId).length, 2);
    assert.equal(postsFor(groupId)[1].body.epoch, 0);
    assert.deepEqual(postsFor(groupId)[1].body.recipients.map((r) => r.user_id), [aliceId]);
    const afterRemoval = await senderKey.getMySenderKey(alice, groupId);
    assert.notEqual(afterRemoval.senderKeyId, first.senderKeyId);
    assert.deepEqual(afterRemoval.recipientList, expectedList([[aliceId, fpAlice]]));
    assert.equal(await approvals.getActiveGroupApproval(aliceId, groupId, bobId), null);
    const bobHistory = await approvals.listMemberApprovalHistory(aliceId, groupId, bobId);
    assert.equal(bobHistory.length, 1);
    assert.ok(bobHistory[0].removedAt, 'removal history is retained');

    // Re-adding Bob at the same epoch must NOT reuse the old active approval.
    setRoster(groupId, roster(0, aliceId, bobId));
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId], 0),
        (error) => {
            isBlocked('unapproved-members')(error);
            assert.deepEqual(error.blocked, [{ userId: bobId, reason: 'unapproved' }]);
            return true;
        }
    );
    assert.equal(postsFor(groupId).length, 2);
    assert.equal((await senderKey.getMySenderKey(alice, groupId)).senderKeyId, afterRemoval.senderKeyId);

    // Explicit re-confirmation after the re-add re-wraps Bob's new key in.
    await approve(aliceId, groupId, bobId, fpBob, 'added');
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId], 0), true);
    assert.equal(postsFor(groupId).length, 3);
    const afterReadd = await senderKey.getMySenderKey(alice, groupId);
    assert.deepEqual(afterReadd.recipientList, expectedList([
        [aliceId, fpAlice],
        [bobId, fpBob],
    ]));

    // Strip the stored recipient list to simulate a legacy key: the next ensure
    // must rotate it once even though epoch and membership match.
    const raw = await senderKeyStore.getSenderKeyRecord(afterReadd.senderKeyId);
    const { recipientList: _dropped, ...legacy } = raw;
    await senderKeyStore.putSenderKeyRecord(legacy);
    senderKey.clearSenderKeyCache();
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    assert.equal(postsFor(groupId).length, 4);
    const rebuilt = await senderKey.getMySenderKey(alice, groupId);
    assert.notEqual(rebuilt.senderKeyId, afterReadd.senderKeyId);
    assert.deepEqual(rebuilt.recipientList, afterReadd.recipientList);
    // And once rebuilt it is a no-op again.
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), false);
});

test('own key rotation re-wraps self from the LOCAL key and never asks the server for it', async () => {
    const [aliceId, bobId, groupId] = [freshId(), freshId(), freshId()];
    const aliceOld = await makeTestIdentity(aliceId);
    const bob = await makeTestIdentity(bobId);
    activate(aliceOld);
    peerKeys.set(bobId, bob.publicKey);

    const fpBob = await fingerprint(bob.publicKey);
    const fpAliceOld = await fingerprint(aliceOld.publicKey);
    setRoster(groupId, roster(0, aliceId, bobId));
    await approve(aliceId, groupId, bobId, fpBob);
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    const before = await senderKey.getMySenderKey(aliceOld, groupId);
    assert.deepEqual(before.recipientList, expectedList([
        [aliceId, fpAliceOld],
        [bobId, fpBob],
    ]));

    // Same account, new local identity key. No approval for self is involved.
    const aliceNew = await makeTestIdentity(aliceId);
    activate(aliceNew);
    const fpAliceNew = await fingerprint(aliceNew.publicKey);
    assert.notEqual(fpAliceNew, fpAliceOld);
    assert.equal(await approvals.getActiveGroupApproval(aliceId, groupId, aliceId), null);

    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    assert.equal(postsFor(groupId).length, 2);
    assert.deepEqual(fetchesFor(aliceId), [], 'own rotated key is still never fetched from the server');

    // The new self-KDM opens with the NEW local identity key.
    const selfRow = postsFor(groupId)[1].body.recipients.find((r) => r.user_id === aliceId);
    const received = await receiveKdm(aliceNew, {
        id: 2,
        group_id: groupId,
        from_user_id: aliceId,
        to_user_id: aliceId,
        epoch: 0,
        wrapped_key: selfRow.wrapped_key,
    });
    const after = await senderKey.getMySenderKey(aliceNew, groupId);
    assert.notEqual(after.senderKeyId, before.senderKeyId);
    assert.equal(received.senderKeyId, after.senderKeyId);
    assert.deepEqual(after.recipientList, expectedList([
        [aliceId, fpAliceNew],
        [bobId, fpBob],
    ]));
});

test('fresh roster epoch is used even when the caller passes the old epoch', async () => {
    const [aliceId, bobId, groupId] = [freshId(), freshId(), freshId()];
    const alice = await makeTestIdentity(aliceId);
    const bob = await makeTestIdentity(bobId);
    activate(alice);
    peerKeys.set(bobId, bob.publicKey);
    const fpBob = await fingerprint(bob.publicKey);
    setRoster(groupId, roster(0, aliceId, bobId));
    await approve(aliceId, groupId, bobId, fpBob);
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);

    setRoster(groupId, roster(1, aliceId, bobId));
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    assert.equal(postsFor(groupId).length, 2);
    assert.equal(postsFor(groupId)[1].body.epoch, 1, 'fresh epoch beats caller epoch');
    assert.equal((await senderKey.getMySenderKey(alice, groupId)).epoch, 1);

    // Even a caller passing stale epoch 0 is a no-op when fresh epoch 1 and the
    // stored list both match.
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), false);
    assert.equal(postsFor(groupId).length, 2);
});

test('mixed blocks (unapproved + changed key) are reported together and send nothing', async () => {
    const [aliceId, bobId, carolId, groupId] = [freshId(), freshId(), freshId(), freshId()];
    const alice = await makeTestIdentity(aliceId);
    const bobA = await makeTestIdentity(bobId);
    const bobB = await makeTestIdentity(bobId);
    const carol = await makeTestIdentity(carolId);
    activate(alice);
    peerKeys.set(bobId, bobA.publicKey);
    peerKeys.set(carolId, carol.publicKey);

    const fpBobA = await fingerprint(bobA.publicKey);
    const fpBobB = await fingerprint(bobB.publicKey);
    setRoster(groupId, roster(0, aliceId, bobId));
    await approve(aliceId, groupId, bobId, fpBobA);
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);

    peerKeys.set(bobId, bobB.publicKey);
    setRoster(groupId, roster(0, aliceId, bobId, carolId));
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        (error) => {
            isBlocked('membership-review-required')(error);
            assert.deepEqual(error.blocked, [
                { userId: bobId, reason: 'changed-key', fingerprint: fpBobB, approvedFingerprint: fpBobA },
                { userId: carolId, reason: 'unapproved' },
            ]);
            return true;
        }
    );
    assert.equal(postsFor(groupId).length, 1);
});

test('roster, self and peer-key failures fail closed and retire active approvals when self is gone', async () => {
    const [aliceId, bobId, groupId] = [freshId(), freshId(), freshId()];
    const alice = await makeTestIdentity(aliceId);
    const bob = await makeTestIdentity(bobId);
    activate(alice);
    peerKeys.set(bobId, bob.publicKey);
    const fpBob = await fingerprint(bob.publicKey);

    // (a) roster fetch failure
    setRoster(groupId, new Error('network down'));
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        (error) => {
            isBlocked('roster-unavailable')(error);
            assert.equal(error.cause?.message, 'network down');
            return true;
        }
    );
    assert.equal(postsFor(groupId).length, 0);
    assert.equal(await senderKey.getMySenderKey(alice, groupId), null);

    // (b) empty roster = self is not a member
    setRoster(groupId, []);
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        isBlocked('not-a-member')
    );
    assert.equal(postsFor(groupId).length, 0);

    // (c) malformed roster / missing own epoch
    setRoster(groupId, [{ user_id: aliceId, key_epoch: 0 }, { user_id: bobId, key_epoch: 0 }, { user_id: bobId, key_epoch: 0 }]);
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        isBlocked('invalid-roster')
    );
    setRoster(groupId, [{ user_id: aliceId }, { user_id: bobId, key_epoch: 0 }]);
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        isBlocked('invalid-roster')
    );
    setRoster(groupId, [{ user_id: aliceId, key_epoch: 'zero' }, { user_id: bobId, key_epoch: 0 }]);
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        isBlocked('invalid-roster')
    );

    // (d) approved peer key cannot be fetched: fail closed, nobody gets a KDM
    setRoster(groupId, roster(0, aliceId, bobId));
    await approve(aliceId, groupId, bobId, fpBob);
    peerKeys.delete(bobId);
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        (error) => {
            isBlocked('member-key-unavailable')(error);
            assert.deepEqual(error.blocked, [{ userId: bobId, reason: 'key-unavailable' }]);
            return true;
        }
    );
    assert.equal(postsFor(groupId).length, 0);
    assert.equal(await senderKey.getMySenderKey(alice, groupId), null);

    // (e) self missing from a previously-sendable group clears active
    // approvals but keeps history for the receive-side classification.
    peerKeys.set(bobId, bob.publicKey);
    assert.equal(await gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0), true);
    assert.equal(postsFor(groupId).length, 1);
    setRoster(groupId, []);
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        isBlocked('not-a-member')
    );
    assert.equal(await approvals.getActiveGroupApproval(aliceId, groupId, bobId), null);
    assert.equal((await approvals.listMemberApprovalHistory(aliceId, groupId, bobId)).length, 1);
    assert.equal(postsFor(groupId).length, 1);

    // (f) invalid local identity key fails closed before any network call
    currentIdentity = { privateKey: alice.privateKey, publicKey: 'not-a-key' };
    setRoster(groupId, roster(0, aliceId, bobId));
    await assert.rejects(
        () => gmc.ensureSenderKeyForGroup(groupId, [aliceId, bobId], 0),
        isBlocked('own-identity-unavailable')
    );
});
