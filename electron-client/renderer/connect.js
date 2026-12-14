'use strict';

const form = document.getElementById('connect-form');
const addressInput = document.getElementById('address');
const pinInput = document.getElementById('pin');
const pinHint = document.getElementById('pin-hint');
const pinBlock = document.getElementById('pin-block');
const connectBtn = document.getElementById('connect-btn');
const connectBtnLabel = document.getElementById('connect-btn-label');
const forgetBtn = document.getElementById('forget-btn');
const statusArea = document.getElementById('status-area');
const hintEl = document.getElementById('connect-hint');
const titleEl = document.getElementById('connect-title');

const params = new URLSearchParams(window.location.search);
const autoAttempt = params.get('auto') === '1';
const incomingError = params.get('error');
const incomingCode = params.get('code');
const incomingStoredPin = params.get('storedPin');
const incomingPresentedPin = params.get('presentedPin');

// The <form> submits natively on Enter (single text input, one submit
// button) — no extra keydown handling needed for that. We just listen
// for the resulting 'submit' event below.

function renderStatus(message, kind) {
  if (!message) {
    statusArea.innerHTML = '';
    return;
  }

  const spinner = kind === 'info' ? '<span class="spin"></span>' : '';
  const safeKind = ['info', 'ok', 'error'].includes(kind) ? kind : 'info';
  statusArea.innerHTML = `<div class="status-line ${safeKind}">${spinner}<span>${escapeHtml(message)}</span></div>`;
}

// Byte-identical copy of the unified escaper in public/js/core/utils.js
// (same six-character map, incl. backtick). This renderer is a classic
// script with no module loader, so it cannot import the web client's
// copy; tests/escape-html.test.mjs pins the two implementations together.
const HTML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c]);
}

function appendPinRow(container, label, value) {
  const row = document.createElement('div');
  row.className = 'pin-row';
  const labelEl = document.createElement('span');
  labelEl.className = 'pin-label';
  labelEl.textContent = label;
  const valueEl = document.createElement('code');
  valueEl.className = 'pin-value';
  valueEl.textContent = value;
  row.append(labelEl, valueEl);
  container.append(row);
}

/**
 * Blocking certificate-identity state: stored vs presented fingerprint plus
 * what the user has to do. Deliberately has NO accept/continue control — the
 * only way forward is pasting the new fingerprint the administrator provided
 * (which main.js requires to equal the key the server presents).
 *
 * Built with DOM APIs (no innerHTML): the values are validated pins, but this
 * screen is the security-decision surface, so it does not rely on escaping.
 */
function renderPinBlock({ code, storedPin, presentedPin }) {
  const isMismatch = code === 'PIN_MISMATCH';
  const title = isMismatch
    ? 'Server identity changed — do not enter your password'
    : 'This server needs its fingerprint';
  const instruction = isMismatch
    ? 'Do not enter your password. Confirm the new fingerprint with your ' +
      'administrator through a separate, trusted channel, then paste it in the ' +
      'fingerprint field above and press Connect.'
    : 'Ask your administrator for this server\u2019s fingerprint (SPKI pin), then ' +
      'paste it in the fingerprint field above and press Connect.';

  const fragment = document.createDocumentFragment();
  const titleEl = document.createElement('div');
  titleEl.className = 'pin-block-title';
  titleEl.textContent = title;
  fragment.append(titleEl);
  if (storedPin) appendPinRow(fragment, 'Saved fingerprint', storedPin);
  if (presentedPin) appendPinRow(fragment, 'Fingerprint presented by the server', presentedPin);
  const instructionEl = document.createElement('p');
  instructionEl.className = 'pin-instruction';
  instructionEl.textContent = instruction;
  fragment.append(instructionEl);

  pinBlock.replaceChildren(fragment);
  pinBlock.hidden = false;
  hintEl.textContent = isMismatch
    ? 'Paste the new fingerprint from your administrator to continue'
    : 'Enter the server fingerprint from your administrator to continue';
}

function clearPinBlock() {
  pinBlock.hidden = true;
  pinBlock.replaceChildren();
}

function setBusy(isBusy, label) {
  connectBtn.disabled = isBusy;
  pinInput.disabled = isBusy;
  connectBtnLabel.textContent = label || (isBusy ? 'Connecting…' : 'Connect');
}

