// ============================================================
// Image viewer / lightbox
//
// Opens when a chat/DM image attachment is clicked (wired in
// attachments.js's renderAttachment() -> window.openImageViewer,
// same pattern as window.downloadAttachment). Reuses the blob URL
// that loadChatImage() already fetched and stored on the attachment
// element (see attachments.js) instead of loading the image again,
// and reuses downloadAttachment() itself for the Download button.
//
// Navigation: the viewer also builds a thumbnail strip of every image
// attachment in the same conversation (collected from the rendered
// message list on open), with prev/next buttons, arrow keys and
// horizontal swipe. Thumbnails reuse the attachments.js image cache —
// an already-loaded image is never re-fetched, and uncached ones are
// loaded through the same loadChatImage() path the message list uses.
// ============================================================

import { downloadAttachment, loadChatImage } from './attachments.js';
import { avatarHtml } from '../ui/avatar.js';
import { pushOverlay, closeOverlay } from '../core/navigation.js';
import { registerActions } from '../ui/actions.js';

// Cycle through a few sensible zoom levels for the toolbar
// button/double-tap (keeps those predictable and easy to reset);
// pinch-to-zoom below overrides these with continuous scaling
// while the gesture is active.
const ZOOM_LEVELS = [1, 1.75, 2.5];
const MIN_SCALE = 1;
const MAX_SCALE = 4;

let zoomIndex = 0;
let scale = 1; // current continuous scale — normally equals ZOOM_LEVELS[zoomIndex], but pinch can set any value in between
let current = null; // { msgId, scope, filename } for the open image

// Pan state (only meaningful while scale > 1). Reset on every
// open and every zoom-level change so the image always starts centered.
let panX = 0, panY = 0;
let maxPanX = 0, maxPanY = 0;
let isPanning = false;
let panStartX = 0, panStartY = 0, panOriginX = 0, panOriginY = 0;

// Active pointers during a potential pinch gesture, keyed by
// pointerId -> {x, y}. Pointer Events report each touch separately
// (unlike mouse events), so tracking this map is what lets us
// detect "exactly two fingers down" and measure the distance
// between them without any touch-specific APIs.
const activePointers = new Map();
let isPinching = false;
let pinchStartDist = 0;
let pinchStartScale = 1;

// Double-tap detection (a tap being a pointer that went down and up
// again without turning into a drag or a pinch).
let lastTapTime = 0;
let lastTapX = 0, lastTapY = 0;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP = 30; // px

// A pan that never actually moved is a tap, not a drag: pointerdown on a
// zoomed image starts a pan (so a drag can pan it), but a finger/mouse
// that goes straight down and back up without traveling must still count
// as a tap — otherwise double-tap-to-zoom-out never fires while zoomed
// in. Anything moving more than this slop is a real pan.
const PAN_TAP_SLOP = 8; // px
let panMoved = false;

// ---------------------------------------------------------------
// Navigation state (thumbnail strip + prev/next)
// ---------------------------------------------------------------
// navItems: the CONSECUTIVE run of image messages containing the image
// the viewer was opened from (Telegram-style grouping: a non-image
// message ends the run), in DOM order — { el, scope, msgId, filename,
// username, userId, thumbEl }. navIndex points at the currently shown
// one.
// navToken guards async thumbnail loads: a navigation that happened
// while an image was still loading must not paint over the newer one.
let navItems = [];
let navIndex = -1;
let navToken = 0;
let thumbObserver = null;

// The outgoing image's slide: a cloned ghost of the image being
// switched AWAY from, appended to the stage and animated out in the
// direction of travel while the incoming image slides in (the Telegram
// cross-slide). Tracked so a new navigation can cancel the previous
// one; removed by its own animationend plus a safety timer.
let switchGhost = null;

// Resize handler for the thumbnail-strip window (attached while the
// viewer is open, removed on close — see applyThumbWindow()).
let thumbWindowListener = null;

function getEls() {
  return {
    modal: document.getElementById('image-viewer'),
    img: document.getElementById('image-viewer-img'),
    stage: document.querySelector('.image-viewer-stage'),
    usernameEl: document.getElementById('image-viewer-username'),
    avatarSlot: document.getElementById('image-viewer-avatar-slot'),
  };
}

function applyTransform(img) {
  img.style.transform = scale === 1 ? '' : `translate(${panX}px, ${panY}px) scale(${scale})`;
  img.classList.toggle('zoomed', scale > 1);
}

