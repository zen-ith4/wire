// tests/group-notifications.test.mjs
//
// Roadmap R2.1: the group-notification decision in
// notifications/notification-manager.js. Same harness style as
// tests/dm-unencrypted-notification.test.mjs: the real module, the
// platform calls replaced so the test reads what WOULD have been shown.
//
// Covered: the setting's default and persistence, own-message silence,
// the open-group-on-a-focused-tab rule, the Android foreground rule,
// the payload shape (group id + conversationType + preview), the
// bounded dedupe -- including the dm/group id-collision case that the
// prefixed keys exist for -- and the flag-driven previews the closed-
// group path feeds in.

import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const shown = [];
const store = new Map();
// Mutable platform flag so the Android tests can flip isNativeApp()
// without re-mocking the module.
const platform = { native: false };

globalThis.window = { addEventListener: () => {} };
globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
};

mock.module(js('core/auth.js'), {
    namedExports: { getCurrentUser: () => ({ id: 1 }) },
});

mock.module(js('core/server.js'), {
    namedExports: { isNativeApp: () => platform.native },
});

// R2.2: notification-manager consults the mute store; the decision
// tests exercise the notification rules, not muting. Mutable so one
// test can flip it.
const muteState = { muted: false };
mock.module(js('chat/mute.js'), {
    namedExports: { isMuted: () => muteState.muted },
});

mock.module(js('core/router.js'), {
    namedExports: { navigate: () => {} },
});

mock.module(js('media/voice-message.js'), {
    namedExports: { isVoiceMessage: (message) => !!message.is_voice_message },
});

mock.module(js('ui/avatar.js'), {
    namedExports: { getAvatarUrl: async () => null },
});

mock.module(js('notifications/web-notifications.js'), {
    namedExports: {
        isWebNotificationSupported: () => true,
        showWebNotification: (payload) => { shown.push(payload); },
    },
});

const {
    maybeNotifyDM,
    maybeNotifyGroup,
    shouldNotifyGroup,
    getGroupNotificationsEnabled,
    setGroupNotificationsEnabled,
} = await import(js('notifications/notification-manager.js'));

let nextId = 1;

function groupMessage(fields = {}) {
    nextId += 1;
    return {
        id: nextId,
        group_id: 11,
        sender_id: 2,
        sender_username: 'bob',
        content: 'hello from bob',
        ...fields,
    };
}

// dispatchToPlatform() is fire-and-forget (the web path awaits an
// avatar lookup first); give it a beat before reading `shown`.
const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
    shown.length = 0;
    store.clear();
    muteState.muted = false;
});

test('a muted conversation never notifies, whatever the global setting says (R2.2)', async () => {
    // Groups on.
    setGroupNotificationsEnabled(true);
    muteState.muted = true;
    maybeNotifyGroup(groupMessage({ id: 2001 }), 11, false);
    const dm = { id: 2002, sender_id: 2, sender_username: 'bob', content: 'hi' };
    maybeNotifyDM(dm, false);
    await flush();
    assert.equal(shown.length, 0, 'a muted conversation produced a notification');

    muteState.muted = false;
    maybeNotifyGroup(groupMessage({ id: 2003 }), 11, false);
    await flush();
    assert.equal(shown.length, 1, 'unmuting did not restore notifications');
});

test('a verified mention bypasses a muted group on web; never on native (R6.2)', async () => {
    setGroupNotificationsEnabled(true);
    muteState.muted = true;

    // Web: a mention of me (id 1) notifies despite the mute.
    assert.equal(shouldNotifyGroup(groupMessage({ id: 2101, mentions: [1] }), 11, false), true,
        'a mention of the current user must bypass the mute on web');
    maybeNotifyGroup(groupMessage({ id: 2102, mentions: [1] }), 11, false);
    await flush();
    assert.equal(shown.length, 1, 'a mention must notify in a muted group on web');

    // A mention of someone else does not bypass.
    assert.equal(shouldNotifyGroup(groupMessage({ id: 2103, mentions: [2] }), 11, false), false,
        'a mention of another user must not bypass');

    // Native: an absolute mute — no bypass even for a mention of me.
    platform.native = true;
    try {
        assert.equal(shouldNotifyGroup(groupMessage({ id: 2104, mentions: [1] }), 11, false), false,
            'a native build must not bypass a mute');
    } finally {
        platform.native = false;
    }
});

test('the group setting defaults on and persists independently of the DM one', () => {
    assert.equal(getGroupNotificationsEnabled(), true,
        'no stored preference => group notifications on');

    setGroupNotificationsEnabled(false);
    assert.equal(getGroupNotificationsEnabled(), false);
    assert.equal(store.get('wire-group-notifications'), 'off');

    // The DM setting is a different key -- flipping groups must not
    // touch DMs, and vice versa.
    assert.equal(store.has('wire-dm-notifications'), false);
    setGroupNotificationsEnabled(true);
    assert.equal(getGroupNotificationsEnabled(), true);
});

test('a group notification for a message we sent ourselves never fires', () => {
    const mine = groupMessage({ sender_id: 1 });
    maybeNotifyGroup(mine, 11, false);
    assert.equal(shown.length, 0, 'own message must not notify');
    assert.equal(shouldNotifyGroup(mine, 11, false), false);
});

