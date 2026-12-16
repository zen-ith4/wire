import { api } from '../core/api.js';

import {
  showToast
} from '../core/utils.js';

import {
  prepareCredentialChange
} from '../crypto/identity-service.js';

import {
  MIN_PASSWORD_LENGTH,
  deriveOwnAuthKey
} from '../crypto/account-kdf.js';

import {
  clearPersistedUnlockKey,
  getCurrentUser,
  getToken,
  setToken
} from '../core/auth.js';

import {
  reconnectSocket
} from '../core/socket.js';

import {
  renderSettings
} from './settings.js';

import { registerActions } from '../ui/actions.js';

import {
  fetchRecoveryKeyStatus,
  beginRecoveryEnrolment,
  submitRecoveryKeyEnrolment,
  removeRecoveryKey,
  disposeRecoveryEnrolment,
  pickRecoveryKeyCheckGroups,
  verifyRecoveryKeyCheckGroups,
  isRecoveryOfferDismissed,
  dismissRecoveryOffer,
} from '../crypto/recovery-service.js';

import {
  fetchSecurityEvents,
  formatSecurityEventTime,
  securityEventLabel,
  latestEventOfKinds,
  takeSecurityEventsNotice,
  acknowledgeForcedRecoveryKeyRequirement,
} from '../core/security-events.js';


// ============================================================
// Password
// ============================================================

async function changePassword() {
  const currentInput =
    document.getElementById(
      'pw-current'
    );

  const newInput =
    document.getElementById(
      'pw-new'
    );

  const confirmInput =
    document.getElementById(
      'pw-confirm'
    );

  const errorElement =
    document.getElementById(
      'pw-error'
    );

  if (
    !currentInput ||
    !newInput ||
    !confirmInput ||
    !errorElement
  ) {
    return;
  }

  const currentPassword =
    currentInput.value;

  const newPassword =
    newInput.value;

  const confirmation =
    confirmInput.value;

  errorElement.textContent =
    '';

  if (!currentPassword) {
    errorElement.textContent =
      'Current password is required';

    return;
  }

  if (!newPassword) {
    errorElement.textContent =
      'New password is required';

    return;
  }

  // Client-side policy only: the server never sees the password.
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    errorElement.textContent =
      `New password must be at least ${MIN_PASSWORD_LENGTH} characters`;

    return;
  }

  if (newPassword !== confirmation) {
    errorElement.textContent =
      "New passwords don't match";

    return;
  }

  const button =
    document.querySelector(
      '[data-action="settings-change-password"]'
    );

  if (button) {
    button.disabled =
      true;
  }

  try {
    /*
     * F12: the browser derives everything (authKeys, a fresh salt, the
     * re-encrypted identity). The server never receives a password.
     */
    const change =
      await prepareCredentialChange(
        currentPassword,
        newPassword,
        getToken()
      );

    // This write makes the cached settings data stale (see settings.js).
    window.dispatchEvent(new Event('wire:settings-stale'));
    const changed = await api(
      '/api/me/password',
      {
        method: 'PUT',

        headers: {
          'Content-Type':
            'application/json'
        },

        body: JSON.stringify(change)
      }
    );

    // The change revoked every session token minted before it, including
    // this device's. The server returns a token for the new version so this
    // device stays signed in.
    if (changed && changed.token) {
      setToken(changed.token);

      // Reconnect the socket with the new token (server disconnected old sockets)
      await reconnectSocket().catch((err) => {
        console.error('[Settings] Socket reconnection failed after password change:', err);
      });
    }

    // The cached auto-unlock key belongs to the old wrapKey and can no longer
    // open the identity: drop it (the next launch asks for the new password).
    await clearPersistedUnlockKey(
      getCurrentUser()
    ).catch(() => {});

    currentInput.value = '';
    newInput.value = '';
    confirmInput.value = '';

    showToast(
      'Password updated',
      'success'
    );

  } catch (error) {
    console.error(
      '[Settings] Password change failed:',
      error
    );

    errorElement.textContent =
      error.message ||
      'Failed to update password';

  } finally {
    if (button) {
      button.disabled =
        false;
    }
  }
}


// ============================================================
// Email 2FA state
// ============================================================