// How far the image can be panned before it would leave the stage
// with empty space showing — keeps dragging from stranding the
// image somewhere unreachable/off-screen.
function updatePanLimits(img, stage) {
  if (scale <= 1) { maxPanX = 0; maxPanY = 0; return; }
  const stageRect = stage.getBoundingClientRect();
  const scaledW = img.clientWidth * scale;
  const scaledH = img.clientHeight * scale;
  maxPanX = Math.max(0, (scaledW - stageRect.width) / 2);
  maxPanY = Math.max(0, (scaledH - stageRect.height) / 2);
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

// ---------------------------------------------------------------
// Navigation (thumbnail strip + prev/next)
// ---------------------------------------------------------------
// The strip collects only the CONSECUTIVE run of image messages
// containing the clicked image (same scope, same message list
// container), in DOM order: any message that is not an image message
// ends the run, so images separated by text, files or reactions never
// share a strip or a prev/next cycle. Thumbnails reuse the
// attachments.js image cache: already-loaded images are shown straight
// from their blob URL and uncached ones are fetched through
// loadChatImage() (which dedupes against the chat list's own loads),
// so nothing is ever re-downloaded just to fill the strip.

function collectNavItems(fromEl) {
  const container = fromEl.closest('.chat-messages');
  if (!container) {
    return [];
  }

  const scope = fromEl.dataset.scope || '';
  const scopeSelector = scope
    ? `[data-scope="${CSS.escape(scope)}"]`
    : '';

  // Walk outward from the clicked image's message row, one row at a
  // time, and keep going only while each row is itself an image
  // message: the first non-image message (text, a file, anything) ends
  // the run in both directions.
  const clickedRow = fromEl.closest('.chat-msg');
  if (!clickedRow) {
    return [];
  }

  const rows = [...container.querySelectorAll('.chat-msg')];
  const start = rows.indexOf(clickedRow);
  if (start < 0) {
    return [];
  }

  const imageItem = (row) => {
    const el = row.querySelector(
      `.chat-attachment-image${scopeSelector}`
    );
    return el
      ? {
          el,
          scope,
          msgId: el.id.split('-').pop(),
          filename: el.dataset.filename || 'download',
          username: el.dataset.username || '',
          userId: el.dataset.userId || '',
          thumbEl: null,
          loadState: 'idle', // idle | loading | loaded | unavailable
          thumbUrl: el.dataset.blobUrl || '',
        }
      : null;
  };

  const items = [];
  const clicked = imageItem(clickedRow);
  if (clicked) items.push(clicked);

  for (let i = start - 1; i >= 0; i--) {
    const item = imageItem(rows[i]);
    if (!item) break;
    items.unshift(item);
  }

  for (let i = start + 1; i < rows.length; i++) {
    const item = imageItem(rows[i]);
    if (!item) break;
    items.push(item);
  }

  return items;
}

// Pull the blob URL for one nav item from the shared image cache —
// fetching it through loadChatImage() when it isn't cached yet, which
// also warms the chat list's own copy (cache hit => no network).
// Returns the URL, or '' when the image is unavailable (deleted,
// removed from the DOM, or fetch failed).
async function ensureNavItemImage(item) {
  if (!item) return '';

  if (item.loadState === 'loaded') return item.thumbUrl;
  if (item.loadState === 'loading') {
    // Already in flight — wait for the same promise to settle.
    await item.loadPromise.catch(() => {});
    return item.thumbUrl;
  }
  if (item.loadState === 'unavailable') return '';

  if (!item.el || !document.body.contains(item.el)) {
    // The conversation changed underneath the open viewer, or the
    // message was deleted while it was open.
    item.loadState = 'unavailable';
    return '';
  }

  const cached = item.el.dataset.blobUrl;
  if (cached) {
    item.thumbUrl = cached;
    item.loadState = 'loaded';
    return cached;
  }

  item.loadState = 'loading';
  item.loadPromise = loadChatImage(item.msgId, item.scope)
    .then((url) => {
      // loadChatImage() resolves with the cached object URL — even
      // when the chat element was detached mid-fetch — so the
      // thumbnail still gets its picture.
      item.thumbUrl = url || '';
      item.loadState = url ? 'loaded' : 'unavailable';
      return item.thumbUrl;
    })
    .catch(() => {
      item.loadState = 'unavailable';
      item.thumbUrl = '';
      return '';
    })
    .finally(() => {
      item.loadPromise = null;
    });

  return item.loadPromise;
}

function updateThumb(item) {
  if (!item.thumbEl || !item.el) return;

  if (item.loadState === 'loaded' && item.thumbUrl) {
    let img = item.thumbEl.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.alt = '';
      // Deliberately NOT loading="lazy": the strip is built while the
      // viewer is still hidden (display:none), and a lazily-loaded img
      // in a hidden subtree never fires its load/error events — a
      // revoked blob URL would silently leave the thumb blank instead
      // of marking it unavailable. Network savings are handled by the
      // IntersectionObserver gating (uncached thumbs get no src until
      // they scroll into view), and cached thumbs reuse the already-
      // decoded blob bitmap, so eager src here costs no extra decode.
      // A blob URL can go stale between thumbnail creation and paint
      // (conversation torn down, cache evicted): mark the thumb
      // unavailable instead of showing a broken-image glyph.
      img.addEventListener('error', () => {
        if (item.loadState === 'loaded') {
          item.loadState = 'unavailable';
          item.thumbUrl = '';
          img.remove();
          item.thumbEl.classList.add('unavailable');
        }
      }, { once: true });
      item.thumbEl.replaceChildren(img);
    }
    if (img.src !== item.thumbUrl) img.src = item.thumbUrl;
    item.thumbEl.classList.remove('unavailable');
  } else {
    const img = item.thumbEl.querySelector('img');
    if (img) img.remove();
    item.thumbEl.classList.toggle('unavailable', item.loadState === 'unavailable');
  }
}

