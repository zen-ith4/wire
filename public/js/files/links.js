// ============================================================
// File share links — the "Copy link" dialog.
//
// Flow: pick an expiry -> Create link -> the link is shown with a Copy
// button. Existing active links for the file are listed underneath and
// can be revoked (two-step, inline: no second dialog, since a native
// modal <dialog> would sit above the app's fake confirm modal).
//
// The link is  <server>/#share/<token>. The token lives in the URL
// fragment on purpose: browsers never send fragments to the server or
// in Referer headers, so it stays out of access logs. The server only
// ever stores a hash of it and can't show it again — that is why old
// links are listed by date, not by URL.
//
// Only the folder owner can create links (server-enforced); the file
// row hides the button for everyone else.
// ============================================================

import { t } from '../core/i18n.js';
import { api } from '../core/api.js';
import { getServerEndpoint, isNativeApp, isRemoteServerMode } from '../core/server.js';
import { ICONS, fileIcon } from '../icons.js';
import { escapeHtml, showToast, formatDate } from '../core/utils.js';
import { openDialog } from './dialog.js';
import { tileKind } from './kinds.js';

const EXPIRY_OPTIONS = [
  { value: 3600, labelKey: 'files.expiry_1_hour' },
  { value: 86400, labelKey: 'files.expiry_1_day' },
  { value: 604800, labelKey: 'files.expiry_7_days' },
  { value: 2592000, labelKey: 'files.expiry_30_days' },
  { value: 0, labelKey: 'files.never' },
];

const DEFAULT_EXPIRY = 604800;

export function buildShareUrl(token) {
  const base =
    isNativeApp() || isRemoteServerMode() || window.location.protocol === 'file:'
      ? `${getServerEndpoint()}/`
      : `${window.location.origin}${window.location.pathname}`;

  return `${base}#share/${token}`;
}

/**
 * Copies `text`. Resolves to:
 *   'copied'   the browser confirmed it
 *   'selected' automatic copy failed; `field` (if given) is selected so
 *              the user can copy manually
 * Never claims success it didn't get.
 *
 * `field` must be an <input>/<textarea> INSIDE the open dialog: while a
 * modal <dialog> is open everything outside it is inert, so a temporary
 * element appended to <body> could not be selected or copied.
 */
export async function copyText(text, field = null) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return 'copied';
    } catch {
      /* permission denied / not focused: fall through */
    }
  }

  if (field) {
    try {
      field.focus({ preventScroll: true });
      field.select();
      field.setSelectionRange(0, text.length);

      if (document.execCommand && document.execCommand('copy')) {
        return 'copied';
      }
    } catch {
      /* ignore */
    }

    field.focus({ preventScroll: true });
    field.select();
  }

  return 'selected';
}

function expiryText(iso) {
  if (!iso) return t('files.never_expires');

  const at = new Date(iso);

  return t('files.expires', {
    date: at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }),
  });
}

