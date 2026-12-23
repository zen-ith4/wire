import { ICONS } from '../icons.js';

import { escapeHtml } from '../core/utils.js';
import { t } from '../core/i18n.js';

import { bannerHtml } from '../ui/avatar.js';

import {
  progressBarHtml
} from '../files/upload.js';

import {
  ACCENT_PRESETS,
  AMBIENT_LEVELS,
  BACKGROUND_PRESETS,
  getCurrentAccentName,
  getCurrentAccentHex,
  getCurrentAmbientLevel,
  getCurrentTheme,
  getUseAccentForBubbles,
  getAnimationsEnabled,
  ANIMATION_SCALE_OPTIONS,
  getAnimationScale,
  getDmTapTimestampEnabled,
  getCurrentBackgroundTheme,
  getBackgroundPreviewCss,
  DENSITY_OPTIONS,
  getUIDensity,
  FONT_SIZE_OPTIONS,
  getFontSize
} from './theme.js';

import {
  isTouchOnlyDevice
} from '../chat/tap-reveal.js';

import {
  renderCustomBackgroundSection,
  renderAdvancedAppearanceSection,
  renderResetAllRow
} from './settings-appearance-custom.js';

import {
  renderOwnBubbleGradientSection
} from './settings-bubble-gradient.js';

import {
  getDmNotificationsEnabled,
  getGroupNotificationsEnabled
} from '../notifications/notification-manager.js';
import { getLinkPreviewsEnabled } from '../chat/link-preview.js';
import { renderMessageSounds } from './settings-message-sounds.js';
import { renderShortcuts } from './settings-shortcuts.js';
import { renderLanguageSettings } from './settings-language.js';
import { renderSessionsSettings } from './settings-sessions.js';


// ============================================================
// Background configuration
// ============================================================

const FEATURED_BACKGROUND_IDS = [
  'void',
  'aurora',
  'ocean',
  'midnight',
  'glass',
  'accent-flow',
  'accent-orbit',
  'nebula',
  'accent-glow',
  'accent-mesh',
  'halloween'
];


// ============================================================
// Background helpers
// ============================================================

function splitBackgroundPresets() {
  const featured = [];
  const more = [];

  for (const preset of BACKGROUND_PRESETS) {
    if (
      FEATURED_BACKGROUND_IDS.includes(
        preset.id
      )
    ) {
      featured.push(preset);
    } else {
      more.push(preset);
    }
  }

  featured.sort(
    (a, b) =>
      FEATURED_BACKGROUND_IDS.indexOf(a.id) -
      FEATURED_BACKGROUND_IDS.indexOf(b.id)
  );

  return {
    featured,
    more
  };
}

function renderBackgroundPreset(
  preset,
  currentBackgroundId,
  currentTheme
) {
  const selected =
    preset.id === currentBackgroundId;

  const previewCss =
    getBackgroundPreviewCss(
      preset.id,
      {
        dark:
          currentTheme === 'dark'
      }
    );

  return `
    <button
      type="button"
      class="bg-swatch${selected ? ' selected' : ''}"
      data-id="${escapeHtml(preset.id)}"
      title="${escapeHtml(preset.name)}"
      aria-pressed="${selected}"
      aria-label="Use ${escapeHtml(preset.name)} background">

      <span
        class="bg-swatch-preview"
        data-bg-preview="${escapeHtml(previewCss)}">

        <span class="bg-swatch-check">
          ${ICONS.check || ''}
        </span>

      </span>

      <span class="bg-swatch-name">
        ${escapeHtml(preset.name)}
      </span>

    </button>
  `;
}


// ============================================================
// Appearance
// ============================================================

