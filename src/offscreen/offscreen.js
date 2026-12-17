import { getMeta } from '../lib/db.js';
import { hasPermission, writeSnapshot } from '../lib/backup.js';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen' || msg.type !== 'backup') return false;
  (async () => {
    const dir = await getMeta('backupDir');
    if (!dir) return { ok: false, reason: 'no-folder', error: 'No backup folder selected.' };
    if (!(await hasPermission(dir))) return { ok: false, reason: 'permission', error: 'Chrome needs permission to write to the backup folder again.' };
    const file = await writeSnapshot(dir);
    return { ok: true, file };
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});
