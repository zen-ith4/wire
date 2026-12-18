// ============================================================
// Settings > Language (roadmap R5.2)
// ------------------------------------------------------------
// Per-device interface language: the choice is stored in
// localStorage (js/core/lang.js) and applied to <html lang/dir>.
// R5.2 ships the mechanism plus the RTL mirror rules — the string
// catalog (R5.3) is what actually translates the UI, so until
// then picking Persian mirrors the layout without translating
// any string. The row says so, on purpose.
// ============================================================

import {
  LANGS,
  getLang,
  setLang
} from '../core/lang.js';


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
        Language
      </div>

      <div class="settings-row">

        <div>
          <div class="settings-row-label">
            Interface language
          </div>

          <div class="settings-row-sublabel">
            Applied to this device only. Message text stays in the
            current language until the translation catalog lands.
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

  root.addEventListener('click', (event) => {
    const button =
      event.target.closest('[data-lang-id]');

    if (!button) return;

    const id =
      button.getAttribute('data-lang-id');

    if (!setLang(id)) return;

    // The flip itself is CSS (dir + rtl.css); repaint just the
    // selected state so the group shows what is now active.
    root.querySelectorAll('[data-lang-id]')
      .forEach((option) => {
        const on =
          option.getAttribute('data-lang-id') === id;

        option.classList.toggle('selected', on);
        option.setAttribute(
          'aria-pressed',
          String(on)
        );
      });
  });
}