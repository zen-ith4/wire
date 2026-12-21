// ============================================================
// Chat composer — shared by Group Chat and DMs
//
// Owns everything about "typing a message and attaching files":
//   - textarea auto-grow + Enter-to-send / Shift+Enter-for-newline
//   - staging selected/dropped/pasted files above the input instead
//     of uploading them immediately, so the user can see, caption,
//     and remove attachments before anything is sent
//   - sending: text-only, files-only, or files+caption, uploading
//     any staged files concurrently and independently
//
// Keyboard behavior:
//   - Enter sends
//   - Shift+Enter creates a newline
//   - Sending does NOT explicitly focus/blur/show/hide the keyboard
//
// Android behavior:
//   - Do NOT use enterkeyhint="send"
//   - Send button uses pointerdown.preventDefault() so tapping it
//     does not steal focus from the textarea and close the keyboard.
// ============================================================

import { t } from '../core/i18n.js';
import { ICONS } from '../icons.js';

import { escapeHtml, formatBytes, showToast } from '../core/utils.js';

import { xhrUpload } from '../files/upload.js';

import { api } from '../core/api.js';

import {
  createVoiceRecorder,
  isVoiceRecordingSupported
} from '../media/voice-recorder.js';

import bidiFactory from '../vendor/bidi-js.js';

import { registerActions } from '../ui/actions.js';
import { applyDynamicVars } from '../ui/dynamic-vars.js';

const bidi =
  bidiFactory();

const MAX_TEXTAREA_HEIGHT = 140;

let chipSeq = 0;

// Registry of live composer instances keyed by their staging container id,
// so the delegated data-action handlers (registered once at module load)
// can route attach/remove/reply-close/edit-close clicks to the right
// instance's closure-local methods without window.* globals.
const composerInstances = new Map();

registerActions({
  'composer-cancel-upload': (el) => {
    const instance = composerInstances.get(el.dataset.stagingId);
    if (!instance) return;
    instance.cancelUpload(el.dataset.key);
  },
  'composer-retry-upload': (el) => {
    const instance = composerInstances.get(el.dataset.stagingId);
    if (!instance) return;
    instance.retryStagedUpload(el.dataset.key);
  },
  'composer-attach-remove': (el) => {
    const instance = composerInstances.get(el.dataset.stagingId);
    if (!instance) return;
    instance.removeFile(el.dataset.key);
  },
  'composer-reply-close': (el) => {
    const instance = composerInstances.get(el.dataset.stagingId);
    if (!instance) return;
    instance.clearReply();
  },
  'composer-edit-close': (el) => {
    const instance = composerInstances.get(el.dataset.stagingId);
    if (!instance) return;
    instance.cancelEdit();
  },
});

// ============================================================
// DEBUG
// ============================================================

const DEBUG = true;

function debug(
  label,
  data = null
) {
  if (!DEBUG) return;

  let suffix = '';

  if (
    data !== null &&
    data !== undefined
  ) {
    try {
      suffix =
        ` ${JSON.stringify(data)}`;
    } catch {
      suffix = '';
    }
  }

  console.log(
    `[composer] ${label}${suffix}`
  );
}

function debugText(
  message
) {
  if (!DEBUG) return;

  console.log(
    `[composer] ${message}`
  );
}

function getDebugInput(
  inputId
) {
  return document.getElementById(
    inputId
  );
}

function describeElement(
  el
) {
  if (!el) {
    return 'null';
  }

  return [
    `tag=${el.tagName || '?'}`,
    `id=${el.id || ''}`,
    `class=${
      typeof el.className === 'string'
        ? el.className
        : ''
    }`
  ].join(' ');
}

function debugInputState(
  inputId,
  label,
  extra = {}
) {
  if (!DEBUG) return;

  const input =
    getDebugInput(
      inputId
    );

  const active =
    document.activeElement;

  debugText(
    `${label} | ` +
    `active=${describeElement(active)} | ` +
    `input=${describeElement(input)} | ` +
    `activeIsInput=${!!input && active === input} | ` +
    `connected=${!!input && input.isConnected} | ` +
    `valueLength=${input?.value?.length ?? 0}` +
    (
      Object.keys(extra).length
        ? ` | ${Object.entries(extra)
            .map(
              ([key, value]) =>
                `${key}=${String(value)}`
            )
            .join(' | ')}`
        : ''
    )
  );
}

function debugInputLifecycle(
  inputId,
  label
) {
  if (!DEBUG) return;

  const input =
    getDebugInput(
      inputId
    );

  debugText(
    `${label}: node | ` +
    `exists=${!!input} | ` +
    `connected=${!!input && input.isConnected} | ` +
    `active=${describeElement(document.activeElement)}`
  );
}

// ============================================================
// FILE ICON
// ============================================================

function iconForFile(
  file
) {
  const type =
    file.type ||
    '';

  if (
    type.startsWith(
      'image/'
    )
  ) {
    return ICONS.image;
  }

  if (
    type.startsWith(
      'video/'
    )
  ) {
    return ICONS.video;
  }

  if (
    type.startsWith(
      'audio/'
    )
  ) {
    return ICONS.audio;
  }

  return ICONS.file;
}

/**
 * @param {object} config
 * @param {string} config.inputId
 * @param {string} config.fileInputId
 * @param {string} config.stagingId
 * @param {string} [config.replyPreviewId]
 * @param {string} config.sendTextUrl
 * @param {string} config.uploadUrl
 * @param {(content:string, replyToId:number|null) => object|Promise<object>} config.buildTextBody
 * @param {(form: FormData) => void} [config.buildFormExtra]
 * @param {Record<string,string>} [config.uploadHeaders] optional extra headers
 *   for the upload request (the group attachment upload needs the group
 *   protocol header). Absent = no extra headers, exactly as before.
 * @param {(ctx: {file: File, caption: string, isVoice: boolean}) =>
 *   Promise<{file: File, fields: Record<string,string>}>} [config.prepareUpload]
 *   Optional. Called with the plaintext file and caption right before a
 *   file/voice upload; whatever it returns REPLACES them: `file` is
 *   uploaded instead of the original and `fields` are appended as extra
 *   multipart fields (the plaintext caption and voice flag are then NOT
 *   sent). Used by DM to end-to-end encrypt attachments. Omit to keep a
 *   composer (e.g. group chat's) exactly as it was.
 * @param {(ctx: {content: string}) => boolean|Promise<boolean>} [config.stageLongText]
 *   Optional. Called before the text branch whenever the composer has text
 *   to send, with the trimmed text. A hook that returns true must have
 *   staged at least one attachment file for this send (via addFiles); the
 *   composer then clears the input and continues down the attachment path,
 *   so the text is delivered as attachments instead of a text message. Used
 *   by DM to route a message too long for the encrypted text envelope
 *   through the attachment pipeline instead of failing it at the envelope
 *   guard. A hook that returns false (or throws) leaves the send on the
 *   normal text path.
 * @param {(message: object) => void} config.onMessage
 *   Called with the server-confirmed message after a send succeeded.
 *   When optimistic sending is enabled (see onSendStart), the second
 *   argument is the pending-send key that produced this message — the
 *   consumer uses it to swap the pending row for the real one.
 * @param {(preview: object) => string|null} [config.onSendStart]
 *   Optional optimistic-send hook. Called right before a send goes
 *   out, with a description of what is about to be sent
 *   (`{kind, text, files, replyToId}`); must return a unique key (any
 *   truthy value) identifying this pending send, or null/falsy to opt
 *   this send out of optimistic rendering entirely (the composer then
 *   behaves exactly as it did before the hook existed). The consumer
 *   renders its own "sending…" row for that key and, on success or
 *   failure, is told via onMessage's second argument / onSendFailed.
 * @param {(key: string, error: Error|null) => void} [config.onSendFailed]
 *   Optional. Called when a send that started with onSendStart fails,
 *   so the consumer can turn that pending row into a failed state with
 *   a retry affordance. When omitted, failures fall back to a toast.
 * @param {{notifyTyping():void, stop():void}} config.typingEmitter
 * @param {() => boolean} [config.canSend]
 * @param {string} [config.inputAreaId]
 * @param {string} [config.micButtonId]
 * @param {string} [config.recordingBarId]
 * @param {string} [config.recordingTimeId]
 * @param {string} [config.recordingCancelId]
 * @param {string} [config.recordingStopId]
 * @param {string} [config.editPreviewId] Enables edit mode entirely —
 *   only supplied by DM's composer today (see chat/dm.js). Omit to
 *   keep a composer (e.g. group chat's) exactly as it was.
 * @param {(content:string) => object|Promise<object>} [config.buildEditBody]
 *   Same job as buildTextBody, but for the PATCH body of an in-place
 *   edit — no reply_to_id, since a reply target isn't editable.
 * @param {(id:number) => string} [config.editUrlFor] Builds the PATCH
 *   URL for a given message id.
 * @param {(message: object) => void} [config.onEdit] Called with the
 *   server's updated message after a successful edit. Deliberately
 *   separate from onMessage: onMessage's callers (e.g. addDmMessage)
 *   dedupe by id and would silently no-op for a message id already
 *   in the cache.
 * @param {() => void} [config.onEditLast] Called when ArrowUp is
 *   pressed in an EMPTY input while not already editing — the caller
 *   decides which message (if any) is the "last editable" one and
 *   starts the edit via setEditMessage().
 * @param {(item: object, message: object) => void} [config.onUploaded]
 *   Called with the staged file and the server's message after a
 *   successful upload, BEFORE onMessage. The consumer can remember
 *   the sent file on this device (see media/attachment-cache.js) so
 *   the echo render that follows — and every later reopen — never has
 *   to re-download it from the server. Optional and best-effort: an
 *   absent or throwing hook leaves the send untouched.
 */
