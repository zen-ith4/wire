// public/js/chat/forward-marker.js
//
// R3.3: the "Forwarded" label convention, kept free of any imports so
// pure renderers (thread.js, dm.js) and their tests can consume it
// without dragging in the api/crypto/send stack that forward.js (the
// picker + sender) needs.
//
// The marker lives INSIDE the encrypted content, as a fixed prefix:
// only the sender can set it, it travels through the normal E2EE
// envelope (DM v2 / group Sender Key), and it adds no envelope field
// and no wire-format change — older clients that don't know it simply
// display it as text ("⟦forwarded⟧hello").
//
// The label is presentation, not provenance: anyone can type the
// marker text themselves, and it asserts nothing about authenticity.
// Do not upgrade it to a security claim.
export const FORWARD_MARKER = '\u27E6forwarded\u27E7';

/**
 * Splits a stored message's decrypted text into (forwarded?, text).
 * Only a leading marker counts; a marker typed mid-message is just
 * text. Renderers use this to strip the marker from the bubble and
 * show the label; copy uses it so what lands on the clipboard is
 * what the user sees.
 */
export function splitForwardedText(text) {
    const raw = text == null ? '' : String(text);
    if (!raw.startsWith(FORWARD_MARKER)) {
        return { forwarded: false, text: raw };
    }
    return { forwarded: true, text: raw.slice(FORWARD_MARKER.length) };
}