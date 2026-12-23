// ============================================================
// Settings > Language (roadmap R5.2)
// ------------------------------------------------------------
// Per-device interface language: the choice is stored in
// localStorage (js/core/lang.js) and applied to <html lang/dir>.
// Switching re-renders Settings through t() in the new language
// (see bindLanguageSettings).
// ============================================================

import {
  LANGS,
  getLang,
  setLang
} from '../core/lang.js';

import { t, loadCatalog } from '../core/i18n.js';
import { renderSettings } from './settings.js';


// ============================================================
// Render
// ============================================================

export function renderLanguageSettings() {
  const current =
    getLang();

  const optionsHtml =
    Object.entries(LANGS)
      .map(([id, lang]) => `
        <button
          type="button"
          class="theme-toggle-btn${
            id === current
              ? ' selected'
              : ''
          }"
          data-lang-id="${id}"
          aria-pressed="${
            id === current
          }">

          <span>${lang.native}</span>

        </button>
      `).join('');

  return `
    <div class="settings-section" id="language-root">

      <div class="settings-section-title">
        ${t('settings.language.title')}
      </div>

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            ${t('settings.language.label')}
          </div>

          <div class="settings-row-sublabel">
            ${t('settings.language.hint')}
          </div>
        </div>

        <div
          class="theme-toggle"
          id="language-toggle">

          ${optionsHtml}

        </div>

      </div>

    </div>
  `;
}


// ============================================================
// Binding
// ============================================================

export function bindLanguageSettings() {
  const root =
    document.getElementById('language-root');

  if (!root) return;

  root.addEventListener('click', async (event) => {
    const button =
      event.target.closest('[data-lang-id]');

    if (!button) return;

    const id =
      button.getAttribute('data-lang-id');

    if (!setLang(id)) return;

    // Fetch the new language's catalog first — otherwise t() falls
    // back to whichever catalog is already loaded (English).
    await loadCatalog(id);

    // Re-render so every string resolves through t() in the new
    // language. Without this the switch would only flip dir (the
    // CSS mirror) while all text stays in the old language until a
    // manual refresh — and a full reload would drop the in-memory
    // unlock state. renderSettings() keeps the open category, so
    // the Language screen itself repaints translated.
    await renderSettings();
  });
}