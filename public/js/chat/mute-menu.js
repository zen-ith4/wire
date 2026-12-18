// ============================================================
// Conversation mute UI (roadmap R2.2)
// ------------------------------------------------------------
// The two pieces of mute UI that the chat monoliths don't grow:
//
//   1. The header control — a bell button next to the thread's
//      existing actions that opens a role="menu" with the four
//      durations (1 hour / 8 hours / 1 week / forever) plus "Unmute"
//      while the conversation is muted. Same shape as the group
//      settings member overflow menu (aria-haspopup/expanded/
//      controls, hidden attribute, outside-click + Escape close).
//   2. The list-row marker — a small muted bell rendered inside a
//      conversation row, plus the class that dims the DM unread
//      badge (groups have no unread badge to dim).
//
// CSP-safe: markup carries data attributes, every handler is a real
// addEventListener, no inline onclick anywhere.
// ============================================================

import { ICONS } from '../icons.js';
import {
  isMuted,
  muteRemaining,
  setMute,
  unmute,
  MUTE_DURATIONS,
  FOREVER,
  durationLabel,
} from './mute.js';
import { t } from '../core/i18n.js';
import { escapeHtml } from '../core/utils.js';

// ------------------------------------------------------------
// Header control
// ------------------------------------------------------------

// The trigger's look/state depends on the mute; refresh it in place
// after a menu action instead of re-rendering the whole header.
function refreshControl(button, kind, id) {
  const muted = isMuted(kind, id);
  const icon = muted ? ICONS.bellOff || ICONS.bell : ICONS.bell;
  button.innerHTML = icon;
  button.classList.toggle('is-muted', muted);
  const label = muted
    ? kind === 'group'
      ? t('chat.mute_menu.unmute_group')
      : t('chat.mute_menu.unmute_conversation')
    : t('chat.mute_menu.notification_settings');
  button.setAttribute('aria-label', label);
  button.setAttribute('title', label);
}

// The menu is position:absolute inside .mute-control-wrap (a relative
// wrapper), so it can never escape the header: style-src 'self'
// forbids inline style attributes, and a fixed-position menu would
// drift out of the header on resize/scroll without JS anyway.
export function muteControlHtml(kind, id) {
  const muted = isMuted(kind, id);
  const icon = muted ? ICONS.bellOff || ICONS.bell : ICONS.bell;
  const label = muted
    ? kind === 'group'
      ? t('chat.mute_menu.unmute_group')
      : t('chat.mute_menu.unmute_conversation')
    : t('chat.mute_menu.notification_settings');
  return `<span class="mute-control-wrap"><button type="button" class="icon-btn mute-control${muted ? ' is-muted' : ''}" data-mute-kind="${kind}" data-mute-id="${Number(id)}" aria-haspopup="menu" aria-expanded="false" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${icon}</button></span>`;
}

// Wires the control inside `container` (the thread top bar) after it
// has been rendered. Call once per render; the menu is created lazily
// on first open and destroyed on close, so repeated renders do not
// accumulate listeners (each render replaces the button element).
export function bindMuteControl(kind, id, container) {
  let button = container?.querySelector?.(
    `.mute-control[data-mute-kind="${kind}"][data-mute-id="${Number(id)}"]`
  );
  if (!button) return;

  // Guarantee the positioning wrapper even if the caller rendered the
  // button without it (the wrapper must be the menu's offset parent).
  let wrap = button.parentElement;
  if (!wrap?.classList?.contains('mute-control-wrap')) {
    wrap = document.createElement('span');
    wrap.className = 'mute-control-wrap';
    button.parentElement.insertBefore(wrap, button);
    wrap.appendChild(button);
  }

  let menu = null;

  const closeMenu = (restoreFocus = false) => {
    if (!menu) return;
    menu.remove();
    menu = null;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus();
  };

  const openMenu = () => {
    if (menu) {
      closeMenu();
      return;
    }

    menu = document.createElement('div');
    menu.className = 'mute-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', t('chat.mute_menu.notification_settings'));

    const item = (labelText, action) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mute-menu-item';
      b.setAttribute('role', 'menuitem');
      b.textContent = labelText;
      b.addEventListener('click', action);
      return b;
    };

    for (const duration of MUTE_DURATIONS) {
      menu.appendChild(item(durationLabel(duration), () => {
        setMute(kind, id, duration.ms);
        refreshControl(button, kind, id);
        closeMenu(true);
      }));
    }

    if (isMuted(kind, id)) {
      menu.appendChild(item('Unmute', () => {
        unmute(kind, id);
        refreshControl(button, kind, id);
        closeMenu(true);
      }));
    }

    // R2.3: local mutes mirror to the server on every change, and
    // the push path honours that mirror even while the app is
    // backgrounded or killed.
    const note = document.createElement('div');
    note.className = 'mute-menu-note';
    note.setAttribute('role', 'none');
    note.textContent = t('chat.mute_menu.applies_to');
    menu.appendChild(note);

    wrap.appendChild(menu);
    button.setAttribute('aria-expanded', 'true');

    // Outside click closes; the trigger itself is excluded so the
    // toggle logic above stays single-sourced.
    const outside = (e) => {
      if (menu?.contains(e.target) || button.contains(e.target)) return;
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('keydown', onKey, true);
      closeMenu();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        document.removeEventListener('mousedown', outside, true);
        document.removeEventListener('keydown', onKey, true);
        closeMenu(true);
      }
    };
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', onKey, true);

    // Keep the first item reachable by keyboard.
    menu.querySelector('.mute-menu-item')?.focus();
  };

  button.addEventListener('click', openMenu);
}

// ------------------------------------------------------------
// List-row marker
// ------------------------------------------------------------

// Empty string when unmuted; otherwise the muted bell inside a span.
// Placed inside .conv-meta so it sits with the timestamp/badge.
export function muteRowIconHtml(kind, id) {
  if (!isMuted(kind, id)) return '';
  return `<span class="conv-muted-badge" title="Muted" aria-label="Muted">${ICONS.bellOff || ICONS.bell}</span>`;
}

// Class list for the row element: adds the dim treatment (muted bell
// colour, DM unread badge opacity) exactly when the conversation is
// muted. Returns '' when unmuted so callers can concatenate safely.
export function rowMutedClass(kind, id) {
  return isMuted(kind, id) ? ' is-muted' : '';
}