function buildThumbStrip() {
  const strip = document.getElementById('image-viewer-thumbs');
  if (!strip) return;

  strip.replaceChildren();

  if (navItems.length <= 1) {
    strip.hidden = true;
    return;
  }

  strip.hidden = false;

  navItems.forEach((item, index) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'image-viewer-thumb';
    btn.dataset.thumbIndex = String(index);
    btn.setAttribute('aria-label', item.filename || `Image ${index + 1}`);
    btn.addEventListener('click', () => navigateTo(index));
    strip.appendChild(btn);
    item.thumbEl = btn;
    updateThumb(item);
  });

  observeThumbs();
  scrollActiveThumbIntoView();
}

// Thumbnails for images that aren't cached yet are fetched lazily:
// the strip is a horizontal scroller, so only the visible window
// (plus a margin) triggers a load. This keeps opening the viewer in a
// long conversation from fanning out into dozens of fetches.
function observeThumbs() {
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }

  const strip = document.getElementById('image-viewer-thumbs');
  if (!strip || !('IntersectionObserver' in window)) {
    // No observer support: load the immediate window eagerly instead.
    preloadThumbsAround(navIndex, 6);
    return;
  }

  thumbObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const index = Number(entry.target.dataset.thumbIndex);
        if (!Number.isFinite(index)) continue;
        const item = navItems[index];
        if (item && item.loadState === 'idle') {
          ensureNavItemImage(item).then(() => updateThumb(item));
        }
      }
    },
    { root: strip, rootMargin: '150px 0px' }
  );

  for (const item of navItems) {
    if (item.thumbEl) thumbObserver.observe(item.thumbEl);
  }

  // The current image and its neighbours are visible on open, so load
  // them eagerly instead of waiting for the observer's first paint.
  preloadThumbsAround(navIndex, 2);
}

function preloadThumbsAround(index, radius) {
  for (
    let i = Math.max(0, index - radius);
    i <= Math.min(navItems.length - 1, index + radius);
    i++
  ) {
    const item = navItems[i];
    if (item && item.loadState === 'idle') {
      ensureNavItemImage(item).then(() => updateThumb(item));
    }
  }
}

function scrollActiveThumbIntoView() {
  const item = navItems[navIndex];
  if (!item || !item.thumbEl) return;
  item.thumbEl.scrollIntoView({
    behavior: 'instant',
    block: 'nearest',
    inline: 'center',
  });
}

// ---------------------------------------------------------------
// Thumbnail-strip window (Telegram-style cap)
// ---------------------------------------------------------------
// The strip shows AT MOST this many thumbnails at once — 5 on phones,
// 9 everywhere else. Conversations with fewer images than the cap show
// all of them (centered, as before); only longer strips get the window,
// with the active thumbnail scrolled into it and the strip still
// scrollable by hand.
function thumbWindowLimit() {
  return window.innerWidth <= 480 ? 5 : 9;
}

// Applies the cap as a max-width on the strip, measured against the
// LIVE thumb size (the 480px breakpoint and the density scale both
// change it, so a resize re-applies rather than guessing). Callers:
// openImageViewer (after the modal becomes visible — the strip is
// display:none until then, so measuring earlier yields zeros) and the
// resize handler.
function applyThumbWindow() {
  const strip = document.getElementById('image-viewer-thumbs');
  if (!strip || !navItems.length) return;

  const limit = thumbWindowLimit();
  if (navItems.length <= limit) {
    strip.style.maxWidth = '';
    return;
  }

  const first = navItems[0].thumbEl;
  if (!first) return;

  const thumbW = first.getBoundingClientRect().width;
  if (!thumbW) return; // still hidden — re-applied once visible

  const cs = getComputedStyle(strip);
  const gap = parseFloat(cs.columnGap || cs.gap) || 0;
  const padding = cs.boxSizing === 'border-box'
    ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
    : 0;

  strip.style.maxWidth =
    `${Math.ceil(limit * thumbW + (limit - 1) * gap + padding)}px`;
}

function onThumbWindowResize() {
  const modal = document.getElementById('image-viewer');
  if (!modal || !modal.classList.contains('active')) return;
  applyThumbWindow();
  scrollActiveThumbIntoView();
}

function updateNavUi() {
  const prevBtn = document.getElementById('image-viewer-nav-prev');
  const nextBtn = document.getElementById('image-viewer-nav-next');
  const multi = navItems.length > 1;

  // Navigation wraps around within the image run (Telegram-style), so
  // the buttons are only hidden for a run of a single image.
  if (prevBtn) prevBtn.hidden = !multi;
  if (nextBtn) nextBtn.hidden = !multi;

  for (let i = 0; i < navItems.length; i++) {
    const item = navItems[i];
    if (item.thumbEl) {
      item.thumbEl.classList.toggle('active', i === navIndex);
      item.thumbEl.setAttribute(
        'aria-current',
        i === navIndex ? 'true' : 'false'
      );
    }
  }

  scrollActiveThumbIntoView();
}

