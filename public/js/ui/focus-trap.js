// ============================================================
// Focus trap + restore for modal dialogs (roadmap R7.3)
// ------------------------------------------------------------
// Keeps Tab cycling inside the dialog while it is open and returns
// focus to the element that opened it when it closes. Used by the
// confirm modal and the poll dialog.
// ============================================================

const FOCUSABLE =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Trap focus inside `container` until the returned release function is
 * called. Restores focus to the element that was focused when the trap
 * was installed.
 */
export function trapFocus(container, { onEscape = null } = {}) {
    const previous = document.activeElement;
    const handler = (e) => {
        if (e.key === 'Escape') {
            onEscape?.();
            return;
        }
        if (e.key !== 'Tab') return;
        const items = [...container.querySelectorAll(FOCUSABLE)]
            .filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    };
    container.addEventListener('keydown', handler);
    // Move focus into the dialog immediately.
    const first = container.querySelector('button:not([disabled]), input:not([disabled])');
    if (first) first.focus();
    return () => {
        container.removeEventListener('keydown', handler);
        if (previous && previous.focus && document.contains(previous)) previous.focus();
    };
}
