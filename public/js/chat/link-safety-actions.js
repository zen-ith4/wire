// ============================================================
// Link safety — click-time glue (roadmap R6.5)
// ------------------------------------------------------------
// The interaction half of link safety, deliberately separate from
// chat/link-safety.js's pure classification: this module imports
// ui/confirm.js (which touches `window` at module top level) and
// ui/actions.js, so it must NEVER join the message-render import
// chain (formatting.js -> classifyHostname). Only the app bootstrap
// imports it. The classification side stays headless-testable.
//
// Suspicious links are rendered with data-action="chat-link-confirm"
// (see formatting.js via linkifyHtml), so the confirmation works on
// every re-render and needs no inline handlers — CSP-safe by
// construction.
// ============================================================

import { showConfirm } from '../ui/confirm.js';
import { registerActions } from '../ui/actions.js';
import { t } from '../core/i18n.js';
import { classifyHostname } from './link-safety.js';

/**
 * The confirmation itself. Always preventDefault'ed before this
 * runs, so nothing navigates until the user answers. On confirm,
 * open in a new tab with noopener (the same hardening the plain
 * <a target="_blank"> gets from its rel attribute).
 */
async function confirmAndOpen(href, host) {
  const classification = classifyHostname(host);

  if (!classification) {
    window.open(href, '_blank', 'noopener,noreferrer');
    return;
  }

  const reason = classification.reason === 'punycode'
    ? t('chat.links.punycode', { host })
    : t('chat.links.lookalike', { host, known: classification.known });

  const ok = await showConfirm(
    `${reason} ${t('chat.links.open_prompt', { url: href })}`,
    {
      title: t('chat.links.confirm_title'),
      confirmText: t('chat.links.open'),
      cancelText: t('ui.confirm.cancel'),
      danger: false,
    }
  );

  if (ok) window.open(href, '_blank', 'noopener,noreferrer');
}

let actionsRegistered = false;

/**
 * Register the delegated click handler once (app bootstrap calls
 * this). Idempotent: repeated calls start nothing.
 */
export function initLinkSafety() {
  if (actionsRegistered) return;
  actionsRegistered = true;

  registerActions({
    'chat-link-confirm': (el, e) => {
      e.preventDefault();
      const href = el.dataset.href || '';
      const host = el.dataset.host || '';
      if (!href) return;
      confirmAndOpen(href, host);
    },
  });
}