test('turning group notifications off silences groups only', async () => {
    setGroupNotificationsEnabled(false);

    maybeNotifyGroup(groupMessage(), 11, false);
    const dm = { id: 999, sender_id: 2, sender_username: 'bob', content: 'hi' };
    maybeNotifyDM(dm, false);
    await flush();

    assert.equal(shown.length, 1, 'a group message notified while the setting is off, or the DM one was lost');
    assert.equal(shown[0].conversationType, undefined, 'the DM payload must stay DM-shaped');
    assert.equal(shown[0].conversationId, 2, 'the DM payload routes to the sender');
});

test('an open group on a focused tab is silent; unfocused, it notifies', async () => {
    // No document => treated as unfocused.
    maybeNotifyGroup(groupMessage({ id: 1001 }), 11, true);
    await flush();
    assert.equal(shown.length, 1, 'unfocused tab with the group open should notify');

    // A visible, focused document with the group ACTIVE is silent.
    globalThis.document = {
        visibilityState: 'visible',
        hasFocus: () => true,
    };
    maybeNotifyGroup(groupMessage({ id: 1002 }), 11, true);
    await flush();
    assert.equal(shown.length, 1, 'open group on a focused tab must not notify');

    // Same focused document, group NOT active => notifies.
    maybeNotifyGroup(groupMessage({ id: 1003 }), 11, false);
    await flush();
    assert.equal(shown.length, 2, 'a different group must notify even when focused');

    delete globalThis.document;
});

test('android foregrounded: no local notification for groups either', async () => {
    platform.native = true;
    try {
        globalThis.document = {
            visibilityState: 'visible',
            hasFocus: () => true,
        };
        assert.equal(shouldNotifyGroup(groupMessage(), 11, true), false,
            'a visible Android app must never create a local notification');
        assert.equal(shouldNotifyGroup(groupMessage(), 11, false), false,
            'even with no group open, a foregrounded Android app stays silent');
        maybeNotifyGroup(groupMessage(), 11, false);
        assert.equal(shown.length, 0,
            'no dispatch reached the platform for a foregrounded Android app');

        // Backgrounded: Socket.IO may still be alive, but dispatchToPlatform
        // still does nothing for Capacitor (FCM owns delivery, R2.3).
        globalThis.document = { visibilityState: 'hidden', hasFocus: () => false };
        assert.equal(shouldNotifyGroup(groupMessage(), 11, false), true,
            'the decision says yes, backgrounded');
        maybeNotifyGroup(groupMessage(), 11, false);
        assert.equal(shown.length, 0,
            'Capacitor dispatch must stay silent -- FCM owns background delivery');
    } finally {
        platform.native = false;
        delete globalThis.document;
    }
});

test('the payload carries the group id, its type, the sender and a truncated preview', async () => {
    const msg = groupMessage({ content: 'a'.repeat(200) });
    maybeNotifyGroup(msg, 77, false);
    await flush();

    assert.equal(shown.length, 1);
    const payload = shown[0];
    assert.equal(payload.conversationType, 'group');
    assert.equal(payload.conversationId, 77, 'click routing needs the GROUP id, not the sender id');
    assert.equal(payload.messageId, msg.id);
    assert.equal(payload.senderId, 2);
    assert.equal(payload.senderName, 'bob');
    assert.ok(payload.preview.length <= 120, 'preview is bounded');
    assert.ok(payload.preview.startsWith('a'.repeat(119)), 'text previews come from the plaintext');
});

test('the same group message is notified exactly once', async () => {
    const msg = groupMessage();
    maybeNotifyGroup(msg, 11, false);
    maybeNotifyGroup(msg, 11, false); // socket echo + sync race
    await flush();
    assert.equal(shown.length, 1);
});

test('a dm and a group message sharing an id both notify (prefixed dedupe keys)', async () => {
    // messages.id and group_messages.id are independent autoincrement
    // columns: id 7 can be both. Bare-id dedupe would silently drop one.
    const dm = { id: 7, sender_id: 2, sender_username: 'bob', content: 'dm seven' };
    const group = { id: 7, group_id: 11, sender_id: 2, sender_username: 'bob', content: 'group seven' };

    maybeNotifyDM(dm, false);
    maybeNotifyGroup(group, 11, false);
    await flush();

    assert.equal(shown.length, 2, 'one of the two colliding messages was suppressed');
});

test('attachment and voice rows preview by their flags, never by signed meta', async () => {
    // The closed-group path feeds rows whose plaintext is signed META,
    // not a caption -- buildPreview must pick the icon from the row.
    maybeNotifyGroup(groupMessage({
        id: 31, content: '{"v":1,"att":...}', has_attachment: true,
        attachment_mime: 'image/png', attachment_name: 'cat.png',
    }), 11, false);
    maybeNotifyGroup(groupMessage({
        id: 32, is_voice_message: true, has_attachment: true,
    }), 11, false);
    maybeNotifyGroup(groupMessage({
        id: 33, has_attachment: true, attachment_mime: 'application/pdf',
    }), 11, false);
    await flush();

    assert.equal(shown.length, 3);
    assert.equal(shown[0].preview, '📷 Photo');
    assert.equal(shown[1].preview, '🎤 Voice message');
    assert.equal(shown[2].preview, '📎 File');
});