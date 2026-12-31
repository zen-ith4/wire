// tests/groups/group-send-blocked-ensure.test.mjs
//
// Roadmap 15.1 PR A: the send path must never fall through to encryption or
// upload after the approval gate blocks (or, with the gate on, after ANY
// ensure failure). This exercises the REAL public/js/chat/group.js
// ensureSenderKeyReady() rethrow wiring in jsdom, with the gate constant mocked
// on and the crypto bridge replaced by a controllable stub.
//
// It also pins the gate-on behaviour when the in-memory membership cache is
// missing or loadMembers() fails: ensureSenderKeyReady() must NOT silently
// return as it does in the legacy gate-off path; it must reach the gate (which
// fetches the fresh roster and blocks) so the caller cannot proceed.

import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const jsPath = (rel) => new URL(`../../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body><div id="content-area"></div></body></html>', {
    url: 'https://wire.test/',
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Event = dom.window.Event;
window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));

/* --------------------------------------------------------- controllable stubs */

let membersHandler = async () => [];
const apiCalls = [];

mock.module(jsPath('core/api.js'), {
    namedExports: {
        api: async (url, opts = {}) => {
            apiCalls.push({ url, method: opts.method || 'GET' });
            const match = String(url).match(/^\/api\/groups\/(\d+)\/members$/);
            if (match && (opts.method || 'GET') === 'GET') return membersHandler(Number(match[1]));
            return {};
        },
        fetchBlob: async () => new Blob(['x']),
    },
});

mock.module(jsPath('core/auth.js'), {
    namedExports: {
        getCurrentUser: () => ({ id: 1, username: 'alice', is_admin: false, groups_enabled: true }),
        getToken: () => 't',
        logout() {},
    },
});

mock.module(jsPath('core/socket.js'), { namedExports: { getSocket: () => null } });

mock.module(jsPath('ui/avatar.js'), { namedExports: { avatarHtml: () => '<div class="avatar-stub"></div>' } });
mock.module(jsPath('ui/confirm.js'), { namedExports: { showConfirm: async () => true } });
mock.module(jsPath('chat/presence.js'), { namedExports: { isUserOnline: () => false } });
mock.module(jsPath('chat/typing.js'), {
    namedExports: {
        createTypingEmitter: () => ({}),
        createTypingIndicator: () => ({ set() {}, clear() {}, clearAll() {} }),
        wireTypingInput() {},
    },
});
mock.module(jsPath('media/attachments.js'), {
    namedExports: {
        renderAttachment: () => '',
        loadChatImage() {},
        mountAttachmentMedia() {},
        cleanupImageUrls() {},
        revokeAttachmentImage() {},
        revokeMediaPlayerBlobUrls() {},
        imageDownloadButtonHtml: () => '',
    },
});
mock.module(jsPath('chat/composer.js'), {
    namedExports: {
        createComposer: () => ({
            send() {},
            setReplyTo() {},
            destroy() {},
        }),
    },
});
mock.module(jsPath('files/dialog.js'), {
    namedExports: {
        openDialog: () => ({ panel: document.createElement('div'), close() {} }),
        closeAllDialogs() {},
    },
});

class GroupSendBlockedError extends Error {
    constructor(message, opts = {}) {
        super(message);
        this.name = 'GroupSendBlockedError';
        this.code = 'GROUP_SEND_BLOCKED';
        this.reason = opts.reason;
        this.blocked = opts.blocked ?? [];
    }
}
class MissingSenderKeyError extends Error {}
class ReplayedMessageError extends Error {}
class UnverifiedMessageError extends Error {}

let ensureImpl = async () => {};
const ensureCalls = [];

mock.module(jsPath('crypto/messages/group-message-crypto.js'), {
    namedExports: {
        encryptOutgoingGroupMessage: async (_g, t) => t,
        decryptIncomingGroupMessage: async (_g, c) => c,
        decryptIncomingGroupMessageDetailed: async (_g, c, _id, expect = {}) => ({
            plaintext: c,
            ownerUserId: expect.expectedSenderId,
            replyToId: expect.serverReplyToId ?? null,
        }),
        readEnvelopeSenderKeyId: () => '1',
        ensureSenderKeyForGroup: async (...args) => {
            ensureCalls.push(args);
            return ensureImpl(...args);
        },
        getGroupIdentity: () => ({ privateKey: null, publicKey: null, userId: 1 }),
        drainGroupKdms: async () => {},
        forgetGroupKeys: async () => {},
        MissingSenderKeyError,
        ReplayedMessageError,
        UnverifiedMessageError,
        GroupSendBlockedError,
    },
});

// Gate constant mocked ON for this file.
mock.module(jsPath('crypto/groups/group-send-gate-config.js'), {
    namedExports: { GROUP_MEMBER_APPROVALS_ENFORCED: true },
});

const group = await import(jsPath('chat/group.js'));

beforeEach(() => {
    ensureCalls.length = 0;
    ensureImpl = async () => {};
    membersHandler = async () => [{ user_id: 1, username: 'alice', role: 'owner', key_epoch: 0 }];
    document.querySelectorAll('.toast').forEach((node) => node.remove());
});

const aliceRow = { user_id: 1, username: 'alice', role: 'owner', key_epoch: 0 };

test('a block from the gate is rethrown unchanged and produces no toast', async () => {
    const blockError = new GroupSendBlockedError('Sending is paused until you confirm the current group members.', {
        reason: 'unapproved-members',
        blocked: [{ userId: 2, reason: 'unapproved' }],
    });
    ensureImpl = async () => { throw blockError; };

    await assert.rejects(
        () => group.ensureSenderKeyReady(901, [aliceRow], { quiet: false }),
        (error) => {
            assert.equal(error, blockError, 'exact block object must reach the caller');
            return true;
        }
    );
    assert.equal(ensureCalls.length, 1);
    assert.deepEqual(ensureCalls[0].slice(0, 2), [901, [1]], 'member list passed through to the gate wrapper');
    assert.equal(document.querySelectorAll('.toast').length, 0, 'blocked send must not be downgraded to a toast');
});

test('with the gate on, a non-block ensure failure also rejects (no encrypt/upload fallthrough, no toast)', async () => {
    const networkError = new Error('network down');
    ensureImpl = async () => { throw networkError; };

    await assert.rejects(
        () => group.ensureSenderKeyReady(902, [aliceRow], { quiet: false }),
        (error) => {
            assert.equal(error, networkError);
            return true;
        }
    );
    assert.equal(ensureCalls.length, 1);
    assert.equal(document.querySelectorAll('.toast').length, 0);
});

test('gate on: a missing membership cache still reaches the gate and blocks (never a silent return)', async () => {
    // loadMembers succeeds but Alice is not in the roster, so membership stays
    // unknown. The legacy gate-off path returns undefined here; gate-on must
    // call ensureSenderKeyForGroup so the fresh-roster gate can block.
    membersHandler = async () => [{ user_id: 2, username: 'bob', role: 'member', key_epoch: 0 }];
    const blockError = new GroupSendBlockedError('You are not a current member of this group.', {
        reason: 'not-a-member',
    });
    ensureImpl = async () => { throw blockError; };

    await assert.rejects(
        () => group.ensureSenderKeyReady(903),
        (error) => {
            assert.equal(error, blockError);
            return true;
        }
    );
    assert.equal(ensureCalls.length, 1, 'ensureSenderKeyForGroup must be called despite missing cache');
    assert.equal(ensureCalls[0][0], 903);
});

test('gate on: a loadMembers failure still reaches the gate and blocks (never a silent return)', async () => {
    membersHandler = async () => { throw new Error('members endpoint down'); };
    const blockError = new GroupSendBlockedError('Could not verify who is in this group.', {
        reason: 'roster-unavailable',
    });
    ensureImpl = async () => { throw blockError; };

    await assert.rejects(
        () => group.ensureSenderKeyReady(904),
        (error) => {
            assert.equal(error, blockError);
            return true;
        }
    );
    assert.equal(ensureCalls.length, 1, 'ensureSenderKeyForGroup must be called after a loadMembers failure');
    assert.equal(ensureCalls[0][0], 904);
});
