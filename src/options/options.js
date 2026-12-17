import { getMeta, setMeta } from '../lib/db.js';
import { hasPermission } from '../lib/backup.js';
import { escapeHtml as h, fmtDateTime } from '../lib/format.js';
import { send, flash as flashIn, downloadBlob } from '../lib/ui.js';

const $ = (id) => document.getElementById(id);
let settings = null;

const flash = (text, kind = 'info') => flashIn(text, kind);

async function init() {
  settings = await send('getSettings');
  const zones = Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : [settings.timezone];
  if (!zones.includes(settings.timezone)) zones.unshift(settings.timezone);
  $('timezone').innerHTML = zones.map((z) => `<option ${z === settings.timezone ? 'selected' : ''}>${h(z)}</option>`).join('');
  $('idleSeconds').value = settings.idleSeconds;
  $('longBreakMinutes').value = settings.longBreakMinutes;
  await renderBackup();
}

async function renderBackup() {
  const dir = await getMeta('backupDir');
  const status = (await getMeta('backupStatus')) || {};
  const tz = settings.timezone;
  let html = '';
  if (!dir) html = 'Backups are off. Choose a folder to turn them on.';
  else {
    const ok = await hasPermission(dir);
    html = `Backing up to <b>${h(dir.name)}</b>. ${ok ? '' : '<span class="alert-text">Chrome needs your permission again.</span>'}`;
    if (status.lastOk) html += `<br>Last backup: ${fmtDateTime(status.lastOk, tz)} (${h(status.lastFile || '')})`;
    if (status.lastError) html += `<br><span class="alert-text">Last error (${fmtDateTime(status.lastErrorAt, tz)}): ${h(status.lastError)}</span>`;
    $('grant').hidden = ok;
  }
  $('backupStatus').innerHTML = html;
}

$('save').onclick = async () => {
  try {
    settings = await send('setSettings', {
      settings: { timezone: $('timezone').value, idleSeconds: Number($('idleSeconds').value), longBreakMinutes: Number($('longBreakMinutes').value) },
    });
    $('idleSeconds').value = settings.idleSeconds;
    $('longBreakMinutes').value = settings.longBreakMinutes;
    flash('Saved.');
  } catch (e) {
    flash(e.message, 'danger');
  }
};

$('pickFolder').onclick = async () => {
  try {
    const dir = await window.showDirectoryPicker({ id: 'task-tracker-backups', mode: 'readwrite' });
    await setMeta('backupDir', dir);
    const res = await send('backupNow');
    flash(res?.ok ? `Backups will go to “${dir.name}”. First snapshot written: ${res.file}` : `Folder saved, but the first backup failed: ${res?.error}`, res?.ok ? 'info' : 'warn');
  } catch (e) {
    if (e.name !== 'AbortError') flash(e.message, 'danger');
  }
  renderBackup();
};

$('grant').onclick = async () => {
  const dir = await getMeta('backupDir');
  if (dir && (await hasPermission(dir, true))) {
    const res = await send('backupNow').catch((e) => ({ error: e.message }));
    flash(res?.ok ? 'Access restored and a backup was written.' : `Access restored, but backup failed: ${res?.error}`, res?.ok ? 'info' : 'warn');
  }
  renderBackup();
};

$('backupNow').onclick = async () => {
  const res = await send('backupNow').catch((e) => ({ error: e.message }));
  flash(res?.ok ? `Backup written: ${res.file}` : `Backup failed: ${res?.error || res?.reason}`, res?.ok ? 'info' : 'warn');
  renderBackup();
};

$('export').onclick = async () => {
  const data = await send('exportAll');
  const name = `task-tracker-export-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`;
  downloadBlob(name, new Blob([JSON.stringify(data)], { type: 'application/json' }));
};

$('restore').onclick = () => $('restoreFile').click();
$('restoreFile').onchange = async () => {
  const file = $('restoreFile').files[0];
  $('restoreFile').value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const n = data.events?.length ?? 0;
    if (!confirm(`Replace ALL current data with this backup (${n} events, exported ${data.exportedAt ? new Date(data.exportedAt).toLocaleString() : 'unknown'})?`)) return;
    await send('restore', { data });
    flash('Restored.');
  } catch (e) {
    flash(`Restore failed: ${e.message}`, 'danger');
  }
};

init().catch((e) => flash(e.message, 'danger'));
