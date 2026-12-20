'use strict';

const form = document.getElementById('connect-form');
const addressInput = document.getElementById('address');
const summary = document.getElementById('connection-summary');
const summaryAddress = document.getElementById('summary-address');
const summaryPinRow = document.getElementById('summary-pin-row');
const summaryPin = document.getElementById('summary-pin');
const summaryInviteRow = document.getElementById('summary-invite-row');
const pinBlock = document.getElementById('pin-block');
const connectBtn = document.getElementById('connect-btn');
const connectBtnLabel = document.getElementById('connect-btn-label');
const forgetBtn = document.getElementById('forget-btn');
const eraseBtn = document.getElementById('erase-btn');
const erasePanel = document.getElementById('erase-panel');
const eraseHost = document.getElementById('erase-host');
const eraseError = document.getElementById('erase-error');
const eraseConfirmBtn = document.getElementById('erase-confirm-btn');
const eraseCancelBtn = document.getElementById('erase-cancel-btn');
const statusArea = document.getElementById('status-area');
const hintEl = document.getElementById('connect-hint');
const titleEl = document.getElementById('connect-title');

const params = new URLSearchParams(window.location.search);
const autoAttempt = params.get('auto') === '1';
const incomingError = params.get('error');
const incomingCode = params.get('code');
const incomingStoredPin = params.get('storedPin');
const incomingPresentedPin = params.get('presentedPin');

let clientMode = { bundled: false, pinningSupported: false };
let savedServer = null;
let busy = false;
// The exact key shown by the first-contact panel. A confirmation is BOUND to
// this value: main re-probes with it, and any change is refused.
let tofu = null;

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

function formatFingerprint(pin) {
  if (!pin) return null;
  try {
    const lines = window.wireClient && window.wireClient.formatReadableFingerprint
      ? window.wireClient.formatReadableFingerprint(pin)
      : null;
    if (Array.isArray(lines) && lines.length) return lines.join('\n');
  } catch {
    // fall through to the raw pin
  }
  return pin;
}

function appendPinRow(container, label, value, rawPin = null) {
  const row = document.createElement('div');
  row.className = 'pin-row';
  const labelEl = document.createElement('span');
  labelEl.className = 'pin-label';
  labelEl.textContent = label;
  const valueEl = document.createElement('code');
  valueEl.className = 'pin-value fingerprint-value';
  valueEl.textContent = value;
  // Public value only (not a secret): lets the e2e checks compare the
  // readable form against a sha256/<base64> pin programmatically.
  if (rawPin) valueEl.dataset.pin = rawPin;
  row.append(labelEl, valueEl);
  container.append(row);
}

function clearPinBlock() {
  pinBlock.hidden = true;
  pinBlock.replaceChildren();
  tofu = null;
}

/** Parse the single input locally, for display only; main parses again. */
function parseInput(raw) {
  try {
    if (window.wireClient && window.wireClient.parseConnectionInput) {
      const result = window.wireClient.parseConnectionInput(raw);
      return result && result.ok ? result.value : null;
    }
  } catch {
    return null;
  }
  return null;
}

function renderSummary(parsed) {
  if (!parsed) {
    summary.hidden = true;
    return;
  }
  summaryAddress.textContent = parsed.origin;
  if (parsed.pin) {
    summaryPin.textContent = formatFingerprint(parsed.pin);
    summaryPinRow.hidden = false;
  } else {
    summaryPin.textContent = '';
    summaryPinRow.hidden = true;
  }
  // Never render the invite code itself - only that one is present.
  summaryInviteRow.hidden = !parsed.invite;
  summary.hidden = false;
}

function setBusy(isBusy, label) {
  busy = isBusy;
  connectBtn.disabled = isBusy;
  addressInput.disabled = isBusy;
  forgetBtn.disabled = isBusy;
  eraseBtn.disabled = isBusy;
  eraseConfirmBtn.disabled = isBusy;
  eraseCancelBtn.disabled = isBusy;
  const tofuBtn = document.getElementById('tofu-connect-btn');
  const tofuCheck = document.getElementById('tofu-confirm-checkbox');
  if (tofuBtn) tofuBtn.disabled = isBusy || !(tofuCheck && tofuCheck.checked);
  if (tofuCheck) tofuCheck.disabled = isBusy;
  connectBtnLabel.textContent = label || (isBusy ? 'Connecting…' : 'Connect');
}