function renderAppearance({
  me,
  isElectronApp,
  hardwareAccelerationEnabled
}) {
  const currentAccentName =
    getCurrentAccentName();

  const currentAccentHex =
    me.accent_color ||
    getCurrentAccentHex();

  const swatchesHtml =
    ACCENT_PRESETS
      .map(p => `
        <button
          type="button"
          class="accent-swatch${
            p.name === currentAccentName
              ? ' selected'
              : ''
          }"
          data-name="${escapeHtml(p.name)}"
          title="${escapeHtml(p.name)}"
          data-swatch-color="${escapeHtml(p.hex)}"
          aria-label="Select ${escapeHtml(p.name)} accent color">
        </button>
      `)
      .join('');

  const currentAmbientLevel =
    getCurrentAmbientLevel();

  const ambientLevelsHtml =
    AMBIENT_LEVELS
      .map((_, i) => `
        <button
          type="button"
          class="ambient-level-btn${
            i === currentAmbientLevel
              ? ' selected'
              : ''
          }"
          data-level="${i}"
          title="${t('settings.appearance.level_title', { level: i + 1 })}"
          aria-label="${t('settings.appearance.level_aria', { level: i + 1, total: AMBIENT_LEVELS.length })}">
          ${i + 1}
        </button>
      `)
      .join('');

  const currentTheme =
    getCurrentTheme();

  const currentDensity =
    getUIDensity();

  const densityLabels = {
    compact: t('settings.appearance.density.compact'),
    default: t('settings.appearance.density.default'),
    comfortable: t('settings.appearance.density.comfortable')
  };

  const densityToggleHtml =
    Object.keys(DENSITY_OPTIONS)
      .map(id => `
        <button
          type="button"
          class="theme-toggle-btn${
            id === currentDensity
              ? ' selected'
              : ''
          }"
          data-density="${id}"
          aria-pressed="${
            id === currentDensity
          }">
          <span>${
            densityLabels[id] || id
          }</span>
        </button>
      `)
      .join('');

  const currentFontSize =
    getFontSize();

  const fontSizeLabels = {
    small: t('settings.appearance.fontsize.small'),
    default: t('settings.appearance.fontsize.default'),
    large: t('settings.appearance.fontsize.large'),
    'extra-large': t('settings.appearance.fontsize.extra_large')
  };

  const fontSizeToggleHtml =
    Object.keys(FONT_SIZE_OPTIONS)
      .map(id => `
        <button
          type="button"
          class="theme-toggle-btn${
            id === currentFontSize
              ? ' selected'
              : ''
          }"
          data-font-size="${id}"
          aria-pressed="${
            id === currentFontSize
          }">
          <span>${
            fontSizeLabels[id] || id
          }</span>
        </button>
      `)
      .join('');

  const currentBackgroundId =
    getCurrentBackgroundTheme();

  const {
    featured: featuredBackgrounds,
    more: moreBackgrounds
  } = splitBackgroundPresets();

  const currentBackgroundIsFeatured =
    featuredBackgrounds.some(
      preset =>
        preset.id === currentBackgroundId
    );

  const moreBackgroundsOpen =
    !currentBackgroundIsFeatured;

  const featuredBackgroundsHtml =
    featuredBackgrounds
      .map(preset =>
        renderBackgroundPreset(
          preset,
          currentBackgroundId,
          currentTheme
        )
      )
      .join('');

  const moreBackgroundsHtml =
    moreBackgrounds
      .map(preset =>
        renderBackgroundPreset(
          preset,
          currentBackgroundId,
          currentTheme
        )
      )
      .join('');

  const hasMoreBackgrounds =
    moreBackgrounds.length > 0;

  const useAccentForBubbles =
    getUseAccentForBubbles();

  const animationsEnabled =
    getAnimationsEnabled();

  const currentAnimationScale =
    getAnimationScale();

  const animationScaleToggleHtml =
    Object.keys(ANIMATION_SCALE_OPTIONS)
      .map(id => `
        <button
          type="button"
          class="theme-toggle-btn${
            id === currentAnimationScale
              ? ' selected'
              : ''
          }"
          data-animation-scale="${id}"
          aria-pressed="${
            id === currentAnimationScale
          }">
          <span>${id}</span>
        </button>
      `)
      .join('');

  const dmTapTimestampEnabled =
    getDmTapTimestampEnabled();

  return `
    <div class="settings-section">

      <div class="settings-section-title">
        ${t('settings.appearance.section')}
      </div>


      <!-- Theme -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.theme')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.theme_hint')}
          </div>
        </div>

        <div
          class="theme-toggle"
          id="theme-toggle">

          <button
            type="button"
            class="theme-toggle-btn${
              currentTheme === 'dark'
                ? ' selected'
                : ''
            }"
            data-theme="dark">

            ${ICONS.moon || ''}
            <span>${t('settings.appearance.dark')}</span>

          </button>

          <button
            type="button"
            class="theme-toggle-btn${
              currentTheme === 'light'
                ? ' selected'
                : ''
            }"
            data-theme="light">

            ${ICONS.sun || ''}
            <span>${t('settings.appearance.light')}</span>

          </button>

        </div>

      </div>


      <!-- UI Density -->

      <div class="settings-row settings-row-column">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.density')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.density_hint')}
          </div>
        </div>

        <div
          class="theme-toggle"
          id="density-toggle">

          ${densityToggleHtml}

        </div>

      </div>


      <!-- Font size -->

      <div class="settings-row settings-row-column">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.fontsize')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.fontsize_hint')}
          </div>
        </div>

        <div
          class="theme-toggle"
          id="font-size-toggle">

          ${fontSizeToggleHtml}

        </div>

      </div>


      <!-- Accent -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.accent')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.accent_hint')}
          </div>
        </div>

        <div
          class="accent-swatches"
          id="accent-swatches">

          ${swatchesHtml}

        </div>

      </div>


      <!-- Custom accent -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.custom_accent')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.custom_accent_hint')}
          </div>
        </div>

        <div class="custom-accent-control">

          <span
            class="custom-accent-swatch-wrap"
            title="${t('settings.appearance.custom_accent_aria')}">

            <input
              type="color"
              id="custom-accent-color"
              value="${escapeHtml(currentAccentHex)}"
              title="${t('settings.appearance.custom_accent_aria')}"
            />

          </span>

          <input
            type="text"
            id="custom-accent-hex"
            class="custom-accent-hex-input"
            value="${escapeHtml(currentAccentHex)}"
            maxlength="7"
            placeholder="#5F84AD"
            spellcheck="false"
          />

          <button
            type="button"
            class="btn btn-sm btn-primary"
            id="save-custom-accent">

            ${t('settings.appearance.apply')}

          </button>

        </div>

      </div>


      <!-- Ambient -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.bg_intensity')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.bg_intensity_hint')}
          </div>
        </div>

        <div
          class="ambient-levels"
          id="ambient-levels">

          ${ambientLevelsHtml}

        </div>

      </div>


      <!-- Background -->

      <div
        class="settings-row settings-row-column">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.background')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.background_hint')}
          </div>
        </div>

        <div
          class="bg-swatches bg-swatches-featured"
          id="bg-swatches-featured">

          ${featuredBackgroundsHtml}

        </div>

        ${
          hasMoreBackgrounds
            ? `
              <div
                class="bg-more-wrap"
                id="bg-more-wrap">

                <button
                  type="button"
                  class="bg-more-toggle${
                    moreBackgroundsOpen
                      ? ' is-open'
                      : ''
                  }"
                  id="bg-more-toggle"
                  aria-expanded="${moreBackgroundsOpen}"
                  aria-controls="bg-swatches-more">

                  <span class="bg-more-toggle-label">
                    ${
                      moreBackgroundsOpen
                        ? t('settings.show_less')
                        : t('settings.show_more')
                    }
                  </span>

                  <span
                    class="bg-more-toggle-icon"
                    aria-hidden="true">

                    ${
                      ICONS.chevronDown ||
                      '⌄'
                    }

                  </span>

                </button>

                <div
                  class="bg-swatches bg-swatches-more${
                    moreBackgroundsOpen
                      ? ' is-open'
                      : ''
                  }"
                  id="bg-swatches-more">

                  ${moreBackgroundsHtml}

                </div>

              </div>
            `
            : ''
        }

      </div>


      <!-- Custom background (local image) -->

      ${renderCustomBackgroundSection()}


      <!-- Message bubble style -->

      <div
        class="settings-row settings-row-column">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.bubbles')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.bubbles_hint')}
          </div>
        </div>

        <div
          class="bubble-style-options"
          id="message-bubble-style">

          <!-- Filled -->

          <button
            type="button"
            class="bubble-style-option"
            data-style="filled"
            aria-pressed="false">

            <span
              class="bubble-style-preview bubble-style-preview-filled">

              <span class="bubble-style-preview-bubble">
                ${t('settings.appearance.sample_text')}
              </span>

            </span>

            <span class="bubble-style-option-label">
              ${t('settings.appearance.bubble_style.filled')}
            </span>

          </button>


          <!-- Soft -->

          <button
            type="button"
            class="bubble-style-option"
            data-style="soft"
            aria-pressed="false">

            <span
              class="bubble-style-preview bubble-style-preview-soft">

              <span class="bubble-style-preview-bubble">
                ${t('settings.appearance.sample_text')}
              </span>

            </span>

            <span class="bubble-style-option-label">
              ${t('settings.appearance.bubble_style.soft')}
            </span>

          </button>


          <!-- Outline -->

          <button
            type="button"
            class="bubble-style-option"
            data-style="outline"
            aria-pressed="false">

            <span
              class="bubble-style-preview bubble-style-preview-outline">

              <span class="bubble-style-preview-bubble">
                ${t('settings.appearance.sample_text')}
              </span>

            </span>

            <span class="bubble-style-option-label">
              ${t('settings.appearance.bubble_style.outline')}
            </span>

          </button>


          <!-- Clean -->

          <button
            type="button"
            class="bubble-style-option"
            data-style="clean"
            aria-pressed="false">

            <span
              class="bubble-style-preview bubble-style-preview-clean">

              <span class="bubble-style-preview-bubble">
                ${t('settings.appearance.sample_text')}
              </span>

            </span>

            <span class="bubble-style-option-label">
              ${t('settings.appearance.bubble_style.clean')}
            </span>

          </button>

        </div>

      </div>


      <!-- My message colors (own-bubble gradient) -->

      ${renderOwnBubbleGradientSection()}


      <!-- Interface font -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.font')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.font_hint')}
          </div>
        </div>

        <select
          id="font-family-select"
          aria-label="${t('settings.appearance.font')}">

          <option value="system">
            ${t('settings.appearance.font_system')}
          </option>

          <option value="inter">
            Inter
          </option>

          <option value="anthropic-sans">
            Anthropic Sans
          </option>

          <option value="noto-sans">
            Noto Sans
          </option>

          <option value="vazirmatn">
            Vazirmatn
          </option>

          <option value="roboto">
            Roboto
          </option>

          <option value="open-sans">
            Open Sans
          </option>

          <option value="poppins">
            Poppins
          </option>

          <option value="monospace">
            ${t('settings.appearance.font_monospace')}
          </option>

        </select>

      </div>


      <!-- Bubble accent -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.use_accent_bubbles')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.use_accent_bubbles_hint')}
          </div>
        </div>

        <button
          type="button"
          class="switch${
            useAccentForBubbles
              ? ' on'
              : ''
          }"
          id="bubble-accent-toggle"
          role="switch"
          aria-checked="${useAccentForBubbles}"
          aria-label="${t('settings.appearance.use_accent_bubbles')}">

          <span class="switch-thumb"></span>

        </button>

      </div>


      <!-- Show timestamp and seen on message touch (mobile only) -->

      ${
        isTouchOnlyDevice()
          ? `
            <div class="settings-row">

              <div>
                <div class="settings-row-label">
                  ${t('settings.appearance.timestamp')}
                </div>

                <div class="settings-row-sublabel">
                  ${t('settings.appearance.timestamp_hint')}
                </div>
              </div>

              <button
                type="button"
                class="switch${
                  dmTapTimestampEnabled
                    ? ' on'
                    : ''
                }"
                id="dm-tap-timestamp-toggle"
                role="switch"
                aria-checked="${dmTapTimestampEnabled}"
                aria-label="${t('settings.appearance.timestamp')}">

                <span class="switch-thumb"></span>

              </button>

            </div>
          `
          : ''
      }


      <!-- Animations -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.animations')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.animations_hint')}
          </div>
        </div>

        <button
          type="button"
          class="switch${
            animationsEnabled
              ? ' on'
              : ''
          }"
          id="animations-toggle"
          role="switch"
          aria-checked="${animationsEnabled}"
          aria-label="${t('settings.appearance.animations')}">

          <span class="switch-thumb"></span>

        </button>

      </div>


      <!-- Animation scale -->

      <div
        class="settings-row settings-row-column${
          animationsEnabled
            ? ''
            : ' hidden'
        }"
        id="animation-scale-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.anim_speed')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.anim_speed_hint')}
          </div>
        </div>

        <div
          class="theme-toggle"
          id="animation-scale-toggle">

          ${animationScaleToggleHtml}

        </div>

      </div>


      <!-- Hardware acceleration -->

      ${
        isElectronApp
          ? `
            <div class="settings-row">

              <div>
                <div class="settings-row-label">
                  ${t('settings.appearance.hw_accel')}
                </div>

                <div class="settings-row-sublabel">
                  ${t('settings.appearance.hw_accel_hint')}
                </div>
              </div>

              <button
                type="button"
                class="switch${
                  hardwareAccelerationEnabled
                    ? ' on'
                    : ''
                }"
                id="hardware-acceleration-toggle"
                role="switch"
                aria-checked="${hardwareAccelerationEnabled}"
                aria-label="${t('settings.appearance.hw_accel')}">

                <span class="switch-thumb"></span>

              </button>

            </div>
          `
          : ''
      }


      <!-- Advanced (transparency / blur) -->

      ${renderAdvancedAppearanceSection()}


      <!-- Reset -->

      ${renderResetAllRow()}

    </div>
  `;
}