function createEmail2FAController() {
  const toggle =
    document.getElementById(
      'email-2fa-toggle'
    );

  if (!toggle) {
    return null;
  }

  const setup =
    document.getElementById(
      'email-2fa-setup'
    );

  const disable =
    document.getElementById(
      'email-2fa-disable'
    );

  const currentPassword =
    document.getElementById(
      'email-2fa-current-password'
    );

  const sendCode =
    document.getElementById(
      'email-2fa-send-code'
    );

  const codeSection =
    document.getElementById(
      'email-2fa-code-section'
    );

  const codeMessage =
    document.getElementById(
      'email-2fa-code-message'
    );

  const codeInput =
    document.getElementById(
      'email-2fa-code'
    );

  const verify =
    document.getElementById(
      'email-2fa-verify'
    );

  const disablePassword =
    document.getElementById(
      'email-2fa-disable-password'
    );

  const confirmDisable =
    document.getElementById(
      'email-2fa-confirm-disable'
    );

  const errorElement =
    document.getElementById(
      'email-2fa-error'
    );

  let challengeId =
    null;


  // ----------------------------------------------------------
  // Error
  // ----------------------------------------------------------

  function setError(message = '') {
    if (errorElement) {
      errorElement.textContent =
        message;
    }
  }


  // ----------------------------------------------------------
  // Close panels
  // ----------------------------------------------------------

  function closePanels() {
    if (setup) {
      setup.style.display =
        'none';
    }

    if (disable) {
      disable.style.display =
        'none';
    }

    if (codeSection) {
      codeSection.style.display =
        'none';
    }

    challengeId =
      null;

    if (currentPassword) {
      currentPassword.value =
        '';
    }

    if (codeInput) {
      codeInput.value =
        '';
    }

    if (disablePassword) {
      disablePassword.value =
        '';
    }

    if (sendCode) {
      sendCode.style.display =
        '';
    }
  }


  // ----------------------------------------------------------
  // Toggle
  // ----------------------------------------------------------

  toggle.addEventListener(
    'click',
    () => {
      const currentlyEnabled =
        toggle.classList.contains(
          'on'
        );

      setError('');

      if (currentlyEnabled) {
        closePanels();

        if (disable) {
          disable.style.display =
            'flex';
        }

        disablePassword?.focus();

        return;
      }

      closePanels();

      if (setup) {
        setup.style.display =
          'flex';
      }

      currentPassword?.focus();
    }
  );


  // ----------------------------------------------------------
  // Send verification code
  // ----------------------------------------------------------

  sendCode?.addEventListener(
    'click',
    async () => {
      setError('');

      const password =
        currentPassword?.value ||
        '';

      if (!password) {
        setError(
          'Current password is required'
        );

        currentPassword?.focus();

        return;
      }

      sendCode.disabled =
        true;

      try {
        // This write makes the cached settings data stale (see settings.js).
        window.dispatchEvent(new Event('wire:settings-stale'));
        const data =
          await api(
            '/api/settings/2fa/email/enable',
            {
              method: 'POST',

              headers: {
                'Content-Type':
                  'application/json'
              },

              body: JSON.stringify({
                current_auth_key:
                  await deriveOwnAuthKey(
                    password
                  )
              })
            }
          );

        if (
          !data ||
          !data.challengeId
        ) {
          throw new Error(
            'Invalid two-factor setup response'
          );
        }

        challengeId =
          data.challengeId;

        if (codeSection) {
          codeSection.style.display =
            'flex';
        }

        if (codeMessage) {
          codeMessage.textContent =
            `A verification code has been sent to ${
              data.email ||
              'your email'
            }.`;
        }

        sendCode.style.display =
          'none';

        if (codeInput) {
          codeInput.value =
            '';

          codeInput.focus();
        }

      } catch (error) {
        setError(
          error.message ||
          'Failed to send verification code'
        );

      } finally {
        sendCode.disabled =
          false;
      }
    }
  );


  // ----------------------------------------------------------
  // Verify
  // ----------------------------------------------------------

  verify?.addEventListener(
    'click',
    async () => {
      setError('');

      const code =
        codeInput?.value.trim() ||
        '';

      if (!challengeId) {
        setError(
          'Verification session is missing'
        );

        return;
      }

      if (!/^\d{6}$/.test(code)) {
        setError(
          'Enter the 6-digit verification code'
        );

        codeInput?.focus();

        return;
      }

      verify.disabled =
        true;

      try {
        // This write makes the cached settings data stale (see settings.js).
        window.dispatchEvent(new Event('wire:settings-stale'));
        await api(
          '/api/settings/2fa/email/verify',
          {
            method: 'POST',

            headers: {
              'Content-Type':
                'application/json'
            },

            body: JSON.stringify({
              challengeId,
              code
            })
          }
        );

        showToast(
          'Email 2FA enabled',
          'success'
        );

        closePanels();

        await renderSettings();

      } catch (error) {
        setError(
          error.message ||
          'Invalid verification code'
        );

      } finally {
        verify.disabled =
          false;
      }
    }
  );


  // ----------------------------------------------------------
  // Disable
  // ----------------------------------------------------------

  confirmDisable?.addEventListener(
    'click',
    async () => {
      setError('');

      const password =
        disablePassword?.value ||
        '';

      if (!password) {
        setError(
          'Current password is required'
        );

        disablePassword?.focus();

        return;
      }

      confirmDisable.disabled =
        true;

      try {
        // This write makes the cached settings data stale (see settings.js).
        window.dispatchEvent(new Event('wire:settings-stale'));
        await api(
          '/api/settings/2fa/email/disable',
          {
            method: 'POST',

            headers: {
              'Content-Type':
                'application/json'
            },

            body: JSON.stringify({
              current_auth_key:
                await deriveOwnAuthKey(
                  password
                )
            })
          }
        );

        showToast(
          'Email 2FA disabled',
          'success'
        );

        closePanels();

        await renderSettings();

      } catch (error) {
        setError(
          error.message ||
          'Failed to disable Email 2FA'
        );

      } finally {
        confirmDisable.disabled =
          false;
      }
    }
  );

  return {
    closePanels
  };
}



// ============================================================
// TOTP 2FA controller (roadmap 07.2)
// ============================================================

function clockDiffText(serverRawMs) {
  if (!serverRawMs) return '';
  const diffSec = Math.round((Number(serverRawMs) - Date.now()) / 1000);
  if (Math.abs(diffSec) < 2) return 'Server clock matches your device clock.';
  return diffSec > 0
    ? `Server clock is about ${diffSec}s ahead of your device clock.`
    : `Server clock is about ${-diffSec}s behind your device clock.`;
}

