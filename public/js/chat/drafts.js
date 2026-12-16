// ============================================================
// Session drafts (roadmap R3.1)
// ------------------------------------------------------------
// Unsent message text (and its reply target), keyed per
// conversation, held in MEMORY ONLY for the current page session:
//
//   dm:7        -> { text: 'hello', reply: {...} }
//   group:12    -> { text: 'ok',    reply: null }
//
// Why memory only: a draft is plaintext MESSAGE CONTENT. Persisting
// it (localStorage, IndexedDB, anywhere at rest) would put message
// plaintext on disk — exactly what the at-rest claims forbid. A
// reload therefore loses drafts BY DESIGN (the roadmap defers
// persistence to R6.4, which will need a sealed-at-rest design
// first). Logging out clears the store; nothing else touches it.
//
// Lifecycle, as wired by chat/dm.js and chat/group.js:
//   - watchDraft():  debounced capture while the user types
//   - flushDraft():  synchronous capture when leaving a conversation
//   - captureSentDraft(): what is going out, snapshotted at send
//     time (before the composer clears the input), so a send that
//     fails later still leaves the words recoverable
//   - restoreDraftText()/restoreDraftReply(): back into a freshly
//     created composer when the conversation is reopened
//   - wire:logout:   clears everything (registered below)
//
// The store never renders anything: dm.js/group.js read the values
// and hand them to the composer, so no draft can reach the DOM
// except through the composer that will send it.
// ============================================================

// Debounce for the input listener: long enough that typing a whole
// sentence costs one save, short enough that a quick switch back
// never catches a half-typed value.
const DRAFT_SAVE_DEBOUNCE_MS = 400;

const drafts = new Map();

// Pending debounce timers, per key, so flushDraft() and
// captureSentDraft() can cancel one before it fires and overwrites
// whatever they just captured with the (now-cleared) input value.
const pendingTimers = new Map();

// Kind ids mirror chat/mute.js's conversationKey: 'dm' keys on the
// peer's user id, 'group' on the group id, and the two id spaces are
// independent — hence the kind prefix and the null for anything
// that is not a positive integer conversation.
export function draftKey(kind, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (kind !== 'dm' && kind !== 'group') return null;
  return `${kind}:${n}`;
}

export function getDraft(key) {
  if (!key) return null;
  return drafts.get(key) || null;
}

/**
 * Save one draft. Whitespace-only text deletes the entry (a draft
 * with nothing to send is no draft). `reply` is stored exactly as
 * given — pass null to drop a reply; callers that type without
 * touching the reply preview carry the existing one forward
 * (see watchDraft).
 */
export function saveDraft(key, draft) {
  if (!key) return;

  const text =
    draft && typeof draft.text === 'string' ? draft.text.trim() : '';

  if (!text) {
    drafts.delete(key);
    return;
  }

  drafts.set(key, {
    text,
    reply: (draft && draft.reply) || null,
  });
}

export function clearDraft(key) {
  if (!key) return;
  drafts.delete(key);
}

export function clearAllDrafts() {
  drafts.clear();
  pendingTimers.forEach((timer) => clearTimeout(timer));
  pendingTimers.clear();
}

// Logging out must not leave the last session's unsent words behind
// for the next account on this page (a 401-triggered logout does not
// reload, so this has to run without one). Same pattern as
// chat/presence.js and files/dialog.js.
if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('wire:logout', clearAllDrafts);
}

/**
 * Debounced capture of one conversation's typed text. The listener
 * lives on the input element, which dies with the conversation's DOM
 * — but the pending timer is module-scoped (keyed by conversation)
 * so flushDraft()/captureSentDraft() can always cancel it.
 *
 * Returns a detach function; callers normally ignore it because the
 * element taking the listener is rebuilt per conversation.
 */
export function watchDraft(key, inputEl) {
  if (!key || !inputEl || typeof inputEl.addEventListener !== 'function') {
    return () => {};
  }

  const onInput = () => {
    const existing = pendingTimers.get(key);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      pendingTimers.delete(key);
      // Typing never changes the reply target, so carry the one a
      // flush or a restore put there forward instead of dropping it.
      const existingDraft = drafts.get(key);
      saveDraft(key, {
        text: inputEl.value,
        reply: existingDraft ? existingDraft.reply : null,
      });
    }, DRAFT_SAVE_DEBOUNCE_MS);

    pendingTimers.set(key, timer);
  };

  inputEl.addEventListener('input', onInput);

  return () => {
    inputEl.removeEventListener('input', onInput);
    const existing = pendingTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      pendingTimers.delete(key);
    }
  };
}

/**
 * Synchronous capture of a conversation's current state — the
 * conversation is about to leave (switch, back-to-list, removed
 * member). Cancels any pending debounce first: it would otherwise
 * fire mid-switch and save the half-rebuilt DOM's value over this
 * one.
 *
 * No live input element means the conversation's DOM is already gone
 * (a deep link straight into a group after the list view replaced
 * it, a tab switch that already swapped the content area): there is
 * nothing to capture, and saving an empty value here would DELETE
 * the draft the restore below is about to put back — so only the
 * pending timer is cancelled, the store is untouched.
 */
export function flushDraft({ key, inputEl = null, composer = null }) {
  if (!key) return;

  const timer = pendingTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    pendingTimers.delete(key);
  }

  if (!inputEl || typeof inputEl.value !== 'string') return;

  const text = inputEl.value;

  const reply =
    composer && typeof composer.getReplyPreview === 'function'
      ? composer.getReplyPreview()
      : null;

  saveDraft(key, { text, reply });
}

/**
 * Snapshot of what is going out, taken at send time (the composer's
 * onSendStart hook), BEFORE the composer clears the input. A send
 * that fails later leaves these words in the draft store instead of
 * losing them to a cleared input; a send that succeeds clears the
 * draft in its onMessage hook.
 */
export function captureSentDraft(key, preview) {
  if (!key) return;

  // Same cancellation reason as flushDraft: a still-pending debounce
  // must not fire after the capture and save the now-empty input.
  const timer = pendingTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    pendingTimers.delete(key);
  }

  saveDraft(key, {
    text: (preview && typeof preview.text === 'string') ? preview.text : '',
    reply: (preview && preview.reply) || null,
  });
}

/**
 * Put a saved draft's text back into a freshly created composer
 * (setInputText applies the height and bidi handling the composer
 * owns). No reply here: the target may not be loaded yet — the
 * caller restores it once the thread's messages are available, via
 * restoreDraftReply().
 */
export function restoreDraftText(key, composer) {
  if (!key || !composer || typeof composer.setInputText !== 'function') {
    return;
  }

  const draft = drafts.get(key);
  if (!draft || !draft.text) return;

  composer.setInputText(draft.text);
}

/**
 * Put a saved draft's reply target back, but only if the message it
 * quotes is still loaded in the thread — a reply to a message that
 * has since been deleted or is outside the loaded window would
 * render a preview of nothing.
 */
export function restoreDraftReply(key, composer, messageExists) {
  if (!key || !composer || typeof composer.setReplyTo !== 'function') {
    return;
  }

  const draft = drafts.get(key);
  if (!draft || !draft.reply) return;

  if (
    typeof messageExists === 'function' &&
    !messageExists(draft.reply)
  ) {
    return;
  }

  composer.setReplyTo(draft.reply);
}