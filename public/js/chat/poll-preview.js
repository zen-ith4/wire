// ============================================================
// Poll preview text — ONE shared helper for every surface that
// previews a message's text: list previews, notifications, reply
// quotes, pending rows, copy, forward picker, search results.
//
// A poll previews as "📊 Poll: <question>"; votes and retractions
// preview as nothing (never notify, never become a preview). The
// raw ⟦poll⟧/⟦vote⟧ markers must never reach a preview surface.
// ============================================================

import { t } from '../core/i18n.js';
import { splitPollMarker, parseVoteMarker } from './poll.js';

/**
 * Preview text for a decrypted message. Returns '' for votes and
 * retractions, the "📊 Poll: <question>" form for polls, and the
 * input unchanged otherwise.
 */
export function pollPreviewText(text) {
    const raw = text == null ? '' : String(text);
    if (parseVoteMarker(raw)) return '';
    const { text: stripped, poll } = splitPollMarker(raw);
    if (poll) return t('chat.poll.preview', { question: stripped });
    return stripped;
}