function setHint(text) {
  hintEl.textContent = text;
}

/**
 * The identity-change panel: a stored pin versus a different presented pin.
 * Deliberately has NO accept/continue control; the only way forward is a new
 * connection string from the administrator, pasted into the single input.
 */
function renderMismatchBlock({ storedPin, presentedPin }) {
  const fragment = document.createDocumentFragment();
  const title = document.createElement('div');
  title.className = 'pin-block-title';
  title.textContent = 'Server identity changed — do not enter your password';
  fragment.append(title);

  if (storedPin) appendPinRow(fragment, 'Saved fingerprint', formatFingerprint(storedPin), storedPin);
  if (presentedPin) appendPinRow(fragment, 'Fingerprint presented by the server now', formatFingerprint(presentedPin), presentedPin);

  const instruction = document.createElement('p');
  instruction.className = 'pin-instruction';
  instruction.textContent =
    'This server presented a different key than the one saved for it. Ask your ' +
    'administrator for a NEW connection string through a separate, trusted ' +
    'channel, paste it in the box above and press Connect. There is no ' +
    '"continue anyway" option.';
  fragment.append(instruction);

  pinBlock.replaceChildren(fragment);
  pinBlock.hidden = false;
  tofu = null;
  setHint('Paste the new connection string from your administrator to continue');
}

/**
 * First contact (TOFU) panel: the server's certificate is not trusted and no
 * fingerprint was supplied. An active attacker can defeat a first-contact
 * comparison, so this is the fallback, not the recommended path: the copy says
 * so, and the confirmation is bound to the exact displayed key (main re-probes
 * with it, so a key that changes between display and confirmation is refused).
 */
function renderTofuBlock({ address, presentedPin, previousPin = null, changed = false, rawInput = null }) {
  const fragment = document.createDocumentFragment();

  const title = document.createElement('div');
  title.className = 'pin-block-title';
  title.textContent = changed
    ? 'The server key CHANGED while you were checking — do not continue'
    : 'First contact — verify this server before signing in';
  fragment.append(title);

  appendPinRow(fragment, 'Server', address || savedServer || '');
  if (previousPin) appendPinRow(fragment, 'Fingerprint shown a moment ago', formatFingerprint(previousPin), previousPin);
  appendPinRow(fragment, 'Fingerprint presented by the server', formatFingerprint(presentedPin), presentedPin);

  const warning = document.createElement('p');
  warning.className = 'pin-instruction';
  warning.textContent = changed
    ? 'A server that presents one key and then a different key moments later is ' +
      'suspicious. Do NOT enter your password. Ask your administrator for a ' +
      'connection string and compare it through a separate channel.'
    : 'This is the first time Wire has seen this server. An active attacker can ' +
      'defeat a first-contact comparison, so the recommended path is a connection ' +
      'string (or a fingerprint) from your administrator. If you cannot get one, ' +
      'compare the fingerprint below with your administrator through a DIFFERENT ' +
      'channel (in person, a phone call, a known messaging app) before continuing.';
  fragment.append(warning);

  const label = document.createElement('label');
  label.className = 'tofu-confirm-label';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.id = 'tofu-confirm-checkbox';
  const labelText = document.createElement('span');
  labelText.textContent = 'I compared this fingerprint with my administrator through a separate channel.';
  label.append(checkbox, labelText);
  fragment.append(label);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-primary';
  button.id = 'tofu-connect-btn';
  button.textContent = 'Use this fingerprint and connect';
  button.disabled = true;
  checkbox.addEventListener('change', () => {
    button.disabled = !checkbox.checked || busy;
  });
  button.addEventListener('click', () => {
    if (!checkbox.checked || busy) return;
    // Reuse the ORIGINAL input, not just the parsed origin: an invite that was
    // part of a connection string must not be silently dropped by the fallback.
    attemptConnect(rawInput || address || savedServer, {
      isAutoAttempt: false,
      bindPin: presentedPin,
      tofuExpectedPin: presentedPin,
    });
  });
  fragment.append(button);

  pinBlock.replaceChildren(fragment);
  pinBlock.hidden = false;
  tofu = { address: address || savedServer, pin: presentedPin, rawInput };
  setHint(
    changed
      ? 'Do not continue until your administrator confirms the new key'
      : 'Or paste a connection string from your administrator above (recommended)'
  );
}