function createTotpController() {
  const toggle = document.getElementById('totp-2fa-toggle');
  if (!toggle) return null;

  const setup = document.getElementById('totp-2fa-setup');
  const manage = document.getElementById('totp-2fa-manage');
  const enrollSection = document.getElementById('totp-enroll-section');
  const recoverySection = document.getElementById('totp-recovery-section');
  const currentPassword = document.getElementById('totp-current-password');
  const beginBtn = document.getElementById('totp-enable-begin');
  const confirmBtn = document.getElementById('totp-confirm-enable');
  const confirmCode = document.getElementById('totp-confirm-code');
  const qrImg = document.getElementById('totp-qr');
  const secretEl = document.getElementById('totp-secret');
  const clockDiffEl = document.getElementById('totp-clock-diff');
  const managePassword = document.getElementById('totp-manage-password');
  const manageCode = document.getElementById('totp-manage-code');
  const regenBtn = document.getElementById('totp-regenerate-codes');
  const disableBtn = document.getElementById('totp-disable-confirm');
  const recoveryStatus = document.getElementById('totp-recovery-status');
  const recoveryText = document.getElementById('totp-recovery-codes');
  const copyBtn = document.getElementById('totp-recovery-copy');
  const downloadBtn = document.getElementById('totp-recovery-download');
  const errorElement = document.getElementById('totp-2fa-error');

  const enabled = toggle.classList.contains('on');

  function setError(message = '') {
    if (errorElement) errorElement.textContent = message;
  }

  function closePanels() {
    for (const el of [setup, manage, enrollSection, recoverySection]) {
      if (el) el.style.display = 'none';
    }
    if (currentPassword) currentPassword.value = '';
    if (confirmCode) confirmCode.value = '';
    if (managePassword) managePassword.value = '';
    if (manageCode) manageCode.value = '';
    if (beginBtn) beginBtn.style.display = '';
  }

  function showRecoveryCodes(codes) {
    // Re-query: a following renderSettings() rebuilds this DOM subtree.
    const textEl = document.getElementById('totp-recovery-codes');
    const sectionEl = document.getElementById('totp-recovery-section');
    if (!textEl || !sectionEl) return;
    textEl.value = codes.join('\n');
    sectionEl.style.display = 'flex';
  }

  toggle.addEventListener('click', () => {
    setError('');
    closePanels();
    if (enabled) {
      if (manage) manage.style.display = 'flex';
      managePassword?.focus();
    } else {
      if (setup) setup.style.display = 'flex';
      currentPassword?.focus();
    }
  });

  beginBtn?.addEventListener('click', async () => {
    setError('');
    const password = currentPassword?.value || '';
    if (!password) {
      setError('Current password is required');
      currentPassword?.focus();
      return;
    }
    beginBtn.disabled = true;
    try {
      window.dispatchEvent(new Event('wire:settings-stale'));
      const data = await api('/api/settings/2fa/totp/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_auth_key: await deriveOwnAuthKey(password) })
      });
      if (qrImg && data.qrDataUrl) {
        qrImg.src = data.qrDataUrl;
        qrImg.hidden = false;
      }
      if (secretEl) secretEl.textContent = data.secretBase32 || '';
      if (clockDiffEl) clockDiffEl.textContent = clockDiffText(data.serverRawMs);
      if (enrollSection) enrollSection.style.display = 'flex';
      beginBtn.style.display = 'none';
      confirmCode?.focus();
    } catch (error) {
      setError(error.message || 'Failed to start authenticator setup');
    } finally {
      beginBtn.disabled = false;
    }
  });

  confirmBtn?.addEventListener('click', async () => {
    setError('');
    const code = confirmCode?.value.trim() || '';
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the 6-digit code from your authenticator app');
      confirmCode?.focus();
      return;
    }
    confirmBtn.disabled = true;
    try {
      window.dispatchEvent(new Event('wire:settings-stale'));
      const data = await api('/api/settings/2fa/totp/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code })
      });
      showToast('Authenticator enabled', 'success');
      await renderSettings();
      if (Array.isArray(data.recoveryCodes)) showRecoveryCodes(data.recoveryCodes);
    } catch (error) {
      setError(error.message || 'Invalid verification code');
    } finally {
      confirmBtn.disabled = false;
    }
  });

  async function manageAction(url, doneMessage) {
    setError('');
    const password = managePassword?.value || '';
    const code = manageCode?.value.trim() || '';
    if (!password) {
      setError('Current password is required');
      managePassword?.focus();
      return;
    }
    if (!code) {
      setError('Enter your authenticator or recovery code');
      manageCode?.focus();
      return;
    }
    try {
      window.dispatchEvent(new Event('wire:settings-stale'));
      const data = await api(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          current_auth_key: await deriveOwnAuthKey(password),
          code
        })
      });
      showToast(doneMessage, 'success');
      return data;
    } catch (error) {
      setError(error.message || 'Invalid verification code');
      return null;
    }
  }

  regenBtn?.addEventListener('click', async () => {
    regenBtn.disabled = true;
    try {
      const data = await manageAction('/api/settings/2fa/totp/recovery-codes/regenerate', 'Recovery codes regenerated');
      if (data && Array.isArray(data.recoveryCodes)) showRecoveryCodes(data.recoveryCodes);
    } finally {
      regenBtn.disabled = false;
    }
  });

  disableBtn?.addEventListener('click', async () => {
    disableBtn.disabled = true;
    try {
      const data = await manageAction('/api/settings/2fa/totp/disable', 'Authenticator disabled');
      if (data) await renderSettings();
    } catch {
      // manageAction already reported the error.
    } finally {
      disableBtn.disabled = false;
    }
  });

  copyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(recoveryText?.value || '');
      showToast('Recovery codes copied', 'success');
    } catch {
      recoveryText?.select();
    }
  });

  downloadBtn?.addEventListener('click', () => {
    const blob = new Blob([recoveryText?.value || ''], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'wire-recovery-codes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });

  if (recoveryStatus && enabled) {
    const desc = document.getElementById('totp-2fa-description');
    recoveryStatus.textContent = desc ? '' : '';
  }

  return { closePanels };
}

// ============================================================
// Privacy
//
// Two independent server-backed toggles (see controllers/settings.
// controller.js's PUT /api/settings/privacy) — each write only ever
// carries the one key that changed, so toggling one can never
// accidentally touch the other. Same optimistic-then-persist pattern
// as bindBubbleAccent() in settings-appearance.js, except this is
// account-scoped rather than local, so a failed write must roll the
// switch back rather than just leaving it flipped.
// ============================================================

async function togglePrivacySetting(toggle, key) {
  const next =
    !toggle.classList.contains(
      'on'
    );

  toggle.classList.toggle(
    'on',
    next
  );

  toggle.setAttribute(
    'aria-checked',
    String(next)
  );

  toggle.disabled = true;

  const errorElement =
    document.getElementById(
      'privacy-settings-error'
    );

  if (errorElement) {
    errorElement.textContent = '';
  }

  try {
    // This write makes the cached settings data stale (see settings.js).
    window.dispatchEvent(new Event('wire:settings-stale'));

    await api(
      '/api/settings/privacy',
      {
        method: 'PUT',

        headers: {
          'Content-Type':
            'application/json'
        },

        body: JSON.stringify({
          [key]: next
        })
      }
    );

  } catch (error) {
    console.error(
      '[Settings] Failed to update privacy setting:',
      error
    );

    // Roll back the optimistic flip — the server never applied it.
    toggle.classList.toggle(
      'on',
      !next
    );

    toggle.setAttribute(
      'aria-checked',
      String(!next)
    );

    const message =
      error.message ||
      'Failed to update privacy setting';

    if (errorElement) {
      errorElement.textContent = message;
    } else {
      showToast(message, 'error');
    }

  } finally {
    toggle.disabled = false;
  }
}

function createPrivacyController() {
  const showLastSeenToggle =
    document.getElementById(
      'show-last-seen-toggle'
    );

  const sendReadReceiptsToggle =
    document.getElementById(
      'send-read-receipts-toggle'
    );

  if (showLastSeenToggle) {
    showLastSeenToggle.addEventListener(
      'click',
      () => togglePrivacySetting(
        showLastSeenToggle,
        'show_last_seen'
      )
    );
  }

  if (sendReadReceiptsToggle) {
    sendReadReceiptsToggle.addEventListener(
      'click',
      () => togglePrivacySetting(
        sendReadReceiptsToggle,
        'send_read_receipts'
      )
    );
  }
}


// ============================================================
// Recovery Key (roadmap 11.2)
// ============================================================
//
// The enrolment flow (password -> one-time key display -> retype 3
// groups -> save) is shared between the Settings panel and the
// first-identity offer via createRecoveryEnrolmentFlow. All dynamic
// text reaches the DOM via textContent/value only. The key is displayed
// exactly once in a readonly textarea (copy/download offered) and is
// cleared from the page on save, cancel or close;
// disposeRecoveryEnrolment drops the service-side strings.

function recoveryFlowErrorMessage(error) {
  switch (error?.code) {
    case 'migrate_first':
      return 'Sign out and sign in again to upgrade this account first.';
    case 'no_identity':
      return 'Set up your encryption identity first.';
    case 'identity_v1':
    case 'identity_format':
      return 'Your encryption identity uses an older format. Sign out and sign in again to upgrade.';
    case 'identity_unlock_failed':
      return 'Could not unlock your identity key with that password.';
    case 'password_required':
      return 'Current password is required';
    default:
      return error?.message || 'Recovery Key setup failed';
  }
}

function createRecoveryEnrolmentFlow(refs) {
  let pending = null;
  let checkInputs = [];

  function setError(message = '') {
    if (refs.errorEl) refs.errorEl.textContent = message;
  }

  function clearKeyDisplay() {
    if (refs.keyTextEl) refs.keyTextEl.value = '';
    if (refs.checksEl) {
      while (refs.checksEl.firstChild) refs.checksEl.removeChild(refs.checksEl.firstChild);
    }
    checkInputs = [];
    if (pending) {
      disposeRecoveryEnrolment(pending);
      pending = null;
    }
  }

  function reset() {
    clearKeyDisplay();
    setError('');
    if (refs.passwordEl) refs.passwordEl.value = '';
    if (refs.showPanelEl) refs.showPanelEl.style.display = 'none';
    if (refs.authPanelEl) refs.authPanelEl.style.display = 'flex';
  }

  async function begin() {
    setError('');
    const password = refs.passwordEl?.value || '';
    if (!password) {
      setError('Current password is required');
      refs.passwordEl?.focus();
      return false;
    }
    const user = getCurrentUser();
    const token = getToken();
    if (!user?.id || !token) {
      setError('Sign in again first.');
      return false;
    }
    if (refs.beginBtnEl) refs.beginBtnEl.disabled = true;
    try {
      pending = await beginRecoveryEnrolment({ password, token, userId: user.id });
      if (refs.passwordEl) refs.passwordEl.value = '';
      refs.keyTextEl.value = pending.keyText;
      while (refs.checksEl.firstChild) refs.checksEl.removeChild(refs.checksEl.firstChild);
      checkInputs = [];
      for (const sel of pickRecoveryKeyCheckGroups(pending.keyText)) {
        const wrap = document.createElement('div');
        const label = document.createElement('div');
        label.className = 'settings-row-sublabel';
        label.textContent = `Retype ${sel.label} from the key above`;
        const input = document.createElement('input');
        input.type = 'text';
        input.autocomplete = 'off';
        input.setAttribute('aria-label', `Retype ${sel.label}`);
        wrap.appendChild(label);
        wrap.appendChild(input);
        refs.checksEl.appendChild(wrap);
        checkInputs.push({ index: sel.index, input });
      }
      if (refs.authPanelEl) refs.authPanelEl.style.display = 'none';
      if (refs.showPanelEl) refs.showPanelEl.style.display = 'flex';
      return true;
    } catch (error) {
      setError(recoveryFlowErrorMessage(error));
      return false;
    } finally {
      if (refs.beginBtnEl) refs.beginBtnEl.disabled = false;
    }
  }

  async function confirm() {
    setError('');
    if (!pending) {
      setError('Show the Recovery Key first.');
      return false;
    }
    const selections = checkInputs.map(({ index, input }) => ({ index, value: input.value }));
    if (!verifyRecoveryKeyCheckGroups(pending.keyText, selections)) {
      setError('Those groups do not match the Recovery Key above. Check them and try again.');
      return false;
    }
    if (refs.confirmBtnEl) refs.confirmBtnEl.disabled = true;
    try {
      await submitRecoveryKeyEnrolment(pending, {
        token: getToken(),
        code: refs.codeEl?.value || '',
      });
      clearKeyDisplay();
      if (refs.onSaved) await refs.onSaved();
      return true;
    } catch (error) {
      setError(error?.message || 'Could not save the Recovery Key');
      return false;
    } finally {
      if (refs.confirmBtnEl) refs.confirmBtnEl.disabled = false;
    }
  }

  refs.copyBtnEl?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(refs.keyTextEl?.value || '');
      showToast('Recovery Key copied', 'success');
    } catch {
      refs.keyTextEl?.select();
    }
  });

  refs.downloadBtnEl?.addEventListener('click', () => {
    const blob = new Blob([refs.keyTextEl?.value || ''], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'wire-recovery-key.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });

  refs.beginBtnEl?.addEventListener('click', () => { void begin(); });
  refs.confirmBtnEl?.addEventListener('click', () => { void confirm(); });
  refs.cancelBtnEl?.addEventListener('click', () => {
    reset();
    if (refs.onCancel) refs.onCancel();
  });

  return { begin, confirm, reset, clearKeyDisplay, setError };
}

function createRecoveryKeyController() {
  const setupBtn = document.getElementById('recovery-key-setup-btn');
  if (!setupBtn) return null;

  const statusEl = document.getElementById('recovery-key-status');
  const reasonEl = document.getElementById('recovery-key-reason');
  const removeBtn = document.getElementById('recovery-key-remove-btn');
  const panel = document.getElementById('recovery-key-panel');
  const passwordEl = document.getElementById('recovery-key-password');
  const codeEl = document.getElementById('recovery-key-code');
  const authPanelEl = document.getElementById('recovery-key-auth-panel');
  const showPanelEl = document.getElementById('recovery-key-show-panel');
  const beginBtn = document.getElementById('recovery-key-begin');
  const removeConfirmBtn = document.getElementById('recovery-key-remove-confirm');
  const errorEl = document.getElementById('recovery-key-error');

  let enabled = false;

  // Initial hidden states are set from JS (no inline style attributes in
  // the template — CSP static test forbids them); loadStatus()/openPanel()
  // own them from here on.
  if (reasonEl) reasonEl.style.display = 'none';
  if (removeBtn) removeBtn.style.display = 'none';
  if (codeEl) codeEl.style.display = 'none';
  if (removeConfirmBtn) removeConfirmBtn.style.display = 'none';

  function totpOn() {
    return Boolean(document.getElementById('totp-2fa-toggle')?.classList.contains('on'));
  }

  function applyCodeVisibility() {
    if (codeEl) codeEl.style.display = totpOn() ? '' : 'none';
  }

  function closePanel() {
    flow.reset();
    if (panel) panel.style.display = 'none';
    if (passwordEl) passwordEl.value = '';
    if (codeEl) codeEl.value = '';
  }

  const flow = createRecoveryEnrolmentFlow({
    passwordEl,
    codeEl,
    errorEl,
    authPanelEl,
    showPanelEl,
    keyTextEl: document.getElementById('recovery-key-text'),
    checksEl: document.getElementById('recovery-key-checks'),
    copyBtnEl: document.getElementById('recovery-key-copy'),
    downloadBtnEl: document.getElementById('recovery-key-download'),
    beginBtnEl: beginBtn,
    confirmBtnEl: document.getElementById('recovery-key-confirm'),
    cancelBtnEl: document.getElementById('recovery-key-cancel'),
    onSaved: async () => {
      showToast('Recovery Key saved', 'success');
      closePanel();
      await loadStatus();
    },
    onCancel: () => closePanel(),
  });

  function setError(message = '') {
    if (errorEl) errorEl.textContent = message;
  }

  function openPanel(mode) {
    flow.reset();
    setError('');
    if (passwordEl) passwordEl.value = '';
    if (codeEl) codeEl.value = '';
    applyCodeVisibility();
    if (beginBtn) beginBtn.style.display = mode === 'setup' ? '' : 'none';
    if (removeConfirmBtn) removeConfirmBtn.style.display = mode === 'remove' ? '' : 'none';
    if (panel) panel.style.display = 'flex';
    passwordEl?.focus();
  }

  setupBtn.addEventListener('click', () => openPanel('setup'));
  removeBtn?.addEventListener('click', () => openPanel('remove'));

  removeConfirmBtn?.addEventListener('click', async () => {
    setError('');
    const password = passwordEl?.value || '';
    if (!password) {
      setError('Current password is required');
      passwordEl?.focus();
      return;
    }
    removeConfirmBtn.disabled = true;
    try {
      await removeRecoveryKey({
        password,
        token: getToken(),
        code: codeEl?.value || '',
      });
      if (passwordEl) passwordEl.value = '';
      showToast('Recovery Key removed', 'success');
      closePanel();
      await loadStatus();
    } catch (error) {
      setError(error?.message || 'Could not remove the Recovery Key');
    } finally {
      removeConfirmBtn.disabled = false;
    }
  });

  async function loadStatus() {
    try {
      const token = getToken();
      if (!token) throw new Error('no token');
      const [status, kdf, identity] = await Promise.all([
        fetchRecoveryKeyStatus(token),
        api('/api/me/kdf-params'),
        api('/api/me/identity-key'),
      ]);
      enabled = Boolean(status.enabled);
      if (statusEl) {
        statusEl.textContent = enabled
          ? `Recovery Key: set on ${String(status.createdAt || '').slice(0, 10)}`
          : 'Recovery Key: not set';
      }
      let reason = '';
      if (kdf?.scheme !== 2) {
        reason = 'Sign out and sign in again to upgrade this account first.';
      } else if (!identity?.exists) {
        reason = 'Set up your encryption identity first.';
      } else if (identity.version !== 2) {
        reason = 'Your encryption identity uses an older format; sign out and sign in again to upgrade.';
      }
      if (reasonEl) {
        reasonEl.textContent = reason;
        reasonEl.style.display = reason ? '' : 'none';
      }
      setupBtn.textContent = enabled ? 'Replace Recovery Key' : 'Set up Recovery Key';
      setupBtn.disabled = Boolean(reason);
      if (removeBtn) {
        removeBtn.style.display = enabled ? '' : 'none';
        removeBtn.disabled = !enabled || Boolean(reason);
      }
    } catch {
      if (statusEl) statusEl.textContent = 'Recovery Key: status unavailable';
      setupBtn.disabled = true;
      if (removeBtn) removeBtn.disabled = true;
    }
  }

  void loadStatus();

  return { closePanel, loadStatus };
}

// First-identity offer (roadmap 11.2): shown once after the first
// identity creation (hooked from core/auth.js initializeIdentity),
// skippable, and never blocking login. Dismissal is remembered per
// user+server in localStorage (no secret material). All dynamic text
// is set via textContent/value.
export async function offerRecoveryKeySetup() {
  const user = getCurrentUser();
  const token = getToken();
  if (!user?.id || !token) return;
  if (isRecoveryOfferDismissed(user.id)) return;
  if (document.getElementById('recovery-key-offer')) return;

  try {
    const [status, kdf] = await Promise.all([
      fetchRecoveryKeyStatus(token),
      api('/api/me/kdf-params'),
    ]);
    if (status.enabled) {
      dismissRecoveryOffer(user.id);
      return;
    }
    if (kdf?.scheme !== 2) return;
  } catch {
    return;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // Non-blocking by design: an in-flow banner at the top of the app's
  // main column (pushes content down, covers nothing), never a modal
  // overlay — the offer must not block login or any other onboarding.
  const root = el('div', 'recovery-key-offer');
  root.id = 'recovery-key-offer';
  const card = root;

  const intro = el('div');
  card.appendChild(intro);
  intro.appendChild(el('h2', null, 'Set up a Recovery Key'));
  intro.appendChild(el('p', null,
    'If you forget your password, a Recovery Key is the way back into your encrypted history. Accounts without an email address have no other way back in.'));
  intro.appendChild(el('p', null,
    'The key is shown only once. Anyone who has this key plus a copy of the server data can read everything your identity key can read, so keep it offline somewhere safe. If you lose both your password and this key, your encrypted history is lost. The server cannot recover it for you, and it does not restore history encrypted to identity keys you have rotated away.'));
  const introActions = el('div', 'confirm-modal-actions');
  const setupIntroBtn = el('button', 'btn btn-primary btn-sm', 'Set up Recovery Key');
  setupIntroBtn.type = 'button';
  setupIntroBtn.id = 'recovery-key-offer-setup';
  const skipBtn = el('button', 'btn btn-sm', 'Not now');
  skipBtn.type = 'button';
  skipBtn.id = 'recovery-key-offer-skip';
  introActions.appendChild(setupIntroBtn);
  introActions.appendChild(skipBtn);
  intro.appendChild(introActions);

  const setupPanel = el('div', 'settings-2fa-panel-flush');
  setupPanel.id = 'recovery-key-offer-panel';
  card.appendChild(setupPanel);

  const codeEl = el('input');
  codeEl.type = 'text';
  codeEl.id = 'recovery-key-offer-code';
  codeEl.inputMode = 'numeric';
  codeEl.autocomplete = 'one-time-code';
  codeEl.placeholder = 'Authenticator or recovery code';
  codeEl.style.display = 'none';
  setupPanel.appendChild(codeEl);
  void api('/api/settings/security').then((s) => {
    if (s?.totp_enabled) codeEl.style.display = '';
  }).catch(() => {});

  const authPanel = el('div', 'settings-2fa-panel-flush');
  authPanel.id = 'recovery-key-offer-auth';
  authPanel.style.display = 'flex';
  const passwordEl = el('input');
  passwordEl.type = 'password';
  passwordEl.id = 'recovery-key-offer-password';
  passwordEl.placeholder = 'Current password';
  passwordEl.autocomplete = 'current-password';
  const beginBtn = el('button', 'btn btn-primary btn-sm settings-self-start', 'Continue');
  beginBtn.type = 'button';
  beginBtn.id = 'recovery-key-offer-begin';
  authPanel.appendChild(passwordEl);
  authPanel.appendChild(beginBtn);
  setupPanel.appendChild(authPanel);

  const showPanel = el('div', 'settings-2fa-panel-flush');
  showPanel.id = 'recovery-key-offer-show';
  showPanel.appendChild(el('div', 'settings-row-sublabel',
    'Save this Recovery Key now. It will not be shown again. Keep it offline somewhere safe: anyone who has it plus a copy of the server data can read everything your identity key can read.'));
  const keyTextEl = el('textarea');
  keyTextEl.id = 'recovery-key-offer-text';
  keyTextEl.rows = 3;
  keyTextEl.readOnly = true;
  showPanel.appendChild(keyTextEl);
  const copyRow = el('div', 'settings-row-between-wide');
  const copyBtn = el('button', 'btn btn-sm', 'Copy');
  copyBtn.type = 'button';
  copyBtn.id = 'recovery-key-offer-copy';
  const downloadBtn = el('button', 'btn btn-sm', 'Download');
  downloadBtn.type = 'button';
  downloadBtn.id = 'recovery-key-offer-download';
  copyRow.appendChild(copyBtn);
  copyRow.appendChild(downloadBtn);
  showPanel.appendChild(copyRow);
  const checksEl = el('div');
  checksEl.id = 'recovery-key-offer-checks';
  showPanel.appendChild(checksEl);
  const confirmRow = el('div', 'settings-row-between-wide');
  const confirmBtn = el('button', 'btn btn-primary btn-sm', 'Save Recovery Key');
  confirmBtn.type = 'button';
  confirmBtn.id = 'recovery-key-offer-confirm';
  const cancelBtn = el('button', 'btn btn-sm', 'Cancel');
  cancelBtn.type = 'button';
  cancelBtn.id = 'recovery-key-offer-cancel';
  confirmRow.appendChild(confirmBtn);
  confirmRow.appendChild(cancelBtn);
  showPanel.appendChild(confirmRow);
  setupPanel.appendChild(showPanel);

  const errorEl = el('div', 'field-error');
  errorEl.id = 'recovery-key-offer-error';
  setupPanel.appendChild(errorEl);

  const flow = createRecoveryEnrolmentFlow({
    passwordEl,
    codeEl,
    errorEl,
    authPanelEl: authPanel,
    showPanelEl: showPanel,
    keyTextEl,
    checksEl,
    copyBtnEl: copyBtn,
    downloadBtnEl: downloadBtn,
    beginBtnEl: beginBtn,
    confirmBtnEl: confirmBtn,
    cancelBtnEl: cancelBtn,
    onSaved: async () => {
      dismissRecoveryOffer(user.id);
      root.remove();
      showToast('Recovery Key saved', 'success');
    },
  });

  skipBtn.addEventListener('click', () => {
    dismissRecoveryOffer(user.id);
    flow.clearKeyDisplay();
    root.remove();
  });

  setupIntroBtn.addEventListener('click', () => {
    intro.style.display = 'none';
    setupPanel.style.display = 'flex';
    passwordEl.focus();
  });

  const mainColumn = document.querySelector('.main');
  if (mainColumn) {
    mainColumn.insertBefore(root, mainColumn.firstChild);
  } else {
    document.body.appendChild(root);
  }
}

// ============================================================
// Recent security events (roadmap 11.3)
// ============================================================

// "Last recovery / last password change" summary plus the newest events,
// all inserted with textContent (CSP forbids inline handlers/styles and the
// XSS rules require textContent for server-influenced text). The log is
// the account holder's own; nothing here is secret.
function createSecurityEventsController() {
  const summaryEl = document.getElementById('security-events-summary');
  const listEl = document.getElementById('security-events-list');
  if (!summaryEl && !listEl) return null;

  function makeRow(className, left, right) {
    const row = document.createElement('div');
    row.className = className;
    const leftEl = document.createElement('span');
    leftEl.textContent = left;
    const rightEl = document.createElement('span');
    rightEl.textContent = right;
    row.append(leftEl, rightEl);
    return row;
  }

  async function load() {
    const token = getToken();
    if (!token) return;

    try {
      const events = await fetchSecurityEvents();
      const lastRecovery = latestEventOfKinds(events, ['recovered']);
      const lastPassword = latestEventOfKinds(events, ['password_changed']);

      if (summaryEl) {
        summaryEl.textContent =
          (lastRecovery
            ? `Last recovery: ${formatSecurityEventTime(lastRecovery.createdAt)}`
            : 'Last recovery: never') +
          ' · ' +
          (lastPassword
            ? `Last password change: ${formatSecurityEventTime(lastPassword.createdAt)}`
            : 'Last password change: not recorded');
      }

      if (listEl) {
        listEl.replaceChildren();
        const shown = events.slice(0, 10);
        if (shown.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'security-events-empty';
          empty.textContent = 'No security events yet.';
          listEl.appendChild(empty);
        } else {
          for (const event of shown) {
            listEl.appendChild(
              makeRow(
                'security-event-item',
                securityEventLabel(event.kind),
                formatSecurityEventTime(event.createdAt)
              )
            );
          }
        }
      }
    } catch {
      if (summaryEl) summaryEl.textContent = 'Security events unavailable right now.';
      if (listEl) listEl.replaceChildren();
    }
  }

  void load();

  return { load };
}

// One-time login notice: shown when a `recovered` or `recovery_2fa_failed`
// event is newer than the last event this browser already showed for the
// account (the marker lives in localStorage, no secret). Called from
// core/auth.js after the app mounts; fire-and-forget, never blocks login.
export async function maybeShowSecurityEventsNotice() {
  const user = getCurrentUser();
  const token = getToken();
  if (!user?.id || !token) return;
  if (document.getElementById('security-notice')) return;

  let events;
  try {
    events = await fetchSecurityEvents();
  } catch {
    return;
  }

  const notice = takeSecurityEventsNotice(user.id, events);
  if (!notice) return;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  const when = formatSecurityEventTime(notice.event.createdAt);
  const root = el('div', 'security-notice');
  root.id = 'security-notice';
  root.appendChild(el('h2', null, 'Security notice'));

  root.appendChild(
    el(
      'p',
      null,
      notice.event.kind === 'recovered'
        ? `Your account was recovered with a Recovery Key on ${when}. If that was not you, someone may have your Recovery Key: change your password now and set up a new Recovery Key.`
        : `A recovery attempt presented your Recovery Key but failed the second factor on ${when}. If that was not you, someone may have your Recovery Key: change your password now and set up a new Recovery Key.`
    )
  );
  root.appendChild(
    el('p', null, 'If this was you, dismiss this notice.')
  );

  const actions = el('div', 'confirm-modal-actions');
  const dismiss = el('button', 'btn btn-sm', 'Dismiss');
  dismiss.type = 'button';
  dismiss.id = 'security-notice-dismiss';
  dismiss.addEventListener('click', () => root.remove());
  actions.appendChild(dismiss);
  root.appendChild(actions);

  // Same non-blocking in-flow placement as the Recovery Key offer.
  const mainColumn = document.querySelector('.main');
  if (mainColumn) {
    mainColumn.insertBefore(root, mainColumn.firstChild);
  } else {
    document.body.appendChild(root);
  }
}

/**
 * Roadmap 11.3: forced new-Recovery-Key step after a successful recovery.
 *
 * Blocking by design (unlike the 11.2 first-identity offer): the key that
 * was just used is spent, so continuing without a new one means the user has
 * no way back in if they forget their password. The ONLY way past without a
 * key is the explicit "I understand I will have no way back" acknowledgement,
 * remembered for that recovery event so it does not nag on every login; a
 * later recovery forces again. Resolves once the step is dismissed or the key
 * is saved; never throws at the caller.
 */
export async function showRecoveryKeySetupRequired(recoveryEvent) {
  const user = getCurrentUser();
  const token = getToken();
  if (!user?.id || !token) return;
  if (document.getElementById('recovery-key-required')) return;

  // Already re-enrolled (e.g. in another tab): nothing to force. Not an
  // acknowledgement — if the user ever removes the key again after a later
  // recovery, the requirement is derived from the event log again.
  try {
    const status = await fetchRecoveryKeyStatus(token);
    if (status.enabled) return;
  } catch {
    return;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  const modal = el('div', 'modal active');
  modal.id = 'recovery-key-required';

  const box = el('div', 'modal-content confirm-modal-content');

  box.appendChild(el('h3', null, 'Set up a new Recovery Key'));
  box.appendChild(el('p', null,
    'You recovered your account with your Recovery Key, so that key is spent. Set up a new one now: if you forget your password and you have no Recovery Key, your encrypted history cannot be recovered by anyone, including the admin.'));
  box.appendChild(el('p', null,
    'The new key is shown only once. Save it offline somewhere safe.'));

  const setupPanel = el('div', 'settings-2fa-panel-flush');
  setupPanel.id = 'recovery-key-required-panel';
  box.appendChild(setupPanel);

  const codeEl = el('input');
  codeEl.type = 'text';
  codeEl.id = 'recovery-key-required-code';
  codeEl.inputMode = 'numeric';
  codeEl.autocomplete = 'one-time-code';
  codeEl.placeholder = 'Authenticator or recovery code';
  codeEl.style.display = 'none';
  setupPanel.appendChild(codeEl);
  void api('/api/settings/security').then((s) => {
    if (s?.totp_enabled) codeEl.style.display = '';
  }).catch(() => {});

  const authPanel = el('div', 'settings-2fa-panel-flush');
  authPanel.id = 'recovery-key-required-auth';
  authPanel.style.display = 'flex';
  const passwordEl = el('input');
  passwordEl.type = 'password';
  passwordEl.id = 'recovery-key-required-password';
  passwordEl.placeholder = 'Your new password';
  passwordEl.autocomplete = 'current-password';
  const beginBtn = el('button', 'btn btn-primary btn-sm settings-self-start', 'Continue');
  beginBtn.type = 'button';
  beginBtn.id = 'recovery-key-required-begin';
  authPanel.appendChild(passwordEl);
  authPanel.appendChild(beginBtn);
  setupPanel.appendChild(authPanel);

  const showPanel = el('div', 'settings-2fa-panel-flush');
  showPanel.id = 'recovery-key-required-show';
  showPanel.appendChild(el('div', 'settings-row-sublabel',
    'Save this Recovery Key now. It will not be shown again. Keep it offline somewhere safe: anyone who has it plus a copy of the server data can read everything your identity key can read.'));
  const keyTextEl = el('textarea');
  keyTextEl.id = 'recovery-key-required-text';
  keyTextEl.rows = 3;
  keyTextEl.readOnly = true;
  showPanel.appendChild(keyTextEl);
  const copyRow = el('div', 'settings-row-between-wide');
  const copyBtn = el('button', 'btn btn-sm', 'Copy');
  copyBtn.type = 'button';
  copyBtn.id = 'recovery-key-required-copy';
  const downloadBtn = el('button', 'btn btn-sm', 'Download');
  downloadBtn.type = 'button';
  downloadBtn.id = 'recovery-key-required-download';
  copyRow.appendChild(copyBtn);
  copyRow.appendChild(downloadBtn);
  showPanel.appendChild(copyRow);
  const checksEl = el('div');
  checksEl.id = 'recovery-key-required-checks';
  showPanel.appendChild(checksEl);
  const confirmRow = el('div', 'settings-row-between-wide');
  const confirmBtn = el('button', 'btn btn-primary btn-sm', 'Save Recovery Key');
  confirmBtn.type = 'button';
  confirmBtn.id = 'recovery-key-required-confirm';
  confirmRow.appendChild(confirmBtn);
  showPanel.appendChild(confirmRow);
  setupPanel.appendChild(showPanel);

  const errorEl = el('div', 'field-error');
  errorEl.id = 'recovery-key-required-error';
  setupPanel.appendChild(errorEl);

  const flow = createRecoveryEnrolmentFlow({
    passwordEl,
    codeEl,
    errorEl,
    authPanelEl: authPanel,
    showPanelEl: showPanel,
    keyTextEl,
    checksEl,
    copyBtnEl: copyBtn,
    downloadBtnEl: downloadBtn,
    beginBtnEl: beginBtn,
    confirmBtnEl: confirmBtn,
    onSaved: async () => {
      flow.clearKeyDisplay();
      dismissRecoveryOffer(user.id);
      modal.remove();
      showToast('Recovery Key saved', 'success');
    },
  });

  flow.reset();

  const actions = el('div', 'confirm-modal-actions');
  const setupIntroBtn = el('button', 'btn btn-primary btn-sm', 'Set up Recovery Key');
  setupIntroBtn.type = 'button';
  setupIntroBtn.id = 'recovery-key-required-setup';
  const ackBtn = el('button', 'btn btn-ghost btn-sm', 'I understand I will have no way back');
  ackBtn.type = 'button';
  ackBtn.id = 'recovery-key-required-ack';
  actions.appendChild(setupIntroBtn);
  actions.appendChild(ackBtn);
  box.appendChild(actions);

  // Blocking: no backdrop click, no Escape. The step ends only by saving a
  // key or by the explicit acknowledgement above.
  setupIntroBtn.addEventListener('click', () => {
    actions.style.display = 'none';
    setupPanel.style.display = 'flex';
    passwordEl.focus();
  });

  ackBtn.addEventListener('click', () => {
    acknowledgeForcedRecoveryKeyRequirement(user.id, recoveryEvent);
    flow.clearKeyDisplay();
    modal.remove();
  });

  setupPanel.style.display = 'none';

  modal.appendChild(box);
  document.body.appendChild(modal);
}

// ============================================================
// Public binder
// ============================================================

export function bindSecuritySettings() {
  createEmail2FAController();

  createTotpController();

  createRecoveryKeyController();

  createSecurityEventsController();

  createPrivacyController();
}

registerActions({
  'settings-change-password': () => changePassword(),
});