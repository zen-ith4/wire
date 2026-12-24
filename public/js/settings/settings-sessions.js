// ============================================================
// Settings > Sessions
// ------------------------------------------------------------
// Dedicated page for multi-session management: list tracked
// sessions, sign out one device, sign out all other devices, or
// sign out everywhere. The only entry point for these actions
// (the old Security-page "Sign out of all devices" was removed).
// ============================================================

import { api } from '../core/api.js';
import { t } from '../core/i18n.js';
import { escapeHtml, showToast, loadingState, emptyState } from '../core/utils.js';
import { ICONS } from '../icons.js';
import { logout, setToken } from '../core/auth.js';
import { reconnectSocket } from '../core/socket.js';
import { registerActions } from '../ui/actions.js';
import { showConfirm } from '../ui/confirm.js';

let actionsRegistered = false;

function relativeTime(iso) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const diffSec = Math.round((Date.now() - then) / 1000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (diffSec < 60) return rtf.format(0, 'second');
  if (diffSec < 3600) return rtf.format(-Math.round(diffSec / 60), 'minute');
  if (diffSec < 86400) return rtf.format(-Math.round(diffSec / 3600), 'hour');
  return rtf.format(-Math.round(diffSec / 86400), 'day');
}

export function renderSessionsSettings() {
  return `
    <div class="settings-section" id="sessions-root">
      <div class="settings-section-title">${t('settings.sessions.title')}</div>
      <div id="sessions-list" aria-live="polite">${loadingState()}</div>
    </div>`;
}

function sessionRowHtml(row) {
  const label = row.device_label || t('settings.sessions.unknown_device');
  const kind = escapeHtml(row.client_kind || 'unknown');
  return `
    <div class="settings-row sessions-row">
      <div class="sessions-row-main">
        <div class="settings-row-label">
          ${escapeHtml(label)}
          ${row.current ? `<span class="sessions-this-device">${t('settings.sessions.this_device')}</span>` : ''}
        </div>
        <div class="settings-row-sublabel">
          ${escapeHtml(t('settings.sessions.kind', { kind }))}
          · ${t('settings.sessions.created', { when: escapeHtml(relativeTime(row.created_at)) })}
          <span title="${escapeHtml(row.created_at)}">${escapeHtml(row.created_at)}</span>
          · ${t('settings.sessions.last_active', { when: escapeHtml(relativeTime(row.last_seen_at)) })}
          <span title="${escapeHtml(row.last_seen_at)}">${escapeHtml(row.last_seen_at)}</span>
        </div>
      </div>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-action="sessions-revoke"
        data-session-id="${escapeHtml(row.id)}"
        aria-label="${escapeHtml(t('settings.sessions.sign_out_aria', { device: label }))}">
        ${t('settings.sessions.sign_out')}
      </button>
    </div>`;
}

function renderList(list) {
  const root = document.getElementById('sessions-list');
  if (!root) return;
  if (!Array.isArray(list) || list.length === 0) {
    root.innerHTML = emptyState(ICONS.empty, t('settings.sessions.empty_title'), t('settings.sessions.empty_hint'));
    return;
  }
  root.innerHTML = `
    <div role="list">
      ${list.map(sessionRowHtml).join('')}
    </div>
    <p class="sessions-honesty">${t('settings.sessions.honesty')}</p>
    <div class="sessions-actions">
      <button type="button" class="btn btn-primary" data-action="sessions-revoke-others">
        ${t('settings.sessions.sign_out_others')}
      </button>
      <button type="button" class="btn btn-danger" data-action="sessions-revoke-all">
        ${t('settings.sessions.sign_out_everywhere')}
      </button>
    </div>`;
}

async function loadSessions() {
  const root = document.getElementById('sessions-list');
  if (!root) return;
  root.innerHTML = loadingState();
  try {
    const list = await api('/api/me/sessions');
    renderList(list);
  } catch (err) {
    if (err?.status === 401 || err?.message === 'Session expired') {
      // This device's session was revoked elsewhere.
      root.innerHTML = `<div class="sessions-alert" role="alert">${t('settings.sessions.signed_out_other')}</div>`;
      showToast(t('settings.sessions.signed_out_other'), 'error');
      setTimeout(() => { logout(); window.location.reload(); }, 1200);
      return;
    }
    root.innerHTML = `
      <div class="sessions-alert" role="alert">${t('settings.sessions.error')}</div>
      <button type="button" class="btn btn-ghost btn-sm" data-action="sessions-retry">${t('settings.sessions.retry')}</button>`;
  }
}

async function revokeOne(el) {
  const id = el.dataset.sessionId;
  if (!id) return;
  const ok = await showConfirm(t('settings.sessions.sign_out_confirm'), {
    confirmText: t('settings.sessions.sign_out'),
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/me/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    showToast(t('settings.sessions.signed_out_one'), 'success');
    await loadSessions();
  } catch (err) {
    showToast(err.message || t('settings.sessions.error'), 'error');
  }
}

async function revokeOthers() {
  const ok = await showConfirm(t('settings.sessions.sign_out_others_confirm'), {
    confirmText: t('settings.sessions.sign_out_others'),
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api('/api/me/sessions/revoke-others', { method: 'POST' });
    if (res && res.token) {
      setToken(res.token);
      await reconnectSocket().catch(() => {});
    }
    showToast(t('settings.sessions.signed_out_others'), 'success');
    await loadSessions();
  } catch (err) {
    showToast(err.message || t('settings.sessions.error'), 'error');
  }
}

async function revokeAll() {
  const ok = await showConfirm(t('settings.sessions.sign_out_everywhere_confirm'), {
    confirmText: t('settings.sessions.sign_out_everywhere'),
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/me/logout-all', { method: 'POST' });
    // Everywhere includes this device: discard the fresh token and
    // return to login through the existing logout purge path.
    showToast(t('settings.sessions.signed_out_everywhere'), 'info');
    setTimeout(() => { logout(); window.location.reload(); }, 800);
  } catch (err) {
    showToast(err.message || t('settings.sessions.error'), 'error');
  }
}

export function bindSessionsSettings() {
  if (!actionsRegistered) {
    actionsRegistered = true;
    registerActions({
      'sessions-revoke': (el) => revokeOne(el),
      'sessions-revoke-others': () => revokeOthers(),
      'sessions-revoke-all': () => revokeAll(),
      'sessions-retry': () => loadSessions(),
    });
  }
  void loadSessions();
}
