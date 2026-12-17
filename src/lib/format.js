import { parts, dayKey } from './tz.js';

export function fmtDuration(ms, { seconds = false } = {}) {
  const neg = ms < 0;
  let s = Math.floor(Math.abs(ms) / 1000);
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const base = seconds ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${h}:${String(m).padStart(2, '0')}`;
  return (neg ? '-' : '') + base;
}

export function fmtHours(ms) {
  return (ms / 3600000).toFixed(2);
}

export function fmtTime(ts, tz) {
  const p = parts(ts, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

export function fmtDateTime(ts, tz) {
  return `${dayKey(ts, tz)} ${fmtTime(ts, tz)}`;
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