// ============================================================
// Notifications
// ============================================================

function renderNotifications() {
  const dmNotificationsEnabled =
    getDmNotificationsEnabled();
  const groupNotificationsEnabled =
    getGroupNotificationsEnabled();
  const linkPreviewsEnabled =
    getLinkPreviewsEnabled();

  return `
    <div class="settings-section">

      <div class="settings-section-title">
        ${t('settings.categories.notifications')}
      </div>


      <!-- DM notifications -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.dm_notifications')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.dm_notifications_hint')}
          </div>
        </div>

        <button
          type="button"
          class="switch${
            dmNotificationsEnabled
              ? ' on'
              : ''
          }"
          id="dm-notifications-toggle"
          role="switch"
          aria-checked="${dmNotificationsEnabled}"
          aria-label="${t('settings.appearance.dm_notifications')}">

          <span class="switch-thumb"></span>

        </button>

      </div>

      <!-- Group notifications -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.group_notifications')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.group_notifications_hint')}
          </div>
        </div>

        <button
          type="button"
          class="switch${
            groupNotificationsEnabled
              ? ' on'
              : ''
          }"
          id="group-notifications-toggle"
          role="switch"
          aria-checked="${groupNotificationsEnabled}"
          aria-label="${t('settings.appearance.group_notifications')}">

          <span class="switch-thumb"></span>

        </button>

      </div>

      <!-- Link previews (R6.6): opt-in; sender-side proxy fetch -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.appearance.link_previews')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.appearance.link_previews_hint')}
          </div>
        </div>

        <button
          type="button"
          class="switch${
            linkPreviewsEnabled
              ? ' on'
              : ''
          }"
          id="link-previews-toggle"
          role="switch"
          aria-checked="${linkPreviewsEnabled}"
          aria-label="${t('settings.appearance.link_previews')}">

          <span class="switch-thumb"></span>

        </button>

      </div>

    </div>
  `;
}


