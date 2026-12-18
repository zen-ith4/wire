import { fetchBlob } from '../core/api.js';
import { getToken, logout } from '../core/auth.js';
import { resolveServerUrl } from '../core/server.js';

import {
  Capacitor,
  FileTransfer
} from '../vendor/capacitor.js';

import { ICONS } from '../icons.js';
import {
  getAttachmentSecret,
  isAttachmentUnreadable,
  fetchDecryptedAttachment
} from './attachment-e2ee.js';
import { showToast, escapeHtml, formatBytes } from '../core/utils.js';

import { isAudio, renderAudio } from './audio-player.js';
import { registerActions } from '../ui/actions.js';
import { isVideo, renderVideo } from './video-player.js';
import {
  isVoiceMessage,
  renderVoiceMessage
} from './voice-message.js';
import {
  sanitizeFilename,
  resolveNativeDestination
} from '../files/downloadDestination.js';
import {
  isTextPreviewable,
  textPreviewCardHtml,
  readTextPreview,
  TEXT_PREVIEW_MAX_BYTES
} from './text-preview.js';
import {
  detectLanguage,
  highlightSource
} from './syntax-highlight.js';
import {
  ensureExpandedCardVisible
} from '../chat/message-body.js';

// Track pending loads: key = `${prefix}-${id}`, value = { promise, controller }
const pendingLoads = new Map();

// Loaded image attachments, keyed by the same `${prefix}-${id}` used
// everywhere else in this file.
const imageBlobCache = new Map();
const MAX_CACHED_IMAGES = 80;

// Blob URLs dropped by the LRU eviction below but still referenced by
// a rendered <img> (its data-blob-url). Revoking those live URLs would
// break the image viewer — openImageViewer() opens src straight from
// the dataset — so they stay alive and get swept by cleanupImageUrls()
// once the DOM no longer references them.
const evictedBlobUrls = new Set();

function isBlobUrlReferenced(url) {
  // Blob URLs are "blob:<uuid>" — safe inside a quoted attribute value.
  return !!document.querySelector(
    `img[data-blob-url="${url}"]`
  );
}

/* =========================================================
 * SHARED DOWNLOAD PROGRESS UI
 * ========================================================= */

const downloadProgressState = {
  activeDownloads: new Map(),
  element: null,
  track: null,
  fill: null,
  info: null
};

// The indeterminate animation's @keyframes (wire-download-progress-
// indeterminate) live in css/utilities.css with the rest of this UI's
// styles. They used to be injected here as a <style> element, which a
// strict style-src (no 'unsafe-inline') refuses - every download then
// reported a CSP violation.

// Native modal <dialog>s (My Files viewer/share dialogs) render in the
// top layer, above any z-index, so the progress bar has to live inside
// the topmost open one while it is showing. Moves the existing element
// (appendChild re-parents) and falls back to <body>.
function hostDownloadProgressUI() {
  const el = downloadProgressState.element;

  if (!el) {
    return;
  }

  const dialogs = document.querySelectorAll('dialog[open]');
  const host = dialogs.length ? dialogs[dialogs.length - 1] : document.body;

  if (el.parentNode !== host) {
    host.appendChild(el);
  }
}

function ensureDownloadProgressUI() {
  if (
    downloadProgressState.element &&
    document.body.contains(
      downloadProgressState.element
    )
  ) {
    hostDownloadProgressUI();
    return;
  }

  const container =
    document.createElement('div');

  container.id =
    'wire-download-progress';

  container.className = 'wire-dl-progress';

  const track =
    document.createElement('div');

  track.className = 'wire-dl-progress-track';

  const fill =
    document.createElement('div');

  fill.className = 'wire-dl-progress-fill';

  track.appendChild(
    fill
  );

  const info =
    document.createElement('div');

  info.className = 'wire-dl-progress-info';

  container.appendChild(
    track
  );

  container.appendChild(
    info
  );

  document.body.appendChild(
    container
  );

  downloadProgressState.element =
    container;

  downloadProgressState.track =
    track;

  downloadProgressState.fill =
    fill;

  downloadProgressState.info =
    info;
}

function formatDownloadSpeed(
  bytesPerSecond
) {
  if (
    !Number.isFinite(
      bytesPerSecond
    ) ||
    bytesPerSecond <= 0
  ) {
    return '';
  }

  return `${formatBytes(
    bytesPerSecond
  )}/s`;
}

function updateDownloadSpeed(
  item,
  bytes
) {
  if (
    !Number.isFinite(bytes) ||
    bytes < 0
  ) {
    return;
  }

  const now =
    performance.now();

  if (
    !Number.isFinite(
      item.lastBytes
    )
  ) {
    item.lastBytes =
      bytes;

    item.lastTime =
      now;

    return;
  }

  const deltaBytes =
    bytes -
    item.lastBytes;

  const deltaTime =
    now -
    item.lastTime;

  if (
    deltaBytes < 0
  ) {
    item.lastBytes =
      bytes;

    item.lastTime =
      now;

    item.speed =
      0;

    return;
  }

  /*
   * Don't calculate speed from tiny intervals.
   * Otherwise the displayed value jumps around like a caffeinated squirrel.
   */
  if (
    deltaTime < 200
  ) {
    return;
  }

  const instantSpeed =
    deltaBytes /
    (deltaTime / 1000);

  if (
    Number.isFinite(
      instantSpeed
    ) &&
    instantSpeed >= 0
  ) {
    if (
      item.speed > 0
    ) {
      item.speed =
        item.speed * 0.70 +
        instantSpeed * 0.30;

    } else {
      item.speed =
        instantSpeed;
    }
  }

  item.lastBytes =
    bytes;

  item.lastTime =
    now;
}

