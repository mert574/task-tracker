// Service worker. Translates Chrome signals into events in the durable log.
// It may be killed at any moment, so nothing important lives only in memory:
// all state is rebuilt from IndexedDB on wake.

import { appendEvents, getAll, getMeta, setMeta, getAllMeta, putEdits, replaceAll } from './lib/db.js';
import { replay, buildTimeline, totals, conflicts, isRunning, isActive, openTasks, taskForTab, isTracked } from './lib/engine.js';
import { envelope, APP_ID } from './lib/backup.js';
import { startOfDay } from './lib/tz.js';
import { fmtDuration } from './lib/format.js';

const HEARTBEAT_MIN = 0.5;
const GAP_MS = 75_000; // heartbeat is 30s; anything above this means we were not alive
const BACKUP_MIN = 10;

const DEFAULT_SETTINGS = {
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  idleSeconds: 90,
  longBreakMinutes: 5,
};

// ---------- serial queue: every read-modify-write goes through here ----------
let queue = Promise.resolve();
function serial(fn) {
  const p = queue.then(fn);
  queue = p.catch((e) => console.error('[task-tracker]', e));
  return p;
}

// ---------- cache (valid for this service worker's lifetime) ----------
let cache = null;
async function load() {
  if (!cache) {
    const [events, edits, settings] = await Promise.all([getAll('events'), getAll('edits'), getMeta('settings')]);
    cache = { events, edits, settings: { ...DEFAULT_SETTINGS, ...(settings || {}) } };
  }
  return cache;
}

/** Full replay plus breaks/gaps/edits. Only for callers that need the timeline. */
function compute(now = Date.now()) {
  const r = replay(cache.events, now);
  const tl = buildTimeline(r, cache.edits);
  return { r, tl, now };
}

/** Live state only; skips buildTimeline. */
function stateNow() {
  return replay(cache.events, Date.now()).state;
}

async function state() {
  await load();
  return stateNow();
}

const longBreakMs = () => cache.settings.longBreakMinutes * 60_000;
const tabUrl = (tab) => tab.url || tab.pendingUrl || '';
const urlMatches = (tab, url) => tab.url === url || tab.pendingUrl === url;

function lastEventTs() {
  const e = cache.events;
  return e.length ? Math.max(...e.slice(-20).map((x) => x.ts)) : 0;
}

async function log(...evs) {
  await load();
  const now = Date.now();
  for (const e of evs) if (e.ts == null) e.ts = now;
  const keys = await appendEvents(evs, now);
  evs.forEach((e, i) => (e.seq = keys[i]));
  cache.events.push(...evs);
}

const uid = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// ---------- init on every wake ----------
const ready = serial(init).catch((e) => console.error('[task-tracker] init failed', e));

async function init() {
  await load();
  chrome.idle.setDetectionInterval(cache.settings.idleSeconds);
  await ensureAlarms();
  await checkGap();
  await reconcileTabs();
  await reconcileIdle();
  await checkFocus();
  await updateBadge();
}

async function ensureAlarms() {
  if (!(await chrome.alarms.get('heartbeat'))) chrome.alarms.create('heartbeat', { periodInMinutes: HEARTBEAT_MIN });
  if (!(await chrome.alarms.get('backup'))) chrome.alarms.create('backup', { periodInMinutes: BACKUP_MIN });
}

async function checkGap() {
  const now = Date.now();
  const lastAlive = await getMeta('lastAlive');
  const st = stateNow();
  if (lastAlive && st.session && now - lastAlive > GAP_MS) {
    const start = Math.max(lastAlive, lastEventTs());
    if (now - start >= longBreakMs()) {
      await log({ type: 'break', breakId: uid('b'), start, end: now, kind: 'gap', ts: now });
      notifyBreak(now - start);
    } else if (now > start) {
      await log({ type: 'gap', start, end: now, ts: now });
    }
  }
  await setMeta('lastAlive', now);
}