function renderBanner(me) {
  return `
    <div
      class="profile-banner-wrap profile-banner-settings-wrap"
      id="profile-banner-wrap">

      ${bannerHtml(
        me.id,
        'profile-banner'
      )}

      <div class="profile-banner-actions">

        <input
          type="file"
          id="banner-input"
          class="hidden"
          accept="image/*"
        />

        <button
          type="button"
          class="btn btn-sm btn-glass"
          data-action="settings-change-banner">

          ${ICONS.camera}
          ${t('settings.profile.change_banner')}

        </button>

        ${
          me.has_banner
            ? `
              <button
                type="button"
                class="btn btn-sm btn-glass btn-danger"
                data-action="settings-remove-banner">

                ${t('settings.remove')}

              </button>
            `
            : ''
        }

      </div>

    </div>

    ${progressBarHtml(
      'banner-upload-progress'
    )}
  `;
}


// ============================================================
// Profile
// ============================================================

function renderProfile(me) {
  const username =
    me.username || '?';

  const bio =
    me.bio || '';

  return `
    <div class="settings-section">

      <div class="settings-section-title">
        ${t('settings.categories.profile')}
      </div>


      <div class="settings-row">

        <div class="settings-row-inline"
         >

          <div
            class="settings-avatar-big"
            id="settings-avatar"
            data-avatar-user="${Number(me.id)}">

            ${escapeHtml(
              username
                .charAt(0)
                .toUpperCase()
            )}

          </div>

          <div>

            <div class="settings-row-label">
              ${escapeHtml(username)}
            </div>

            <div class="settings-row-sublabel">
              ${
                me.is_admin
                  ? 'Administrator'
                  : 'Member'
              }
            </div>

          </div>

        </div>


        <div class="settings-avatar-actions">

          <input
            type="file"
            id="avatar-input"
            class="hidden"
            accept="image/*"
          />

          <button
            type="button"
            class="btn btn-sm"
            data-action="settings-change-avatar">

            ${ICONS.camera}
            ${t('settings.profile.change_photo')}

          </button>

          ${
            me.has_avatar
              ? `
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  data-action="settings-remove-avatar">

                  ${t('settings.remove')}

                </button>
              `
              : ''
          }

        </div>

      </div>


      ${progressBarHtml(
        'avatar-upload-progress'
      )}


      <!-- Bio -->

      <div
        class="settings-row settings-stack"
       >

        <label
          class="settings-label"
          for="settings-bio">

          ${t('settings.profile.about_me')}

        </label>

        <textarea
          id="settings-bio"
          rows="3"
          maxlength="300">${escapeHtml(
            bio
          )}</textarea>

        <div class="settings-row-between"
         >

          <span
            class="text-muted settings-counter"
            id="bio-counter"
           >

            ${bio.length}/300

          </span>

          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-action="settings-save-bio">

            ${t('settings.profile.save_bio')}

          </button>

        </div>

      </div>

    </div>
  `;
}


