import {
  showToast
} from '../core/utils.js';

import {
  getCurrentUser
} from '../core/auth.js';

import {
  refreshAvatarEverywhere,
  refreshBannerEverywhere
} from '../ui/avatar.js';

import {
  showConfirm
} from '../ui/confirm.js';

import {
  xhrUpload,
  showUploadProgress,
  updateUploadProgress,
  hideUploadProgress
} from '../files/upload.js';

import { registerActions } from '../ui/actions.js';
import { t } from '../core/i18n.js';

import {
  AVATAR_MAX_BYTES,
  validateImageFile
} from '../ui/image-validation.js';


// ============================================================
// Image validation
// ============================================================

const BANNER_MAX_BYTES =
  8 * 1024 * 1024;


// ============================================================
// Avatar upload
// ============================================================

async function uploadAvatar() {
  const input =
    document.getElementById(
      'avatar-input'
    );

  if (!input) return;

  const file =
    input.files?.[0];

  if (!file) return;

  const validationError =
    validateImageFile(
      file,
      AVATAR_MAX_BYTES
    );

  if (validationError) {
    showToast(
      validationError,
      'error'
    );

    input.value =
      '';

    return;
  }

  const previewUrl =
    URL.createObjectURL(file);

  const avatar =
    document.getElementById(
      'settings-avatar'
    );

  if (avatar) {
    avatar.style.backgroundImage =
      `url("${previewUrl}")`;

    avatar.style.backgroundSize =
      'cover';

    avatar.style.backgroundPosition =
      'center';
  }

  const form =
    new FormData();

  form.append(
    'file',
    file
  );

  showUploadProgress(
    'avatar-upload-progress',
    file.name
  );

  try {
    // This write makes the cached settings data stale (see settings.js).
    window.dispatchEvent(new Event('wire:settings-stale'));
    await xhrUpload(
      '/api/me/avatar',
      form,
      percentage => {
        updateUploadProgress(
          'avatar-upload-progress',
          percentage
        );
      }
    );

    const user =
      getCurrentUser();

    if (user?.id) {
      refreshAvatarEverywhere(
        user.id
      );
    }

    input.value =
      '';

    /*
     * Keep renderSettings lazy-loaded to avoid introducing a
     * circular dependency at module evaluation time.
     */
    const {
      renderSettings
    } = await import(
      './settings.js'
    );

    await renderSettings();

    showToast(
      t('settings.media.photo_updated'),
      'success'
    );

  } catch (error) {
    showToast(
      error.message,
      'error'
    );

  } finally {
    hideUploadProgress(
      'avatar-upload-progress'
    );

    URL.revokeObjectURL(
      previewUrl
    );
  }
}


// ============================================================
// Remove avatar
// ============================================================

async function removeAvatar() {
  const confirmed =
    await showConfirm(
      t('settings.media.remove_photo_confirm'),
      {
        title:
          t('settings.media.remove_photo')
      }
    );

  if (!confirmed) {
    return;
  }

  try {
    const {
      api
    } = await import(
      '../core/api.js'
    );

    // This write makes the cached settings data stale (see settings.js).
    window.dispatchEvent(new Event('wire:settings-stale'));
    await api(
      '/api/me/avatar',
      {
        method:
          'DELETE'
      }
    );

    const user =
      getCurrentUser();

    if (user?.id) {
      refreshAvatarEverywhere(
        user.id
      );
    }

    const {
      renderSettings
    } = await import(
      './settings.js'
    );

    await renderSettings();

    showToast(
      t('settings.media.photo_removed'),
      'success'
    );

  } catch (error) {
    showToast(
      error.message,
      'error'
    );
  }
}


// ============================================================
// Banner upload
// ============================================================

async function uploadBanner() {
  const input =
    document.getElementById(
      'banner-input'
    );

  if (!input) return;

  const file =
    input.files?.[0];

  if (!file) return;

  const validationError =
    validateImageFile(
      file,
      BANNER_MAX_BYTES
    );

  if (validationError) {
    showToast(
      validationError,
      'error'
    );

    input.value =
      '';

    return;
  }

  const previewUrl =
    URL.createObjectURL(file);

  const bannerWrap =
    document.getElementById(
      'profile-banner-wrap'
    );

  const banner =
    bannerWrap?.querySelector(
      '.profile-banner'
    );

  if (banner) {
    banner.style.backgroundImage =
      `url("${previewUrl}")`;

    banner.classList.add(
      'has-banner'
    );
  }

  const form =
    new FormData();

  form.append(
    'file',
    file
  );

  showUploadProgress(
    'banner-upload-progress',
    file.name
  );

  try {
    // This write makes the cached settings data stale (see settings.js).
    window.dispatchEvent(new Event('wire:settings-stale'));
    await xhrUpload(
      '/api/me/banner',
      form,
      percentage => {
        updateUploadProgress(
          'banner-upload-progress',
          percentage
        );
      }
    );

    const user =
      getCurrentUser();

    if (user?.id) {
      refreshBannerEverywhere(
        user.id
      );
    }

    input.value =
      '';

    const {
      renderSettings
    } = await import(
      './settings.js'
    );

    await renderSettings();

    showToast(
      t('settings.media.banner_updated'),
      'success'
    );

  } catch (error) {
    showToast(
      error.message,
      'error'
    );

  } finally {
    hideUploadProgress(
      'banner-upload-progress'
    );

    URL.revokeObjectURL(
      previewUrl
    );
  }
}


// ============================================================
// Remove banner
// ============================================================

async function removeBanner() {
  const confirmed =
    await showConfirm(
      t('settings.media.remove_banner_confirm'),
      {
        title:
          t('settings.media.remove_banner')
      }
    );

  if (!confirmed) {
    return;
  }

  try {
    const {
      api
    } = await import(
      '../core/api.js'
    );

    // This write makes the cached settings data stale (see settings.js).
    window.dispatchEvent(new Event('wire:settings-stale'));
    await api(
      '/api/me/banner',
      {
        method:
          'DELETE'
      }
    );

    const user =
      getCurrentUser();

    if (user?.id) {
      refreshBannerEverywhere(
        user.id
      );
    }

    const {
      renderSettings
    } = await import(
      './settings.js'
    );

    await renderSettings();

    showToast(
      t('settings.media.banner_removed'),
      'success'
    );

  } catch (error) {
    showToast(
      error.message,
      'error'
    );
  }
}


// ============================================================
// Public binder
// ============================================================

export function bindMediaSettings({ me }) {
  const bannerInput =
    document.getElementById(
      'banner-input'
    );

  if (bannerInput) {
    bannerInput.addEventListener(
      'change',
      () => uploadBanner()
    );
  }

  const avatarInput =
    document.getElementById(
      'avatar-input'
    );

  if (avatarInput) {
    avatarInput.addEventListener(
      'change',
      () => uploadAvatar()
    );
  }
}

registerActions({
  'settings-change-banner': () => {
    document.getElementById('banner-input')?.click();
  },
  'settings-remove-banner': () => removeBanner(),
  'settings-change-avatar': () => {
    document.getElementById('avatar-input')?.click();
  },
  'settings-remove-avatar': () => removeAvatar(),
});