async function attemptConnect(rawInput, { isAutoAttempt = false, bindPin = null, tofuExpectedPin = null } = {}) {
  if (busy) return;

  const parsed = parseInput(rawInput);
  if (!parsed) {
    const probe = window.wireClient && window.wireClient.parseConnectionInput
      ? window.wireClient.parseConnectionInput(rawInput)
      : null;
    renderStatus(probe && probe.message ? probe.message : 'Please enter a server address.', 'error');
    return;
  }
  renderSummary(parsed);

  if (parsed.pin && !clientMode.pinningSupported) {
    renderStatus(
      'Fingerprint pinning is only available in the bundled desktop client. ' +
      'This client requires a certificate from a public CA.',
      'error'
    );
    return;
  }

  setBusy(true, 'Connecting…');
  clearPinBlock();
  renderStatus(isAutoAttempt ? `Connecting to ${parsed.origin}…` : 'Connecting…', 'info');
  titleEl.textContent = 'Connect to Server';

  let result;
  try {
    result = await window.wireClient.connect(rawInput, bindPin);
  } catch (err) {
    setBusy(false);
    renderStatus(err && err.message ? err.message : 'Could not connect. Please try again.', 'error');
    return;
  }

  if (result && result.success) {
    if (result.restarting) {
      // A new/changed fingerprint was saved. The main process restarts once so
      // Chromium cannot reuse a cached verification decision; origin storage
      // stays in place. Keep the form disabled until the process exits.
      renderStatus(result.message || 'Fingerprint saved. Wire will restart once to apply it.', 'ok');
      setBusy(true, 'Restarting…');
      return;
    }
    // main process now reloads the app for this server - nothing further to
    // render here.
    renderStatus('Connected. Loading Wire…', 'ok');
    return;
  }

  setBusy(false);
  const error = result && result.error ? result.error : 'Could not connect. Please check the address and try again.';
  renderStatus(error, 'error');

  if (result && result.code === 'CERT_UNTRUSTED_NO_PIN' && clientMode.pinningSupported) {
    if (tofuExpectedPin && result.presentedPin && result.presentedPin !== tofuExpectedPin) {
      // Bound confirmation race: the key changed after it was displayed.
      renderTofuBlock({
        address: parsed.origin,
        presentedPin: result.presentedPin,
        previousPin: tofuExpectedPin,
        changed: true,
        rawInput,
      });
    } else {
      renderTofuBlock({
        address: parsed.origin,
        presentedPin: result.presentedPin || incomingPresentedPin || '',
        rawInput,
      });
    }
    renderStatus(null);
    return;
  }

  if (result && result.code === 'PIN_MISMATCH') {
    if (tofuExpectedPin) {
      // The key changed between first-contact display and the bound retry.
      renderTofuBlock({
        address: parsed.origin,
        presentedPin: result.presentedPin || '',
        previousPin: tofuExpectedPin,
        changed: true,
        rawInput,
      });
      renderStatus(null);
      return;
    }
    renderMismatchBlock({
      storedPin: result.storedPin || incomingStoredPin || '',
      presentedPin: result.presentedPin || incomingPresentedPin || '',
    });
    return;
  }

  if (result && (result.code === 'PIN_NOT_NEEDED' || result.code === 'PIN_INVALID' || result.code === 'PIN_REQUIRES_HTTPS' || result.code === 'INVALID_INPUT')) {
    setHint('Fix the connection string or paste the one your administrator sent');
  }
}