/** Attachments whose tab no longer exists (closed while asleep, or Chrome restarted). */
async function reconcileTabs() {
  const st = stateNow();
  const fresh = !(await chrome.storage.session.get('alive')).alive; // browser restart or extension reload
  await chrome.storage.session.set({ alive: true });
  const seen = new Set();
  const lost = [];
  for (const t of Object.values(st.tasks)) {
    for (const a of t.attachments) {
      if (a.tabId == null || seen.has(a.tabId)) continue;
      seen.add(a.tabId);
      let tab = null;
      try { tab = await chrome.tabs.get(a.tabId); } catch {}
      if (!tab || (fresh && !urlMatches(tab, a.url))) lost.push({ type: 'tab_lost', tabId: a.tabId });
    }
  }
  if (lost.length) await log(...lost);
}

async function reconcileIdle() {
  const s = await chrome.idle.queryState(cache.settings.idleSeconds);
  await handleIdle(s);
}

// ---------- focus ----------
let focusTimer = null;
function scheduleFocusCheck() {
  // On some platforms Chrome briefly reports "no window focused" while switching
  // between its own windows; wait a moment and ask for the settled state.
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => serial(checkFocus).then(updateBadge), 200);
}

async function checkFocus() {
  let win = null;
  try { win = await chrome.windows.getLastFocused({ populate: true, windowTypes: ['normal'] }); } catch {}
  const focused = !!win?.focused;
  const tab = focused ? win.tabs?.find((t) => t.active) : null;
  const f = { chromeFocused: focused, windowId: focused ? win.id : null, tabId: tab?.id ?? null };
  const cur = stateNow().focus;
  if (cur.chromeFocused === f.chromeFocused && cur.windowId === f.windowId && cur.tabId === f.tabId) return;
  await log({ type: 'focus', ...f });
}

// ---------- idle ----------
async function handleIdle(newState) {
  const now = Date.now();
  const st = stateNow();
  if (newState === st.idle) return;
  if (newState === 'active') {
    const since = st.idleSince;
    await log({ type: 'idle', state: 'active', ts: now });
    if (st.session && since != null && now - since >= longBreakMs()) {
      await log({ type: 'break', breakId: uid('b'), start: since, end: now, kind: 'idle', ts: now });
      notifyBreak(now - since);
    }
  } else if (st.idle === 'active') {
    // Idle is reported after `idleSeconds` without input, so it started that long ago.
    let since = newState === 'idle' ? now - cache.settings.idleSeconds * 1000 : now;
    since = Math.max(since, lastEventTs());
    await log({ type: 'idle', state: newState, ts: since });
  } else {
    await log({ type: 'idle', state: newState, ts: now }); // idle <-> locked
  }
}

function notifyBreak(ms) {
  chrome.notifications.create('break', {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: 'Welcome back',
    message: `You were away for ${fmtDuration(ms)}. Open Task Tracker to keep or drop that time.`,
    priority: 2,
    requireInteraction: true,
  });
}

// ---------- badge ----------
async function updateBadge() {
  await load();
  const { r, tl } = compute();
  const st = r.state;
  const backup = (await getMeta('backupStatus')) || {};
  let text = '';
  let color = '#6b7280';
  let title = 'Task Tracker';
  if (st.session) {
    text = fmtDuration(sessionTotals(tl, st.session.id).work);
    const c = conflicts(st);
    if (tl.pendingBreaks.length) {
      color = '#dc2626';
      title = 'Away time needs a decision';
    } else if (c.length) {
      color = '#d97706';
      title = 'Paused: something needs fixing';
    } else if (st.session.manualPaused) {
      color = '#6b7280';
      title = 'Paused';
    } else {
      color = isActive(st) ? '#16a34a' : '#2563eb';
      title = 'Running';
    }
  }
  if (backup.needsPermission || backup.lastError) title += ' · Backup needs attention';
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setTitle({ title });
}

// ---------- backup via offscreen document ----------
async function ensureOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctx.length) return;
  await chrome.offscreen.createDocument({
    url: 'src/offscreen/offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Write backup snapshots to the folder the user picked.',
  });
}