function updateDownloadProgressUI() {
  ensureDownloadProgressUI();

  const {
    activeDownloads,
    fill,
    info
  } = downloadProgressState;

  const count =
    activeDownloads.size;

  if (
    count === 0
  ) {
    fill.style.width =
      '0%';

    fill.style.animation =
      'none';

    info.style.opacity =
      '0';

    info.textContent =
      '';

    return;
  }

  info.style.opacity =
    '1';

  /*
   * One active download:
   * show exact percentage whenever Content-Length is known.
   */
  if (
    count === 1
  ) {
    const item =
      activeDownloads
        .values()
        .next()
        .value;

    const bytes =
      Number(item.bytes) ||
      0;

    const total =
      Number(item.total) ||
      0;

    const speedText =
      formatDownloadSpeed(
        item.speed
      );

    const name =
      item.name ||
      'Downloading';

    if (
      total > 0
    ) {
      const percent =
        Math.min(
          100,
          Math.max(
            0,
            (bytes / total) * 100
          )
        );

      fill.style.animation =
        'none';

      fill.style.width =
        `${percent}%`;

      const percentText =
        `${Math.round(
          percent
        )}%`;

      info.textContent =
        speedText
          ? `${name} · ${percentText} · ${speedText}`
          : `${name} · ${percentText}`;

      return;
    }

    /*
     * No Content-Length.
     * We know speed but cannot honestly calculate percentage.
     */
    fill.style.width =
      '35%';

    fill.style.animation =
      'wire-download-progress-indeterminate 1.1s ease-in-out infinite';

    info.textContent =
      speedText
        ? `${name} · ${speedText}`
        : name;

    return;
  }

  /*
   * Multiple simultaneous downloads.
   *
   * Each client can report progress independently, but native
   * FileTransfer events do not provide a reliable transfer ID.
   *
   * For multiple downloads we therefore calculate an aggregate
   * percentage only when every active item has a known total.
   *
   * Otherwise use an indeterminate bar.
   */
  let totalBytes =
    0;

  let downloadedBytes =
    0;

  let allTotalsKnown =
    true;

  let combinedSpeed =
    0;

  for (
    const item
    of activeDownloads.values()
  ) {
    const bytes =
      Number(item.bytes) ||
      0;

    const total =
      Number(item.total) ||
      0;

    downloadedBytes +=
      bytes;

    combinedSpeed +=
      Number(item.speed) || 0;

    if (
      total <= 0
    ) {
      allTotalsKnown =
        false;

    } else {
      totalBytes +=
        total;
    }
  }

  const speedText =
    formatDownloadSpeed(
      combinedSpeed
    );

  if (
    allTotalsKnown &&
    totalBytes > 0
  ) {
    const percent =
      Math.min(
        100,
        Math.max(
          0,
          (downloadedBytes / totalBytes) *
            100
        )
      );

    fill.style.animation =
      'none';

    fill.style.width =
      `${percent}%`;

    info.textContent =
      speedText
        ? `${count} downloads · ${Math.round(percent)}% · ${speedText}`
        : `${count} downloads · ${Math.round(percent)}%`;

    return;
  }

  fill.style.width =
    '35%';

  fill.style.animation =
    'wire-download-progress-indeterminate 1.1s ease-in-out infinite';

  info.textContent =
    speedText
      ? `${count} downloads · ${speedText}`
      : `${count} downloads`;
}

function startDownloadProgress(
  id,
  name
) {
  ensureDownloadProgressUI();

  downloadProgressState.activeDownloads.set(
    id,
    {
      id,
      name:
        name ||
        'Downloading',

      bytes:
        0,

      total:
        0,

      speed:
        0,

      lastBytes:
        0,

      lastTime:
        performance.now()
    }
  );

  updateDownloadProgressUI();
}

function updateDownloadProgress(
  id,
  progress
) {
  const item =
    downloadProgressState
      .activeDownloads
      .get(id);

  if (
    !item ||
    !progress
  ) {
    return;
  }

  const bytes =
    Number(
      progress.bytes
    );

  const total =
    Number(
      progress.contentLength
    );

  if (
    Number.isFinite(bytes) &&
    bytes >= 0
  ) {
    item.bytes =
      bytes;

    updateDownloadSpeed(
      item,
      bytes
    );
  }

  if (
    Number.isFinite(total) &&
    total > 0
  ) {
    item.total =
      total;
  }

  updateDownloadProgressUI();
}

function finishDownloadProgress(
  id
) {
  downloadProgressState
    .activeDownloads
    .delete(id);

  updateDownloadProgressUI();
}

function failDownloadProgress(
  id
) {
  downloadProgressState
    .activeDownloads
    .delete(id);

  updateDownloadProgressUI();
}

/*
 * Shared manager.
 *
 * files.js uses the same object, so Drive downloads and attachment
 * downloads share exactly one progress bar.
 */
window.__wireDownloadProgress = {
  start:
    startDownloadProgress,

  progress:
    updateDownloadProgress,

  finish:
    finishDownloadProgress,

  fail:
    failDownloadProgress
};


/* =========================================================
 * IMAGE CACHE
 * ========================================================= */

function cacheImageUrl(
  key,
  url
) {
  imageBlobCache.set(
    key,
    url
  );

  while (
    imageBlobCache.size >
    MAX_CACHED_IMAGES
  ) {
    const oldestKey =
      imageBlobCache
        .keys()
        .next()
        .value;

    const oldestUrl =
      imageBlobCache.get(
        oldestKey
      );

    imageBlobCache.delete(
      oldestKey
    );

    if (oldestUrl) {
      if (isBlobUrlReferenced(oldestUrl)) {
        // Still on screen (a long conversation evicts its oldest
        // images while they are visible): revoking would break the
        // rendered <img>'s data-blob-url — and the image viewer opens
        // src straight from that dataset. The blob's decoded bitmap is
        // resident anyway, so keep it alive and let cleanupImageUrls()
        // sweep it once the DOM stops referencing it.
        evictedBlobUrls.add(oldestUrl);
      } else {
        URL.revokeObjectURL(oldestUrl);
      }
    }
  }
}

