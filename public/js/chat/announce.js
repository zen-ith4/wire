// ============================================================
// Incoming-message announcer (roadmap R7.3)
// ------------------------------------------------------------
// A single polite aria-live region (created lazily, so no markup
// change is needed) that announces incoming messages — debounced so
// bursts collapse into one announcement, and never for the current
// user's own messages. Text only; nothing is read aloud beyond a
// short sender + snippet.
// ============================================================

let region = null;
let timer = null;
let queue = [];

function getRegion() {
    if (!region) {
        region = document.createElement('div');
        region.className = 'sr-only';
        region.setAttribute('aria-live', 'polite');
        region.setAttribute('aria-atomic', 'true');
        document.body.appendChild(region);
    }
    return region;
}

/**
 * Queue an announcement for an incoming message. Own messages and
 * messages without text are ignored.
 */
export function announceIncoming({ senderName, text, own = false } = {}) {
    if (own || !text) return;
    queue.push(`${senderName || ''} ${String(text).slice(0, 120)}`.trim());
    if (timer) return;
    timer = setTimeout(() => {
        timer = null;
        const items = queue;
        queue = [];
        const el = getRegion();
        el.textContent = items.length === 1
            ? items[0]
            : `${items.length} new messages`;
    }, 800);
}