// Show nav item `index` in the stage. Zoom level is PRESERVED across
// navigation (the user zoomed in on one image and keeps that zoom
// while browsing the strip); pan resets so the new image starts
// centred.
async function navigateTo(index, { preserveZoom = true } = {}) {
  if (!navItems.length) return;

  const nextIndex =
    ((index % navItems.length) + navItems.length) % navItems.length;

  const prevIndex = navIndex;
  navIndex = nextIndex;
  navToken += 1;
  const token = navToken;

  const item = navItems[nextIndex];
  current = {
    msgId: item.msgId,
    scope: item.scope,
    filename: item.filename,
  };

  // Direction of travel for the switch animation: one step forward is
  // "next" (slides in from the right), everything else — including the
  // wrap from the first image to the last — is "prev" (from the left).
  // null when there is nothing to animate (a repeat visit to the same
  // image, or a single-image conversation).
  const dir =
    navItems.length > 1 && nextIndex !== prevIndex
      ? (((nextIndex - prevIndex) + navItems.length) %
          navItems.length) === 1
        ? 'next'
        : 'prev'
      : null;

  const { img, usernameEl, avatarSlot } = getEls();
  if (!img) return;

  updateNavUi();

  if (!item.el || !document.body.contains(item.el)) {
    // Conversation changed / message deleted while browsing: the
    // image is gone, show the unavailable state instead of the old one
    // and mark its thumbnail so the strip doesn't keep promising it.
    item.loadState = 'unavailable';
    updateThumb(item);
    showUnavailable();
    return;
  }

  if (usernameEl) usernameEl.textContent = item.username || '';
  if (avatarSlot) {
    avatarSlot.innerHTML = item.userId
      ? avatarHtml(item.userId, item.username || '', 'chat-avatar', false, true)
      : '';
  }

  img.alt = item.filename || '';

  if (item.loadState === 'unavailable') {
    // Already known dead (revoked blob URL / removed element): show the
    // unavailable state straight away instead of assigning an URL the
    // thumbnail error handler has already proved unusable.
    showUnavailable();
    return;
  }

  // Telegram-style cross-slide: the outgoing image starts sliding out
  // NOW (before the new one is even fetched), so a cached switch feels
  // instantaneous and a cold one keeps the old image on screen until
  // the new one arrives. No-op when there's nothing to animate.
  startSwitchGhost(dir);

  const url = item.el.dataset.blobUrl || '';
  if (url) {
    if (token === navToken) applyNavImage(url, dir);
    return;
  }

  // Not cached yet: show the loading state, fetch through the shared
  // cache path, then paint. A navigation that happened meanwhile (or
  // a teardown) makes this resolve into nothing.
  showLoading();
  const loaded = await ensureNavItemImage(item);
  if (token !== navToken) return;

  if (loaded) {
    applyNavImage(loaded, dir);
    updateThumb(item);
  } else {
    showUnavailable();
    updateThumb(item);
  }
}

function applyNavImage(url, dir = null) {
  const { img } = getEls();
  if (!img) return;

  // Set the new src FIRST, then clear the loading veil — otherwise the
  // outgoing image stays visible (opacity restored) for a frame while
  // the new one loads.
  const previousSrc = img.getAttribute('src') || '';
  const srcChanged = previousSrc !== url;

  // Keep the incoming image hidden until its entry animation starts —
  // otherwise it paints at full opacity for a frame before sliding in.
  // Armed only when an animation will actually run (playSwitchIn arms
  // the same conditions), so the class can never be left stranded.
  img.classList.toggle(
    'img-switch-pending',
    srcChanged && !!dir && motionAllowed()
  );

  img.src = url;

  hideUnavailable();
  hideLoading();

  // Zoom level is PRESERVED across navigation (browsing the strip
  // keeps whatever zoom the user set); only the pan resets so the new
  // image starts centred. Pan limits are recomputed when the new
  // image finishes loading (see the img load handler in initGestures).
  panX = 0;
  panY = 0;

  applyTransform(img);

  // A repeat visit to an already-decoded image doesn't fire `load`
  // (same src), so the pan limits from the previous image would stay
  // stale — recompute them here when the image is already complete.
  const stage = getEls().stage;
  if (img.complete && img.naturalWidth && stage) {
    updatePanLimits(img, stage);
    applyTransform(img);
  }

  playSwitchIn(img, dir, previousSrc !== url);
}

/*
 * Animate the switch between images: the incoming image fades in, with
 * a small slide from the direction of travel when it isn't zoomed in.
 *
 * Zoomed in, the img's inline transform owns translate/scale, and a
 * keyframed `transform` would stomp on it mid-animation — so a zoomed
 * image gets the fade only. Animations off (or prefers-reduced-motion)
 * arm nothing at all: --motion-base is 0ms there, and arming the class
 * would still briefly animate the duration-0 keyframes.
 *
 * The animation only starts once the NEW image is decoded — until
 * then the old paint is still on screen, and fading that out would
 * read as a flicker, not a switch.
 */