function getCachedImageUrl(
  key
) {
  const url =
    imageBlobCache.get(
      key
    );

  if (
    url === undefined
  ) {
    return undefined;
  }

  imageBlobCache.delete(
    key
  );

  imageBlobCache.set(
    key,
    url
  );

  return url;
}

function imageAspectRatio(
  msg
) {
  const w =
    Number(
      msg.attachment_width
    );

  const h =
    Number(
      msg.attachment_height
    );

  if (
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0
  ) {
    return `${w} / ${h}`;
  }

  return '4 / 3';
}

function attachmentMediaKind(
  msg
) {
  if (
    isVoiceMessage(msg)
  ) {
    return 'voice';
  }

  const isAudioAttachment =
    isAudio(
      msg.attachment_mime
    ) ||
    isAudio(
      msg.attachment_name
    );

  if (
    isAudioAttachment
  ) {
    return 'audio';
  }

  const isVideoAttachment =
    isVideo(
      msg.attachment_mime
    ) ||
    [
      'mp4',
      'webm',
      'mov',
      'mkv',
      'mjpeg'
    ].includes(
      (
        msg.attachment_name ||
        ''
      )
        .split('.')
        .pop()
        .toLowerCase()
    );

  if (
    isVideoAttachment
  ) {
    return 'video';
  }

  return null;
}

export function mountAttachmentMedia(
  msg,
  messageEl,
  scope
) {
  if (
    !messageEl ||
    !msg.has_attachment
  ) {
    return;
  }

  const kind =
    attachmentMediaKind(
      msg
    );

  let renderPromise;

  if (
    kind === 'voice'
  ) {
    renderPromise =
      renderVoiceMessage(
        msg,
        scope,
        messageEl
      );

  } else if (
    kind === 'audio'
  ) {
    renderPromise =
      renderAudio(
        msg,
        scope,
        messageEl
      );

  } else if (
    kind === 'video'
  ) {
    renderPromise =
      renderVideo(
        msg,
        scope,
        messageEl
      );
  }

  if (
    renderPromise &&
    typeof renderPromise.catch ===
      'function'
  ) {
    renderPromise.catch(
      err => {
        console.error(
          `Failed to render ${kind} attachment for message ${msg.id}:`,
          err
        );
      }
    );
  }
}

export function imageDownloadButtonHtml(
  msg,
  scope
) {
  const isImage =
    msg.has_attachment &&
    msg.attachment_mime &&
    msg.attachment_mime.startsWith(
      'image/'
    );

  if (
    !isImage
  ) {
    return '';
  }

  return `
    <button
      type="button"
      class="chat-msg-download"
      title="Download ${escapeHtml(
        msg.attachment_name
      )}"
      data-action="attachment-download"
      data-msg-id="${msg.id}"
      data-filename="${escapeHtml(
        msg.attachment_name
      )}"
      data-scope="${escapeHtml(scope)}"
      data-mime="${escapeHtml(msg.attachment_mime || '')}"
    >${ICONS.download}</button>`;
}

