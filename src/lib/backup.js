// Snapshot writing + retention. Runs in a document context (offscreen or options page).
import { getAll, getAllMeta } from './db.js';

const PREFIX = 'task-tracker-';
const RE = /^task-tracker-(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.json$/;
const KEEP_ALL_DAYS = 30;

export const APP_ID = 'task-tracker';

/** The one export/backup file format. */
export function envelope({ events, edits, meta }) {
  const m = { ...meta };
  delete m.backupDir;
  return { app: APP_ID, version: 1, exportedAt: Date.now(), events, edits, meta: m };
}

async function snapshotData() {
  const [events, edits, meta] = await Promise.all([getAll('events'), getAll('edits'), getAllMeta()]);
  return envelope({ events, edits, meta });
}

function fileName(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${PREFIX}${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.json`;
}

export async function hasPermission(dir, request = false) {
  const opts = { mode: 'readwrite' };
  if ((await dir.queryPermission(opts)) === 'granted') return true;
  if (request) return (await dir.requestPermission(opts)) === 'granted';
  return false;
}

export async function writeSnapshot(dir, now = new Date()) {
  const data = await snapshotData();
  const name = fileName(now);
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify(data));
  await w.close(); // Chrome writes to a temp file and swaps it in on close
  await prune(dir, now);
  return name;
}

/** Keep every snapshot from the last 30 days; older ones keep only the newest per month. */
async function prune(dir, now = new Date()) {
  const files = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== 'file') continue;
    const m = RE.exec(name);
    if (!m) continue;
    const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    files.push({ name, d, month: `${m[1]}-${m[2]}` });
  }
  const cutoff = now.getTime() - KEEP_ALL_DAYS * 86400_000;
  const newestPerMonth = {};
  for (const f of files) {
    if (!newestPerMonth[f.month] || f.d > newestPerMonth[f.month].d) newestPerMonth[f.month] = f;
  }
  for (const f of files) {
    if (f.d.getTime() >= cutoff) continue;
    if (newestPerMonth[f.month] === f) continue;
    await dir.removeEntry(f.name);
  }
}
