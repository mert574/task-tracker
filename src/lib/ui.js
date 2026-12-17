// Small helpers shared by the extension pages (popup, history, settings).
import { escapeHtml } from './format.js';

/** Send a command to the service worker; resolves to its result or throws its error. */
export async function send(cmd, args) {
  const res = await chrome.runtime.sendMessage({ cmd, args });
  if (!res?.ok || res.error) throw new Error(res?.error || 'Something went wrong.');
  return res.result;
}

/** Show (or clear, with empty text) a notice in the page's #msg element. */
export function flash(text, kind = 'warn') {
  document.getElementById('msg').innerHTML = text ? `<div class="alert ${kind}">${escapeHtml(text)}</div>` : '';
}

export function downloadBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
