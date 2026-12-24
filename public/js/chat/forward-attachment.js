// public/js/chat/forward-attachment.js
//
// Roadmap R3.3 extension: forwarding attachments. The source file is
// downloaded and decrypted once (DM: fetchDecryptedAttachment; group:
// the signed-binding download path), then re-uploaded per target
// through the normal send path — prepareDmAttachmentUpload /
// prepareGroupAttachmentUpload — so every target gets a fresh key,
// a fresh envelope and its own size gate. No source key material or
// ciphertext is ever reused. The caption carries the FORWARD_MARKER
// prefix exactly like a text forward (forward-marker.js); an empty
// caption forwards as the marker alone, which renderers show as the
// Forwarded label with no text line.

import { t } from '../core/i18n.js';
import { getCurrentUser } from '../core/auth.js';
import { FORWARD_MARKER } from './forward-marker.js';
import { fetchDecryptedAttachment, prepareDmAttachmentUpload } from '../media/attachment-e2ee.js';
import {
    getStagedGroupAttachment,
    fetchGroupAttachmentCiphertext,
    decryptGroupAttachmentBytes,
    prepareGroupAttachmentUpload,
} from './group-attachments.js';
import { isGroupAttachmentsUiEnabled } from '../core/group-attachments-flag.js';
import { assertCanSendTo } from './dm-key-trust.js';
import { ensureSenderKeyForGroup } from '../crypto/messages/group-message-crypto.js';
import { api } from '../core/api.js';
import { xhrUpload } from '../files/upload.js';

/**
 * Describes a forwardable attachment, or null when the message is not
 * one (text, poll, undecryptable/unreadable, or a group attachment
 * whose metadata was never staged).
 */
export function describeForwardableAttachment(msg, scope) {
    if (!msg || msg.id == null) return null;
    if (scope === 'dm') {
        if (!msg.has_attachment || msg.attachment_unreadable || !msg.attachment_e2ee) return null;
        if (!msg.attachment_name || !msg.attachment_mime) return null;
        return {
            kind: 'attachment',
            sourceScope: 'dm',
            sourceId: Number(msg.id),
            name: String(msg.attachment_name),
            mime: String(msg.attachment_mime),
            width: Number.isInteger(msg.attachment_width) ? msg.attachment_width : null,
            height: Number.isInteger(msg.attachment_height) ? msg.attachment_height : null,
            voice: msg.is_voice_message === true,
            caption: typeof msg.content === 'string' ? msg.content : '',
        };
    }
    // Groups: the file metadata lives in the staged registry (the
    // decorate never downloads the bytes).
    const staged = getStagedGroupAttachment(msg.id);
    if (!staged || !staged.meta?.file) return null;
    return {
        kind: 'attachment',
        sourceScope: 'group',
        sourceId: Number(msg.id),
        groupId: staged.groupId,
        name: String(staged.meta.file.name),
        mime: String(staged.meta.file.mime),
        width: Number.isInteger(staged.meta.file.w) ? staged.meta.file.w : null,
        height: Number.isInteger(staged.meta.file.h) ? staged.meta.file.h : null,
        voice: staged.meta.file.voice === true,
        caption: typeof staged.meta.text === 'string' ? staged.meta.text : '',
        staged,
    };
}

/** Downloads and decrypts the source attachment into a File. */
export async function downloadSourceAttachment(descriptor, { signal } = {}) {
    if (descriptor.sourceScope === 'dm') {
        const blob = await fetchDecryptedAttachment('dm', descriptor.sourceId, { signal });
        return new File([blob], descriptor.name, { type: descriptor.mime });
    }
    const staged = descriptor.staged;
    const ciphertext = await fetchGroupAttachmentCiphertext({
        groupId: staged.groupId,
        messageId: staged.raw.id,
        signal,
        expectedBytes: (Number(staged.size) || 0) + 16, // GCM tag
    });
    const bytes = await decryptGroupAttachmentBytes({
        groupId: staged.groupId,
        ciphertext,
        rowIvBase64: staged.raw.attachment_iv,
        binding: staged.binding,
        senderKeyId: staged.senderKeyId,
        ref: `att:${staged.raw.id}`,
    });
    return new File([bytes], descriptor.name, { type: descriptor.mime });
}

function forwardedCaption(caption) {
    const text = typeof caption === 'string' ? caption : '';
    return text.startsWith(FORWARD_MARKER) ? text : FORWARD_MARKER + text;
}

function throwTargetError(target, message, priority = 1) {
    throw Object.assign(new Error(message), { priority });
}

/**
 * Uploads the (already decrypted) source file to one target through
 * the normal send path. Rejected with a user-facing Error on any
 * per-target problem; the caller continues with the other targets.
 */
export async function forwardAttachmentToTarget(target, file, descriptor, { signal, onProgress } = {}) {
    if (signal?.aborted) throwTargetError(target, t('chat.forward.cancelled'), 2);
    const me = getCurrentUser();
    const senderId = Number(me?.id);
    if (!Number.isInteger(senderId) || senderId <= 0) {
        throwTargetError(target, t('chat.forward.sign_in_again'), 3);
    }
    const caption = forwardedCaption(descriptor.caption);

    if (target.kind === 'dm') {
        // Forwarding to yourself (Saved messages) needs no peer-key gate.
        const state = Number(target.id) === senderId
            ? { state: 'ok' }
            : await assertCanSendTo(target.id);
        if (state.state === 'no-key') {
            throwTargetError(target, t('chat.forward.target_no_signin', { name: target.name }), 0);
        }
        const prepared = await prepareDmAttachmentUpload({
            file,
            caption,
            isVoice: descriptor.voice,
            senderId,
            recipientId: Number(target.id),
        });
        const form = new FormData();
        form.append('file', prepared.file, prepared.file.name);
        for (const [name, value] of Object.entries(prepared.fields)) form.append(name, value);
        form.append('recipient_id', String(target.id));
        const upload = xhrUpload('/api/dm/upload', form, onProgress);
        if (signal) {
            const cancel = () => upload.cancel?.();
            if (signal.aborted) cancel();
            else signal.addEventListener('abort', cancel, { once: true });
        }
        await upload;
        return;
    }

    // Group: attachments must be enabled (the server-reported flag).
    if (!isGroupAttachmentsUiEnabled()) {
        throwTargetError(target, t('chat.forward.attachments_disabled', { name: target.name }), 1);
    }
    const members = await api(`/api/groups/${target.id}/members`);
    const mine = Array.isArray(members)
        ? members.find((m) => Number(m.user_id) === senderId)
        : null;
    if (!mine) {
        throwTargetError(target, t('chat.forward.not_a_member', { name: target.name }), 1);
    }
    try {
        await ensureSenderKeyForGroup(
            target.id,
            members.map((m) => Number(m.user_id)),
            mine.key_epoch,
            {}
        );
    } catch {
        throwTargetError(target, t('chat.forward.enc_setup_failed', { name: target.name }), 1);
    }
    const prepared = await prepareGroupAttachmentUpload({
        file,
        caption,
        groupId: target.id,
        isVoice: descriptor.voice,
    });
    const form = new FormData();
    form.append('file', prepared.file, prepared.file.name);
    for (const [name, value] of Object.entries(prepared.fields)) form.append(name, value);
    const upload = xhrUpload(`/api/groups/${target.id}/upload`, form, onProgress, { 'X-Wire-Group-Proto': '2' });
    if (signal) {
        const cancel = () => upload.cancel?.();
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
    }
    await upload;
}