async function backup(force = false) {
  await load();
  const meta = await getAllMeta();
  if (!meta.backupDir) return { ok: false, reason: 'no-folder' };
  const lastSeq = cache.events.length ? cache.events[cache.events.length - 1].seq : 0;
  const stamp = `${lastSeq}:${cache.edits.length}:${cache.edits.filter((e) => e.undone).length}`;
  const unchanged = meta.backupStatus?.stamp === stamp;
  if (!force && unchanged && (!stateNow().session || Date.now() - (meta.backupStatus.lastOk || 0) < 60 * 60_000)) return { ok: true, skipped: true };
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'backup' });
  const status = { ...(meta.backupStatus || {}) };
  if (res?.ok) Object.assign(status, { lastOk: Date.now(), lastFile: res.file, lastError: null, needsPermission: false, stamp });
  else Object.assign(status, { lastError: res?.error || 'unknown error', needsPermission: res?.reason === 'permission', lastErrorAt: Date.now() });
  await setMeta('backupStatus', status);
  await updateBadge();
  return res;
}

const EMPTY_TOTALS = { work: 0, active: 0, pending: 0, byTask: {} };
function sessionTotals(tl, sessionId) {
  return tl.sessions.find((s) => s.id === sessionId)?.totals || EMPTY_TOTALS;
}

/** Chrome's own pages can't be meaningfully attached. */
const attachable = (tab) => !!tab && !/^(chrome|chrome-extension|chrome-search|chrome-untrusted|devtools|edge|about):/.test(tabUrl(tab));

// ---------- view for the popup ----------
async function getView() {
  await load();
  const { r, tl, now } = compute();
  const st = r.state;
  const tz = cache.settings.timezone;
  const sess = st.session ? sessionTotals(tl, st.session.id) : EMPTY_TOTALS;
  const today = totals(tl.segments, startOfDay(now, tz), now);
  const [[focusedTab], allTabs, { denied = {} }, backup, backupDir] = await Promise.all([
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    chrome.tabs.query({}),
    chrome.storage.session.get('denied'),
    getMeta('backupStatus'),
    getMeta('backupDir'),
  ]);
  const suggestions = [];
  for (const t of openTasks(st)) {
    for (const a of t.attachments) {
      if (a.tabId != null) continue;
      for (const tab of allTabs) {
        if (urlMatches(tab, a.url) && !taskForTab(st, tab.id) && !(denied[a.id] || []).includes(tab.id)) {
          suggestions.push({ taskId: t.id, taskName: t.name, attId: a.id, tabId: tab.id, title: tab.title, url: a.url });
        }
      }
    }
  }
  return {
    now,
    settings: cache.settings,
    session: st.session,
    running: isRunning(st),
    active: isActive(st),
    currentTaskId: st.currentTaskId,
    conflicts: conflicts(st),
    pendingBreaks: tl.pendingBreaks,
    suggestions,
    focusedTab: focusedTab ? { id: focusedTab.id, title: focusedTab.title, url: focusedTab.url, attachable: attachable(focusedTab), taskId: taskForTab(st, focusedTab.id)?.id ?? null } : null,
    tasks: st.taskOrder.map((id) => {
      const t = st.tasks[id];
      return {
        ...t,
        session: sess.byTask[id] || { work: 0, active: 0 },
        today: today.byTask[id] || { work: 0, active: 0 },
      };
    }),
    totals: { session: sess, today },
    backup: backup || null,
    hasBackupDir: !!backupDir,
  };
}