// ============================================================
// Security
// ============================================================

function renderSecurity(security, privacy, blocks) {
  const emailFeatureEnabled =
    Boolean(
      security?.email_enabled
    );

  const email2FAEnabled =
    Boolean(
      security?.email_2fa_enabled
    );

  const totpEnabled =
    Boolean(
      security?.totp_enabled
    );

  const totpRecoveryRemaining =
    Number(security?.totp_recovery_remaining) || 0;

  const showLastSeenEnabled =
    privacy?.show_last_seen !== false;

  const sendReadReceiptsEnabled =
    privacy?.send_read_receipts !== false;

  return `
    <div class="settings-section">

      <div class="settings-section-title">
        ${t('settings.security.section')}
      </div>


      <!-- Password -->

      <div
        class="settings-row settings-stack"
       >

        <label
          class="settings-label"
          for="pw-current">

          ${t('settings.security.change_password')}

        </label>

        <input
          type="password"
          id="pw-current"
          placeholder="${t('settings.security.current_password')}"
          autocomplete="current-password"
        />

        <input
          type="password"
          id="pw-new"
          placeholder="New password"
          autocomplete="new-password"
        />

        <input
          type="password"
          id="pw-confirm"
          placeholder="Confirm new password"
          autocomplete="new-password"
        />

        <div
          id="pw-error"
          class="field-error">
        </div>

        <button
          type="button"
          class="btn btn-primary btn-sm settings-self-start"
          data-action="settings-change-password"
         >

          ${t('settings.security.update_password')}

        </button>


      </div>


      <div
        class="settings-row settings-stack"
       >

        <!-- Recovery Key (roadmap 11.2). Status/reason text is set by
             settings-security.js via textContent; nothing dynamic is
             interpolated into this markup. -->

        <div class="settings-row-between-wide">

          <div>

            <div class="settings-row-label">
              Recovery Key
            </div>

            <div
              class="settings-row-sublabel"
              id="recovery-key-status">

              Recovery Key: checking...

            </div>

            <div
              class="settings-row-sublabel"
              id="recovery-key-reason">

            </div>

          </div>

        </div>

        <div class="settings-row-between-wide">

          <button
            type="button"
            class="btn btn-primary btn-sm"
            id="recovery-key-setup-btn">

            Set up Recovery Key

          </button>

          <button
            type="button"
            class="btn btn-sm"
            id="recovery-key-remove-btn">

            Remove Recovery Key

          </button>

        </div>

        <div class="settings-2fa-panel"
          id="recovery-key-panel">

          <div class="settings-row-sublabel">
            A Recovery Key is shown only once. Anyone who has this key plus a
            copy of the server data can read everything your identity key can
            read. If you lose both your password and this key, your encrypted
            history is lost and the server cannot recover it for you. It does
            not restore history encrypted to identity keys you have rotated
            away. Keep it offline somewhere safe.
          </div>

          <input
            type="text"
            id="recovery-key-code"
            inputmode="numeric"
            autocomplete="one-time-code"
            placeholder="Authenticator or recovery code"
          />

          <div class="settings-2fa-panel-flush" id="recovery-key-auth-panel">

            <input
              type="password"
              id="recovery-key-password"
              placeholder="Current password"
              autocomplete="current-password"
            />

            <button
              type="button"
              class="btn btn-primary btn-sm settings-self-start"
              id="recovery-key-begin">

              Continue

            </button>

            <button
              type="button"
              class="btn btn-sm btn-danger settings-self-start"
              id="recovery-key-remove-confirm">

              Remove Recovery Key

            </button>

          </div>

          <div class="settings-2fa-panel-flush" id="recovery-key-show-panel">

            <div class="settings-row-sublabel">
              Save this Recovery Key now. It will not be shown again. Keep it
              offline somewhere safe: anyone who has it plus a copy of the
              server data can read everything your identity key can read.
            </div>

            <textarea
              id="recovery-key-text"
              rows="3"
              readonly></textarea>

            <div class="settings-row-between-wide">

              <button
                type="button"
                class="btn btn-sm"
                id="recovery-key-copy">

                Copy

              </button>

              <button
                type="button"
                class="btn btn-sm"
                id="recovery-key-download">

                Download

              </button>

            </div>

            <div id="recovery-key-checks"></div>

            <div class="settings-row-between-wide">

              <button
                type="button"
                class="btn btn-primary btn-sm"
                id="recovery-key-confirm">

                Save Recovery Key

              </button>

              <button
                type="button"
                class="btn btn-sm"
                id="recovery-key-cancel">

                Cancel

              </button>

            </div>

          </div>

          <div
            id="recovery-key-error"
            class="field-error">
          </div>

        </div>


      </div>

      <div
        class="settings-row settings-stack"
       >

        <!-- Recent security events (roadmap 11.3). Every dynamic value is
             inserted by settings-security.js through textContent; nothing
             is interpolated into this markup. -->

        <div class="settings-row-between-wide">

          <div>

            <div class="settings-row-label">
              Recent security events
            </div>

            <div
              class="settings-row-sublabel"
              id="security-events-summary">

              Loading...

            </div>

          </div>

        </div>

        <div
          id="security-events-list"
          class="security-events-list">
        </div>

      </div>

      <div
        class="settings-row settings-stack"
       >

        <div class="settings-row-between-wide">

          <div>

            <div class="settings-row-label">
              Authenticator (TOTP)
            </div>

            <div
              class="settings-row-sublabel"
              id="totp-2fa-description">

              ${totpEnabled
                ? totpRecoveryRemaining
                  ? t('settings.security.totp_enabled_left', { count: totpRecoveryRemaining })
                  : t('settings.security.totp_enabled')
                : t('settings.security.totp_desc')
              }

            </div>

          </div>


          <button
            type="button"
            class="switch${
              totpEnabled
                ? ' on'
                : ''
            }"
            id="totp-2fa-toggle"
            role="switch"
            aria-checked="${totpEnabled}"
            aria-label="${t('settings.security.totp_aria')}">

            <span class="switch-thumb"></span>

          </button>

        </div>


        <div class="settings-2fa-panel"
          id="totp-2fa-setup"
         >

          <input
            type="password"
            id="totp-current-password"
            placeholder="${t('settings.security.current_password')}"
            autocomplete="current-password"
          />

          <button
            type="button"
            class="btn btn-primary btn-sm settings-self-start"
            id="totp-enable-begin"
           >

            ${t('settings.security.setup_authenticator')}

          </button>


          <div class="settings-2fa-panel-flush"
            id="totp-enroll-section"
           >

            <img
              id="totp-qr"
              alt="${t('settings.security.qr_alt')}"
              width="240"
              height="240"
              hidden
            />

            <div class="settings-row-sublabel">
              Scan with your authenticator app, or enter this secret manually:
            </div>

            <div id="totp-secret" class="totp-secret-text"></div>

            <div id="totp-clock-diff" class="settings-row-sublabel"></div>

            <input
              type="text"
              id="totp-confirm-code"
              inputmode="numeric"
              autocomplete="one-time-code"
              maxlength="6"
              pattern="[0-9]{6}"
              placeholder="6-digit code from your app"
            />

            <button
              type="button"
              class="btn btn-primary btn-sm settings-self-start"
              id="totp-confirm-enable"
             >

              ${t('settings.security.verify_enable')}

            </button>

          </div>

        </div>


        <div class="settings-2fa-panel"
          id="totp-2fa-manage"
         >

          <div class="settings-row-sublabel">
            Recovery codes are single-use. Regenerating invalidates the old set.
            <span id="totp-recovery-status"></span>
          </div>

          <input
            type="password"
            id="totp-manage-password"
            placeholder="${t('settings.security.current_password')}"
            autocomplete="current-password"
          />

          <input
            type="text"
            id="totp-manage-code"
            inputmode="text"
            autocomplete="one-time-code"
            placeholder="${t('settings.security.auth_code')}"
          />

          <button
            type="button"
            class="btn btn-sm settings-self-start"
            id="totp-regenerate-codes"
           >

            ${t('settings.security.regen_codes')}

          </button>

          <button
            type="button"
            class="btn btn-sm btn-danger settings-self-start"
            id="totp-disable-confirm"
           >

            ${t('settings.security.disable_auth')}

          </button>

        </div>


        <div class="settings-2fa-panel"
          id="totp-recovery-section"
         >

          <div class="settings-row-sublabel">
            Save these recovery codes now — they are shown only once.
          </div>

          <textarea
            id="totp-recovery-codes"
            rows="5"
            readonly
          ></textarea>

          <div class="u-inline-flex-gap8">
            <button
              type="button"
              class="btn btn-sm"
              id="totp-recovery-copy"
            >
              ${t('settings.security.copy_codes')}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              id="totp-recovery-download"
            >
              ${t('settings.security.download_codes')}
            </button>
          </div>

        </div>


        <div
          id="totp-2fa-error"
          class="field-error">
        </div>

      </div>


      ${
        emailFeatureEnabled
          ? `
            <div
              class="settings-row settings-stack"
             >

              <div class="settings-row-between-wide"
               >

                <div>

                  <div class="settings-row-label">
                    ${t('settings.appearance.email_2fa')}
                  </div>

                  <div
                    class="settings-row-sublabel"
                    id="email-2fa-description">

                    ${t('settings.security.email_desc')}

                  </div>

                </div>


                <button
                  type="button"
                  class="switch${
                    email2FAEnabled
                      ? ' on'
                      : ''
                  }"
                  id="email-2fa-toggle"
                  role="switch"
                  aria-checked="${email2FAEnabled}"
                  aria-label="${t('settings.security.email_2fa_aria')}">

                  <span class="switch-thumb"></span>

                </button>

              </div>


              <!-- Enable -->

              <div class="settings-2fa-panel"
                id="email-2fa-setup"
               >

                <input
                  type="password"
                  id="email-2fa-current-password"
                  placeholder="${t('settings.security.current_password')}"
                  autocomplete="current-password"
                />

                <button
                  type="button"
                  class="btn btn-primary btn-sm settings-self-start"
                  id="email-2fa-send-code"
                 >

                  ${t('settings.security.send_code')}

                </button>


                <div class="settings-2fa-panel-flush"
                  id="email-2fa-code-section"
                 >

                  <div
                    class="settings-row-sublabel"
                    id="email-2fa-code-message">

                    A verification code has been sent to your email.

                  </div>

                  <input
                    type="text"
                    id="email-2fa-code"
                    inputmode="numeric"
                    autocomplete="one-time-code"
                    maxlength="6"
                    pattern="[0-9]{6}"
                    placeholder="6-digit verification code"
                  />

                  <button
                    type="button"
                    class="btn btn-primary btn-sm settings-self-start"
                    id="email-2fa-verify"
                   >

                    ${t('settings.security.verify_enable')}

                  </button>

                </div>

              </div>


              <!-- Disable -->

              <div class="settings-2fa-panel"
                id="email-2fa-disable"
               >

                <div class="settings-row-sublabel">

                  ${t('settings.appearance.email_2fa_disable_hint')}

                </div>

                <input
                  type="password"
                  id="email-2fa-disable-password"
                  placeholder="${t('settings.security.current_password')}"
                  autocomplete="current-password"
                />

                <button
                  type="button"
                  class="btn btn-sm btn-danger settings-self-start"
                  id="email-2fa-confirm-disable"
                 >

                  ${t('settings.appearance.email_2fa_disable')}

                </button>

              </div>


              <div
                id="email-2fa-error"
                class="field-error">
              </div>

            </div>
          `
          : ''
      }

    </div>


    <!-- ============================================================
         Privacy
         ============================================================ -->

    <div class="settings-section">

      <div class="settings-section-title">
        ${t('settings.security.privacy')}
      </div>

      <!-- Show Last Seen & Online Status -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.security.last_seen')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.security.last_seen_hint')}
          </div>
        </div>

        <button
          type="button"
          class="switch${
            showLastSeenEnabled
              ? ' on'
              : ''
          }"
          id="show-last-seen-toggle"
          role="switch"
          aria-checked="${showLastSeenEnabled}"
          aria-label="${t('settings.security.last_seen')}">

          <span class="switch-thumb"></span>

        </button>

      </div>

      <!-- Send Read Receipts -->

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.security.read_receipts')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.security.read_receipts_hint')}
          </div>
        </div>

        <button
          type="button"
          class="switch${
            sendReadReceiptsEnabled
              ? ' on'
              : ''
          }"
          id="send-read-receipts-toggle"
          role="switch"
          aria-checked="${sendReadReceiptsEnabled}"
          aria-label="${t('settings.security.read_receipts')}">

          <span class="switch-thumb"></span>

        </button>

      </div>

      <div
        id="privacy-settings-error"
        class="field-error">
      </div>

    </div>


    <!-- ============================================================
         Blocked users (R4.1)
         ============================================================ -->

    <div class="settings-section">

      <div class="settings-section-title">
        ${t('settings.security.blocked_users')}
      </div>

      <div class="settings-row settings-stack">

        <div class="settings-row-label">
          ${t('settings.security.blocking')}
        </div>

        <div class="settings-row-sublabel">
          ${t('settings.security.blocking_hint')}
        </div>

      </div>

      ${(blocks || []).length === 0 ? `
        <div class="settings-row">

          <div class="settings-row-sublabel">
            ${t('settings.security.no_blocked')}
          </div>

        </div>
      ` : (blocks || []).map((u) => `
        <div class="settings-row settings-row-between-wide">

          <div class="settings-row-label">
            ${escapeHtml(u.username)}
          </div>

          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-action="settings-unblock-user"
            data-user-id="${Number(u.id)}"
            data-username="${escapeHtml(u.username)}">

            ${t('settings.security.unblock')}

          </button>

        </div>
      `).join('')}

    </div>
  `;
}


