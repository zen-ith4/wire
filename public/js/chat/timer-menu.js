// ============================================================
// Disappearing-message timer UI (roadmap R6.3)
// ------------------------------------------------------------
// The pieces of disappearing-messages UI that the chat monoliths
// don't grow, mirroring chat/mute-menu.js's shape:
//
//   1. The header control — a clock button next to the thread's
//      existing actions that opens a role="menu" with Off / 1 hour /
//      24 hours / 7 days / custom. Groups render the menu READ-ONLY
//      for non-elevated members (the server refuses the PUT anyway;
//      the menu just doesn't offer actions it will reject).
//   2. The list-row marker — a small clock glyph inside a
//      conversation row while that conversation has a timer.
//
// The setting itself lives in chat/timers.js (store + server). This
// module only renders and collects user intent; every change goes
// through timers.js setTimer(), which owns the optimistic update,
// the PUT, and the failure toast.
//
// CSP-safe: markup carries data attributes, every handler is a real
// addEventListener, no inline onclick anywhere.
// ============================================================

import { ICONS } from '../icons.js';
import {
  TIMER_DURATIONS,
  OFF,
  getTimer,
  isTimerOn,
  formatTtl,
  formatCountdown,
  setTimer,
} from './timers.js';
import { t } from '../core/i18n.js';
import { escapeHtml } from '../core/utils.js';

// ------------------------------------------------------------
// Header control
// ------------------------------------------------------------

// The trigger's look/state follows the timer; refresh it in place
// after a menu action instead of re-rendering the whole header.
export function refreshTimerControl(button, kind, id) {
  const on = isTimerOn(kind, id);
  const ttl = getTimer(kind, id);
  button.classList.toggle('is-on', on);
  const label = on
    ? t('chat.timers.on_for', { duration: formatTtl(ttl) })
    : t('chat.timers.header_off');
  button.setAttribute('aria-label', label);
  button.setAttribute('title', label);
}

// The menu is position:absolute inside .timer-control-wrap (a relative
// wrapper), so it can never escape the header — same reasoning as
// mute-menu.js's wrapper under style-src 'self'.
export function timerControlHtml(kind, id) {
  const on = isTimerOn(kind, id);
  const ttl = getTimer(kind, id);
  const label = on
    ? t('chat.timers.on_for', { duration: formatTtl(ttl) })
    : t('chat.timers.header_off');
  return `<span class="timer-control-wrap"><button type="button" class="icon-btn timer-control${on ? ' is-on' : ''}" data-timer-kind="${kind}" data-timer-id="${Number(id)}" aria-haspopup="menu" aria-expanded="false" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${ICONS.clock || '⏳'}</button></span>`;
}