// ---------- commands ----------
const commands = {
  getView,

  async getTimeline() {
    await load();
    const { r, tl, now } = compute();
    return { now, settings: cache.settings, sessions: tl.sessions, segments: tl.segments, pendingBreaks: tl.pendingBreaks, tasks: r.state.tasks, taskOrder: r.state.taskOrder };
  },

  async start() {
    const st = await state();
    if (st.session) {
      if (st.session.manualPaused) await log({ type: 'resume' });
      return;
    }
    const evs = [];
    const open = openTasks(st);
    if (!open.length) {
      const taskId = uid('t');
      evs.push({ type: 'task_create', taskId, name: 'Untitled task' }, { type: 'session_start', sessionId: uid('s') }, { type: 'current', taskId });
    } else {
      evs.push({ type: 'session_start', sessionId: uid('s') });
      const curOpen = open.some((t) => t.id === st.currentTaskId);
      if (!curOpen && !taskForTab(st, st.focus.tabId) && open.length === 1) evs.push({ type: 'current', taskId: open[0].id });
    }
    await log(...evs);
  },
  async pause() { if ((await state()).session) await log({ type: 'pause' }); },
  async resume() { if ((await state()).session) await log({ type: 'resume' }); },
  async stop() {
    if (!(await state()).session) return;
    await log({ type: 'session_stop' });
    serial(() => backup(true)).catch(() => {});
  },
  async toggle() {
    const st = await state();
    if (!st.session) return commands.start();
    return st.session.manualPaused ? commands.resume() : commands.pause();
  },

  async createTask({ name, attachFocused }) {
    const taskId = uid('t');
    const evs = [{ type: 'task_create', taskId, name: (name || '').trim() || 'Untitled task' }];
    await log(...evs);
    if (attachFocused) await commands.attachTab({ taskId });
    return { taskId };
  },
  async renameTask({ taskId, name }) { await log({ type: 'task_rename', taskId, name: name.trim() || 'Untitled task' }); },
  async finishTask({ taskId }) { await log({ type: 'task_finish', taskId }); },
  async reopenTask({ taskId }) { await log({ type: 'task_reopen', taskId }); },
  async switchTask({ taskId }) { await log({ type: 'current', taskId }); },

  async attachTab({ taskId, tabId }) {
    let tab;
    if (tabId == null) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    else tab = await chrome.tabs.get(tabId);
    if (!tab) return { error: 'No tab to attach.' };
    if (!attachable(tab)) return { error: "Chrome's own pages can't be attached." };
    const st = await state();
    const owner = taskForTab(st, tab.id);
    if (owner && owner.id !== taskId) return { error: `This tab is already attached to “${owner.name}”.` };
    if (owner) return {};
    await log({ type: 'attach', taskId, tabId: tab.id, attId: uid('a'), url: tabUrl(tab), title: tab.title || '' });
  },
  async detach({ attId }) { await log({ type: 'detach', attId }); },
  async clearTabs({ taskId }) {
    const t = (await state()).tasks[taskId];
    if (t?.attachments.length) await log(...t.attachments.map((a) => ({ type: 'detach', attId: a.id })));
  },
  async reconnect({ attId, tabId }) {
    const tab = await chrome.tabs.get(tabId);
    const owner = taskForTab(await state(), tabId);
    if (owner) return { error: `That tab is already attached to “${owner.name}”.` };
    await log({ type: 'reconnect', attId, tabId, url: tabUrl(tab) });
  },
  async denyReconnect({ attId, tabId }) {
    const denied = (await chrome.storage.session.get('denied')).denied || {};
    denied[attId] = [...(denied[attId] || []), tabId];
    await chrome.storage.session.set({ denied });
  },
  async focusTab({ tabId }) {
    const tab = await chrome.tabs.get(tabId);
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tabId, { active: true });
  },

  async resolveBreak({ breakId, keep }) { await log({ type: 'break_resolve', breakId, keep: !!keep }); },

  async edit({ ops }) {
    await load();
    const groupId = uid('g');
    const items = ops.map((op) => ({ ...op, groupId, createdAt: Date.now(), undone: false }));
    const keys = await putEdits(items);
    items.forEach((e, i) => (e.id = keys[i]));
    cache.edits.push(...items);
  },
  async undo() {
    await load();
    const live = cache.edits.filter((e) => !e.undone);
    if (!live.length) return { error: 'Nothing to undo.' };
    await setGroupUndone(live[live.length - 1].groupId, true);
  },
  async redo() {
    await load();
    const undone = cache.edits.filter((e) => e.undone).sort((a, b) => (b.undoneAt || 0) - (a.undoneAt || 0));
    if (!undone.length) return { error: 'Nothing to redo.' };
    await setGroupUndone(undone[0].groupId, false);
  },

  async getSettings() { await load(); return cache.settings; },
  async setSettings({ settings }) {
    await load();
    const next = { ...cache.settings, ...settings };
    next.idleSeconds = Math.max(15, Math.round(Number(next.idleSeconds) || DEFAULT_SETTINGS.idleSeconds));
    next.longBreakMinutes = Math.max(1, Number(next.longBreakMinutes) || DEFAULT_SETTINGS.longBreakMinutes);
    await setMeta('settings', next);
    cache.settings = next;
    chrome.idle.setDetectionInterval(next.idleSeconds);
    return next;
  },

  backupNow: () => backup(true),
  async exportAll() {
    await load();
    return envelope({ events: cache.events, edits: cache.edits, meta: await getAllMeta() });
  },
  async restore({ data }) {
    if (data?.app !== APP_ID || !Array.isArray(data.events) || !Array.isArray(data.edits)) return { error: 'This does not look like a Task Tracker backup.' };
    await backup(true).catch(() => {}); // snapshot current data first, just in case
    const meta = { ...(data.meta || {}) };
    delete meta.backupDir;
    delete meta.backupStatus;
    meta.lastAlive = Date.now(); // don't treat the restore as a crash gap
    await replaceAll({ events: data.events, edits: data.edits, meta }, ['backupDir', 'backupStatus']);
    cache = null;
    await init();
  },
};

