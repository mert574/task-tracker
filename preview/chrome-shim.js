// Fake `chrome` extension API backed by a simulated browser (two windows with tabs).
// Loaded as a classic script in the preview host page, before the real background.js.
(function () {
  const LS_BROWSER = 'preview.browser';
  const LS_CLOCK = 'preview.clockOffset';
  const SS_SESSION = 'preview.storageSession';

  // ---------- clock (skip-ahead support) ----------
  const realNow = Date.now.bind(Date);
  window.__clock = { offset: Number(localStorage.getItem(LS_CLOCK) || 0) };
  Date.now = () => realNow() + window.__clock.offset;
  window.__skip = (ms) => {
    window.__clock.offset += ms;
    localStorage.setItem(LS_CLOCK, String(window.__clock.offset));
  };

  // ---------- simulated browser ----------
  const defaultBrowser = () => ({
    nextId: 101,
    windows: [
      { id: 1, activeTabId: 101, tabs: [{ id: 101, url: 'https://mail.example.com/inbox', title: 'Inbox – Mail' }] },
      { id: 2, activeTabId: 102, tabs: [{ id: 102, url: 'https://news.example.com/', title: 'News' }] },
    ],
    focusedWindowId: 1,
    lastFocusedWindowId: 1,
    idle: 'active',
  });
  let B;
  try { B = JSON.parse(localStorage.getItem(LS_BROWSER)) || defaultBrowser(); } catch { B = defaultBrowser(); }
  B.nextId = Math.max(B.nextId, ...B.windows.flatMap((w) => w.tabs.map((t) => t.id))) + 1;
  const save = () => localStorage.setItem(LS_BROWSER, JSON.stringify(B));
  save();

  const ev = () => {
    const ls = [];
    return { addListener: (f) => ls.push(f), removeListener: (f) => ls.splice(ls.indexOf(f), 1), hasListener: (f) => ls.includes(f), _fire: (...a) => ls.forEach((f) => { try { f(...a); } catch (e) { console.error(e); } }), _ls: ls };
  };
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const findTab = (id) => {
    for (const w of B.windows) { const t = w.tabs.find((x) => x.id === id); if (t) return { w, t }; }
    return null;
  };
  const tabObj = (w, t) => ({ ...t, windowId: w.id, active: w.activeTabId === t.id });

  const listeners = {
    onActivated: ev(), onRemoved: ev(), onUpdated: ev(), onReplaced: ev(), onFocusChanged: ev(),
    onIdle: ev(), onAlarm: ev(), onMessage: ev(), onInstalled: ev(), onStartup: ev(), onCommand: ev(), onNotifClicked: ev(),
  };
  const hooks = { onChange: () => {}, onBadge: () => {}, onNotify: () => {}, openPage: () => {} };

  let session = {};
  try { session = JSON.parse(sessionStorage.getItem(SS_SESSION)) || {}; } catch {}
  const saveSession = () => sessionStorage.setItem(SS_SESSION, JSON.stringify(session));

  const extBase = location.origin + '/';
  const badge = { text: '', color: '#6b7280', title: 'Task Tracker' };
  const alarms = {};

  const chrome = {
    runtime: {
      id: 'preview',
      getURL: (p) => extBase + p.replace(/^\//, ''),
      getContexts: async () => [],
      onMessage: listeners.onMessage,
      onInstalled: listeners.onInstalled,
      onStartup: listeners.onStartup,
      openOptionsPage: async () => hooks.openPage('options'),
      sendMessage: (msg) => new Promise((resolve) => {
        msg = clone(msg);
        let done = false;
        const reply = (v) => { if (!done) { done = true; resolve(clone(v)); } };
        let async = false;
        for (const f of listeners.onMessage._ls) if (f(msg, { id: 'preview' }, reply) === true) async = true;
        if (msg?.target === 'offscreen') reply({ ok: false, error: 'Backups are not available in the browser preview.' });
        else if (!async) reply(undefined);
      }),
    },
    tabs: {
      onActivated: listeners.onActivated,
      onRemoved: listeners.onRemoved,
      onUpdated: listeners.onUpdated,
      onReplaced: listeners.onReplaced,
      get: async (id) => {
        const f = findTab(id);
        if (!f) throw new Error(`No tab with id: ${id}.`);
        return tabObj(f.w, f.t);
      },
      query: async (q = {}) => {
        let out = B.windows.flatMap((w) => w.tabs.map((t) => tabObj(w, t)));
        if (q.active) out = out.filter((t) => t.active);
        if (q.lastFocusedWindow || q.currentWindow) out = out.filter((t) => t.windowId === B.lastFocusedWindowId);
        return out;
      },
      create: async ({ url }) => {
        if (url.startsWith(extBase)) {
          const p = url.slice(extBase.length);
          hooks.openPage(p.includes('stats') ? 'stats' : p.includes('options') ? 'options' : 'popup');
          return {};
        }
        return sim.addTab(B.lastFocusedWindowId, url, url);
      },
      update: async (id, props) => { if (props.active) sim.focusTab(id); return chrome.tabs.get(id); },
    },
    windows: {
      onFocusChanged: listeners.onFocusChanged,
      WINDOW_ID_NONE: -1,
      getLastFocused: async () => {
        const w = B.windows.find((x) => x.id === B.lastFocusedWindowId) || B.windows[0];
        return { id: w.id, focused: B.focusedWindowId === w.id, type: 'normal', tabs: w.tabs.map((t) => tabObj(w, t)) };
      },
      update: async (id, props) => { if (props.focused) sim.focusWindow(id); },
    },
    idle: {
      onStateChanged: listeners.onIdle,
      setDetectionInterval: () => {},
      queryState: async () => B.idle,
    },
    alarms: {
      onAlarm: listeners.onAlarm,
      get: async (name) => (alarms[name] ? { name } : undefined),
      create: (name, { periodInMinutes }) => {
        clearInterval(alarms[name]);
        alarms[name] = setInterval(() => listeners.onAlarm._fire({ name }), periodInMinutes * 60_000);
      },
    },
    storage: {
      session: {
        get: async (k) => (typeof k === 'string' ? { [k]: clone(session[k]) } : clone(session)),
        set: async (o) => { Object.assign(session, clone(o)); saveSession(); },
      },
    },
    action: {
      setBadgeText: async ({ text }) => { badge.text = text; hooks.onBadge(badge); },
      setBadgeBackgroundColor: async ({ color }) => { badge.color = color; hooks.onBadge(badge); },
      setTitle: async ({ title }) => { badge.title = title; hooks.onBadge(badge); },
      openPopup: async () => hooks.openPage('popup'),
    },
    offscreen: { createDocument: async () => {} },
    commands: { onCommand: listeners.onCommand },
    notifications: {
      create: (id, opts) => hooks.onNotify(opts),
      onClicked: listeners.onNotifClicked,
    },
  };

  // ---------- simulator controls ----------
  const changed = () => { save(); hooks.onChange(); };
  const sim = {
    state: () => B,
    hooks,
    badge,
    focusTab(id) {
      const f = findTab(id);
      if (!f) return;
      const tabChanged = f.w.activeTabId !== id;
      const winChanged = B.focusedWindowId !== f.w.id;
      f.w.activeTabId = id;
      B.focusedWindowId = f.w.id;
      B.lastFocusedWindowId = f.w.id;
      if (tabChanged) listeners.onActivated._fire({ tabId: id, windowId: f.w.id });
      if (winChanged) listeners.onFocusChanged._fire(f.w.id);
      changed();
    },
    focusWindow(wid) {
      const w = B.windows.find((x) => x.id === wid);
      if (w) sim.focusTab(w.activeTabId);
    },
    leaveChrome() {
      if (B.focusedWindowId == null) return;
      B.focusedWindowId = null;
      listeners.onFocusChanged._fire(-1);
      changed();
    },
    addTab(wid, url, title) {
      const w = B.windows.find((x) => x.id === wid) || B.windows[0];
      const t = { id: B.nextId++, url, title: title || url };
      w.tabs.push(t);
      changed();
      sim.focusTab(t.id);
      return tabObj(w, t);
    },
    closeTab(id) {
      const f = findTab(id);
      if (!f) return;
      const i = f.w.tabs.indexOf(f.t);
      f.w.tabs.splice(i, 1);
      listeners.onRemoved._fire(id, { windowId: f.w.id });
      if (f.w.activeTabId === id && f.w.tabs.length) {
        f.w.activeTabId = f.w.tabs[Math.max(0, i - 1)].id;
        listeners.onActivated._fire({ tabId: f.w.activeTabId, windowId: f.w.id });
      }
      changed();
    },
    navigate(id, url, title) {
      const f = findTab(id);
      if (!f) return;
      f.t.url = url;
      f.t.title = title || url;
      listeners.onUpdated._fire(id, { url }, tabObj(f.w, f.t));
      changed();
    },
    setIdle(s) {
      if (B.idle === s) return;
      B.idle = s;
      listeners.onIdle._fire(s);
      changed();
    },
    command(name) { listeners.onCommand._fire(name); },
    /** Restart Chrome: every tab gets a new id, session storage is wiped, background restarts. */
    restart() {
      for (const w of B.windows) for (const t of w.tabs) {
        const nid = B.nextId++;
        if (w.activeTabId === t.id) w.activeTabId = nid;
        t.id = nid;
      }
      save();
      sessionStorage.removeItem(SS_SESSION);
      location.reload();
    },
    ensureTab(wid, url, title) {
      for (const w of B.windows) { const t = w.tabs.find((x) => x.url === url); if (t) return t.id; }
      const w = B.windows.find((x) => x.id === wid);
      const t = { id: B.nextId++, url, title };
      w.tabs.push(t);
      save();
      return t.id;
    },
    resetBrowser() {
      localStorage.removeItem(LS_BROWSER);
      localStorage.removeItem(LS_CLOCK);
      sessionStorage.removeItem(SS_SESSION);
    },
  };

  window.__fakeChrome = chrome;
  window.chrome = chrome;
  window.__sim = sim;
})();