export function createComposer(
  config
) {
  const {
    inputId,
    fileInputId,
    stagingId,
    replyPreviewId,
    sendTextUrl,
    uploadUrl,
    buildTextBody,
    buildFormExtra,
    prepareUpload,
    uploadHeaders,
    stageLongText,
    onMessage,
    onSendStart,
    onSendFailed,
    onUploaded,
    typingEmitter,
    canSend = () => true,
    inputAreaId,
    micButtonId,
    recordingBarId,
    recordingTimeId,
    recordingCancelId,
    recordingStopId,
    editPreviewId,
    buildEditBody,
    editUrlFor,
    onEdit,
    onEditLast,
  } = config;

  let staged = [];

  let currentReply =
    null;

  // Non-null while an existing message is being edited (see
  // setEditMessage/cancelEdit below): { id }. Mutually exclusive
  // with currentReply — entering one clears the other.
  let currentEdit =
    null;

  // ----------------------------------------------------------
  // Client-side spam guard
  // ----------------------------------------------------------
  // A normal user presses Enter every few seconds; someone typing word
  // by word fires sub-second Enters and, worse, the refused ones leave
  // fragments behind that pile into one ever-growing message (the old
  // text-key dedup did exactly that). Two independent triggers cover
  // both flavours:
  //
  //  - IN-FLIGHT: SPAM_MAX_INFLIGHT text sends still on the wire mark
  //    a pile-up. This is the primary trigger: it bounds how many
  //    pending rows spam can create no matter how fast the server is,
  //    and it is the one that matters on real networks, where a send
  //    takes a round trip.
  //  - STREAK: SPAM_MAX_FAST consecutive sends less than
  //    SPAM_FAST_GAP_MS apart mark a burst. Backstop for a server so
  //    fast that sends never overlap in flight.
  //
  // Either trigger refuses the send with a toast and blocks sends for
  // about a second; the server's rate limiter enforces the same rule
  // one round-trip later. A gap above the threshold resets the streak,
  // so a 2-3 second cadence (fast but legitimate) is never affected.
  // The thresholds are deliberately generous: interactive flows that
  // wait for each send to land (send, confirm, edit, attach-and-send)
  // still produce runs of a handful of quick sends, and none of those
  // may ever be blocked — only unbounded spam is.
  const SPAM_FAST_GAP_MS = 1200;
  const SPAM_MAX_FAST = 10;
  // Must stay above any legitimate concurrency: two tabs sending in
  // parallel (F9 web-locks) fire 6 concurrent sends each, and the
  // guard exists to bound unbounded pile-up, not to refuse those.
  const SPAM_MAX_INFLIGHT = 10;
  const SPAM_COOLDOWN_MS = 1000;

  let lastSendAt = 0;
  let fastSendStreak = 0;
  let spamCooldownUntil = 0;
  let inflightTextSends = 0;

  // Edit submissions are serialized per message: the input still shows
  // the OLD text while the PATCH is in flight, so a second Send click on
  // the same edit would PATCH the same message twice.
  let editingInFlight =
    null;

  // One "claim staged files + run the long-text routing hook" step at a
  // time across concurrent sends. Claiming is what stops two concurrent
  // sends from uploading the SAME staged file twice (the bug this queue
  // prevents); only that step is serialized — the uploads themselves,
  // which are the slow part, still run in parallel.
  let sendClaimQueue =
    Promise.resolve();

  // ==========================================================
  // OPTIMISTIC SENDS (pending-send bookkeeping)
  // ==========================================================
  //
  // When the consumer supplies onSendStart (see config above), a send
  // gets a pending key BEFORE anything goes on the wire: the consumer
  // can put an optimistic "sending…" row in the message list
  // immediately instead of waiting for the server round-trip. This map
  // is the composer-side half of that handshake:
  //
  //   beginPendingSend(preview) -> key        (before the network)
  //   onMessage(message, key)                  (success; consumer
  //                                             swaps the pending row
  //                                             for the real message)
  //   onSendFailed(key, error)                 (failure; consumer
  //                                             shows retry)
  //   retryPendingSend(key)                    (user pressed retry)
  //
  // Entries live until their send settles. A send that never settles
  // (page closed) just drops its entry — nothing is persisted, and the
  // server never received anything, so dropping it is correct.

  const pendingSends = new Map();

  /**
   * Registers a pending send and asks the consumer to draw its
   * optimistic row. Returns the key the consumer handed back (or null
   * when optimistic sending is not wired up / the hook threw — in both
   * cases the send proceeds exactly as if the hook did not exist).
   */
  function beginPendingSend(preview) {
    if (typeof onSendStart !== 'function') {
      return null;
    }

    let key = null;

    try {
      key = onSendStart(preview) || null;
    } catch (e) {
      // The optimistic layer must never break an actual send.
      debugText(
        `onSendStart threw, falling back to non-optimistic send: ${
          e?.message || String(e)
        }`
      );
      return null;
    }

    if (key == null) {
      return null;
    }

    pendingSends.set(key, {
      key,
      kind: preview?.kind || 'text',
      text: preview?.text ?? '',
      files: Array.isArray(preview?.files)
        ? preview.files.slice()
        : [],
      replyToId: preview?.replyToId ?? null,
      status: 'pending',
    });

    return key;
  }

  /** The send settled: drop the entry, no failure state left behind. */
  function completePendingSend(key) {
    pendingSends.delete(key);
  }

  /**
   * Marks a pending send failed and tells the consumer (whose row
   * becomes a "send failed — retry" row). Without an onSendFailed
   * handler there is no pending row to fail — fall back to the toast
   * the synchronous send paths used to show.
   */
  function failPendingSend(key, error) {
    const entry =
      key != null ? pendingSends.get(key) : null;

    if (!entry) {
      return;
    }

    entry.status = 'failed';
    entry.error = error || null;

    if (typeof onSendFailed === 'function') {
      try {
        onSendFailed(key, error || null);
      } catch (e) {
        debugText(
          `onSendFailed threw: ${e?.message || String(e)}`
        );
      }
    }
  }

  /**
   * Re-runs a FAILED pending send with the exact payload that failed
   * (text + reply target for text; the staged File for attachments and
   * voice, re-encrypted via the same prepareUpload hook). Returns
   * true when a retry was actually started.
   */
  async function retryPendingSend(key) {
    const entry =
      pendingSends.get(key);

    if (!entry || entry.status !== 'failed') {
      return false;
    }

    entry.status = 'pending';
    entry.error = null;

    try {
      if (entry.kind === 'text') {
        await retryTextSend(entry);
        return true;
      }

      return await retryFileSend(entry);
    } catch (e) {
      // The text path can throw before any network call; the file
      // path's upload failure already failed the entry inside
      // uploadStagedFile()'s catch, so only fail rows still pending.
      if (entry.status === 'pending') {
        failPendingSend(key, e);
      }
      return false;
    }
  }

  async function retryTextSend(entry) {
    const textBody =
      await buildTextBody(
        entry.text,
        entry.replyToId
      );

    const message =
      await api(
        sendTextUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type':
              'application/json',
          },
          body:
            JSON.stringify({
              ...textBody,
              reply_to_id:
                entry.replyToId,
            }),
        }
      );

    completePendingSend(
      entry.key
    );
    onMessage(
      message,
      entry.key
    );
  }

  async function retryFileSend(entry) {
    const file =
      entry.files[0];

    if (!file || !file.file) {
      throw new Error(
        'Nothing left to retry — the file is gone'
      );
    }

    // Same staged-item shape uploadStagedFile() expects, so the retry
    // reuses the exact upload path (prepareUpload re-encrypts, progress
    // bookkeeping is harmless on a detached item). The pending key is
    // passed through so a failure marks THIS pending row failed
    // (failPendingSend runs inside uploadStagedFile's catch).
    const item = {
      file: file.file,
      key: `retry-${entry.key}`,
      status: 'uploading',
      progress: 0,
      error: null,
    };

    const result =
      await uploadStagedFile(
        item,
        entry.kind === 'attachment'
          ? entry.text
          : '',
        entry.replyToId,
        entry.key,
        entry.kind === 'voice'
      );

    if (result && result.ok) {
      completePendingSend(
        entry.key
      );
    }
    // Failure path: uploadStagedFile already called
    // failPendingSend(key, error) — rethrowing here would fail the
    // pending row twice, so just stop.
  }

  // Retry a FAILED staged upload from its staging chip. Ordinary
  // attachments have no pending chat row (the chip IS their
  // progress/failure surface), so this is their retry path. It re-runs
  // the SAME upload with the SAME caption/reply the original send had
  // (recorded on the staged item at claim time) — whatever the composer
  // holds now must not leak into a retry.
  function retryStagedUpload(
    key
  ) {
    const item =
      staged.find(
        (i) =>
          i.key ===
          key
      );

    if (
      !item ||
      item.status !==
        'error'
    ) {
      return;
    }

    item.status =
      'uploading';

    item.progress =
      0;

    item.error =
      null;

    renderStaging();

    uploadStagedFile(
      item,
      item.retryCaption ??
        '',
      item.retryReplyToId ??
        null,
      // No pending row for attachments — the chip itself is the
      // failure surface, and uploadStagedFile re-toasts on failure.
      null
    ).then(
      (result) => {
        if (
          result &&
          result.ok
        ) {
          staged =
            staged.filter(
              (i) =>
                i.key !==
                key
            );
        }

        // Failure: uploadStagedFile already flipped the chip to the
        // error state and toasted it — just re-render.
        renderStaging();
      }
    );
  }

  // ==========================================================
  // INPUT
  // ==========================================================

  function getInput() {
    return document.getElementById(
      inputId
    );
  }

  function getStagingEl() {
    return document.getElementById(
      stagingId
    );
  }

  // ==========================================================
  // INPUT DEBUG LISTENERS
  // ==========================================================

  function wireInputDebug() {
    const input =
      getInput();

    if (!input) {
      debug(
        'wireInputDebug: input NOT FOUND',
        {
          inputId
        }
      );

      return;
    }

    if (
      input.__composerDebugWired
    ) {
      debug(
        'wireInputDebug: already attached',
        {
          inputId
        }
      );

      return;
    }

    input.__composerDebugWired =
      true;

    debugText(
      `wireInputDebug: attached | input=${describeElement(input)}`
    );

    input.addEventListener(
      'focus',
      () => {
        debugInputState(
          inputId,
          'EVENT focus'
        );
      }
    );

    input.addEventListener(
      'blur',
      e => {
        const related =
          e.relatedTarget;

        debugText(
          `EVENT blur | ` +
          `related=${describeElement(related)} | ` +
          `activeAfterBlur=${describeElement(document.activeElement)}`
        );
      }
    );

    input.addEventListener(
      'keydown',
      e => {
        debugText(
          `EVENT keydown | ` +
          `key=${JSON.stringify(e.key)} | ` +
          `code=${JSON.stringify(e.code)} | ` +
          `keyCode=${e.keyCode} | ` +
          `which=${e.which} | ` +
          `shift=${e.shiftKey} | ` +
          `ctrl=${e.ctrlKey} | ` +
          `alt=${e.altKey} | ` +
          `meta=${e.metaKey} | ` +
          `composing=${e.isComposing} | ` +
          `repeat=${e.repeat} | ` +
          `defaultPrevented=${e.defaultPrevented}`
        );
      },
      true
    );

    input.addEventListener(
      'keyup',
      e => {
        debugText(
          `EVENT keyup | ` +
          `key=${JSON.stringify(e.key)} | ` +
          `code=${JSON.stringify(e.code)} | ` +
          `keyCode=${e.keyCode} | ` +
          `which=${e.which} | ` +
          `shift=${e.shiftKey} | ` +
          `composing=${e.isComposing} | ` +
          `defaultPrevented=${e.defaultPrevented}`
        );
      },
      true
    );

    input.addEventListener(
      'beforeinput',
      e => {
        debugText(
          `EVENT beforeinput | ` +
          `type=${JSON.stringify(e.inputType)} | ` +
          `data=${JSON.stringify(e.data)} | ` +
          `shift=${e.shiftKey} | ` +
          `defaultPrevented=${e.defaultPrevented}`
        );
      },
      true
    );

    input.addEventListener(
      'input',
      () => {
        debugInputState(
          inputId,
          'EVENT input'
        );
      }
    );

    input.addEventListener(
      'compositionstart',
      () => {
        debugText(
          'EVENT compositionstart'
        );
      }
    );

    input.addEventListener(
      'compositionend',
      () => {
        debugText(
          'EVENT compositionend'
        );
      }
    );
  }

  // ==========================================================
  // SEND BUTTON
  // ==========================================================
  //
  // IMPORTANT:
  //
  // A normal button tap causes the browser/WebView to focus the
  // button before firing click.
  //
  // That causes:
  //
  //   textarea
  //       ↓
  //   blur
  //       ↓
  //   button focus
  //       ↓
  //   keyboard closes
  //       ↓
  //   click
  //
  // We prevent the default pointerdown action instead.
  //
  // This keeps the textarea focused while the click event still
  // fires normally and the existing send handler continues to work.
  // ==========================================================

  function wireSendButton() {
    const buttons =
      document.querySelectorAll(
        '.btn-send'
      );

    if (
      buttons.length === 0
    ) {
      debugText(
        'SEND BUTTON: no .btn-send found'
      );

      return;
    }

    buttons.forEach(
      button => {
        if (
          button.__composerSendButtonWired
        ) {
          return;
        }

        button.__composerSendButtonWired =
          true;

        button.addEventListener(
          'pointerdown',
          e => {
            debugText(
              `SEND BUTTON pointerdown | ` +
              `pointerType=${e.pointerType} | ` +
              `button=${e.button} | ` +
              `activeBefore=${describeElement(document.activeElement)}`
            );

            e.preventDefault();

            debugText(
              `SEND BUTTON pointerdown prevented | ` +
              `defaultPrevented=${e.defaultPrevented} | ` +
              `activeAfter=${describeElement(document.activeElement)}`
            );
          }
        );

        button.addEventListener(
          'focus',
          () => {
            debugText(
              `SEND BUTTON FOCUS | button=${describeElement(button)}`
            );
          },
          true
        );

        button.addEventListener(
          'click',
          e => {
            debugText(
              `SEND BUTTON CLICK | ` +
              `detail=${e.detail} | ` +
              `trusted=${e.isTrusted} | ` +
              `active=${describeElement(document.activeElement)}`
            );
          },
          true
        );
      }
    );

    debugText(
      `SEND BUTTON: wired | count=${buttons.length}`
    );
  }

  // ==========================================================
  // STAGING UI
  // ==========================================================

  function renderStaging() {
    const el =
      getStagingEl();

    if (!el) return;

    if (
      staged.length === 0
    ) {
      el.innerHTML = '';

      el.classList.remove(
        'active'
      );

      return;
    }

    el.classList.add(
      'active'
    );

    el.innerHTML =
      staged
        .map(
          item => `
      <div
        class="attach-chip${item.status === 'error' ? ' error' : ''}${item.status === 'uploading' ? ' uploading' : ''}"
        id="attach-chip-${item.key}"
      >
        <span class="attach-chip-icon">
          ${iconForFile(item.file)}
        </span>

        <div class="attach-chip-info">
          <span
            class="attach-chip-name"
            title="${escapeHtml(item.file.name)}"
          >
            ${escapeHtml(item.file.name)}
          </span>

          <span class="attach-chip-meta">
            ${
              item.status === 'error'
                ? escapeHtml(
                    item.error ||
                      'Failed'
                  )
                : formatBytes(
                    item.file.size
                  )
            }
          </span>
        </div>

        ${
          item.status === 'uploading'
            ? `
              <div class="attach-chip-progress">
                <div
                  class="attach-chip-progress-fill"
                  data-progress="${item.progress || 0}"
                ></div>
              </div>

              <button
                type="button"
                class="attach-chip-remove"
                title="${t('chat.composer.cancel_upload')}"
                aria-label="${t('chat.composer.cancel_upload')}"
                data-action="composer-cancel-upload"
                data-staging-id="${stagingId}"
                data-key="${item.key}"
              >
                ${ICONS.close}
              </button>
            `
            : item.status === 'error'
            ? `
              <button
                type="button"
                class="attach-chip-retry"
                title="${t('chat.composer.retry_upload')}"
                aria-label="${t('chat.composer.retry_upload')}"
                data-action="composer-retry-upload"
                data-staging-id="${stagingId}"
                data-key="${item.key}"
              >
                ${ICONS.reset}
              </button>

              <button
                type="button"
                class="attach-chip-remove"
                title="${t('files.remove')}"
                data-action="composer-attach-remove"
                data-staging-id="${stagingId}"
                data-key="${item.key}"
              >
                ${ICONS.close}
              </button>
            `
            : `
              <button
                type="button"
                class="attach-chip-remove"
                title="${t('files.remove')}"
                data-action="composer-attach-remove"
                data-staging-id="${stagingId}"
                data-key="${item.key}"
              >
                ${ICONS.close}
              </button>
            `
        }
      </div>
    `
        )
        .join('');
    applyDynamicVars(el);
  }

  function setChipProgress(
    key,
    percent
  ) {
    const chip =
      document.getElementById(
        `attach-chip-${key}`
      );

    if (!chip) return;

    const fill =
      chip.querySelector(
        '.attach-chip-progress-fill'
      );

    if (fill) {
      fill.style.width =
        `${percent}%`;
    }
  }

  function addFiles(
    fileList
  ) {
    const files =
      Array.from(
        fileList || []
      );

    if (
      files.length === 0
    ) {
      return;
    }

    files.forEach(
      file => {
        staged.push({
          key:
            String(
              ++chipSeq
            ),

          file,

          status:
            'pending',

          progress:
            0,

          error:
            null
        });
      }
    );

    renderStaging();
  }

  function removeFile(
    key
  ) {
    staged =
      staged.filter(
        item =>
          item.key !==
          key
      );

    renderStaging();
  }

  composerInstances.set(stagingId, { removeFile, cancelUpload, retryStagedUpload, clearReply, cancelEdit });

  function cancelUpload(
    key
  ) {
    const item =
      staged.find(
        i =>
          i.key ===
          key
      );

    if (
      !item ||
      item.status !==
        'uploading'
    ) {
      return;
    }

    item.cancelledByUser =
      true;

    if (item.cancel) {
      item.cancel();
    }

    staged =
      staged.filter(
        i =>
          i.key !==
          key
      );

    renderStaging();
  }

  function clearStaged() {
    staged = [];

    renderStaging();
  }

  // ==========================================================
  // REPLY PREVIEW
  // ==========================================================

  function getReplyPreviewEl() {
    return replyPreviewId
      ? document.getElementById(
          replyPreviewId
        )
      : null;
  }

  function replyPreviewText(
    reply
  ) {
    if (reply.content) {
      return escapeHtml(
        reply.content
      );
    }

    if (reply.hasAttachment) {
      const mime =
        reply.attachmentMime ||
        '';

      const kind =
        reply.isVoiceMessage
          ? t('chat.messages.kind_voice')
          : mime.startsWith(
              'image/'
            )
            ? t('chat.messages.kind_photo')
            : mime.startsWith(
                'video/'
              )
              ? t('chat.messages.kind_video')
              : mime.startsWith(
                  'audio/'
                )
                ? t('chat.messages.kind_audio')
                : (
                    reply.attachmentName ||
                    t('chat.messages.kind_attachment')
                  );

      return escapeHtml(
        kind
      );
    }

    return '';
  }

  function renderReplyPreview() {
    const el =
      getReplyPreviewEl();

    if (!el) return;

    if (!currentReply) {
      el.innerHTML = '';

      el.classList.remove(
        'active'
      );

      return;
    }

    el.classList.add(
      'active'
    );

    el.innerHTML = `
      <div class="reply-preview-icon">
        ${ICONS.reply}
      </div>

      <div class="reply-preview-body">
        <div class="reply-preview-name">
          ${t('chat.composer.replying_to', { name: `<bdi>${escapeHtml(
            currentReply.username
          )}</bdi>` })}
        </div>

        <div
          class="reply-preview-text"
          dir="auto"
        >
          ${replyPreviewText(
            currentReply
          )}
        </div>
      </div>

      <button
        type="button"
        class="reply-preview-close"
        title="${t('chat.composer.cancel_reply')}"
        data-action="composer-reply-close"
        data-staging-id="${stagingId}"
      >
        ${ICONS.close}
      </button>
    `;
  }

  function setReplyTo(
    replyPreview
  ) {
    debug(
      'setReplyTo',
      {
        replyId:
          replyPreview?.id
      }
    );

    // Replying and editing are mutually exclusive states of the same
    // composer — starting one cancels the other.
    if (currentEdit) {
      cancelEdit();
    }

    currentReply =
      replyPreview;

    renderReplyPreview();

    const input =
      getInput();

    if (input) {
      input.focus({
        preventScroll:
          true
      });
    }
  }

  function clearReply() {
    debug(
      'clearReply'
    );

    currentReply =
      null;

    renderReplyPreview();
  }

  /**
   * The reply target currently shown (null when none). Read-only
   * accessor for the session draft store (R3.1): leaving a
   * conversation snapshots it together with the input's value so a
   * reopen can put both back.
   */
  function getReplyPreview() {
    return currentReply;
  }

  // ==========================================================
  // EDIT MODE
  // ==========================================================
  //
  // Only wired up when the caller supplies editPreviewId/
  // buildEditBody/editUrlFor (today: DM's composer only — see
  // chat/dm.js). Without them setEditMessage() is a no-op, so a
  // composer that never passes these config keys (group chat's)
  // behaves exactly as it did before edit mode existed.

  function getEditPreviewEl() {
    return editPreviewId
      ? document.getElementById(
          editPreviewId
        )
      : null;
  }

  function getComposerWrapperEl() {
    const input =
      getInput();

    return input
      ? input.closest(
          '.composer-wrapper'
        )
      : null;
  }

  function renderEditPreview() {
    const el =
      getEditPreviewEl();

    if (!el) return;

    if (!currentEdit) {
      el.innerHTML = '';

      el.classList.remove(
        'active'
      );

      return;
    }

    el.classList.add(
      'active'
    );

    // Deliberately reuses the reply-preview-* classes (same bar,
    // icon, body and close-button styling) — this is the same kind
    // of "composer is doing something with an existing message"
    // affordance as the reply preview, just with a different icon/
    // label, not a second implementation of it.
    el.innerHTML = `
      <div class="reply-preview-icon">
        ${ICONS.edit}
      </div>

      <div class="reply-preview-body">
        <div class="reply-preview-name">
          ${t('chat.composer.editing')}
        </div>
      </div>

      <button
        type="button"
        class="reply-preview-close"
        title="${t('chat.composer.cancel_edit')}"
        data-action="composer-edit-close"
        data-staging-id="${stagingId}"
      >
        ${ICONS.close}
      </button>
    `;
  }

  // Disables attaching/recording while editing: editing is
  // restricted to plain text (see dm.controller.js's editMessage),
  // so nothing staged or recorded here could ever be sent anyway.
  function setAttachDisabled(
    disabled
  ) {
    const fileInput =
      fileInputId
        ? document.getElementById(
            fileInputId
          )
        : null;

    if (fileInput) {
      fileInput.disabled =
        disabled;
    }

    const {
      micBtn
    } =
      getRecordingEls();

    if (micBtn) {
      micBtn.disabled =
        disabled;
    }
  }

  function setEditMessage(
    msg
  ) {
    // Composer wasn't configured for edit mode (e.g. group chat) —
    // do nothing rather than half-enter a broken state.
    if (
      !editPreviewId ||
      !buildEditBody ||
      !editUrlFor
    ) {
      return;
    }

    debug(
      'setEditMessage',
      {
        id: msg?.id
      }
    );

    if (currentReply) {
      clearReply();
    }

    currentEdit = {
      id: msg.id
    };

    const input =
      getInput();

    if (input) {
      input.value =
        msg.content ||
        '';

      autoGrow();
    }

    renderEditPreview();

    const wrapper =
      getComposerWrapperEl();

    if (wrapper) {
      wrapper.classList.add(
        'is-editing'
      );
    }

    setAttachDisabled(
      true
    );

    if (input) {
      input.focus({
        preventScroll:
          true
      });

      const len =
        input.value.length;

      try {
        input.setSelectionRange(
          len,
          len
        );
      } catch {
        // Ignore — non-fatal if the browser refuses on this input
        // state, caret position is a nicety here, not a requirement.
      }
    }
  }

  // Leaves edit mode WITHOUT sending anything and WITHOUT restoring
  // the message's original text — the composer goes back to its
  // normal, empty state exactly like canceling a reply does.
  function cancelEdit() {
    debug(
      'cancelEdit'
    );

    currentEdit =
      null;

    renderEditPreview();

    const wrapper =
      getComposerWrapperEl();

    if (wrapper) {
      wrapper.classList.remove(
        'is-editing'
      );
    }

    setAttachDisabled(
      false
    );

    const input =
      getInput();

    if (input) {
      input.value =
        '';

      clearBidiCaretState();

      resetTextareaHeight();
    }
  }

  // ==========================================================
  // TEXTAREA
  // ==========================================================

  function autoGrow() {
    const el =
      getInput();

    if (!el) return;

    el.style.height =
      'auto';

    const next =
      Math.min(
        el.scrollHeight,
        MAX_TEXTAREA_HEIGHT
      );

    el.style.height =
      `${next}px`;

    el.style.overflowY =
      el.scrollHeight >
      MAX_TEXTAREA_HEIGHT
        ? 'auto'
        : 'hidden';
  }

  function resetTextareaHeight() {
    const el =
      getInput();

    if (!el) return;

    el.style.height =
      'auto';

    el.style.overflowY =
      'hidden';
  }

  /**
   * Programmatic value setter (roadmap R3.1, draft restore). Same
   * treatment as any other programmatic text change — bidi caret
   * state cleared, height re-grown — but deliberately NO 'input'
   * event dispatch: that would run the typing emitter and tell the
   * peer "…is typing…" while nothing is being typed.
   */
  function setInputText(
    text
  ) {
    const el =
      getInput();

    if (!el) return;

    el.value =
      text != null ? String(text) : '';

    clearBidiCaretState();

    autoGrow();
  }

  // ==========================================================
  // BIDIRECTIONAL TEXT / CARET
  // ==========================================================
  //
  // IMPORTANT:
  //
  // `dir="auto"` gives the textarea paragraph-aware bidi
  // behavior, but it does NOT give JavaScript a visual caret
  // navigation model.
  //
  // bidi-js gives us the Unicode Bidirectional Algorithm's
  // resolved embedding levels and visual reorder segments.
  //
  // We use those to build:
  //
  //   visual caret position
  //          ↓
  //   logical selectionStart
  //
  // This means ArrowLeft / ArrowRight can follow the visual
  // direction of mixed RTL/LTR text instead of blindly doing:
  //
  //   position - 1
  //   position + 1
  //
  // The actual textarea value ALWAYS remains in logical order.
  //
  // Example:
  //
  //   hello سلام
  //
  // remains exactly:
  //
  //   h e l l o [space] س ل ا م
  //
  // while caret navigation follows the visual bidi runs.
  //
  // ==========================================================

  /*
   * The current visual caret slot.
   *
   * A logical caret position can occur more than once in a visual
   * caret map because the two sides of an RTL/LTR run boundary
   * can correspond to the same logical boundary.
   *
   * Keeping the visual slot lets us preserve that "affinity"
   * between consecutive ArrowLeft / ArrowRight presses.
   */
  let bidiCaretState =
    null;

  function getBidiLevels(
    text
  ) {
    if (!text) {
      return null;
    }

    try {
      return bidi.getEmbeddingLevels(
        text,
        'ltr'
      );
    } catch (e) {
      debugText(
        `BIDI: getEmbeddingLevels failed | ${e?.message || String(e)}`
      );

      return null;
    }
  }

  function getDirectionAtPosition(
    text,
    position
  ) {
    if (!text) {
      return 'ltr';
    }

    const result =
      getBidiLevels(
        text
      );

    if (
      !result ||
      !result.levels ||
      result.levels.length === 0
    ) {
      return 'ltr';
    }

    const index =
      Math.max(
        0,
        Math.min(
          position,
          result.levels.length - 1
        )
      );

    const level =
      result.levels[index];

    return level % 2 === 1
      ? 'rtl'
      : 'ltr';
  }

  function getParagraphDirection(
    text
  ) {
    if (!text) {
      return 'ltr';
    }

    const result =
      getBidiLevels(
        text
      );

    if (
      !result ||
      !result.paragraphs ||
      result.paragraphs.length === 0
    ) {
      return 'ltr';
    }

    return result.paragraphs[0].level % 2
      ? 'rtl'
      : 'ltr';
  }

  /**
   * Reverse an array range in-place.
   *
   * bidi-js returns reorder segments as inclusive ranges.
   */
  function reverseArrayRange(
    array,
    start,
    end
  ) {
    while (
      start < end
    ) {
      const tmp =
        array[start];

      array[start] =
        array[end];

      array[end] =
        tmp;

      start++;
      end--;
    }
  }

  /**
   * Build the visual order of logical character indices.
   *
   * Example:
   *
   * logical:
   *
   *   abc سلام
   *
   * visual indices become something like:
   *
   *   0 1 2 3 7 6 5 4
   *
   * The actual values depend on the resolved bidi levels.
   */
  function getVisualCharacterOrder(
    text,
    embeddingLevels
  ) {
    if (
      !text ||
      !embeddingLevels ||
      !embeddingLevels.levels
    ) {
      return [];
    }

    const order =
      Array.from(
        {
          length:
            text.length
        },
        (_, index) =>
          index
      );

    try {
      const segments =
        bidi.getReorderSegments(
          text,
          embeddingLevels
        );

      if (
        Array.isArray(
          segments
        )
      ) {
        for (
          const segment
          of segments
        ) {
          if (
            !Array.isArray(
              segment
            ) ||
            segment.length < 2
          ) {
            continue;
          }

          const start =
            Math.max(
              0,
              segment[0]
            );

          const end =
            Math.min(
              order.length - 1,
              segment[1]
            );

          if (
            start <= end
          ) {
            reverseArrayRange(
              order,
              start,
              end
            );
          }
        }
      }

      return order;

    } catch (e) {
      debugText(
        `BIDI: getReorderSegments failed | ${e?.message || String(e)}`
      );

      /*
       * Safe fallback:
       *
       * If bidi-js cannot calculate the visual order, return
       * logical order so the textarea remains usable.
       */
      return order;
    }
  }

  /**
   * Build the visual sequence of logical caret positions.
   *
   * A character has two logical boundaries:
   *
   * LTR character at index i:
   *
   *   left = i
   *   right = i + 1
   *
   * RTL character at index i:
   *
   *   left = i + 1
   *   right = i
   *
   * Therefore the visual caret sequence can contain duplicate
   * logical positions at bidi run boundaries. That is intentional.
   */
  function buildVisualCaretMap(
    text
  ) {
    const empty =
      {
        positions: [],
        visualCharacters: [],
        embeddingLevels: null
      };

    if (!text) {
      return empty;
    }

    const embeddingLevels =
      getBidiLevels(
        text
      );

    if (
      !embeddingLevels ||
      !embeddingLevels.levels
    ) {
      return empty;
    }

    const visualCharacters =
      getVisualCharacterOrder(
        text,
        embeddingLevels
      );

    if (
      visualCharacters.length ===
      0
    ) {
      return {
        positions:
          [0],
        visualCharacters,
        embeddingLevels
      };
    }

    const positions =
      [];

    for (
      const logicalIndex
      of visualCharacters
    ) {
      const level =
        embeddingLevels.levels[
          logicalIndex
        ] ?? 0;

      if (
        level % 2 ===
        1
      ) {
        /*
         * RTL character:
         *
         * visual left side  = logical index + 1
         * visual right side = logical index
         */
        positions.push(
          logicalIndex + 1
        );
      } else {
        /*
         * LTR character:
         *
         * visual left side  = logical index
         * visual right side = logical index + 1
         */
        positions.push(
          logicalIndex
        );
      }
    }

    /*
     * Add the final visual boundary.
     *
     * The right side of the final visual character is the last
     * caret boundary in visual order.
     */
    const finalLogicalIndex =
      visualCharacters[
        visualCharacters.length - 1
      ];

    const finalLevel =
      embeddingLevels.levels[
        finalLogicalIndex
      ] ?? 0;

    positions.push(
      finalLevel % 2 === 1
        ? finalLogicalIndex
        : finalLogicalIndex + 1
    );

    return {
      positions,
      visualCharacters,
      embeddingLevels
    };
  }

  /**
   * Find all visual slots representing one logical caret position.
   */
  function findVisualCaretSlots(
    positions,
    logicalPosition
  ) {
    const slots =
      [];

    for (
      let i = 0;
      i < positions.length;
      i++
    ) {
      if (
        positions[i] ===
        logicalPosition
      ) {
        slots.push(i);
      }
    }

    return slots;
  }

  /**
   * Find the most sensible visual slot for a logical caret
   * when we don't have previous visual-affinity information.
   *
   * For an LTR paragraph we prefer the first occurrence.
   * For an RTL paragraph we prefer the last occurrence.
   *
   * This only matters at bidi run boundaries where the same
   * logical boundary can have two visual representations.
   */
  function findCanonicalVisualCaretSlot(
    positions,
    logicalPosition,
    paragraphDirection
  ) {
    const slots =
      findVisualCaretSlots(
        positions,
        logicalPosition
      );

    if (
      slots.length === 0
    ) {
      return -1;
    }

    if (
      paragraphDirection ===
      'rtl'
    ) {
      return slots[
        slots.length - 1
      ];
    }

    return slots[0];
  }

  /**
   * Find the visual caret slot matching the current textarea
   * selection.
   */
  function resolveCurrentVisualCaretSlot(
    text,
    logicalPosition,
    positions
  ) {
    if (
      bidiCaretState &&
      bidiCaretState.text ===
        text &&
      bidiCaretState.logicalPosition ===
        logicalPosition &&
      bidiCaretState.visualSlot >= 0 &&
      bidiCaretState.visualSlot <
        positions.length &&
      positions[
        bidiCaretState.visualSlot
      ] === logicalPosition
    ) {
      return bidiCaretState.visualSlot;
    }

    return findCanonicalVisualCaretSlot(
      positions,
      logicalPosition,
      getParagraphDirection(
        text
      )
    );
  }

  /**
   * Store caret affinity.
   */
  function setBidiCaretState(
    text,
    logicalPosition,
    visualSlot
  ) {
    bidiCaretState = {
      text,
      logicalPosition,
      visualSlot
    };
  }

  /**
   * Clear bidi caret affinity.
   *
   * Used when the user makes a mouse/touch selection or when
   * the text node changes independently of our caret navigation.
   */
  function clearBidiCaretState() {
    bidiCaretState =
      null;
  }

  /**
   * Move the caret according to the visual bidi order.
   *
   * IMPORTANT:
   *
   * This function does NOT modify the text.
   * It only changes selectionStart/selectionEnd.
   */
  function moveCaretVisually(
    direction
  ) {
    const el =
      getInput();

    if (!el) {
      return false;
    }

    if (
      el.selectionStart ===
        null ||
      el.selectionEnd ===
        null
    ) {
      return false;
    }

    /*
     * Never override normal selection movement.
     *
     * If something is selected, native browser behavior should
     * handle ArrowLeft/ArrowRight.
     */
    if (
      el.selectionStart !==
      el.selectionEnd
    ) {
      clearBidiCaretState();

      return false;
    }

    const text =
      el.value;

    /*
     * Empty input has no bidi map.
     */
    if (!text) {
      clearBidiCaretState();

      return false;
    }

    const logicalPosition =
      el.selectionStart;

    const model =
      buildVisualCaretMap(
        text
      );

    const positions =
      model.positions;

    if (
      positions.length ===
      0
    ) {
      return false;
    }

    let currentSlot =
      resolveCurrentVisualCaretSlot(
        text,
        logicalPosition,
        positions
      );

    if (
      currentSlot < 0
    ) {
      return false;
    }

    /*
     * Visual movement:
     *
     * ArrowLeft  => previous visual caret slot
     * ArrowRight => next visual caret slot
     *
     * This intentionally does NOT assume logicalPosition ± 1.
     */
    const nextSlot =
      direction ===
      'left'
        ? currentSlot - 1
        : currentSlot + 1;

    if (
      nextSlot < 0 ||
      nextSlot >=
        positions.length
    ) {
      return false;
    }

    const nextLogicalPosition =
      positions[
        nextSlot
      ];

    /*
     * If moving one visual slot lands on the exact same logical
     * position, continue through the visual map until we reach
     * another logical position.
     *
     * This handles duplicated boundaries at bidi run edges.
     */
    let resolvedSlot =
      nextSlot;

    while (
      resolvedSlot >= 0 &&
      resolvedSlot <
        positions.length &&
      positions[
        resolvedSlot
      ] === logicalPosition
    ) {
      resolvedSlot +=
        direction ===
        'left'
          ? -1
          : 1;
    }

    if (
      resolvedSlot < 0 ||
      resolvedSlot >=
        positions.length
    ) {
      return false;
    }

    const resolvedPosition =
      positions[
        resolvedSlot
      ];

    if (
      resolvedPosition ===
      logicalPosition
    ) {
      return false;
    }

    try {
      el.setSelectionRange(
        resolvedPosition,
        resolvedPosition
      );

      setBidiCaretState(
        text,
        resolvedPosition,
        resolvedSlot
      );

      debugText(
        `BIDI CARET MOVE | ` +
        `direction=${direction} | ` +
        `logical=${logicalPosition} -> ${resolvedPosition} | ` +
        `visualSlot=${currentSlot} -> ${resolvedSlot}`
      );

      return true;

    } catch (e) {
      debugText(
        `BIDI CARET MOVE failed | ${e?.message || String(e)}`
      );

      return false;
    }
  }

  /**
   * Rebuild the bidi state after text input.
   *
   * We intentionally preserve the logical selection produced by
   * the browser. The visual-affinity model is only used for the
   * next ArrowLeft / ArrowRight operation.
   */
  function handleBidiInput() {
    const el =
      getInput();

    if (!el) {
      return;
    }

    const start =
      el.selectionStart ?? 0;

    const end =
      el.selectionEnd ?? start;

    const text =
      el.value;

    applyBidiState();

    if (!text) {
      clearBidiCaretState();

      return;
    }

    const model =
      buildVisualCaretMap(
        text
      );

    if (
      start === end &&
      model.positions.length
    ) {
      const paragraphDirection =
        getParagraphDirection(
          text
        );

      const visualSlot =
        findCanonicalVisualCaretSlot(
          model.positions,
          start,
          paragraphDirection
        );

      if (
        visualSlot >= 0
      ) {
        setBidiCaretState(
          text,
          start,
          visualSlot
        );
      } else {
        clearBidiCaretState();
      }

    } else {
      clearBidiCaretState();
    }

    /*
     * Keep the logical selection exactly where the browser placed
     * it after the input event.
     *
     * We do this on the next frame because some mobile browsers
     * finish their selection update after the input event.
     */
    requestAnimationFrame(
      () => {
        const current =
          getInput();

        if (!current) {
          return;
        }

        try {
          current.setSelectionRange(
            start,
            end
          );
        } catch {
          // Ignore detached/replaced nodes.
        }
      }
    );
  }

  /**
   * Keep the textarea neutral from the application's point of
   * view while explicitly requesting paragraph-aware bidi layout.
   *
   * `dir="auto"` on textarea is intended to use paragraph-aware
   * bidi behavior. `unicode-bidi: plaintext` makes that behavior
   * explicit instead of depending on surrounding CSS.
   */
  function applyBidiState() {
    const el =
      getInput();

    if (!el) {
      return;
    }

    el.setAttribute(
      'dir',
      'auto'
    );

    /*
     * Explicitly request plaintext bidi behavior.
     *
     * This is particularly important if a global CSS rule or
     * inherited unicode-bidi/direction value is interfering with
     * the textarea.
     */
    el.style.unicodeBidi =
      'plaintext';

    /*
     * Do NOT force direction here.
     *
     * `dir=auto` is responsible for determining the paragraph
     * base direction.
     */
    el.style.textAlign =
      'start';
  }

  function preserveCaret(
    start,
    end
  ) {
    const el =
      getInput();

    if (!el) {
      return;
    }

    requestAnimationFrame(
      () => {
        try {
          el.setSelectionRange(
            start,
            end
          );
        } catch {
          // Ignore selection errors from detached/replaced nodes.
        }
      }
    );
  }

  function beginSendFromInput(
    source
  ) {
    debugInputState(
      inputId,
      `BEGIN SEND source=${source}`,
      {
        active:
          document.activeElement ===
          getInput()
      }
    );

    // No sendInProgress gate any more: sendOnce() clears the input
    // synchronously, so a key-repeat or a double-click lands on an empty
    // input and its own send aborts there. The composer stays usable
    // while a send is in the air (a second send of different text is a
    // legitimate concurrent send); a sub-second Enter cadence is held
    // back by send()'s spam guard instead.
    void send()
      .finally(() => {
        debugInputState(
          inputId,
          `SEND FINISHED source=${source}`
        );
      });
  }

  function wireTextarea() {
    const el =
      getInput();

    if (!el) {
      debug(
        'wireTextarea: INPUT NOT FOUND',
        {
          inputId
        }
      );

      return;
    }

    if (
      el.__composerTextareaWired
    ) {
      debugText(
        'wireTextarea: already attached'
      );

      return;
    }

    el.__composerTextareaWired =
      true;

    debugText(
      `wireTextarea: attached | input=${describeElement(el)}`
    );

    // --------------------------------------------------------
    // BIDI
    // --------------------------------------------------------

    applyBidiState();

    clearBidiCaretState();

    // --------------------------------------------------------
    // MOBILE KEYBOARD
    // --------------------------------------------------------

    el.removeAttribute(
      'enterkeyhint'
    );

    el.setAttribute(
      'inputmode',
      'text'
    );

    // --------------------------------------------------------
    // NEWLINE
    // --------------------------------------------------------

    function insertNewline() {
      const value =
        el.value;

      const start =
        el.selectionStart ?? value.length;

      const end =
        el.selectionEnd ?? start;

      const nextValue =
        value.slice(0, start) +
        '\n' +
        value.slice(end);

      el.value =
        nextValue;

      const nextCaret =
        start + 1;

      el.setSelectionRange(
        nextCaret,
        nextCaret
      );

      autoGrow();

      handleBidiInput();

      /*
       * Programmatic .value changes do not fire input
       * automatically, so notify the rest of the composer.
       */
      try {
        el.dispatchEvent(
          new InputEvent(
            'input',
            {
              bubbles: true,
              inputType: 'insertLineBreak',
              data: '\n'
            }
          )
        );
      } catch {
        el.dispatchEvent(
          new Event(
            'input',
            {
              bubbles: true
            }
          )
        );
      }

      debugText(
        `ENTER -> NEWLINE | ` +
        `start=${start} | ` +
        `end=${end} | ` +
        `caret=${nextCaret}`
      );
    }

    // --------------------------------------------------------
    // KEYDOWN
    // --------------------------------------------------------

    el.addEventListener(
      'keydown',
      e => {
        /*
         * Never interfere with IME composition.
         */
        if (e.isComposing) {
          return;
        }

        /*
         * Modifier-assisted arrows belong to browser/OS.
         */
        if (
          e.ctrlKey ||
          e.altKey ||
          e.metaKey
        ) {
          return;
        }

        /*
         * ------------------------------------------------------
         * VISUAL BIDI CARET NAVIGATION
         * ------------------------------------------------------
         */
        if (
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight'
        ) {
          const moved =
            moveCaretVisually(
              e.key === 'ArrowLeft'
                ? 'left'
                : 'right'
            );

          if (moved) {
            e.preventDefault();
            return;
          }

          return;
        }

        /*
         * ------------------------------------------------------
         * ARROW UP -> EDIT LAST MESSAGE
         * ------------------------------------------------------
         *
         * Only when the input is empty (so normal caret movement
         * in multi-line text is never hijacked) and no edit is
         * already in progress.
         */
        if (
          e.key === 'ArrowUp' &&
          !e.shiftKey &&
          onEditLast &&
          !currentEdit &&
          el.value === ''
        ) {
          e.preventDefault();

          onEditLast();

          return;
        }

        /*
         * ------------------------------------------------------
         * ENTER
         * ------------------------------------------------------
         */
        const isEnter =
          e.key === 'Enter' ||
          e.code === 'Enter' ||
          e.keyCode === 13 ||
          e.which === 13 ||
          e.key === 'NumpadEnter' ||
          e.code === 'NumpadEnter' ||
          e.keycode === 3 ||
          e.which === 3;

        if (!isEnter) {
          return;
        }

        /*
         * ------------------------------------------------------
         * SHIFT + ENTER
         * ------------------------------------------------------
         *
         * Always newline.
         */
        if (e.shiftKey) {
          e.preventDefault();

          insertNewline();

          return;
        }

        /*
         * ------------------------------------------------------
         * MOBILE / VIRTUAL KEYBOARD
         * ------------------------------------------------------
         *
         * Do NOT handle Enter from keydown as Send here.
         *
         * Mobile keyboards may emit keydown Enter for their
         * action key as well. beforeinput handles that case.
         *
         * We identify physical keyboard Enter using the
         * KeyboardEvent's physical-code information.
         */
        const isPhysicalEnter =
          (
            e.code === 'Enter' &&
            e.location === KeyboardEvent.DOM_KEY_LOCATION_STANDARD
          ) ||
          (
            e.code === 'NumpadEnter' &&
            e.location === KeyboardEvent.DOM_KEY_LOCATION_NUMPAD
          );

        if (!isPhysicalEnter) {
          return;
        }

        /*
         * Plain physical Enter -> SEND
         */
        e.preventDefault();

        debugText(
          `ENTER -> SEND | ` +
          `key=${JSON.stringify(e.key)} | ` +
          `code=${JSON.stringify(e.code)} | ` +
          `location=${e.location} | ` +
          `shift=${e.shiftKey}`
        );

        beginSendFromInput(
          'physical-enter'
        );
      },
      true
    );

    // --------------------------------------------------------
    // BEFOREINPUT
    // --------------------------------------------------------

    el.addEventListener(
      'beforeinput',
      e => {
        if (
          e.inputType !== 'insertLineBreak' &&
          e.inputType !== 'insertParagraph'
        ) {
          return;
        }

        /*
         * ------------------------------------------------------
         * ANY BEFOREINPUT LINE BREAK
         * ------------------------------------------------------
         *
         * This is primarily for mobile virtual keyboards.
         *
         * We always turn it into a newline instead of sending.
         */
        e.preventDefault();

        insertNewline();

        debugText(
          `ENTER -> NEWLINE beforeinput | ` +
          `type=${JSON.stringify(e.inputType)} | ` +
          `data=${JSON.stringify(e.data)} | ` +
          `shift=${e.shiftKey}`
        );
      },
      true
    );

    // --------------------------------------------------------
    // INPUT
    // --------------------------------------------------------

    el.addEventListener(
      'input',
      () => {
        autoGrow();

        handleBidiInput();
      }
    );

    // --------------------------------------------------------
    // SELECTION
    // --------------------------------------------------------

    el.addEventListener(
      'select',
      () => {
        if (!DEBUG) {
          return;
        }

        const text =
          el.value;

        const start =
          el.selectionStart ?? 0;

        const end =
          el.selectionEnd ?? start;

        if (
          start !== end
        ) {
          clearBidiCaretState();
        }

        const direction =
          text
            ? getDirectionAtPosition(
                text,
                Math.max(
                  0,
                  Math.min(
                    start,
                    text.length - 1
                  )
                )
              )
            : 'ltr';

        debugText(
          `BIDI selection | ` +
          `start=${start} | ` +
          `end=${end} | ` +
          `direction=${direction}`
        );
      }
    );

    wireInputDebug();
}

  // ==========================================================
  // SENDING
  // ==========================================================

  async function uploadStagedFile(
    item,
    caption,
    replyToId,
    pendingKey = null,
    isVoice = false
  ) {
    item.progress =
      0;

    try {
      const form =
        new FormData();

      const prepared =
        prepareUpload
          ? await prepareUpload({
              file:
                item.file,
              caption:
                caption || '',
              isVoice,
              // STEP 2A D4: the reply target is bound into the meta/caption
              // AAD, so the hook needs it. Additive: a hook that ignores the
              // extra argument (groups) is unaffected.
              replyToId:
                replyToId || 0
            })
          : null;

      form.append(
        'file',
        prepared
          ? prepared.file
          : item.file,
        prepared
          ? prepared.file.name
          : item.file.name
      );

      if (prepared) {
        for (const [name, value] of Object.entries(prepared.fields)) {
          form.append(
            name,
            value
          );
        }
      } else if (isVoice) {
        form.append(
          'is_voice_message',
          '1'
        );
      } else if (caption) {
        form.append(
          'content',
          caption
        );
      }

      if (replyToId) {
        form.append(
          'reply_to_id',
          replyToId
        );
      }

      if (buildFormExtra) {
        buildFormExtra(form);
      }

      const uploadPromise =
        xhrUpload(
          uploadUrl,
          form,
          pct => {
            item.progress =
              pct;

            setChipProgress(
              item.key,
              pct
            );
          },
          uploadHeaders
        );

      item.cancel =
        () =>
          uploadPromise.cancel();

      const message =
        await uploadPromise;

      // The plaintext this device just sent is handed to the consumer
      // (DM/group) to remember on-device, so the echo render that
      // follows — and every later reopen — never re-downloads it from
      // the server. Best-effort: an absent or throwing hook leaves the
      // send untouched.
      if (onUploaded) {
        try {
          onUploaded(item, message);
        } catch {
          // Caching must never fail the send.
        }
      }

      debugText(
        `uploadStagedFile: onMessage BEFORE | key=${item.key}`
      );

      debugInputState(
        inputId,
        'upload: before onMessage'
      );

      onMessage(
        message,
        pendingKey
      );

      debugInputState(
        inputId,
        'upload: after onMessage'
      );

      return {
        ok:
          true,

        key:
          item.key
      };

    } catch (e) {
      if (
        item.cancelledByUser
      ) {
        return {
          ok:
            false,

          key:
            item.key,

          cancelled:
            true
        };
      }

      item.status =
        'error';

      item.error =
        e.message ||
        t('chat.composer.upload_failed');

      // With optimistic sends wired up, the failed send has a visible
      // failed row with its own retry — the toast would be a second,
      // worse signal. Without the hook, keep the toast (old behaviour).
      if (pendingKey != null) {
        failPendingSend(
          pendingKey,
          e
        );
      } else {
        showToast(
          `${item.file.name}: ${item.error}`,
          'error'
        );
      }

      return {
        ok:
          false,

        key:
          item.key,

        error:
          item.error
      };
    }
  }

  async function send() {
    const input =
      getInput();

    const raw =
      input ? input.value : '';

    // ---- SPAM GUARD ------------------------------------------------
    // An empty composer has nothing to limit or queue: sendOnce()
    // aborts it without touching anything, so stray Enters must not
    // count as sends (or burn the streak).
    if (!raw.trim()) {
      return await sendOnce();
    }

    // Inside a cooldown started by an earlier burst: refuse — and drop
    // the fragment that just arrived instead of leaving it in the box.
    // A leftover fragment would silently merge into the next send,
    // which is exactly the accumulation word-by-word spam produces.
    const now = performance.now();

    if (now < spamCooldownUntil) {
      clearComposerInput(raw);
      debugText(
        'SEND IGNORED | spam cooldown active'
      );

      return;
    }

    const fast =
      now - lastSendAt < SPAM_FAST_GAP_MS;

    fastSendStreak = fast
      ? fastSendStreak + 1
      : 0;
    lastSendAt = now;

    if (
      fastSendStreak >= SPAM_MAX_FAST ||
      inflightTextSends >= SPAM_MAX_INFLIGHT
    ) {
      debugText(
        'SEND IGNORED | spam burst limited for ' +
        SPAM_COOLDOWN_MS + 'ms'
      );
      fastSendStreak = 0;
      spamCooldownUntil =
        now + SPAM_COOLDOWN_MS;

      clearComposerInput(raw);

      showToast(
        t('chat.composer.rate_limited'),
        'error'
      );

      return;
    }

    // Counted against SPAM_MAX_INFLIGHT until sendOnce() settles,
    // whatever its outcome: a send that is still on the wire is still
    // a pending row, and spam must not pile up those.
    inflightTextSends++;

    try {
      return await sendOnce();
    } finally {
      inflightTextSends--;
    }
  }

  // ==========================================================
  // SEND PLANNING (claim + routing)
  // ==========================================================

  /**
   * Clears the input ONLY while it still holds exactly the text this
   * send snapshotted. Text the user typed while the send was being set
   * up (the claim/route phase can await) belongs to their NEXT message
   * and must not be wiped by a send that completes later.
   */
  function clearComposerInput(
    rawWhenSent
  ) {
    const input =
      getInput();

    if (
      !input ||
      input.value !== rawWhenSent
    ) {
      return;
    }

    input.value =
      '';

    clearBidiCaretState();

    resetTextareaHeight();
  }

  /**
   * Claims one staged file for this send: it becomes 'uploading' so no
   * other concurrent send can claim it (claiming is what prevents two
   * concurrent sends from uploading the SAME staged file twice).
   * Returns false when the file was already claimed by another send.
   */
  function claimStagedItem(
    item
  ) {
    if (
      item.status ===
      'uploading'
    ) {
      return false;
    }

    item.status =
      'uploading';

    item.progress =
      0;

    item.error =
      null;

    return true;
  }

  /**
   * Claims this send's staged files and runs the long-text routing
   * hook (stageLongText) as ONE queued step, so concurrent sends never
   * claim the same staged file: a file claimed by send A can never be
   * picked up by send B, and a file the hook staged for send A can never
   * be stolen by send B (the queue serialises the two steps). Only this
   * step is serialised — the uploads themselves still run in parallel.
   *
   * Returns the payload shape for this send: { content, files }, where
   * `files` are the files claimed FOR THIS send (the ones the hook
   * staged included) and `content` is the post-routing text ('' when
   * the text was routed into attachment files).
   */
  function claimAndRouteSend(
    content
  ) {
    const next =
      sendClaimQueue.then(
        async () => {
          const claimed =
            [];

          let routedContent =
            content;

          try {
            // Everything staged and not yet claimed by another send is
            // this send's. Claiming is what keeps two concurrent sends
            // from uploading the SAME staged file twice.
            for (const item of staged) {
              if (
                claimStagedItem(
                  item
                )
              ) {
                claimed.push(
                  item
                );
              }
            }

            let routed =
              false;

            if (
              stageLongText &&
              content
            ) {
              let result;

              try {
                result =
                  await stageLongText(
                    {
                      content
                    }
                  );
              } catch (e) {
                debugText(
                  `stageLongText failed | ${
                    e?.message || String(e)
                  }`
                );

                result = false;
              }

              let fresh =
                [];

              if (
                Array.isArray(
                  result
                )
              ) {
                // Precise contract: the hook hands back exactly the
                // files it staged for THIS send.
                fresh =
                  result.filter(
                    (item) =>
                      item &&
                      staged.includes(
                        item
                      ) &&
                      item.status !==
                        'uploading'
                  );
              } else if (
                result === true
              ) {
                // Boolean contract: the hook staged files itself; claim
                // whatever is newly staged (the queue guarantees no
                // other send staged anything meanwhile).
                fresh =
                  staged.filter(
                    (item) =>
                      item.status !==
                        'uploading' &&
                      !claimed.includes(
                        item
                      )
                  );
              }

              if (
                fresh.length >
                0
              ) {
                routed =
                  true;

                // The text now travels as staged files; sending it
                // along as a caption too would resend the same bytes
                // and fail on the same limit.
                routedContent =
                  '';

                for (const item of fresh) {
                  if (
                    claimStagedItem(
                      item
                    )
                  ) {
                    claimed.push(
                      item
                    );
                  }
                }
              }
            }
          } catch (e) {
            // A hook (or the claim itself) that throws must not wedge
            // the queue or lose the staged files: whatever was claimed
            // so far still belongs to this send, and the send falls
            // through to the text path.
            debugText(
              `claimAndRouteSend failed | ${
                e?.message || String(e)
              }`
            );
          }

          // The staging UI reflects the claim either way.
          renderStaging();

          return {
            content:
              routedContent,

            files:
              claimed
          };
        }
      );

    // The queue must never be left rejected: one throwing step must
    // not wedge the NEXT send's claim step.
    sendClaimQueue =
      next.catch(
        (e) => {
          debugText(
            `claimAndRouteSend queue failure | ${
              e?.message || String(e)
            }`
          );

          return null;
        }
      );

    return next;
  }

  async function sendOnce() {
    debugInputState(
      inputId,
      'SEND START'
    );

    debugInputLifecycle(
      inputId,
      'SEND START'
    );

    if (!canSend()) {
      debugText(
        'SEND ABORT | canSend=false'
      );

      return;
    }

    const input =
      getInput();

    // ---- SNAPSHOT -------------------------------------------------
    // Everything this send needs is captured BEFORE the first await:
    // what the user saw at press time is exactly what goes out, no
    // matter what happens to the composer while the request is in the
    // air (a faster second send clears the input, the reply preview can
    // be replaced or cleared, the routing hook can stage files).
    // `let`: the routing hook below may turn the text into attachments.
    const rawValue =
      input
        ? input.value
        : '';

    let content =
      rawValue.trim();

    // Captured BEFORE anything else runs, so a reply the user cancels or
    // changes while this send is in flight can never leak into it (or be
    // lost from the optimistic row that quotes it).
    const replyToId =
      currentReply
        ? currentReply.id
        : null;

    // Captured BEFORE clearReply() runs below: the optimistic row shows
    // the reply quote the confirmed row will render, so it looks like
    // the message it is about to become instead of appearing without
    // context and gaining its quote on the swap.
    const replyPreview = currentReply;

    // ========================================================
    // EDIT SUBMIT
    // ========================================================
    //
    // A currentEdit in progress takes over Enter/send-button entirely
    // — attachments are never part of an edit (see setAttachDisabled
    // in setEditMessage), so filesToSend below is irrelevant here.
    if (currentEdit) {
      if (!content) {
        debugText(
          'SEND ABORT | empty edit'
        );

        return;
      }

      const editingId =
        currentEdit.id;

      // A second Send click while this message's PATCH is still in
      // flight must not PATCH the same message a second time: the input
      // still shows the OLD text until the PATCH lands, so a second
      // click would re-submit a stale edit and race the first one.
      if (
        editingInFlight ===
        editingId
      ) {
        debugText(
          'SEND IGNORED | edit already in flight'
        );

        return;
      }

      editingInFlight =
        editingId;

      typingEmitter.stop();

      try {
        debugInputState(
          inputId,
          'EDIT SEND: before buildEditBody'
        );

        const editBody =
          await buildEditBody(
            content
          );

        const message =
          await api(
            editUrlFor(
              editingId
            ),
            {
              method:
                'PATCH',

              headers: {
                'Content-Type':
                  'application/json'
              },

              body:
                JSON.stringify(
                  editBody
                )
            }
          );

        // Ends edit mode. If the user typed something WHILE the PATCH
        // was in flight, that newer text is the NEXT message: put it
        // back instead of letting the cancel clear it away.
        const typedDuringEdit =
          getInput()
            ? getInput().value
            : '';

        cancelEdit();

        if (
          typedDuringEdit &&
          typedDuringEdit !== content
        ) {
          const el =
            getInput();

          if (el) {
            el.value =
              typedDuringEdit;

            clearBidiCaretState();

            resetTextareaHeight();
          }
        }

        if (onEdit) {
          onEdit(
            message
          );
        }
      } catch (e) {
        showToast(
          e.message,
          'error'
        );
      } finally {
        editingInFlight =
          null;
      }

      return;
    }

    // ========================================================
    // EMPTY-SEND PRE-CHECK (before any side effect)
    // ========================================================
    //
    // Nothing to send and nothing staged: abort WITHOUT touching the
    // composer, so a stray Send click on an empty composer does not
    // wipe an open reply preview. (A send that does proceed clears the
    // composer below, before anything goes on the wire.)
    if (
      !content &&
      !staged.some(
        item =>
          item.status !==
          'uploading'
      )
    ) {
      debugText(
        'SEND ABORT | empty message'
      );

      return;
    }

    typingEmitter.stop();

    // ========================================================
    // CLEAR THE COMPOSER NOW
    // ========================================================
    //
    // The payload is fully snapshotted above, so the input and the reply
    // preview are cleared BEFORE anything goes on the wire: the user can
    // type the next message while this one travels, and a later send
    // finishing can never wipe text typed in the meantime. The clear is
    // guarded — only text this send snapshotted is cleared.
    clearComposerInput(
      rawValue
    );

    clearReply();

    // ========================================================
    // CLAIM THIS SEND'S FILES + ROUTE
    // ========================================================
    //
    // Claiming happens inside sendClaimQueue so it is ONE atomic step
    // per send: two concurrent sends (the composer must not block
    // concurrent sends — see the spam guard) can never claim the same
    // staged file, so no file is ever uploaded twice. The routing hook
    // (DM's long-text stageLongText) runs inside the same step, so a
    // concurrent send cannot steal the files it just staged.
    const routed =
      await claimAndRouteSend(
        content
      );

    content =
      routed.content;

    const filesToSend =
      routed.files;

    // The caption and reply target belong to the FIRST file of this send
    // (the server attaches them to the first file's message). Recorded on
    // each file so a retry from the error chip re-sends exactly the
    // original send's caption/reply, not whatever the composer holds now.
    filesToSend.forEach(
      (item, i) => {
        item.retryCaption =
          i === 0
            ? content
            : '';

        item.retryReplyToId =
          i === 0
            ? replyToId
            : null;
      }
    );

    debugText(
      `SEND STATE | ` +
      `hasInput=${!!input} | ` +
      `contentLength=${content.length} | ` +
      `stagedCount=${staged.length} | ` +
      `filesToSend=${filesToSend.length} | ` +
      `replyId=${replyToId ?? 'null'}`
    );

    // Safety net: the pre-check above guarantees files or content, and
    // claimAndRouteSend never drops claimed files.
    if (
      filesToSend.length ===
        0 &&
      !content
    ) {
      debugText(
        'SEND ABORT | empty message'
      );

      return;
    }

    if (
      filesToSend.length ===
      0
    ) {
      // Optimistic row for this send (null when the consumer has not
      // opted in). Declared OUTSIDE the try so the catch below can
      // fail it. Created BEFORE the encryption/network await so the
      // "sending…" row is up while the request travels, and it becomes
      // the failure surface (failed + Retry) if the send fails.
      let pendingKey = null;

      try {
        debugInputState(
          inputId,
          'TEXT SEND: before buildTextBody'
        );

        pendingKey =
          beginPendingSend({
            kind: 'text',
            text: content,
            files: [],
            replyToId,
            reply: replyPreview,
          });

        const textBody =
          await buildTextBody(
            content,
            replyToId
          );

        debugInputState(
          inputId,
          'TEXT SEND: after buildTextBody'
        );

        debugText(
          'TEXT SEND: API START'
        );

        const message =
          await api(
            sendTextUrl,
            {
              method:
                'POST',

              headers: {
                'Content-Type':
                  'application/json'
              },

              body:
                JSON.stringify({
                  ...textBody,

                  reply_to_id:
                    replyToId
                })
            }
          );

        debugInputState(
          inputId,
          'TEXT SEND: API COMPLETE'
        );

        debugInputLifecycle(
          inputId,
          'TEXT SEND: after API'
        );

        debugInputState(
          inputId,
          'TEXT SEND: before onMessage'
        );

        onMessage(
          message,
          pendingKey
        );

        completePendingSend(
          pendingKey
        );

        debugInputLifecycle(
          inputId,
          'TEXT SEND: COMPLETE'
        );

      } catch (e) {
        debugText(
          `TEXT SEND: ERROR | ${e?.message || String(e)}`
        );

        if (pendingKey != null) {
          // Optimistic row exists: the row itself becomes the failure
          // surface (failed state + retry), so no toast on top of it.
          failPendingSend(
            pendingKey,
            e
          );
        } else {
          showToast(
            e.message,
            'error'
          );
        }
      }

      return;
    }

    // ========================================================
    // ATTACHMENTS
    // ========================================================

    debugInputState(
      inputId,
      'ATTACHMENT SEND: before uploads'
    );

    debugText(
      `ATTACHMENT SEND: uploads START | count=${filesToSend.length}`
    );

    // Ordinary file/image attachments get NO pending chat bubble: the
    // composer's staging chips already show each file's upload progress
    // and error state, so a second "sending..." bubble per file was pure
    // duplication (one row per file AND a chip per file for the same
    // file). A failed upload therefore lands on its chip — error text
    // plus a Retry button that re-runs that exact upload with the
    // caption/reply the original send had. Voice messages have no chip,
    // so they keep their pending row (see finishRecording).
    const results =
      await Promise.allSettled(
        filesToSend.map(
          (item, i) =>
            uploadStagedFile(
              item,

              i === 0
                ? content
                : '',

              i === 0
                ? replyToId
                : null,

              // No optimistic row for ordinary attachments — the chip
              // above the input is their progress/error surface.
              null
            )
        )
      );

    debugInputState(
      inputId,
      'ATTACHMENT SEND: uploads COMPLETE'
    );

    const batchKeys =
      new Set(
        filesToSend.map(
          item =>
            item.key
        )
      );

    const failedKeys =
      new Set(
        results
          .map(
            r =>
              r.status ===
              'fulfilled'
                ? r.value
                : null
          )
          .filter(
            v =>
              v &&
              !v.ok
          )
          .map(
            v =>
              v.key
          )
      );

    // Successful uploads leave the staging area; failed files STAY as
    // error chips (uploadStagedFile set their status/error and toasted
    // them) with a Retry button — the failure surface for a send that
    // has no pending chat row to show "Send failed".
    staged =
      staged.filter(
        item =>
          !batchKeys.has(
            item.key
          ) ||
          failedKeys.has(
            item.key
          )
      );

    renderStaging();

    debugInputState(
      inputId,
      'ATTACHMENT SEND: COMPLETE'
    );
  }

  // ==========================================================
  // FILE INPUT
  // ==========================================================

  function wireFileInput() {
    const fileInput =
      document.getElementById(
        fileInputId
      );

    if (!fileInput) return;

    fileInput.addEventListener(
      'change',
      () => {
        addFiles(
          fileInput.files
        );

        fileInput.value =
          '';
      }
    );
  }

  // ==========================================================
  // VOICE RECORDING
  // ==========================================================

  let activeRecorder =
    null;

  function getRecordingEls() {
    return {
      inputArea:
        inputAreaId
          ? document.getElementById(
              inputAreaId
            )
          : null,

      bar:
        recordingBarId
          ? document.getElementById(
              recordingBarId
            )
          : null,

      micBtn:
        micButtonId
          ? document.getElementById(
              micButtonId
            )
          : null,

      timeEl:
        recordingTimeId
          ? document.getElementById(
              recordingTimeId
            )
          : null
    };
  }

  function formatRecordingTime(
    elapsedMs
  ) {
    const totalSeconds =
      Math.floor(
        elapsedMs / 1000
      );

    const minutes =
      Math.floor(
        totalSeconds / 60
      );

    const seconds =
      totalSeconds % 60;

    return `${minutes}:${String(
      seconds
    ).padStart(
      2,
      '0'
    )}`;
  }

  function setRecordingUiActive(
    active
  ) {
    const {
      inputArea,
      bar,
      micBtn,
      timeEl
    } =
      getRecordingEls();

    if (inputArea) {
      inputArea.style.display =
        active
          ? 'none'
          : '';
    }

    if (bar) {
      bar.classList.toggle(
        'active',
        active
      );
    }

    if (micBtn) {
      micBtn.classList.toggle(
        'recording',
        active
      );
    }

    // The live waveform lives inside the recording indicator and is
    // only meaningful while a recording is actually running.
    if (active) {
      startWaveform();
    } else {
      stopWaveform();
    }

    if (
      !active &&
      timeEl
    ) {
      timeEl.textContent =
        '0:00';
    }
  }

  // ==========================================================
  // LIVE RECORDING WAVEFORM
  // ==========================================================
  //
  // A rolling bar display driven by the recorder's analyser tap
  // (onLevel, ~25 samples/sec) — the bars are the actual mic input,
  // not a canned animation. The meter STRETCHES to fill the recording
  // bar up to the send button: bar width stays fixed and the bar COUNT
  // adapts to the available width, so the bars never turn into chunky
  // blocks on wide screens. Rendered heights are eased toward the
  // sampled level every animation frame (fast attack, slow release),
  // so the meter moves smoothly between samples instead of snapping.
  // Silent input shows a flat, faint baseline so the meter still reads
  // as "alive but quiet"; browsers without Web Audio never fire
  // onLevel, and the indicator simply keeps its dot + timer.

  const WAVE_BAR_W = 3;       // CSS px — bars never get fatter than this
  const WAVE_BAR_GAP = 2;     // CSS px
  const WAVE_MAX_BARS = 96;   // ring length: the meter's rolling window
  const WAVE_MIN_BARS = 12;   // never fewer bars, however narrow the space
  const WAVE_CSS_HEIGHT = 30; // was 26 — taller, so the meter has presence
  const WAVE_MIN_BAR_H = 4;   // CSS px — even silence draws a visible bar

  let waveCanvas = null;
  let waveCtx = null;
  let waveDpr = 1;
  let waveBars = [];  // sampled target level per sample, 0..1 (the ring)
  let waveShown = []; // rendered level, eased toward waveBars each frame
  let waveRaf = null;
  let waveCssW = 0;
  let waveColor = 'rgb(198,120,120)';

  function startWaveform() {
    stopWaveform();

    const { bar } = getRecordingEls();
    if (!bar) return;

    const indicator = bar.querySelector('.composer-recording-indicator');
    if (!indicator) return;

    const dot = indicator.querySelector('.composer-recording-dot');
    const dotColor = dot
      ? getComputedStyle(dot).backgroundColor
      : '';
    waveColor =
      dotColor && dotColor !== 'transparent'
        ? dotColor
        : 'rgb(198,120,120)';

    waveDpr = Math.min(window.devicePixelRatio || 1, 2);
    waveBars = new Array(WAVE_MAX_BARS).fill(0);
    waveShown = new Array(WAVE_MAX_BARS).fill(0);

    // The canvas is created lazily on the first level sample, not here:
    // browsers without Web Audio never fire onLevel, and an empty canvas
    // would still reserve its width in the indicator's flex layout — the
    // fallback should look exactly like the pre-waveform UI (dot + timer).
  }

  function stopWaveform() {
    if (waveRaf) {
      cancelAnimationFrame(waveRaf);
      waveRaf = null;
    }
    if (waveCanvas) {
      waveCanvas.remove();
    }
    waveCanvas = null;
    waveCtx = null;
    waveBars = [];
    waveShown = [];
    waveCssW = 0;
  }

  function pushWaveLevel(level) {
    // No live meter running (stopped, or no Web Audio): nothing to draw.
    if (!waveBars.length) return;

    const value = Math.max(0, Math.min(1, Number(level) || 0));

    waveBars.shift();
    waveBars.push(value);

    // The eased ring shifts in lockstep, with the newest bar seeded at
    // the sample's level: the leading edge shows the mic's real level
    // straight away while the trail eases behind it.
    waveShown.shift();
    waveShown.push(value);

    ensureWaveCanvas();

    // Drawing happens on an animation frame, not here: ~25 samples/sec
    // and ~60 frames/sec don't line up, and easing between samples is
    // what makes the meter smooth.
    if (!waveRaf) {
      waveRaf = requestAnimationFrame(waveFrame);
    }
  }

  // Eases every rendered bar toward its sampled target — fast on the
  // way up, slow on the way down, like a real VU meter — then redraws.
  function waveFrame() {
    waveRaf = null;
    if (!waveBars.length) return;

    for (let i = 0; i < waveBars.length; i += 1) {
      const target = waveBars[i] || 0;
      const shown = waveShown[i] || 0;
      const k = target > shown ? 0.45 : 0.18;
      waveShown[i] = shown + (target - shown) * k;
    }

    drawWaveform();
    waveRaf = requestAnimationFrame(waveFrame);
  }

  function ensureWaveCanvas() {
    if (waveCanvas) return;

    const { bar } = getRecordingEls();
    const indicator =
      bar && bar.querySelector('.composer-recording-indicator');
    if (!indicator) return;

    const canvas = document.createElement('canvas');
    canvas.className = 'composer-recording-wave';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.height = `${WAVE_CSS_HEIGHT}px`;

    indicator.insertBefore(
      canvas,
      indicator.querySelector('.composer-recording-time') || null
    );

    waveCanvas = canvas;
    waveCtx = canvas.getContext('2d');
    sizeWaveCanvas();
  }

  // The canvas is flex:1 — it stretches across whatever room the
  // recording bar leaves after the Cancel button, the dot and the
  // timer, up to the send button — so its width follows the layout.
  // The bitmap is re-sized only when the measured width changed; the
  // clientWidth read forces layout only when something is dirty.
  function sizeWaveCanvas() {
    if (!waveCanvas) return;

    const cssW = Math.max(
      (WAVE_BAR_W + WAVE_BAR_GAP) * WAVE_MIN_BARS,
      Math.round(waveCanvas.clientWidth)
    );
    if (cssW === waveCssW) return;

    waveCssW = cssW;
    waveCanvas.width = Math.round(cssW * waveDpr);
    waveCanvas.height = Math.round(WAVE_CSS_HEIGHT * waveDpr);
  }

  function drawWaveform() {
    if (!waveCanvas || !waveCtx) return;

    sizeWaveCanvas();

    const w = waveCanvas.width;
    const h = waveCanvas.height;

    waveCtx.clearRect(0, 0, w, h);

    const gap = WAVE_BAR_GAP * waveDpr;
    const minBarW = WAVE_BAR_W * waveDpr;

    // How many bars fit at the fixed bar width. Whatever count that is,
    // the LAST `count` samples of the ring are drawn, so the rolling
    // window always ends on the newest sample.
    const count = Math.max(
      WAVE_MIN_BARS,
      Math.min(
        WAVE_MAX_BARS,
        Math.floor((w + gap) / (minBarW + gap))
      )
    );
    const barW = (w - gap * (count - 1)) / count;
    const maxH = h - 2 * waveDpr;
    const radius = Math.min(2 * waveDpr, barW / 2);
    const start = WAVE_MAX_BARS - count;

    for (let i = 0; i < count; i += 1) {
      const lvl = waveShown[start + i] || 0;
      // Minimum presence: even a silent stretch draws a visible baseline
      // bar, not a speck.
      const barH = Math.max(
        WAVE_MIN_BAR_H * waveDpr,
        lvl * maxH
      );
      const x = i * (barW + gap);
      const y = (h - barH) / 2;

      waveCtx.fillStyle = waveColor;
      waveCtx.globalAlpha = 0.35 + 0.65 * lvl;

      if (typeof waveCtx.roundRect === 'function') {
        waveCtx.beginPath();
        waveCtx.roundRect(x, y, barW, barH, radius);
        waveCtx.fill();
      } else {
        waveCtx.fillRect(x, y, barW, barH);
      }
    }

    waveCtx.globalAlpha = 1;
  }

  async function startRecording() {
    if (activeRecorder) {
      return;
    }

    if (
      !isVoiceRecordingSupported()
    ) {
      showToast(
        t('chat.composer.voice_not_supported'),
        'error'
      );

      return;
    }

    const recorder =
      createVoiceRecorder({
        onTick:
          elapsedMs => {
            const {
              timeEl
            } =
              getRecordingEls();

            if (timeEl) {
              timeEl.textContent =
                formatRecordingTime(
                  elapsedMs
                );
            }
          },

        onMaxDuration:
          () => {
            showToast(
              t('chat.composer.voice_max_length'),
              'info'
            );

            finishRecording();
          },

        // Live waveform: the recorder samples the mic ~25x/sec and
        // hands each level (0..1) here; an animation-frame loop eases
        // the bars between samples and redraws from a rolling window.
        // No Web Audio API -> no callback -> no waveform.
        onLevel:
          (level) => {
            pushWaveLevel(level);
          }
      });

    try {
      await recorder.start();

    } catch (e) {
      const message =
        e &&
        e.name ===
          'NotAllowedError'
          ? t('chat.composer.voice_permission_denied')
          : (
              e?.message ||
              t('chat.composer.voice_start_failed')
            );

      showToast(
        message,
        'error'
      );

      return;
    }

    activeRecorder =
      recorder;

    setRecordingUiActive(
      true
    );
  }

  function cancelRecording() {
    if (!activeRecorder) {
      return;
    }

    const recorder =
      activeRecorder;

    activeRecorder =
      null;

    setRecordingUiActive(
      false
    );

    recorder.cancel();
  }

  async function finishRecording() {
    if (!activeRecorder) {
      return;
    }

    const recorder =
      activeRecorder;

    activeRecorder =
      null;

    setRecordingUiActive(
      false
    );

    let result;

    try {
      result =
        await recorder.stop();

    } catch (e) {
      showToast(
        e?.message ||
          t('chat.composer.voice_recording_failed'),
        'error'
      );

      return;
    }

    if (!result) {
      return;
    }

    const {
      blob,
      ext
    } = result;

    const file =
      new File(
        [blob],
        `voice-message-${Date.now()}.${ext}`,
        {
          type:
            blob.type ||
            'audio/webm'
        }
      );

    if (!canSend()) {
      return;
    }

    const replyToId =
      currentReply
        ? currentReply.id
        : null;

    // See sendOnce(): captured before clearReply() so the optimistic
    // row can show the reply quote the confirmed row will render.
    const replyPreview = currentReply;

    clearReply();

    // Optimistic row for the voice message (null when the consumer
    // hasn't opted in). The recording is already in hand, so the row
    // can show immediately; the retry path re-uploads the same File
    // via uploadStagedFile with isVoice=true.
    const pendingKey =
      beginPendingSend({
        kind: 'voice',
        text: '',
        replyToId,
        reply: replyPreview,
        files: [{ file }],
      });

    try {
      const form =
        new FormData();

      const prepared =
        prepareUpload
          ? await prepareUpload({
              file,
              caption:
                '',
              isVoice:
                true,
              // STEP 2A D4: as above, for the voice path.
              replyToId:
                replyToId || 0
            })
          : null;

      form.append(
        'file',
        prepared
          ? prepared.file
          : file,
        prepared
          ? prepared.file.name
          : file.name
      );

      if (prepared) {
        for (const [name, value] of Object.entries(prepared.fields)) {
          form.append(
            name,
            value
          );
        }
      } else {
        form.append(
          'is_voice_message',
          '1'
        );
      }

      if (replyToId) {
        form.append(
          'reply_to_id',
          replyToId
        );
      }

      if (buildFormExtra) {
        buildFormExtra(form);
      }

      const message =
        await xhrUpload(
          uploadUrl,
          form,
          () => {},
          uploadHeaders
        );

      onMessage(
        message,
        pendingKey
      );

      completePendingSend(
        pendingKey
      );

    } catch (e) {
      if (pendingKey != null) {
        // The pending row becomes the failure surface (failed state +
        // retry); no toast on top of it.
        failPendingSend(
          pendingKey,
          e
        );
      } else {
        showToast(
          e?.message ||
            t('chat.composer.voice_send_failed'),
          'error'
        );
      }
    }
  }

  function wireVoiceRecording() {
    const {
      micBtn
    } =
      getRecordingEls();

    const cancelBtn =
      recordingCancelId
        ? document.getElementById(
            recordingCancelId
          )
        : null;

    const stopBtn =
      recordingStopId
        ? document.getElementById(
            recordingStopId
          )
        : null;

    if (micBtn) {
      micBtn.addEventListener(
        'click',
        startRecording
      );
    }

    if (cancelBtn) {
      cancelBtn.addEventListener(
        'click',
        cancelRecording
      );
    }

    if (stopBtn) {
      stopBtn.addEventListener(
        'click',
        finishRecording
      );
    }
  }

  // ==========================================================
  // DESTROY
  // ==========================================================

  function destroy() {
    debug(
      'DESTROY'
    );

    // Pending sends whose row is gone with this conversation's view:
    // the map must not outlive the composer that handed out its keys.
    // Sends still in flight finish on their own — their callbacks
    // (onMessage/onSendFailed) reach the consumer, which drops keys
    // it no longer has rows for and falls back to the plain path.
    pendingSends.clear();

    // The waveform canvas belongs to this composer's DOM; drop it
    // before the (possibly destroyed) recording bar goes away.
    stopWaveform();

    if (activeRecorder) {
      const recorder =
        activeRecorder;

      activeRecorder =
        null;

      recorder.cancel();
    }

    currentEdit =
      null;

    clearBidiCaretState();

    window.removeEventListener(
      'pagehide',
      destroy
    );
  }

  // ==========================================================
  // INITIALIZE
  // ==========================================================

  debug(
    'CREATE COMPOSER',
    {
      inputId,
      fileInputId,
      stagingId
    }
  );

  wireTextarea();

  wireSendButton();

  wireFileInput();

  wireVoiceRecording();

  renderStaging();

  renderReplyPreview();

  window.addEventListener(
    'pagehide',
    destroy
  );

  debugInputState(
    inputId,
    'INITIAL STATE'
  );

  return {
    addFiles,
    removeFile,
    clearStaged,
    send,
    // Optimistic-send support: retry a failed pending send by its key
    // (the consumer renders the retry affordance on the pending row).
    retryPendingSend,
    setReplyTo,
    clearReply,
    // R3.1 draft support: read the current reply target, write text
    // programmatically (with the composer's own height/bidi handling).
    getReplyPreview,
    setInputText,
    setEditMessage,
    cancelEdit,
    destroy
  };
}