export function openLinkDialog({ folderId, subpath, file }) {
  const kind = tileKind(file, 'file');
  const query =
    `folder_id=${encodeURIComponent(folderId)}` +
    `&subpath=${encodeURIComponent(subpath || '')}` +
    `&file=${encodeURIComponent(file)}`;

  let alive = true;
  let created = null; // { url, expires_at } for the link made in this session
  let pendingRevoke = null;
  let links = [];

  const { panel, close } = openDialog({
    variant: 'modal',
    className: 'files-linkdlg',
    onClose: () => { alive = false; created = null; },
  });

  panel.innerHTML = `
    <div class="fd-head">
      <div class="files-tile files-tile--${kind}" aria-hidden="true">${fileIcon(file, 'file')}</div>
      <div class="fd-titles">
        <h2 class="fd-title" id="fl-title">${t('files.share_link')}</h2>
        <p class="fd-sub" title="${escapeHtml(file)}">${escapeHtml(file)}</p>
      </div>
      <button type="button" class="fd-close" aria-label="${t('files.close')}" data-act="close" autofocus>${ICONS.close}</button>
    </div>

    <div class="fd-body">
      <p class="fd-help">
        ${t('files.link_help')}
      </p>

      <div class="fl-create">
        <label class="fd-label" for="fl-expiry">${t('files.link_expires_after')}</label>
        <div class="fl-create-row">
          <select id="fl-expiry" class="fd-select">
            ${EXPIRY_OPTIONS.map((o) =>
              `<option value="${o.value}"${o.value === DEFAULT_EXPIRY ? ' selected' : ''}>${t(o.labelKey)}</option>`
            ).join('')}
          </select>
          <button type="button" class="btn btn-primary fd-btn" data-act="create">
            ${ICONS.link}<span>${t('files.create_link')}</span>
          </button>
        </div>
      </div>

      <div class="fl-result" hidden>
        <label class="fd-label" for="fl-url">${t('files.your_new_link')}</label>
        <div class="fl-url-row">
          <input id="fl-url" class="fl-url" type="text" readonly spellcheck="false" autocomplete="off" autocapitalize="off">
          <button type="button" class="btn btn-primary fd-btn fl-copy" data-act="copy">
            ${ICONS.copy}<span>${t('files.copy')}</span>
          </button>
        </div>
        <p class="fl-status" role="status" aria-live="polite"></p>
        <p class="fl-note">
          ${ICONS.clock}<span class="fl-expiry-note"></span>
        </p>
      </div>

      <div class="fl-existing" hidden>
        <h3 class="fd-section">${t('files.active_links')} <span class="fd-count"></span></h3>
        <ul class="fl-list"></ul>
        <p class="fd-hint">
          ${t('files.link_security_hint')}
        </p>
      </div>
    </div>

    <div class="fd-foot">
      <button type="button" class="btn fd-btn" data-act="close">${t('files.done')}</button>
    </div>
  `;

  panel.parentElement.setAttribute('aria-labelledby', 'fl-title');

  const $ = (sel) => panel.querySelector(sel);
  const urlInput = $('#fl-url');
  const statusEl = $('.fl-status');
  const createBtn = $('[data-act="create"]');
  const copyBtn = $('[data-act="copy"]');

  function setStatus(text, tone = '') {
    statusEl.textContent = text;
    statusEl.dataset.tone = tone;
  }

  function renderResult() {
    const box = $('.fl-result');

    if (!created) {
      box.hidden = true;
      return;
    }

    box.hidden = false;
    urlInput.value = created.url;
    $('.fl-expiry-note').textContent = expiryText(created.expires_at);
  }

  function renderLinks() {
    const wrap = $('.fl-existing');
    const list = $('.fl-list');

    wrap.hidden = links.length === 0;
    $('.fd-count').textContent = links.length ? `(${links.length})` : '';

    list.innerHTML = links.map((link) => {
      const confirming = pendingRevoke === link.id;
      const isNew = created && created.id === link.id;

      return `
        <li class="fl-item${confirming ? ' is-confirming' : ''}" data-id="${link.id}">
          <div class="fl-item-main">
            <div class="fl-item-title">
              ${t('files.link_created_on', { date: escapeHtml(formatDate(link.created_at)) })}
              ${isNew ? `<span class="fl-badge">${t('files.new')}</span>` : ''}
            </div>
            <div class="fl-item-sub">${escapeHtml(expiryText(link.expires_at))}</div>
          </div>
          ${confirming ? `
            <div class="fl-confirm" role="group" aria-label="${t('files.confirm_revoke')}">
              <span class="fl-confirm-text">${t('files.revoke_confirm_text')}</span>
              <button type="button" class="btn fd-btn" data-act="revoke-cancel">${t('files.cancel')}</button>
              <button type="button" class="btn btn-danger fd-btn" data-act="revoke-confirm" data-id="${link.id}">${t('files.revoke')}</button>
            </div>
          ` : `
            <button type="button" class="btn btn-danger-ghost fd-btn" data-act="revoke" data-id="${link.id}"
              aria-label="${t('files.revoke_link_created', { date: escapeHtml(formatDate(link.created_at)) })}">
              ${ICONS.trash}<span>${t('files.revoke')}</span>
            </button>
          `}
        </li>
      `;
    }).join('');
  }

  async function loadLinks() {
    try {
      const result = await api(`/api/share/links?${query}`);
      if (!alive) return;

      links = Array.isArray(result) ? result : [];
      renderLinks();
    } catch (error) {
      if (alive) showToast(error.message, 'error');
    }
  }

  async function createLink() {
    const expires_in = Number($('#fl-expiry').value);

    createBtn.disabled = true;
    createBtn.classList.add('is-busy');

    try {
      const result = await api('/api/share/links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder_id: folderId, subpath: subpath || '', file, expires_in }),
      });

      if (!alive) return;

      created = {
        id: result.id,
        url: buildShareUrl(result.token),
        expires_at: result.expires_at,
      };

      renderResult();
      await loadLinks();
      if (!alive) return;

      // Try to copy right away, but only say so if the browser agreed.
      const outcome = await copyText(created.url, urlInput);

      if (!alive) return;

      if (outcome === 'copied') {
        setStatus(t('files.link_created_copied'), 'ok');
      } else {
        setStatus(t('files.link_created_manual'), 'warn');
      }

      copyBtn.focus({ preventScroll: true });

    } catch (error) {
      if (alive) showToast(error.message, 'error');
    } finally {
      createBtn.disabled = false;
      createBtn.classList.remove('is-busy');
    }
  }

  async function copyCreated() {
    if (!created) return;

    const outcome = await copyText(created.url, urlInput);

    if (outcome === 'copied') {
      setStatus(t('files.copied_clipboard'), 'ok');
      showToast(t('files.link_copied'), 'success');
    } else {
      setStatus(t('files.copy_failed_manual'), 'warn');
    }
  }

  async function revoke(id) {
    try {
      await api(`/api/share/links/${id}`, { method: 'DELETE' });

      if (!alive) return;

      if (created && created.id === id) {
        created = null;
        renderResult();
        setStatus('');
      }

      pendingRevoke = null;
      links = links.filter((l) => l.id !== id);
      renderLinks();
      showToast(t('files.link_revoked'), 'success');

    } catch (error) {
      if (alive) showToast(error.message, 'error');
    }
  }

  panel.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-act]');
    if (!btn) return;

    const id = Number(btn.dataset.id);

    switch (btn.dataset.act) {
      case 'close': close(); break;
      case 'create': createLink(); break;
      case 'copy': copyCreated(); break;
      case 'revoke': pendingRevoke = id; renderLinks();
        panel.querySelector('[data-act="revoke-cancel"]')?.focus({ preventScroll: true });
        break;
      case 'revoke-cancel': {
        const prev = pendingRevoke;
        pendingRevoke = null;
        renderLinks();
        panel.querySelector(`[data-act="revoke"][data-id="${prev}"]`)?.focus({ preventScroll: true });
        break;
      }
      case 'revoke-confirm': revoke(id); break;
      default: break;
    }
  });

  urlInput.addEventListener('focus', () => urlInput.select());

  loadLinks();

  return { close };
}