// ============================================================
// Account
// ============================================================

function renderAccount() {
  return `
    <div class="settings-section">

      <div class="settings-section-title">
        ${t('settings.categories.account')}
      </div>

      <div class="settings-row">

        <div>

          <div class="settings-row-label">
            ${t('settings.account.sign_out')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.account.sign_out_hint')}
          </div>

        </div>

        <button
          type="button"
          class="btn btn-sm btn-danger"
          id="sign-out-button">

          ${t('settings.account.sign_out')}

        </button>

      </div>

    </div>
  `;
}


// ============================================================
// Category navigation
// ------------------------------------------------------------
// Settings is a category list (this file's SETTINGS_CATEGORIES)
// that drills into one dedicated page per category, instead of
// one long page with every section stacked. Each category still
// renders through the exact same render*() functions above —
// this section only decides *which* one(s) belong to which
// category and wraps them in the list/detail shell. Behavior
// (opening/closing a category, Back, animation) lives in
// settings-nav.js; this file stays templates-only, same as
// before the redesign.
//
// Do NOT list a category here that has no real settings behind
// it — every id below maps to an existing render function.
// ============================================================

export const SETTINGS_CATEGORIES = [
  {
    id: 'appearance',
    labelKey: 'settings.categories.appearance',
    sublabelKey: 'settings.categories.appearance_sublabel',
    icon: ICONS.palette || ''
  },
  {
    id: 'profile',
    labelKey: 'settings.categories.profile',
    sublabelKey: 'settings.categories.profile_sublabel',
    icon: ICONS.user || ''
  },
  {
    id: 'notifications',
    labelKey: 'settings.categories.notifications',
    sublabelKey: 'settings.categories.notifications_sublabel',
    icon: ICONS.mail || ''
  },
  {
    id: 'message-sounds',
    labelKey: 'settings.categories.message_sounds',
    sublabelKey: 'settings.categories.message_sounds_sublabel',
    icon: ICONS.volume || ''
  },
  {
    id: 'security',
    labelKey: 'settings.categories.security',
    sublabelKey: 'settings.categories.security_sublabel',
    icon: ICONS.shield || ''
  },
  {
    id: 'sessions',
    labelKey: 'settings.categories.sessions',
    sublabelKey: 'settings.categories.sessions_sublabel',
    icon: ICONS.devices || ''
  },
  {
    id: 'keyboard-shortcuts',
    labelKey: 'settings.categories.shortcuts',
    sublabelKey: 'settings.categories.shortcuts_sublabel',
    icon: ICONS.keyboard || ''
  },
  {
    id: 'language',
    labelKey: 'settings.categories.language',
    sublabelKey: 'settings.categories.language_sublabel',
    icon: ICONS.globe || ''
  },
  {
    id: 'account',
    labelKey: 'settings.categories.account',
    sublabelKey: 'settings.categories.account_sublabel',
    icon: ICONS.logout || ''
  }
];

