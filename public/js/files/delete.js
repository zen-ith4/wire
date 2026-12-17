// ============================================================
// Delete a file or folder from My Files.
//
// Only the confirmation + the request live here (same shape as
// deleteShareFolder() in share.js: ask, call the API, toast, report the
// outcome). What the LIST does about it — busy row, removing it from
// the view, closing a viewer — is files.js's job, because that is the
// module that owns the view state.
//
// The server is the authority: DELETE /api/files/item/:folderId removes
// the entry from storage (recursively for a folder), cleans up its
// share links, and only lets the folder owner do it. Nothing here
// removes anything from the DOM on its own.
// ============================================================

import { t } from '../core/i18n.js';
import { api } from '../core/api.js';
import { showToast } from '../core/utils.js';
import { showConfirm } from '../ui/confirm.js';

function confirmCopy({ name, type }) {
  if (type === 'dir') {
    return {
      title: t('files.delete_folder'),
      message: t('files.confirm_delete_folder_contents', { name }),
    };
  }

  return {
    title: t('files.delete_file'),
    message: t('files.confirm_delete_file', { name }),
  };
}

/**
 * @param {{ folderId: number, subpath: string, name: string, type: 'file'|'dir' }} target
 * @param {{ onStart?: () => void }} [hooks]
 *        onStart runs right after the user confirms, before the request
 *        is sent (the caller shows its in-progress state there).
 * @returns {Promise<{ status: 'cancelled'|'deleted'|'failed', error?: Error }>}
 */
export async function deleteEntry(target, { onStart } = {}) {
  const { title, message } = confirmCopy(target);

  const confirmed = await showConfirm(message, {
    title,
    confirmText: t('files.delete'),
  });

  if (!confirmed) return { status: 'cancelled' };

  onStart?.();

  const query =
    `subpath=${encodeURIComponent(target.subpath)}&file=${encodeURIComponent(target.name)}`;

  try {
    await api(`/api/files/item/${target.folderId}?${query}`, { method: 'DELETE' });

    showToast(target.type === 'dir' ? t('files.folder_deleted') : t('files.file_deleted'), 'success');
    return { status: 'deleted' };

  } catch (error) {
    showToast(error.message, 'error');
    return { status: 'failed', error };
  }
}
