// IndexedDB storage. Every write uses strict durability so a committed
// transaction is flushed to disk before we consider it done.

const DB_NAME = 'task-tracker';
const DB_VERSION = 1;
const STORES = ['events', 'edits', 'meta'];

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: 'seq', autoIncrement: true });
      if (!db.objectStoreNames.contains('edits')) db.createObjectStore('edits', { keyPath: 'id', autoIncrement: true });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(stores, mode, fn) {
  const db = await openDb();
  const t = db.transaction(stores, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
  const completed = done(t);
  let result;
  try {
    result = await fn(t);
  } catch (e) {
    try { t.abort(); } catch {}
    await completed.catch(() => {});
    throw e;
  }
  await completed;
  return result;
}

/** Append events and record `lastAlive` in the same transaction (one fsync). */
export async function appendEvents(events, lastAlive) {
  return tx(['events', 'meta'], 'readwrite', async (t) => {
    const s = t.objectStore('events');
    const keys = [];
    for (const e of events) keys.push(await reqP(s.add(e)));
    if (lastAlive != null) await reqP(t.objectStore('meta').put(lastAlive, 'lastAlive'));
    return keys;
  });
}

export function getAll(store) {
  return tx([store], 'readonly', (t) => reqP(t.objectStore(store).getAll()));
}

/** Put edits; returns their keys (autoincrement ids for new ones). */
export function putEdits(edits) {
  return tx(['edits'], 'readwrite', async (t) => {
    const s = t.objectStore('edits');
    const keys = [];
    for (const e of edits) keys.push(await reqP(s.put(e)));
    return keys;
  });
}

export function getMeta(key) {
  return tx(['meta'], 'readonly', (t) => reqP(t.objectStore('meta').get(key)));
}

export function setMeta(key, value) {
  return tx(['meta'], 'readwrite', (t) => reqP(t.objectStore('meta').put(value, key)));
}

export async function getAllMeta() {
  return tx(['meta'], 'readonly', async (t) => {
    const s = t.objectStore('meta');
    const keys = await reqP(s.getAllKeys());
    const vals = await reqP(s.getAll());
    const out = {};
    keys.forEach((k, i) => (out[k] = vals[i]));
    return out;
  });
}

/** Replace all data (restore). Meta keys in `keepMeta` are preserved (e.g. the backup folder handle). */
export async function replaceAll({ events, edits, meta }, keepMeta = []) {
  return tx(STORES, 'readwrite', async (t) => {
    const ms = t.objectStore('meta');
    const kept = {};
    for (const k of keepMeta) kept[k] = await reqP(ms.get(k));
    for (const name of STORES) await reqP(t.objectStore(name).clear());
    for (const e of events) await reqP(t.objectStore('events').put(e));
    for (const e of edits) await reqP(t.objectStore('edits').put(e));
    for (const [k, v] of Object.entries(meta || {})) await reqP(ms.put(v, k));
    for (const [k, v] of Object.entries(kept)) if (v !== undefined) await reqP(ms.put(v, k));
  });
}
