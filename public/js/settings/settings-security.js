import { api } from '../core/api.js';
import { t } from '../core/i18n.js';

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
  loadBlocks
} from '../core/blocks.js';

import {
  renderSettings
} from './settings.js';

import { registerActions } from '../ui/actions.js';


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
      t('settings.security.error.current_required');

    return;
  }

  if (!newPassword) {
    errorElement.textContent =
      t('settings.security.error.new_required');

    return;
  }

  // Client-side policy only: the server never sees the password.
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    errorElement.textContent =
      t('settings.security.error.new_min', { min: MIN_PASSWORD_LENGTH });

    return;
  }

  if (newPassword !== confirmation) {
    errorElement.textContent =
      t('settings.security.error.new_mismatch');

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
      t('settings.security.toast.password_updated'),
      'success'
    );

  } catch (error) {
    console.error(
      '[Settings] Password change failed:',
      error
    );

    errorElement.textContent =
      error.message ||
      t('settings.security.error.password_update_failed');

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
          t('settings.security.error.current_required')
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
            t('settings.security.code_sent', {
              target: data.email || t('settings.security.your_email'),
            });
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
          t('settings.security.error.send_code_failed')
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
          t('settings.security.error.no_session')
        );

        return;
      }

      if (!/^\d{6}$/.test(code)) {
        setError(
          t('settings.security.error.code_required')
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
          t('settings.security.toast.email_enabled'),
          'success'
        );

        closePanels();

        await renderSettings();

      } catch (error) {
        setError(
          error.message ||
          t('settings.security.error.invalid_code')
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
          t('settings.security.error.current_required')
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
          t('settings.security.toast.email_disabled'),
          'success'
        );

        closePanels();

        await renderSettings();

      } catch (error) {
        setError(
          error.message ||
          t('settings.security.error.email_disable_failed')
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
  if (Math.abs(diffSec) < 2) return t('auth.clock.ok');
  return diffSec > 0
    ? t('auth.clock.ahead', { sec: diffSec })
    : t('auth.clock.behind', { sec: -diffSec });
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
      setError(t('settings.security.error.current_required'));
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
      setError(error.message || t('settings.security.error.auth_setup_failed'));
    } finally {
      beginBtn.disabled = false;
    }
  });

  confirmBtn?.addEventListener('click', async () => {
    setError('');
    const code = confirmCode?.value.trim() || '';
    if (!/^\d{6}$/.test(code)) {
      setError(t('settings.security.error.auth_code_required'));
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
      showToast(t('settings.security.toast.auth_enabled'), 'success');
      await renderSettings();
      if (Array.isArray(data.recoveryCodes)) showRecoveryCodes(data.recoveryCodes);
    } catch (error) {
      setError(error.message || t('settings.security.error.invalid_code'));
    } finally {
      confirmBtn.disabled = false;
    }
  });

  async function manageAction(url, doneMessage) {
    setError('');
    const password = managePassword?.value || '';
    const code = manageCode?.value.trim() || '';
    if (!password) {
      setError(t('settings.security.error.current_required'));
      managePassword?.focus();
      return;
    }
    if (!code) {
      setError(t('settings.security.error.auth_or_recovery_required'));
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
      setError(error.message || t('settings.security.error.invalid_code'));
      return null;
    }
  }

  regenBtn?.addEventListener('click', async () => {
    regenBtn.disabled = true;
    try {
      const data = await manageAction('/api/settings/2fa/totp/recovery-codes/regenerate', t('settings.security.toast.codes_regenerated'));
      if (data && Array.isArray(data.recoveryCodes)) showRecoveryCodes(data.recoveryCodes);
    } finally {
      regenBtn.disabled = false;
    }
  });

  disableBtn?.addEventListener('click', async () => {
    disableBtn.disabled = true;
    try {
      const data = await manageAction('/api/settings/2fa/totp/disable', t('settings.security.toast.auth_disabled'));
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
      showToast(t('settings.security.toast.codes_copied'), 'success');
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
      t('settings.security.error.privacy_update_failed');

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
// Public binder
// ============================================================

export function bindSecuritySettings() {
  createEmail2FAController();

  createTotpController();

  createPrivacyController();
}

// R4.1: Unblock from the blocked-users list in Security. The write
// itself changes nothing locally that a repaint needs — core/blocks.js's
// loadBlocks() announces the change, and settings.js's
// wire:blocks-changed listener refetches and repaints this screen, so
// this handler deliberately does not re-render on its own.
async function unblockUserFromSettings(el) {
  const userId = Number(el.dataset.userId);

  if (!Number.isInteger(userId) || userId <= 0) return;

  try {
    await api(
      `/api/blocks/${userId}`,
      {
        method: 'DELETE',
      }
    );

    await loadBlocks();
  } catch (e) {
    showToast(e.message || t('settings.security.error.unblock_failed'), 'error');
  }
}

registerActions({
  'settings-change-password': () => changePassword(),
  'settings-unblock-user': (el) => unblockUserFromSettings(el),
});