export function renderAttachment(
  msg,
  scope
) {
  const isImage =
    msg.attachment_mime &&
    msg.attachment_mime.startsWith(
      'image/'
    );

  const prefix =
    scope === 'dm'
      ? 'dm-att'
      : 'att';

  const mediaKind =
    attachmentMediaKind(
      msg
    );

  if (
    mediaKind
  ) {
    return '';
  }

  if (
    isImage
  ) {
    const username =
      msg.username ||
      msg.sender_username ||
      '';

    const userId =
      msg.user_id ??
      msg.sender_id ??
      '';

    const key =
      `${prefix}-${msg.id}`;

    const ratio =
      imageAspectRatio(
        msg
      );

    const cachedUrl =
      getCachedImageUrl(
        key
      );

    const innerHtml =
      cachedUrl
        ? `
        <img
          src="${escapeHtml(
            cachedUrl
          )}"
          alt="attachment"
          class="loaded"
          data-blob-url="${escapeHtml(
            cachedUrl
          )}"
        >
      `
        : `
        <div class="loading-state">
          <div class="spin"></div>
        </div>
      `;

    return `
    <div class="chat-attachment-image-wrap">
      <div
        class="chat-attachment-image"
        id="${key}"
        data-aspect="${ratio}"
        data-scope="${scope}"
        data-filename="${escapeHtml(
          msg.attachment_name
        )}"
        data-username="${escapeHtml(
          username
        )}"
        data-user-id="${escapeHtml(
          userId
        )}"
        ${
          cachedUrl
            ? `data-blob-url="${escapeHtml(
                cachedUrl
              )}"`
            : ''
        }
        data-action="open-image-viewer"
      >${innerHtml}</div>
    </div>`;
  }

  // Text-ish attachments (.txt/.md/.json/source/...) get an inline
  // readable preview card instead of the plain download card — see
  // media/text-preview.js for what counts as previewable and why.
  if (isTextPreviewable(msg)) {
    return textPreviewCardHtml(msg, scope);
  }

  return plainAttachmentCardHtml(msg, scope);
}

// The plain download card: the fallback for every attachment that is
// neither an image, media (audio/video/voice, mounted separately by
// mountAttachmentMedia) nor a text preview.
function plainAttachmentCardHtml(msg, scope) {
  return `
  <div
    class="chat-attachment"
    data-action="attachment-download"
    data-msg-id="${msg.id}"
    data-filename="${escapeHtml(
      msg.attachment_name
    )}"
    data-scope="${escapeHtml(scope)}"
    data-mime="${escapeHtml(msg.attachment_mime || '')}"
  >
    ${ICONS.file}

    <div class="chat-attachment-info">
      <div class="chat-attachment-name">
        ${escapeHtml(
          msg.attachment_name
        )}
      </div>

      <div class="chat-attachment-size">
        ${formatBytes(
          msg.attachment_size
        )}
      </div>
    </div>

    ${ICONS.download}
  </div>`;
}

export async function loadChatImage(
  id,
  scope
) {
  const prefix =
    scope === 'dm'
      ? 'dm-att'
      : 'att';

  const key =
    `${prefix}-${id}`;

  const el =
    document.getElementById(
      key
    );

  if (!el) {
    return;
  }

  // Group images are decrypted by chat/group-attachments.js and carry
  // their own blob URL; there is nothing to fetch from the chat endpoint.
  if (scope === 'group') {
    return el.dataset.blobUrl || undefined;
  }

  const cachedUrl =
    getCachedImageUrl(
      key
    );

  if (
    cachedUrl
  ) {
    if (
      !el.querySelector(
        'img'
      )
    ) {
      el.innerHTML = `
        <img
          src="${cachedUrl}"
          alt="attachment"
          class="loaded"
          data-blob-url="${cachedUrl}"
        >
      `;
    }

    el.dataset.blobUrl =
      cachedUrl;

    // Resolve with the URL even when the element is gone — callers
    // that only needed the URL (the image viewer's thumbnail strip)
    // rely on this; the cache-hit branch must not resolve undefined.
    return cachedUrl;
  }

  if (
    pendingLoads.has(
      key
    )
  ) {
    return pendingLoads.get(
      key
    ).promise;
  }

  const controller =
    new AbortController();

  const loadPromise =
    (async () => {
      try {
        const url =
          scope === 'dm'
            ? `/api/dm/attachments/${id}`
            : `/api/chat/attachments/${id}`;

        // End-to-end encrypted attachments: authenticated ciphertext
        // download + decrypt. A tampered file rejects here and falls
        // through to the normal "Failed to load image" placeholder.
        const blob =
          getAttachmentSecret(
            scope,
            id
          )
            ? await fetchDecryptedAttachment(
                scope,
                id,
                {
                  signal:
                    controller.signal
                }
              )
            : await fetchBlob(
                url,
                {
                  signal:
                    controller.signal
                }
              );

        const objectURL =
          URL.createObjectURL(
            blob
          );

        cacheImageUrl(
          key,
          objectURL
        );

        const liveEl =
          document.getElementById(
            key
          );

        if (
          !liveEl ||
          !document.body.contains(
            liveEl
          )
        ) {
          // The element the caller rendered this for is gone, but the
          // blob is now cached — hand the URL back anyway so callers
          // that only wanted the URL (the image viewer's thumbnail
          // strip) don't lose it, and the next render of that message
          // hits the cache instead of re-fetching.
          return objectURL;
        }

        liveEl.innerHTML =
          '';

        liveEl.dataset.blobUrl =
          objectURL;

        const img =
          document.createElement(
            'img'
          );

        img.src =
          objectURL;

        img.alt =
          'attachment';

        img.dataset.blobUrl =
          objectURL;

        img.onerror =
          () => {
            imageBlobCache.delete(
              key
            );

            URL.revokeObjectURL(
              objectURL
            );

            delete liveEl.dataset.blobUrl;

            liveEl.innerHTML =
              '<div class="text-muted">Image broken</div>';
          };

        if (
          img.decode
        ) {
          img.decode()
            .then(
              () => {
                img.classList.add(
                  'loaded'
                );
              }
            )
            .catch(
              () => {
                img.classList.add(
                  'loaded'
                );
              }
            );
        } else {
          img.onload =
            () => {
              img.classList.add(
                'loaded'
              );
            };
        }

        liveEl.appendChild(
          img
        );

        return objectURL;

      } catch (e) {
        if (
          e.name ===
          'AbortError'
        ) {
          return;
        }

        console.error(
          `Failed to load image attachment ${id}:`,
          e
        );

        if (
          document.body.contains(
            el
          )
        ) {
          el.innerHTML =
            '<div class="text-muted">Failed to load image</div>';
        }

      } finally {
        if (
          pendingLoads.get(
            key
          )?.promise ===
          loadPromise
        ) {
          pendingLoads.delete(
            key
          );
        }
      }
    })();

  pendingLoads.set(
    key,
    {
      promise:
        loadPromise,
      controller
    }
  );

  return loadPromise;
}

/* =========================================================
 * TEXT ATTACHMENT PREVIEW
 * ========================================================= */

// In-flight text-preview fetches and decoded previews, keyed by the
// same `dm-txt-${id}` / `att-txt-${id}` id the preview card carries.
// A preview that is already rendering is never re-fetched; a failed
// one is dropped from pending so a later render can retry.
const pendingTextLoads = new Map();

// Decoded previews, keyed the same way. Bounded: each preview is at
// most TEXT_PREVIEW_MAX_BYTES, and the cap bounds how much decoded
// text can sit in memory across conversations. Oldest entries are
// evicted first (Map iteration order is insertion order).
const TEXT_PREVIEW_CACHE_LIMIT = 8;
const textPreviewCache = new Map();

function textPreviewKey(
  scope,
  id
) {
  return `${
    scope === 'dm'
      ? 'dm-txt'
      : 'att-txt'
  }-${id}`;
}

// A preview that cannot be shown (too large, not really text, failed
// fetch) reverts to the plain download card — the same card the
// attachment would have had without the preview feature.
function fallbackToPlainCard(
  card,
  msg,
  scope
) {
  if (
    !card ||
    !document.body.contains(
      card
    )
  ) {
    return;
  }

  card.outerHTML =
    plainAttachmentCardHtml(
      msg,
      scope
    );
}

function renderTextPreviewBody(
  card,
  body,
  text,
  msg
) {
  // Recognised source languages get syntax highlighting; anything else
  // (and anything over the highlighter's size cap) stays plain escaped
  // text. The highlighter escapes every character, so the rendered
  // body is inert HTML either way.
  const language = msg
    ? detectLanguage(msg.attachment_name, msg.attachment_mime)
    : null;

  // Capture the reader's scroll position BEFORE the content lands: the
  // full text grows the card by far more than the "Loading preview…"
  // placeholder did, and the expand-into-view guard must judge the
  // reader's position from before that growth (see ensureExpandedCardVisible).
  const container = card.closest('.chat-messages');
  const nearBottomBefore =
    container
      ? container.scrollHeight -
          container.scrollTop -
          container.clientHeight <= 80
      : null;

  body.innerHTML = text
    ? language
      ? highlightSource(text, language)
      : escapeHtml(text)
    : '<span class="chat-text-card-empty">Empty file</span>';

  const meta =
    card.querySelector(
      '.chat-text-card-meta'
    );

  if (meta) {
    const bytes =
      new TextEncoder()
        .encode(text).length;
    const lines = text
      ? text.split(/\r\n|\n|\r/).length
      : 0;

    meta.textContent =
      `${formatBytes(bytes)} · ${lines} ` +
      `${lines === 1 ? 'line' : 'lines'}`;
  }

  // The preview content lands asynchronously — a reader can expand the
  // card while "Loading preview…" is still showing, and the full text
  // then grows the card by far more than the loading placeholder did.
  // Re-apply the expand-into-view adjustment once the real content
  // is in (no-op while the card is collapsed), judging the reader's
  // position from before the growth.
  if (
    card.classList.contains(
      'is-expanded'
    )
  ) {
    ensureExpandedCardVisible(card, nearBottomBefore);
  }
}

/**
 * Loads and renders the inline preview of a text-ish attachment.
 * Mirror of loadChatImage(): dedupes in-flight loads, fetches through
 * the attachment's own E2EE path, and bails out silently when the
 * card has already been torn down. Called from the message render
 * path (queueMicrotask) exactly like the image loader is.
 */
export async function loadTextPreview(
  msg,
  scope
) {
  if (!isTextPreviewable(msg)) {
    return;
  }

  const key =
    textPreviewKey(
      scope,
      msg.id
    );

  const pending =
    pendingTextLoads.get(
      key
    );

  if (pending) {
    return pending.promise;
  }

  const card =
    document.getElementById(
      key
    );

  if (
    !card ||
    !document.body.contains(
      card
    )
  ) {
    return;
  }

  const body =
    card.querySelector(
      '.chat-text-card-body'
    );

  if (
    !body ||
    body.dataset.loaded === '1'
  ) {
    return;
  }

  const cached =
    textPreviewCache.get(
      key
    );

  if (cached !== undefined) {
    renderTextPreviewBody(
      card,
      body,
      cached,
      msg
    );
    return;
  }

  const controller =
    new AbortController();

  const loadPromise =
    (async () => {
      try {
        // Same fetch path as loadChatImage(): E2EE attachments come
        // through the per-file key, plain ones download directly.
        const blob =
          getAttachmentSecret(
            scope,
            msg.id
          )
            ? await fetchDecryptedAttachment(
                scope,
                msg.id,
                {
                  signal:
                    controller.signal
                }
              )
            : await fetchBlob(
                scope === 'dm'
                  ? `/api/dm/attachments/${msg.id}`
                  : `/api/chat/attachments/${msg.id}`,
                {
                  signal:
                    controller.signal
                }
              );

        // The declared size can lie; the bytes get the final say.
        if (
          blob.size >
          TEXT_PREVIEW_MAX_BYTES
        ) {
          fallbackToPlainCard(
            card,
            msg,
            scope
          );
          return;
        }

        const result =
          await readTextPreview(
            blob
          );

        if (!result.ok) {
          // Not really text (or unreadable bytes): the plain card is
          // the honest fallback.
          fallbackToPlainCard(
            card,
            msg,
            scope
          );
          return;
        }

        textPreviewCache.set(
          key,
          result.text
        );

        while (
          textPreviewCache.size >
          TEXT_PREVIEW_CACHE_LIMIT
        ) {
          textPreviewCache.delete(
            textPreviewCache
              .keys()
              .next()
              .value
          );
        }

        // The card may have been replaced (edit, re-render, message
        // removal) while the fetch was in flight.
        const liveCard =
          document.getElementById(
            key
          );

        const liveBody =
          liveCard?.querySelector(
            '.chat-text-card-body'
          );

        if (
          !liveCard ||
          !liveBody ||
          !document.body.contains(
            liveCard
          )
        ) {
          return;
        }

        liveBody.dataset.loaded =
          '1';

        renderTextPreviewBody(
          liveCard,
          liveBody,
          result.text,
          msg
        );

      } catch (e) {
        if (
          e.name ===
          'AbortError'
        ) {
          return;
        }

        console.error(
          `Failed to load text attachment preview for ${scope} attachment ${msg.id}:`,
          e
        );

        fallbackToPlainCard(
          card,
          msg,
          scope
        );
      } finally {
        if (
          pendingTextLoads.get(
            key
          )?.controller ===
            controller
        ) {
          pendingTextLoads.delete(
            key
          );
        }
      }
    })();

  pendingTextLoads.set(
    key,
    {
      promise:
        loadPromise,
      controller
    }
  );

  return loadPromise;
}

export function cleanupImageUrls(
  container,
  scope
) {
  if (
    !container
  ) {
    return;
  }

  const prefix =
    scope === 'dm'
      ? 'dm-att'
      : 'att';

  // LRU-evicted blob URLs kept alive because a rendered <img> still
  // referenced them: this container's images are about to leave the
  // DOM, so revoke whatever the DOM no longer references.
  if (evictedBlobUrls.size > 0) {
    for (const url of evictedBlobUrls) {
      if (!isBlobUrlReferenced(url)) {
        URL.revokeObjectURL(url);
        evictedBlobUrls.delete(url);
      }
    }
  }

  container
    .querySelectorAll(
      '.chat-attachment-image'
    )
    .forEach(
      el => {
        const id =
          el.id
            .split('-')
            .pop();

        const key =
          `${prefix}-${id}`;

        const entry =
          pendingLoads.get(
            key
          );

        if (
          entry
        ) {
          entry.controller.abort();

          pendingLoads.delete(
            key
          );
        }
      }
    );

  // Text previews carry their key in the card's own id (dm-txt-/att-txt-).
  container
    .querySelectorAll(
      '.chat-text-card[data-msg-id]'
    )
    .forEach(
      el => {
        const entry =
          pendingTextLoads.get(
            el.id
          );

        if (
          entry
        ) {
          entry.controller.abort();

          pendingTextLoads.delete(
            el.id
          );
        }

        textPreviewCache.delete(
          el.id
        );
      }
    );
}

/**
 * Revokes the decrypted blob: URLs that audio/video/voice players own
 * (stamped as data-blob-url) anywhere under `root`. Called on every
 * lifecycle exit: message removal, view teardown, and thread/composer
 * destroy. Images are NOT handled here: their blob URLs live in
 * imageBlobCache and are revoked by revokeAttachmentImage().
 */
export function revokeMediaPlayerBlobUrls(
  root
) {
  if (
    !root ||
    typeof root.querySelectorAll !==
      'function'
  ) {
    return;
  }

  root
    .querySelectorAll(
      'audio[data-blob-url], video[data-blob-url]'
    )
    .forEach(
      el => {
        const url =
          el.dataset.blobUrl;

        if (url) {
          URL.revokeObjectURL(
            url
          );
        }

        delete el.dataset.blobUrl;
      }
    );
}

export function revokeAttachmentImage(
  id,
  scope
) {
  const prefix =
    scope === 'dm'
      ? 'dm-att'
      : 'att';

  const key =
    `${prefix}-${id}`;

  const entry =
    pendingLoads.get(
      key
    );

  if (
    entry
  ) {
    entry.controller.abort();

    pendingLoads.delete(
      key
    );
  }

  const url =
    imageBlobCache.get(
      key
    );

  if (
    url
  ) {
    imageBlobCache.delete(
      key
    );

    URL.revokeObjectURL(
      url
    );
  }

  // The matching text preview, if any: same id, different prefix.
  const textKey =
    textPreviewKey(
      scope,
      id
    );

  const textEntry =
    pendingTextLoads.get(
      textKey
    );

  if (textEntry) {
    textEntry.controller.abort();

    pendingTextLoads.delete(
      textKey
    );
  }

  textPreviewCache.delete(
    textKey
  );
}

export function cancelAllAttachmentLoads() {
  for (
    const { controller }
    of pendingLoads.values()
  ) {
    controller.abort();
  }

  pendingLoads.clear();
}

/**
 * Drops every cached attachment artifact for a logged-out session:
 * the decrypted-image blob URLs, the decoded text previews, and any
 * in-flight fetches. This is the session boundary — everything here is
 * decrypted content belonging to the signed-in identity and must not
 * outlive the session. Wired to the global wire:logout event (see the
 * listener at the bottom of this file), mirroring clearAllAttachmentSecrets()
 * / clearMediaTokenCache() in auth.js's logout sequence.
 */
export function clearAttachmentImageCache() {
  cancelAllAttachmentLoads();

  for (const entry of pendingTextLoads.values()) {
    try {
      entry.controller.abort();
    } catch (e) {
      // abort() does not throw; defensive only.
    }
  }
  pendingTextLoads.clear();
  textPreviewCache.clear();

  for (const url of imageBlobCache.values()) {
    URL.revokeObjectURL(url);
  }
  imageBlobCache.clear();

  // Evicted-but-still-referenced URLs held back from revocation earlier
  // (see cacheImageUrl): none of their images survive a logout, so all
  // of them can go now.
  for (const url of evictedBlobUrls) {
    URL.revokeObjectURL(url);
  }
  evictedBlobUrls.clear();
}


/* =========================================================
 * DOWNLOAD HELPERS
 * ========================================================= */

function isNativeCapacitor() {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

function handleNativeDownloadAuthError(
  error
) {
  const status =
    Number(
      error?.data?.httpStatus ??
      error?.httpStatus ??
      0
    );

  if (
    status !== 401
  ) {
    return false;
  }

  if (
    typeof logout ===
    'function'
  ) {
    try {
      logout();

    } catch (logoutError) {
      console.error(
        '[Download] Logout failed:',
        logoutError
      );
    }
  }

  return true;
}


/* =========================================================
 * NATIVE DOWNLOAD
 * ========================================================= */

async function downloadAttachmentNative(
  id,
  name,
  scope,
  downloadId,
  mimeType
) {
  const token =
    getToken();

  if (!token) {
    throw new Error(
      'Authentication required'
    );
  }

  const url =
    scope === 'dm'
      ? `/api/dm/attachments/${id}?download=1`
      : `/api/chat/attachments/${id}?download=1`;

  const resolvedUrl =
    resolveServerUrl(
      url
    );

  const safeName =
    sanitizeFilename(
      name
    );

  // Wire/<Images|Videos|Audio|Files>/<name>, created on demand — see
  // files/downloadDestination.js. This is the same resolver the
  // Files-tab/shared-link downloads use (files/download.js), so every
  // native download path shares one categorization/storage
  // implementation.
  let destination;

  try {
    destination =
      await resolveNativeDestination(
        mimeType,
        safeName
      );
  } catch (error) {
    console.error(
      '[Download] Could not prepare Wire folder:',
      error
    );

    throw new Error(
      'Could not create the Wire download folder'
    );
  }

  const destinationUri =
    destination.uri;

  const finalName =
    destination.filename;

  console.log(
    '[Download] Native download:',
    {
      id,
      scope,
      name:
        finalName,
      category:
        destination.category,
      url:
        resolvedUrl,
      destination:
        destinationUri,
      downloadId
    }
  );

  let progressListener =
    null;

  try {
    progressListener =
      await FileTransfer.addListener(
        'progress',
        progress => {
          if (!progress) {
            return;
          }

          const bytes =
            Number(
              progress.bytes
            ) || 0;

          const contentLength =
            Number(
              progress.contentLength
            ) || 0;

          updateDownloadProgress(
            downloadId,
            {
              bytes,
              contentLength
            }
          );
        }
      );

    const result =
      await FileTransfer.downloadFile({
        url:
          resolvedUrl,

        path:
          destinationUri,

        headers: {
          Authorization:
            `Bearer ${token}`
        },

        progress:
          true,

        connectTimeout:
          60_000,

        readTimeout:
          60_000
      });

    return {
      ...result,

      uri:
        destinationUri,

      filename:
        finalName
    };

  } catch (error) {
    console.error(
      '[Download] Native transfer failed:',
      error
    );

    if (
      handleNativeDownloadAuthError(
        error
      )
    ) {
      throw new Error(
        'Session expired'
      );
    }

    const status =
      error?.data?.httpStatus ??
      error?.httpStatus;

    const serverBody =
      error?.data?.body;

    if (
      status
    ) {
      throw new Error(
        `Download failed (${status})${
          serverBody
            ? `: ${serverBody}`
            : ''
        }`
      );
    }

    throw error;

  } finally {
    if (
      progressListener
    ) {
      try {
        await progressListener.remove();

      } catch (error) {
        console.warn(
          '[Download] Failed to remove progress listener:',
          error
        );
      }
    }
  }
}


/* =========================================================
 * WEB / ELECTRON STREAMING DOWNLOAD
 * ========================================================= */

/**
 * Browser and Electron both use the normal Fetch API.
 *
 * Instead of fetchBlob(), this reads response.body chunk-by-chunk,
 * allowing the same progress UI to work in:
 *
 *   - normal browser
 *   - PWA
 *   - Electron
 *
 * The server's Content-Length is used for percentage when available.
 */
async function downloadAttachmentWeb(
  id,
  name,
  scope,
  downloadId
) {
  const token =
    getToken();

  if (!token) {
    throw new Error(
      'Authentication required'
    );
  }

  const url =
    scope === 'dm'
      ? `/api/dm/attachments/${id}?download=1`
      : `/api/chat/attachments/${id}?download=1`;

  const resolvedUrl =
    resolveServerUrl(
      url
    );

  console.log(
    '[Download] Web/Electron streaming download:',
    {
      id,
      scope,
      name,
      url:
        resolvedUrl,
      downloadId
    }
  );

  const response =
    await fetch(
      resolvedUrl,
      {
        method:
          'GET',

        headers: {
          Authorization:
            `Bearer ${token}`
        }
      }
    );

  if (
    !response.ok
  ) {
    if (
      response.status ===
      401
    ) {
      if (
        typeof logout ===
        'function'
      ) {
        try {
          logout();

        } catch (logoutError) {
          console.error(
            '[Download] Logout failed:',
            logoutError
          );
        }
      }

      throw new Error(
        'Session expired'
      );
    }

    let serverBody =
      '';

    try {
      serverBody =
        await response.text();

    } catch {
      // Ignore body parsing failure.
    }

    throw new Error(
      `Download failed (${response.status})${
        serverBody
          ? `: ${serverBody}`
          : ''
      }`
    );
  }

  /*
   * Content-Length is the only reliable way for a normal HTTP
   * response to expose an exact total byte count.
   *
   * If absent, the progress UI remains indeterminate but speed
   * still works.
   */
  const contentLength =
    Number(
      response.headers.get(
        'content-length'
      )
    );

  const total =
    Number.isFinite(
      contentLength
    ) &&
    contentLength > 0
      ? contentLength
      : 0;

  updateDownloadProgress(
    downloadId,
    {
      bytes:
        0,

      contentLength:
        total
    }
  );

  /*
   * Some older WebViews may not expose response.body.
   *
   * In that case fall back to response.blob().
   * The download still works, but exact streaming progress is
   * unavailable in that environment.
   */
  if (
    !response.body ||
    typeof response.body.getReader !==
      'function'
  ) {
    const blob =
      await response.blob();

    updateDownloadProgress(
      downloadId,
      {
        bytes:
          blob.size,

        contentLength:
          total ||
          blob.size
      }
    );

    const objectURL =
      URL.createObjectURL(
        blob
      );

    try {
      const a =
        document.createElement(
          'a'
        );

      a.href =
        objectURL;

      a.download =
        name ||
        'download';

      document.body.appendChild(
        a
      );

      a.click();

      a.remove();

    } finally {
      setTimeout(
        () => {
          URL.revokeObjectURL(
            objectURL
          );
        },
        1000
      );
    }

    return;
  }

  const reader =
    response.body.getReader();

  const chunks =
    [];

  let downloaded =
    0;

  try {
    while (
      true
    ) {
      const {
        done,
        value
      } =
        await reader.read();

      if (
        done
      ) {
        break;
      }

      if (
        value
      ) {
        chunks.push(
          value
        );

        downloaded +=
          value.byteLength;

        updateDownloadProgress(
          downloadId,
          {
            bytes:
              downloaded,

            contentLength:
              total
          }
        );
      }
    }

  } finally {
    try {
      reader.releaseLock();

    } catch {
      // Nothing to release.
    }
  }

  /*
   * Reconstruct a Blob after the stream is complete.
   *
   * This keeps the existing browser/Electron download behavior
   * without requiring filesystem-specific APIs.
   */
  const blob =
    new Blob(
      chunks,
      {
        type:
          response.headers.get(
            'content-type'
          ) ||
          'application/octet-stream'
      }
    );

  updateDownloadProgress(
    downloadId,
    {
      bytes:
        downloaded,

      contentLength:
        total ||
        downloaded
    }
  );

  const objectURL =
    URL.createObjectURL(
      blob
    );

  try {
    const a =
      document.createElement(
        'a'
      );

    a.href =
      objectURL;

    a.download =
      name ||
      'download';

    document.body.appendChild(
      a
    );

    a.click();

    a.remove();

  } finally {
    setTimeout(
      () => {
        URL.revokeObjectURL(
          objectURL
        );
      },
      1000
    );
  }
}


/* =========================================================
 * PUBLIC DOWNLOAD API
 * ========================================================= */

async function downloadEncryptedAttachment(
  id,
  filename,
  scope,
  downloadId
) {
  if (
    isAttachmentUnreadable(
      scope,
      id
    )
  ) {
    throw new Error(
      'This attachment cannot be decrypted'
    );
  }

  const blob =
    await fetchDecryptedAttachment(
      scope,
      id
    );

  updateDownloadProgress(
    downloadId,
    {
      bytes:
        blob.size,
      contentLength:
        blob.size
    }
  );

  const objectURL =
    URL.createObjectURL(
      blob
    );

  try {
    const anchor =
      document.createElement(
        'a'
      );

    anchor.href =
      objectURL;
    anchor.download =
      filename;
    anchor.rel =
      'noopener';
    anchor.style.display =
      'none';

    document.body.appendChild(
      anchor
    );
    anchor.click();
    anchor.remove();
  } finally {
    // The browser has the blob by the time click() returns control;
    // revoke on the next tick plus a grace period for slow starts.
    const timer =
      setTimeout(
        () => URL.revokeObjectURL(
          objectURL
        ),
        30000
      );

    if (
      timer &&
      typeof timer.unref ===
        'function'
    ) {
      timer.unref();
    }
  }
}

// Scopes whose files never live on the server as a fetchable attachment
// (group attachments: the bytes are decrypted client-side and held in
// memory). Such a scope registers its own saver here; downloadAttachment()
// hands the request over instead of hitting /api/chat/attachments/:id.
const scopeDownloaders = new Map();

export function registerScopeDownloader(scope, fn) {
  if (typeof fn === 'function') {
    scopeDownloaders.set(scope, fn);
  } else {
    scopeDownloaders.delete(scope);
  }
}

export async function downloadAttachment(
  id,
  name,
  scope,
  mimeType
) {
  const filename =
    sanitizeFilename(
      name
    );

  const scopeDownloader =
    scopeDownloaders.get(
      scope
    );

  if (
    scopeDownloader
  ) {
    try {
      await scopeDownloader(
        id,
        filename
      );
    } catch (e) {
      console.error(
        '[Download] Failed:',
        e
      );

      showToast(
        'Download failed: ' +
          (
            e?.message ||
            'Unknown error'
          ),
        'error'
      );
    }

    return;
  }

  const downloadId =
    `attachment-${scope}-${id}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`;

  startDownloadProgress(
    downloadId,
    filename
  );

  try {
    console.log(
      '[Download] Requested:',
      {
        id,
        name:
          filename,
        scope,
        mimeType,
        native:
          isNativeCapacitor(),
        downloadId
      }
    );

    // End-to-end encrypted DM attachment: the server only has
    // ciphertext, so (also on native) it is fetched, decrypted in the
    // client and saved from a blob. Not exercised on a real device.
    if (
      scope === 'dm' &&
      (
        getAttachmentSecret(
          scope,
          id
        ) ||
        isAttachmentUnreadable(
          scope,
          id
        )
      )
    ) {
      await downloadEncryptedAttachment(
        id,
        filename,
        scope,
        downloadId
      );

      finishDownloadProgress(
        downloadId
      );

      return;
    }

    if (
      isNativeCapacitor()
    ) {
      const result =
        await downloadAttachmentNative(
          id,
          filename,
          scope,
          downloadId,
          mimeType
        );

      finishDownloadProgress(
        downloadId
      );

      showToast(
        // May differ from `filename` if a same-named file already
        // existed in that Wire category folder.
        `Downloaded: ${result?.filename || filename}`,
        'success'
      );

      return;
    }

    /*
     * Browser + Electron.
     *
     * Both use streaming Fetch here, so both get:
     *
     *   percentage
     *   downloaded bytes
     *   speed
     *
     * when the server supplies Content-Length.
     */
    await downloadAttachmentWeb(
      id,
      filename,
      scope,
      downloadId
    );

    finishDownloadProgress(
      downloadId
    );

  } catch (e) {
    console.error(
      '[Download] Failed:',
      e
    );

    failDownloadProgress(
      downloadId
    );

    showToast(
      'Download failed: ' +
        (
          e?.message ||
          'Unknown error'
        ),
      'error'
    );
  }
}

window.downloadAttachment =
  downloadAttachment;

registerActions({
  'audio-player-download': (el) => {
    const msgId = Number(el.dataset.msgId);
    const filename = el.dataset.filename;
    const scope = el.dataset.scope;
    const mime = el.dataset.mime;
    if (!Number.isFinite(msgId) || !filename || !scope) return;
    downloadAttachment(msgId, filename, scope, mime);
  },
  'attachment-download': (el) => {
    const msgId = Number(el.dataset.msgId);
    const filename = el.dataset.filename;
    const scope = el.dataset.scope;
    const mime = el.dataset.mime;
    if (!Number.isFinite(msgId) || !filename || !scope) return;
    downloadAttachment(msgId, filename, scope, mime);
  },
});

// Session boundary: every cached image blob, decoded text preview and
// in-flight fetch belongs to the signed-in identity and must not outlive
// the session. Logout fires wire:logout (core/auth.js), which clears the
// attachment secrets and media-token cache too — the decrypted media
// cache is the same boundary. Mirrors voice-waveform.js's listener.
if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener(
    'wire:logout',
    clearAttachmentImageCache
  );
}