function playSwitchIn(img, dir, srcChanged) {
  img.classList.remove(
    'img-switch-fade',
    'img-switch-next',
    'img-switch-prev'
  );

  if (!dir || !srcChanged || !motionAllowed()) return;

  let started = false;
  const begin = () => {
    if (started) return;
    started = true;

    // Lift the entry veil (applyNavImage's img-switch-pending) and
    // restart in the same task, so the slide-in begins from the very
    // first paint of the new image instead of after a visible pop.
    img.classList.remove('img-switch-pending');

    // Restart on repeated navigation: force a reflow so re-adding the
    // class re-runs the animation instead of being a no-op.
    void img.offsetWidth;

    img.classList.add(
      scale <= 1.001
        ? (dir === 'next' ? 'img-switch-next' : 'img-switch-prev')
        : 'img-switch-fade'
    );

    img.addEventListener(
      'animationend',
      () => {
        img.classList.remove(
          'img-switch-fade',
          'img-switch-next',
          'img-switch-prev'
        );
      },
      { once: true }
    );
  };

  // Cached images decode within a frame or two; uncached ones only
  // reach here after their fetch already completed (the loading veil
  // hides the img until then). A safety timer covers engines that
  // don't re-fire `load` for an already-decoded source.
  img.addEventListener('load', begin, { once: true });
  setTimeout(begin, 150);
}