function findCategory(categoryId) {
  return SETTINGS_CATEGORIES.find(
    c => c.id === categoryId
  ) || null;
}


// ============================================================
// Category list (the main Settings screen)
// ============================================================

function renderCategoryListHtml() {
  const rowsHtml =
    SETTINGS_CATEGORIES
      .map(cat => `
        <button
          type="button"
          class="settings-category-row"
          id="settings-category-row-${escapeHtml(cat.id)}"
          data-category="${escapeHtml(cat.id)}"
          role="listitem"
          aria-label="${escapeHtml(t(cat.labelKey))}: ${escapeHtml(t(cat.sublabelKey))}">

          <span
            class="settings-category-row-icon"
            aria-hidden="true">

            ${cat.icon}

          </span>

          <span class="settings-category-row-text">

            <span class="settings-category-row-label">
              ${escapeHtml(t(cat.labelKey))}
            </span>

            <span class="settings-category-row-sublabel">
              ${escapeHtml(t(cat.sublabelKey))}
            </span>

          </span>

          <span
            class="settings-category-row-chevron"
            aria-hidden="true">

            ${ICONS.chevronRight || ''}

          </span>

        </button>
      `)
      .join('');

  return `
    <div class="card settings-category-card">
      <div
        class="settings-category-list"
        id="settings-category-list"
        role="list">

        ${rowsHtml}

      </div>
    </div>
  `;
}