// Wires the control inside `container` (the thread top bar) after it
// has been rendered. Call once per render; the menu is created lazily
// on first open and destroyed on close, so repeated renders do not
// accumulate listeners (each render replaces the button element).
//
// `canManage` gates the actionable items: groups render the menu
// read-only for non-elevated members (the server refuses their PUT
// with a 403; offering the buttons anyway would be a lie). DMs are
// always manageable by both participants, so callers pass true.
// Groups pass a FUNCTION because membership loads asynchronously
// after the shell renders — the role is read when the menu OPENS,
// not when the control is bound.
export function bindTimerControl(kind, id, container, { canManage = true } = {}) {
  let button = container?.querySelector?.(
    `.timer-control[data-timer-kind="${kind}"][data-timer-id="${Number(id)}"]`
  );
  if (!button) return;

  // Guarantee the positioning wrapper even if the caller rendered the
  // button without it (the wrapper must be the menu's offset parent).
  let wrap = button.parentElement;
  if (!wrap?.classList?.contains('timer-control-wrap')) {
    wrap = document.createElement('span');
    wrap.className = 'timer-control-wrap';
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

    const manageable = typeof canManage === 'function' ? !!canManage() : canManage;

    menu = document.createElement('div');
    menu.className = 'timer-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', t('chat.timers.menu_title'));

    const item = (labelText, action, extraClass = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `timer-menu-item${extraClass ? ` ${extraClass}` : ''}`;
      b.setAttribute('role', 'menuitem');
      b.textContent = labelText;
      b.addEventListener('click', action);
      return b;
    };

    const apply = (ttlMs) => {
      setTimer(kind, id, ttlMs);
      refreshTimerControl(button, kind, id);
      closeMenu(true);
    };

    if (manageable) {
      menu.appendChild(item(t('chat.timers.off'), () => apply(OFF)));
      for (const duration of TIMER_DURATIONS) {
        menu.appendChild(item(t(duration.labelKey), () => apply(duration.ms)));
      }
      menu.appendChild(item(t('chat.timers.custom'), () => {
        // Custom replaces the whole menu body with an input row:
        // hours, 1..8760 (the server accepts 1 minute .. 1 year;
        // hours is the friendliest unit for anything above a day).
        menu.textContent = '';

        const row = document.createElement('div');
        row.className = 'timer-menu-custom';

        const input = document.createElement('input');
        input.type = 'number';
        input.min = '1';
        input.max = '8760';
        input.step = '1';
        input.className = 'timer-menu-custom-input';
        input.setAttribute('aria-label', t('chat.timers.custom_hours_aria'));
        input.placeholder = '24';

        const label = document.createElement('span');
        label.className = 'timer-menu-custom-unit';
        label.textContent = t('chat.timers.custom_hours_unit');

        const ok = document.createElement('button');
        ok.type = 'button';
        ok.className = 'timer-menu-custom-ok';
        ok.textContent = t('chat.timers.custom_apply');
        ok.addEventListener('click', () => {
          const hours = Number(input.value);
          if (!Number.isInteger(hours) || hours < 1 || hours > 8760) {
            showToastInline(menu, t('chat.timers.custom_range'));
            return;
          }
          apply(hours * 60 * 60 * 1000);
        });

        row.append(input, label, ok);
        menu.appendChild(row);
        input.focus();
      }));
    } else {
      // Read-only for non-elevated group members: the current value
      // (or OFF) and why there are no actions.
      const ttl = getTimer(kind, id);
      const value = document.createElement('div');
      value.className = 'timer-menu-readonly';
      value.setAttribute('role', 'note');
      value.textContent = ttl
        ? t('chat.timers.readonly_value', { duration: formatTtl(ttl) })
        : t('chat.timers.off');
      menu.appendChild(value);
    }

    // Like the mute menu's note: what changing this actually does.
    const note = document.createElement('div');
    note.className = 'timer-menu-note';
    note.setAttribute('role', 'none');
    note.textContent = manageable
      ? t('chat.timers.applies_to')
      : t('chat.timers.readonly_note');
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
  };

  button.addEventListener('click', openMenu);
}

// Inline error for the custom input (the menu stays open so the user
// can fix the number without starting over).
function showToastInline(menu, message) {
  const existing = menu.querySelector('.timer-menu-error');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.className = 'timer-menu-error';
  el.setAttribute('role', 'alert');
  el.textContent = message;
  menu.insertBefore(el, menu.firstChild);
}

// ------------------------------------------------------------
// List-row marker
// ------------------------------------------------------------

// Empty string when the conversation has no timer (no marker, no
// text). Otherwise the clock glyph plus VISIBLE text beside it: the
// configured duration, or — when the last message's expiry is known
// — the remaining time until it disappears. The remaining span
// carries data-expiry-at, so timers.js's existing one-minute
// refresh (refreshCountdowns) keeps it ticking; nothing here changes
// when messages actually disappear. Placed inside .conv-meta so it
// sits with the timestamp/mute marker.
export function timerRowIconHtml(kind, id, expiresAt) {
  if (!isTimerOn(kind, id)) return '';
  const ttl = getTimer(kind, id);
  const duration = escapeHtml(formatTtl(ttl));
  const at = Number(expiresAt);
  const remaining = Number.isFinite(at) && at > Date.now()
    ? `<span class="conv-timer-text" data-expiry-at="${at}" title="${escapeHtml(t('chat.timers.expires_in', { duration: formatTtl(at - Date.now()) }))}">${escapeHtml(formatCountdown(at - Date.now()))}</span>`
    : `<span class="conv-timer-text">${escapeHtml(formatCountdown(ttl))}</span>`;
  return `<span class="conv-timer-badge" title="${duration}" aria-label="${duration}">${ICONS.clock || '⏳'}${remaining}</span>`;
}