// Mirrors the CSS animation policy: on while the Animations setting is
// on AND the OS doesn't request reduced motion.
function motionAllowed() {
  return (
    document.documentElement.getAttribute('data-animations') === 'on' &&
    !(window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  );
}

// ---------------------------------------------------------------
// Outgoing-image slide (the Telegram cross-slide)
// ---------------------------------------------------------------
// The stage holds ONE <img>, so the image being switched away from has
// to be cloned into a decorative ghost that slides out while the real
// image slides in — both on screen at once, moving in opposite
// directions, like Telegram's media viewer. The ghost is purely
// cosmetic: removed by its animationend (plus a safety timer) and by
// the next navigation.
function removeSwitchGhost() {
  if (switchGhost) {
    switchGhost.remove();
    switchGhost = null;
  }
}

function startSwitchGhost(dir) {
  // Cancels a ghost still exiting from the previous navigation.
  removeSwitchGhost();

  const { img, stage } = getEls();
  if (!img || !stage || !dir) return;

  // Zoomed in, the img's inline transform owns translate/scale and the
  // stage is already full of the zoomed image — no slide, fade only.
  if (scale > 1.001 || !motionAllowed()) return;

  const src = img.getAttribute('src');
  if (!src) return;

  // Position the clone EXACTLY over the outgoing image's rendered box
  // (measured, not re-derived from flex geometry — robust across the
  // breakpoint/density-scale differences the strip and stage use).
  const stageRect = stage.getBoundingClientRect();
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const ghost = img.cloneNode(false);
  ghost.removeAttribute('id');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.style.position = 'absolute';
  ghost.style.left = `${rect.left - stageRect.left}px`;
  ghost.style.top = `${rect.top - stageRect.top}px`;
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;

  // Strip any switch state the outgoing image was carrying — the ghost
  // must not replay the PREVIOUS switch-in animation.
  ghost.classList.remove(
    'img-switch-fade',
    'img-switch-next',
    'img-switch-prev',
    'img-switch-pending',
    'zoomed',
    'panning'
  );
  ghost.classList.add(
    'image-viewer-switch-ghost',
    dir === 'next' ? 'img-exit-next' : 'img-exit-prev'
  );

  stage.appendChild(ghost);
  switchGhost = ghost;

  const cleanup = () => {
    if (switchGhost === ghost) switchGhost = null;
    ghost.remove();
  };
  ghost.addEventListener('animationend', cleanup, { once: true });
  // Safety net: an animation that never ends (interrupted by a style
  // change) must not leave the ghost stuck on screen.
  setTimeout(cleanup, 600);
}

function showLoading() {
  const stage = document.querySelector('.image-viewer-stage');
  if (stage) stage.classList.add('loading');
}

function hideLoading() {
  const stage = document.querySelector('.image-viewer-stage');
  if (stage) stage.classList.remove('loading');
}

function showUnavailable() {
  hideLoading();
  const stage = document.querySelector('.image-viewer-stage');
  if (!stage) return;

  const { img } = getEls();
  if (img) img.removeAttribute('src');

  let note = stage.querySelector('.image-viewer-unavailable');
  if (!note) {
    note = document.createElement('div');
    note.className = 'image-viewer-unavailable';
    note.textContent = 'Image unavailable';
    stage.appendChild(note);
  }
  note.hidden = false;
}

function hideUnavailable() {
  const stage = document.querySelector('.image-viewer-stage');
  const note = stage && stage.querySelector('.image-viewer-unavailable');
  if (note) note.hidden = true;
}

export function navigateViewer(delta) {
  if (navItems.length <= 1) return;
  navigateTo(navIndex + delta);
}

export function openImageViewer(el) {
  const { modal, img } = getEls();
  if (!modal || !img) return;

  // Build the navigation list: the consecutive run of image messages
  // the clicked image lives in (dm / group container, same scope) — a
  // non-image message ends the run.
  navItems = collectNavItems(el);
  navToken += 1;

  const startIndex = navItems.findIndex((item) => item.el === el);
  navIndex = startIndex >= 0 ? startIndex : 0;

  current = {
    msgId: el.id.split('-').pop(),
    scope: el.dataset.scope,
    filename: el.dataset.filename || 'download',
  };

  zoomIndex = 0;
  scale = 1;
  panX = 0; panY = 0;
  img.style.transform = '';
  img.classList.remove('zoomed', 'panning');
  img.classList.remove(
    'img-switch-fade',
    'img-switch-next',
    'img-switch-prev',
    'img-switch-pending'
  );
  removeSwitchGhost();
  img.alt = current.filename;

  const { usernameEl, avatarSlot } = getEls();
  if (usernameEl) usernameEl.textContent = el.dataset.username || '';
  // The sender who uploaded the image, not the logged-in viewer —
  // reuses the same avatarHtml() used everywhere else in the app.
  if (avatarSlot) {
    const userId = el.dataset.userId;
    avatarSlot.innerHTML = userId
      ? avatarHtml(userId, el.dataset.username || '', 'chat-avatar', false, true)
      : '';
  }

  buildThumbStrip();
  updateNavUi();

  const blobUrl = el.dataset.blobUrl;
  if (blobUrl) {
    img.src = blobUrl;
  } else {
    // The clicked image hasn't finished loading yet — open anyway and
    // fetch it through the shared cache path instead of refusing.
    img.removeAttribute('src');
    const item = navItems[navIndex];
    if (item) {
      showLoading();
      ensureNavItemImage(item).then((loaded) => {
        if (loaded) applyNavImage(loaded);
        else showUnavailable();
      });
    } else {
      showUnavailable();
    }
  }

  modal.classList.add('active');
  document.body.style.overflow = 'hidden';

  // The strip is measurable only once the modal is visible: cap it to
  // the thumb-window limit and center the active thumb inside it.
  applyThumbWindow();
  scrollActiveThumbIntoView();
  if (!thumbWindowListener) {
    thumbWindowListener = onThumbWindowResize;
    window.addEventListener('resize', thumbWindowListener);
  }

  // Android Back should close the viewer and reveal the DM thread it
  // was opened from, not navigate away from the conversation.
  pushOverlay('image-viewer', closeImageViewer);
}

export function closeImageViewer() {
  const { modal, img } = getEls();
  if (!modal || !modal.classList.contains('active')) return;

  modal.classList.remove('active');
  document.body.style.overflow = '';

  // Keeps navigation history in sync no matter how the viewer was
  // closed — the X button, the backdrop, Escape, or Android Back.
  closeOverlay('image-viewer');

  // Tear down the navigation strip: disconnect its lazy-load observer
  // and drop the item list (its blob URLs are owned by the attachments
  // cache, not by the viewer).
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }
  navItems = [];
  navIndex = -1;
  navToken += 1;
  removeSwitchGhost();
  if (thumbWindowListener) {
    window.removeEventListener('resize', thumbWindowListener);
    thumbWindowListener = null;
  }
  const strip = document.getElementById('image-viewer-thumbs');
  if (strip) {
    strip.replaceChildren();
    strip.hidden = true;
    strip.style.maxWidth = '';
  }
  hideUnavailable();
  hideLoading();

  // Don't revoke the blob URL here — it's owned by the attachment
  // element (attachments.js revokes it on cleanup/reload), the
  // viewer only ever borrows it.
  if (img) {
    img.removeAttribute('src');
    img.style.transform = '';
    img.classList.remove('zoomed', 'panning');
    img.classList.remove(
      'img-switch-fade',
      'img-switch-next',
      'img-switch-prev',
      'img-switch-pending'
    );
  }
  zoomIndex = 0;
  scale = 1;
  panX = 0; panY = 0;
  isPanning = false;
  isPinching = false;
  activePointers.clear();
  current = null;
}

export function toggleImageViewerZoom() {
  const { img, stage } = getEls();
  if (!img || !img.getAttribute('src')) return;

  zoomIndex = (zoomIndex + 1) % ZOOM_LEVELS.length;
  scale = ZOOM_LEVELS[zoomIndex];
  panX = 0; panY = 0; // recenter on every zoom-level change
  updatePanLimits(img, stage);
  applyTransform(img);
}

export function downloadImageViewerImage() {
  if (!current) return;
  downloadAttachment(current.msgId, current.filename, current.scope);
}

// Exposed for attachments.js (its inline onclick calls it), same convention
// used throughout the app (window.downloadAttachment, window.closePreview, etc.)
window.openImageViewer = openImageViewer;

// Markup in index.html carries data-action names (see ui/actions.js).
// The backdrop closes on any click outside [data-stop] (the bar and the
// image), which is what the old inline stopPropagation() gave us.
// Clicks on the bar and the image must not reach document-level listeners
// (the old inline stopPropagation did this). Stopping only on [data-stop]
// keeps clicks on the stage and the backdrop bubbling, as before.
document.querySelectorAll('#image-viewer [data-stop]').forEach((el) => {
  el.addEventListener('click', (e) => e.stopPropagation());
});