function wireInputPreview() {
  addressInput.addEventListener('input', () => {
    const parsed = parseInput(addressInput.value.trim());
    renderSummary(parsed);
    if (!parsed) return;
    if (parsed.pin && !clientMode.pinningSupported) return;
    // Typing a different value supersedes an old blocking state, but never
    // auto-connects.
    if (!pinBlock.hidden) clearPinBlock();
    renderStatus(null);
    setHint('Paste the connection string your administrator gave you, or enter a server address');
  });
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = addressInput.value.trim();
  if (!value) {
    renderStatus('Please enter a server address or connection string.', 'error');
    return;
  }
  attemptConnect(value, { isAutoAttempt: false });
});

forgetBtn.addEventListener('click', async () => {
  if (busy) return;
  const result = await window.wireClient.forgetServer();
  addressInput.value = '';
  forgetBtn.hidden = true;
  eraseBtn.hidden = true;
  erasePanel.hidden = true;
  summary.hidden = true;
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
  addressInput.focus();
});

eraseBtn.addEventListener('click', () => {
  if (busy) return;
  erasePanel.hidden = false;
  eraseError.textContent = '';
  eraseHost.value = '';
  eraseHost.focus();
});

eraseCancelBtn.addEventListener('click', () => {
  erasePanel.hidden = true;
  eraseError.textContent = '';
});

eraseConfirmBtn.addEventListener('click', async () => {
  if (busy) return;
  const host = eraseHost.value.trim();
  if (!host) {
    eraseError.textContent = 'Type the server host to confirm.';
    return;
  }
  eraseError.textContent = '';
  setBusy(true, 'Erasing…');
  let result;
  try {
    result = await window.wireClient.eraseLocalData(host);
  } catch (err) {
    setBusy(false);
    eraseError.textContent = err && err.message ? err.message : 'Could not erase local data.';
    return;
  }
  if (result && result.success) {
    renderStatus(
      result.message || 'Local data erased. Wire will restart once. This cannot be undone.',
      'ok'
    );
    erasePanel.hidden = true;
    setBusy(true, 'Restarting…');
    return;
  }
  setBusy(false);
  eraseError.textContent = result && result.error ? result.error : 'Could not erase local data.';
});

async function init() {
  try {
    await initConnectScreen();
  } finally {
    // Automation marker: set only after client mode and saved server have been
    // applied, so a pasted connection string cannot race the async init and be
    // judged against the default (non-pinning) client mode.
    document.documentElement.dataset.connectReady = '1';
  }
}

async function initConnectScreen() {
  try {
    const m = await window.wireClient.getClientMode();
    if (m && typeof m === 'object') clientMode = m;
  } catch {
    // Older/absent bridge: behave like the server-loaded client (no pinning).
  }

  try {
    savedServer = await window.wireClient.getSavedServer();
  } catch {
    savedServer = null;
  }

  if (savedServer) {
    addressInput.value = savedServer;
    forgetBtn.hidden = false;
    eraseBtn.hidden = false;
  }

  if (incomingError) {
    renderStatus(incomingError, 'error');
    if (incomingCode === 'CERT_UNTRUSTED_NO_PIN' && clientMode.pinningSupported) {
      renderTofuBlock({
        address: savedServer,
        presentedPin: incomingPresentedPin || '',
      });
      return;
    }
    if (incomingCode === 'PIN_MISMATCH') {
      renderMismatchBlock({
        storedPin: incomingStoredPin || '',
        presentedPin: incomingPresentedPin || '',
      });
      return;
    }
    setHint('Enter your Wire server address to continue');
  }

  if (autoAttempt && savedServer && !incomingError) {
    attemptConnect(savedServer, { isAutoAttempt: true });
  }

  addressInput.focus();
  // Put the cursor at the end rather than selecting the pre-filled value.
  const len = addressInput.value.length;
  addressInput.setSelectionRange(len, len);
}

wireInputPreview();
init();