// ============================================================
// Category detail body — the content of one opened category.
//
// Every existing render*() function above is reused as-is; this
// only picks the right one(s) for the given category id. Kept as
// its own export so settings-nav.js can call it again when the
// user opens a *different* category without needing a full-page
// re-render (see openSettingsCategory()).
// ============================================================

export function renderCategoryBodyHtml(
  categoryId,
  {
    me,
    security,
    privacy,
    blocks,
    hardwareAccelerationEnabled
  }
) {
  const isElectronApp =
    Boolean(
      window.electronAPI &&
      window.electronAPI.isElectron
    );

  const resolvedHardwareAcceleration =
    hardwareAccelerationEnabled ??
    true;

  switch (categoryId) {
    case 'appearance':
      return renderAppearance({
        me,
        isElectronApp,
        hardwareAccelerationEnabled:
          resolvedHardwareAcceleration
      });

    case 'profile':
      return (
        renderBanner(me) +
        renderProfile(me)
      );

    case 'notifications':
      return renderNotifications();

    case 'message-sounds':
      return renderMessageSounds();

    case 'security':
      return renderSecurity(security, privacy, blocks);

    case 'sessions':
      return renderSessionsSettings();

    case 'keyboard-shortcuts':
      return renderShortcuts();

    case 'language':
      return renderLanguageSettings();

    case 'account':
      return renderAccount();

    default:
      return '';
  }
}


// ============================================================
// Full page
//
// A grid-stacked shell: the category list and the opened
// category's detail pane occupy the same grid cell (see
// .settings-shell in settings.css) so the container's height is
// always the taller of the two and swapping between them never
// jumps. Only ONE of them is ever interactive at a time — see
// .category-open in settings.css and settings-nav.js.
//
// activeCategoryId is supplied by settings.js (from
// settings-nav.js's module state) so a re-render triggered from
// *inside* an open category (password change, avatar upload,
// email 2FA, etc. — see settings-security.js/settings-media.js)
// redraws that same category's fresh data instead of bouncing
// back to the category list.
// ============================================================

export function renderSettingsHtml({
  me,
  security,
  privacy,
  blocks,
  hardwareAccelerationEnabled,
  activeCategoryId
}) {
  const activeCategory =
    activeCategoryId
      ? findCategory(activeCategoryId)
      : null;

  const bodyHtml =
    activeCategory
      ? renderCategoryBodyHtml(
          activeCategory.id,
          {
            me,
            security,
            privacy,
            blocks,
            hardwareAccelerationEnabled
          }
        )
      : '';

  return `
    <div
      class="settings-shell${
        activeCategory
          ? ' category-open'
          : ''
      }"
      id="settings-shell">

      <div class="settings-pane settings-pane-list">

        ${renderCategoryListHtml()}

      </div>

      <div
        class="settings-pane settings-pane-detail"
        id="settings-category-detail">

        <div class="settings-category-header">

          <button
            type="button"
            class="settings-category-back"
            id="settings-category-back"
            aria-label="${t('settings.back_aria')}">

            ${ICONS.arrowLeft || ''}
            <span>${t('settings.back_label')}</span>

          </button>

          <div
            class="settings-category-header-title"
            id="settings-category-title">

            ${
              activeCategory
                ? escapeHtml(t(activeCategory.labelKey))
                : ''
            }

          </div>

        </div>

        <div
          class="settings-category-body"
          id="settings-category-body">

          ${bodyHtml}

        </div>

      </div>

    </div>
  `;
}