/** Mark every edit in a group undone (or not), in storage and in the cache. */
async function setGroupUndone(groupId, undone) {
  const undoneAt = undone ? Date.now() : null;
  const group = cache.edits.filter((e) => e.groupId === groupId);
  await putEdits(group.map((e) => ({ ...e, undone, undoneAt })));
  for (const e of group) Object.assign(e, { undone, undoneAt });
}

const READ_ONLY = new Set(['getView', 'getTimeline', 'getSettings', 'exportAll']);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target === 'offscreen') return false;
  const fn = commands[msg?.cmd];
  if (!fn) return false;
  ready
    .then(() => serial(() => fn(msg.args || {})))
    .then(async (res) => {
      if (!READ_ONLY.has(msg.cmd)) await updateBadge();
      sendResponse({ ok: true, result: res ?? null, error: res?.error });
    })
    .catch((e) => {
      console.error('[task-tracker]', msg.cmd, e);
      sendResponse({ ok: false, error: String(e?.message || e) });
    });
  return true;
});

// ---------- chrome listeners (must be registered synchronously) ----------
chrome.tabs.onActivated.addListener(scheduleFocusCheck);
chrome.windows.onFocusChanged.addListener(scheduleFocusCheck);

chrome.tabs.onRemoved.addListener((tabId) => {
  serial(async () => {
    if (isTracked(await state(), tabId)) await log({ type: 'tab_lost', tabId });
  }).then(updateBadge);
  scheduleFocusCheck();
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (!change.url) return;
  serial(async () => {
    const st = await state();
    if (taskForTab(st, tabId)) await log({ type: 'tab_url', tabId, url: change.url, title: tab.title || '' });
  });
});

chrome.tabs.onReplaced.addListener((newTabId, oldTabId) => {
  serial(async () => {
    const st = await state();
    if (isTracked(st, oldTabId) || st.focus.tabId === oldTabId) {
      await log({ type: 'tab_replaced', oldTabId, newTabId });
    }
  });
});

chrome.idle.onStateChanged.addListener((s) => {
  serial(() => handleIdle(s)).then(updateBadge);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'heartbeat') serial(checkGap).then(updateBadge);
  if (alarm.name === 'backup') serial(() => backup(false)).catch(() => {});
});

chrome.commands.onCommand.addListener((cmd) => {
  if (cmd === 'toggle-timer') ready.then(() => serial(commands.toggle)).then(updateBadge);
});

chrome.notifications.onClicked.addListener(() => {
  chrome.action.openPopup?.().catch(() => chrome.tabs.create({ url: chrome.runtime.getURL('src/stats/stats.html') }));
});

chrome.runtime.onInstalled.addListener(() => serial(ensureAlarms));
chrome.runtime.onStartup.addListener(() => serial(ensureAlarms));