registerActions({
  'image-viewer-close': () => closeImageViewer(),
  'image-viewer-zoom': () => toggleImageViewerZoom(),
  'image-viewer-download': () => downloadImageViewerImage(),
  'image-viewer-backdrop': (el, e) => {
    if (!e.target.closest('[data-stop]')) closeImageViewer();
  },
  'open-image-viewer': (el) => openImageViewer(el),
  'image-viewer-nav-prev': () => navigateViewer(-1),
  'image-viewer-nav-next': () => navigateViewer(1),
});

// ---------------------------------------------------------------
// Pinch-to-zoom, drag-to-pan, double-tap/double-click and wheel
// zoom — all via Pointer Events against the static #image-viewer-img
// element (it never gets recreated, so this never needs re-binding or
// risks duplicate listeners). Pointer Events report each touch point
// as its own stream of down/move/up events, which is what makes
// tracking two simultaneous fingers in `activePointers` possible
// without any touch-specific APIs. A mouse's double-click arrives
// through the same pointer stream, so one tap detector covers both.
// ---------------------------------------------------------------
(function initGestures() {
  const img = document.getElementById('image-viewer-img');
  const stage = document.querySelector('.image-viewer-stage');
  if (!img || !stage) return;

  // Was an inline ondragstart="return false;" in index.html. Also covers
  // native drag-and-drop ghost thumbnails that can appear even with
  // draggable="false" on slow paint cycles.
  img.addEventListener('dragstart', (e) => e.preventDefault());

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  // After a pinch ends, snap `zoomIndex` to whichever preset is
  // closest to where the user left it — purely bookkeeping so the
  // zoom *button* (which just cycles ZOOM_LEVELS) continues from a
  // sensible place instead of jumping around after a pinch.
  function settleZoomIndex() {
    let closest = 0;
    let closestDiff = Infinity;
    ZOOM_LEVELS.forEach((level, i) => {
      const diff = Math.abs(level - scale);
      if (diff < closestDiff) { closestDiff = diff; closest = i; }
    });
    zoomIndex = closest;
  }

  function startPan(x, y) {
    isPanning = true;
    panStartX = x;
    panStartY = y;
    panOriginX = panX;
    panOriginY = panY;
    img.classList.add('panning');
  }

  function endPan() {
    isPanning = false;
    img.classList.remove('panning');
  }

  // Single-pointer swipe navigation (only while not zoomed in): a
  // horizontal drag of more than SWIPE_MIN_DRX px navigates prev/next
  // instead of doing nothing (a pan only starts when zoomed, so an
  // unzoomed drag would otherwise be inert). The pointer must stay
  // mostly horizontal so vertical scrolling gestures never steal it.
  const SWIPE_MIN_DRX = 48;
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipePointerId = null;

  img.addEventListener('pointerdown', (e) => {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    img.setPointerCapture(e.pointerId);
    panMoved = false;

    swipePointerId = activePointers.size === 1 ? e.pointerId : null;
    swipeStartX = e.clientX;
    swipeStartY = e.clientY;

    if (activePointers.size === 2) {
      // Second finger just landed — a pan in progress (if any)
      // becomes a pinch instead.
      endPan();
      swipePointerId = null;
      const [p1, p2] = [...activePointers.values()];
      isPinching = true;
      pinchStartDist = dist(p1, p2) || 1;
      pinchStartScale = scale;
      img.classList.add('panning'); // reuses the "no transition" rule so pinch updates aren't laggy
    } else if (activePointers.size === 1 && scale > 1) {
      startPan(e.clientX, e.clientY);
    }
  });

  img.addEventListener('pointermove', (e) => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (isPinching && activePointers.size >= 2) {
      const [p1, p2] = [...activePointers.values()];
      const newDist = dist(p1, p2) || 1;
      scale = clamp(pinchStartScale * (newDist / pinchStartDist), MIN_SCALE, MAX_SCALE);
      updatePanLimits(img, stage);
      panX = clamp(panX, -maxPanX, maxPanX);
      panY = clamp(panY, -maxPanY, maxPanY);
      applyTransform(img);
    } else if (isPanning) {
      // A pan that never travels more than PAN_TAP_SLOP is a tap, not
      // a drag — see the PAN_TAP_SLOP comment above.
      if (
        !panMoved &&
        Math.hypot(e.clientX - panStartX, e.clientY - panStartY) > PAN_TAP_SLOP
      ) {
        panMoved = true;
      }
      panX = clamp(panOriginX + (e.clientX - panStartX), -maxPanX, maxPanX);
      panY = clamp(panOriginY + (e.clientY - panStartY), -maxPanY, maxPanY);
      applyTransform(img);
    }
  });

  function handleUp(e) {
    // A single pointer that never turned into a pan (or pinch) is a
    // tap — including on a zoomed image, where pointerdown deliberately
    // starts a pan so the image can be dragged: `panMoved` is what
    // separates a drag from a tap that never moved.
    const wasSingleTap =
      activePointers.size === 1 && !isPinching &&
      activePointers.has(e.pointerId) && !panMoved;

    // Swipe-to-navigate: only when not zoomed (a zoomed image must
    // pan instead) and the gesture stayed mostly horizontal. Swipe
    // right = previous, left = next, mirroring Telegram.
    const wasSwipe =
      swipePointerId === e.pointerId &&
      !isPinching &&
      scale <= 1.05 &&
      Math.abs(e.clientX - swipeStartX) >= SWIPE_MIN_DRX &&
      Math.abs(e.clientY - swipeStartY) * 2 < Math.abs(e.clientX - swipeStartX);

    const wasSingleTapForSwipe = wasSingleTap && wasSwipe;

    activePointers.delete(e.pointerId);
    if (img.hasPointerCapture?.(e.pointerId)) {
      img.releasePointerCapture(e.pointerId);
    }

    if (isPinching && activePointers.size < 2) {
      isPinching = false;
      img.classList.remove('panning');
      settleZoomIndex();
      if (scale < 1.05) {
        // Pinched back down past ~1x — snap fully closed instead of
        // leaving it at some barely-zoomed-in in-between value.
        scale = 1; zoomIndex = 0; panX = 0; panY = 0;
        applyTransform(img);
      } else if (activePointers.size === 1) {
        // One finger still down after the second lifts — resume as
        // an ordinary single-finger pan from here rather than
        // dropping the gesture entirely.
        const remaining = [...activePointers.values()][0];
        startPan(remaining.x, remaining.y);
      }
      return;
    }

    if (isPanning) endPan();

    if (wasSwipe && navItems.length > 1) {
      // A deliberate horizontal swipe: navigate, and consume the tap
      // bookkeeping so the gesture doesn't also count as a tap.
      lastTapTime = 0;
      navigateViewer(
        e.clientX > swipeStartX ? -1 : 1
      );
      return;
    }

    // Double-tap / double-click: two quick, roughly-in-place single-
    // finger (or mouse) taps toggle zoom in and back out.
    if (wasSingleTap && !wasSingleTapForSwipe) {
      const now = Date.now();
      const moved = Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY);
      if (now - lastTapTime < DOUBLE_TAP_MS && moved < DOUBLE_TAP_SLOP) {
        lastTapTime = 0; // consume so a third tap doesn't chain into another toggle
        const { stage: s } = getEls();
        if (scale > 1) {
          scale = 1; zoomIndex = 0; panX = 0; panY = 0;
        } else {
          zoomIndex = 1;
          scale = ZOOM_LEVELS[zoomIndex];
          panX = 0; panY = 0;
        }
        updatePanLimits(img, s);
        applyTransform(img);
      } else {
        lastTapTime = now;
        lastTapX = e.clientX;
        lastTapY = e.clientY;
      }
    }
  }
  img.addEventListener('pointerup', handleUp);
  img.addEventListener('pointercancel', (e) => {
    activePointers.delete(e.pointerId);
    isPinching = false;
    endPan();
    img.classList.remove('panning');
  });

  // A new src (navigation, or the first paint of an uncached image)
  // changes the rendered dimensions, so the pan limits computed for
  // the previous image are stale — recompute once the new image has
  // decoded.
  img.addEventListener('load', () => {
    if (img.getAttribute('src')) {
      updatePanLimits(img, stage);
      panX = clamp(panX, -maxPanX, maxPanX);
      panY = clamp(panY, -maxPanY, maxPanY);
      applyTransform(img);
    }
  });

  // A blob URL can go stale between opening the viewer and painting
  // it (image deleted, conversation torn down, cache evicted). Show
  // the unavailable state instead of a broken-image glyph.
  img.addEventListener('error', () => {
    if (img.getAttribute('src')) {
      showUnavailable();
    }
  });

  // Wheel zoom (desktop). Up/scroll-up zooms in, down/scroll-out zooms
  // out, anchored on the centre like every other zoom step; pan stays
  // clamped inside the stage so zooming never strands blank space.
  const WHEEL_ZOOM_STEP = 0.15;
  img.addEventListener('wheel', (e) => {
    if (!img.getAttribute('src')) return;
    e.preventDefault();

    const dir = e.deltaY < 0 ? 1 : -1;
    const next = clamp(scale * (1 + dir * WHEEL_ZOOM_STEP), MIN_SCALE, MAX_SCALE);
    if (next === scale) return;

    scale = next;
    updatePanLimits(img, stage);
    panX = clamp(panX, -maxPanX, maxPanX);
    panY = clamp(panY, -maxPanY, maxPanY);
    settleZoomIndex();
    applyTransform(img);
  }, { passive: false });

})();

// Escape-to-close and arrow-key navigation, registered once — same
// pattern as the profile card and confirm modal.
document.addEventListener('keydown', (e) => {
  const modal = document.getElementById('image-viewer');
  if (!modal || !modal.classList.contains('active')) return;

  if (e.key === 'Escape') {
    closeImageViewer();
    return;
  }

  if (navItems.length > 1) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      navigateViewer(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      navigateViewer(1);
    }
  }
});