async function attemptConnect(address, { isAutoAttempt } = {}) {
  setBusy(true, isAutoAttempt ? 'Connecting…' : 'Connecting…');
  renderStatus(isAutoAttempt ? `Connecting to ${address}…` : 'Connecting…', 'info');

  const result = await window.wireClient.connect(address, pinInput.value);

  if (result.success) {
    if (result.restarting) {
      // A new/changed fingerprint was saved. The main process restarts once so
      // Chromium cannot reuse a cached verification decision; origin storage
      // stays in place. Keep the form disabled until the process exits.
      renderStatus(
        result.message || 'Fingerprint saved. Wire will restart once to apply it.',
        'ok'
      );
      return;
    }
    // main process now reloads the app for this server — nothing further to
    // render here.
    renderStatus('Connected. Loading Wire…', 'ok');
    return;
  }

  setBusy(false);
  renderStatus(result.error || 'Could not connect. Please check the address and try again.', 'error');

  if (result.code === 'PIN_MISMATCH' || result.code === 'CERT_UNTRUSTED_NO_PIN') {
    renderPinBlock({
      code: result.code,
      storedPin: result.storedPin || '',
      presentedPin: result.presentedPin || '',
    });
    // Only the fingerprint field makes sense now; there is no accept button.
    pinInput.focus();
  } else if (result.code === 'PIN_INVALID' || result.code === 'PIN_REQUIRES_HTTPS') {
    pinInput.focus();
  }
}

async function init() {
  let mode = { bundled: false, pinningSupported: false };
  try {
    const m = await window.wireClient.getClientMode();
    if (m && typeof m === 'object') mode = m;
  } catch (e) {
    // Older/absent bridge: behave like the server-loaded client (no pinning).
  }
  if (!mode.pinningSupported) {
    // Server-loaded client: no certificate pinning exists, so no fingerprint
    // field, and self-signed servers are refused with a clear message.
    pinInput.hidden = true;
    pinHint.hidden = true;
  } else {
    pinInput.hidden = false;
    pinHint.hidden = false;
  }

  const saved = await window.wireClient.getSavedServer();

  if (saved) {
    addressInput.value = saved;
    forgetBtn.hidden = false;
  }

  if (incomingError) {
    renderStatus(incomingError, 'error');
    if (incomingCode === 'PIN_MISMATCH' || incomingCode === 'CERT_UNTRUSTED_NO_PIN') {
      renderPinBlock({
        code: incomingCode,
        storedPin: incomingStoredPin || '',
        presentedPin: incomingPresentedPin || '',
      });
      if (mode.pinningSupported) pinInput.focus();
      return;
    }
    hintEl.textContent = 'Enter your Wire server address to continue';
  }

  if (autoAttempt && saved && !incomingError) {
    attemptConnect(saved, { isAutoAttempt: true });
  }

  if (mode.pinningSupported) {
    pinInput.focus();
  } else {
    addressInput.focus();
  }
  // Put the cursor at the end rather than selecting the pre-filled value.
  const len = addressInput.value.length;
  addressInput.setSelectionRange(len, len);
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = addressInput.value.trim();
  if (!value) {
    renderStatus('Please enter a server address.', 'error');
    return;
  }
  if (!pinInput.hidden && pinInput.value.trim()) {
    titleEl.textContent = 'Connect to Server';
  }
  attemptConnect(value, { isAutoAttempt: false });
});

forgetBtn.addEventListener('click', async () => {
  const result = await window.wireClient.forgetServer();
  addressInput.value = '';
  pinInput.value = '';
  forgetBtn.hidden = true;
  clearPinBlock();
  if (result && result.restarting) {
    // The pin was removed and a cached certificate decision may still exist in
    // this process; main restarts once. Storage for the stable origin partition
    // is kept (not orphaned), so re-adding the same server reuses it.
    renderStatus(
      result.message || 'Server forgotten. Wire will restart once to apply the change.',
      'ok'
    );
    setBusy(true, 'Restarting…');
    return;
  }
  renderStatus(null);
  if (!pinInput.hidden) pinInput.focus();
  else addressInput.focus();
});

init();
