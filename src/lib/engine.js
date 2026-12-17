// Pure tracking engine. No chrome.* APIs here so it can be unit-tested in node.
//
// The raw event log is the source of truth. `replay` walks it and produces
// the live state plus raw timeline segments. `buildTimeline` applies breaks,
// gaps and user edits on top to get the final, displayable timeline.

/** @typedef {{seq?: number, ts: number, type: string, [k: string]: any}} Event */
/** @typedef {{sessionId: string, start: number, end: number, taskId: string, active: boolean, pending?: boolean, open?: boolean}} Segment */

export function initialState() {
  return {
    session: null, // {id, start, manualPaused}
    currentTaskId: null,
    focus: { chromeFocused: false, windowId: null, tabId: null },
    idle: 'active', // 'active' | 'idle' | 'locked'
    idleSince: null,
    tasks: {}, // id -> {id, name, status, createdAt, finishedAt, attachments: [{id, tabId, url, title}]}
    taskOrder: [],
  };
}

export function openTasks(state) {
  return state.taskOrder.map((id) => state.tasks[id]).filter((t) => t && t.status === 'open');
}

/** Open task that owns a live attachment for this tab, if any. */
export function taskForTab(state, tabId) {
  if (tabId == null) return null;
  for (const t of openTasks(state)) {
    if (t.attachments.some((a) => a.tabId === tabId)) return t;
  }
  return null;
}

/** Whether any task (open or finished) still has a live attachment to this tab. */
export function isTracked(state, tabId) {
  return Object.values(state.tasks).some((t) => t.attachments.some((a) => a.tabId === tabId));
}

export function conflicts(state) {
  const out = [];
  const open = openTasks(state);
  const tabbed = open.filter((t) => t.attachments.length > 0);
  const tabless = open.filter((t) => t.attachments.length === 0);
  if (tabbed.length && tabless.length) {
    out.push({ type: 'mixed', tabbed: tabbed.map((t) => t.id), tabless: tabless.map((t) => t.id) });
  }
  for (const t of tabbed) {
    if (t.attachments.every((a) => a.tabId == null)) out.push({ type: 'tabs_lost', taskId: t.id });
  }
  if (state.session) {
    const cur = state.tasks[state.currentTaskId];
    if (!cur || cur.status !== 'open') out.push({ type: 'no_task' });
  }
  return out;
}

export function isRunning(state) {
  return !!state.session && !state.session.manualPaused && conflicts(state).length === 0;
}

/** Is the user actively working on the current task right now? */
export function isActive(state) {
  if (state.idle !== 'active') return false;
  const cur = state.tasks[state.currentTaskId];
  if (!cur) return false;
  if (cur.attachments.length === 0) return true; // tabless: any system input counts
  const f = state.focus;
  return f.chromeFocused && f.tabId != null && cur.attachments.some((a) => a.tabId === f.tabId);
}

/** What the current instant is attributed to, or null if not counting. */
export function attribution(state) {
  if (!isRunning(state)) return null;
  return { sessionId: state.session.id, taskId: state.currentTaskId, active: isActive(state) };
}

function removeTabEverywhere(state, tabId, exceptTaskId) {
  for (const t of openTasks(state)) {
    if (t.id === exceptTaskId) continue;
    t.attachments = t.attachments.filter((a) => a.tabId !== tabId);
  }
}

function followFocus(state) {
  const f = state.focus;
  if (!f.chromeFocused) return;
  const t = taskForTab(state, f.tabId);
  if (t) state.currentTaskId = t.id;
}

/** Mutates state. */
export function reduce(state, ev) {
  switch (ev.type) {
    case 'session_start':
      state.session = { id: ev.sessionId, start: ev.ts, manualPaused: false };
      followFocus(state);
      break;
    case 'session_stop':
      state.session = null;
      break;
    case 'pause':
      if (state.session) state.session.manualPaused = true;
      break;
    case 'resume':
      if (state.session) state.session.manualPaused = false;
      break;
    case 'focus':
      state.focus = { chromeFocused: !!ev.chromeFocused, windowId: ev.windowId ?? null, tabId: ev.tabId ?? null };
      followFocus(state);
      break;
    case 'idle':
      if (ev.state !== 'active' && state.idle === 'active') state.idleSince = ev.ts;
      if (ev.state === 'active') state.idleSince = null;
      state.idle = ev.state;
      break;
    case 'task_create':
      state.tasks[ev.taskId] = { id: ev.taskId, name: ev.name, status: 'open', createdAt: ev.ts, finishedAt: null, attachments: [] };
      state.taskOrder.push(ev.taskId);
      break;
    case 'task_rename':
      if (state.tasks[ev.taskId]) state.tasks[ev.taskId].name = ev.name;
      break;
    case 'task_finish': {
      const t = state.tasks[ev.taskId];
      if (!t) break;
      t.status = 'finished';
      t.finishedAt = ev.ts;
      if (state.currentTaskId === t.id) {
        state.currentTaskId = null;
        followFocus(state);
      }
      break;
    }
    case 'task_reopen': {
      const t = state.tasks[ev.taskId];
      if (!t) break;
      // Tabs taken over by other open tasks meanwhile are dropped.
      t.attachments = t.attachments.filter((a) => a.tabId == null || !taskForTab(state, a.tabId));
      t.status = 'open';
      t.finishedAt = null;
      break;
    }
    case 'current':
      if (state.tasks[ev.taskId]) state.currentTaskId = ev.taskId;
      break;
    case 'attach': {
      const t = state.tasks[ev.taskId];
      if (!t) break;
      removeTabEverywhere(state, ev.tabId, t.id);
      t.attachments = t.attachments.filter((a) => a.tabId !== ev.tabId);
      t.attachments.push({ id: ev.attId, tabId: ev.tabId, url: ev.url, title: ev.title || '' });
      if (state.focus.chromeFocused && state.focus.tabId === ev.tabId && t.status === 'open') state.currentTaskId = t.id;
      break;
    }
    case 'detach':
      for (const id of state.taskOrder) {
        const t = state.tasks[id];
        t.attachments = t.attachments.filter((a) => a.id !== ev.attId);
      }
      break;
    case 'tab_lost':
      for (const id of state.taskOrder) {
        for (const a of state.tasks[id].attachments) if (a.tabId === ev.tabId) a.tabId = null;
      }
      break;
    case 'tab_url':
      for (const t of openTasks(state)) {
        for (const a of t.attachments) {
          if (a.tabId === ev.tabId) {
            a.url = ev.url;
            if (ev.title) a.title = ev.title;
          }
        }
      }
      break;
    case 'tab_replaced':
      for (const id of state.taskOrder) {
        for (const a of state.tasks[id].attachments) if (a.tabId === ev.oldTabId) a.tabId = ev.newTabId;
      }
      if (state.focus.tabId === ev.oldTabId) state.focus.tabId = ev.newTabId;
      break;
    case 'reconnect': {
      for (const id of state.taskOrder) {
        const t = state.tasks[id];
        const a = t.attachments.find((x) => x.id === ev.attId);
        if (!a) continue;
        removeTabEverywhere(state, ev.tabId, t.id);
        t.attachments = t.attachments.filter((x) => x === a || x.tabId !== ev.tabId);
        a.tabId = ev.tabId;
        if (ev.url) a.url = ev.url;
        if (t.status === 'open' && state.focus.chromeFocused && state.focus.tabId === ev.tabId) state.currentTaskId = t.id;
      }
      break;
    }
    // 'break', 'break_resolve', 'gap' only affect the timeline post-processing.
  }
  return state;
}

export function sortEvents(events) {
  return [...events].sort((a, b) => a.ts - b.ts || (a.seq ?? 0) - (b.seq ?? 0));
}

function sameAttr(a, b) {
  return a.sessionId === b.sessionId && a.taskId === b.taskId && a.active === b.active && !!a.pending === !!b.pending;
}

export function mergeAdjacent(segs) {
  const out = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    if (last && last.end === s.start && sameAttr(last, s)) {
      last.end = s.end;
      if (s.open) last.open = true;
    } else out.push({ ...s });
  }
  return out;
}

/**
 * Walk the event log.
 * @param {Event[]} events
 * @param {number} now
 */
export function replay(events, now) {
  const state = initialState();
  const sessions = [];
  const segments = [];
  const breaks = [];
  const resolutions = {};
  const gaps = [];
  let prevT = null;
  let cur = null;
  for (const ev of sortEvents(events)) {
    if (cur && ev.ts > prevT) segments.push({ ...cur, start: prevT, end: ev.ts });
    reduce(state, ev);
    if (ev.type === 'session_start') sessions.push({ id: ev.sessionId, start: ev.ts, end: null });
    else if (ev.type === 'session_stop') {
      const s = sessions[sessions.length - 1];
      if (s && s.end == null) s.end = ev.ts;
    } else if (ev.type === 'break') breaks.push({ id: ev.breakId, start: ev.start, end: ev.end, kind: ev.kind });
    else if (ev.type === 'break_resolve') resolutions[ev.breakId] = !!ev.keep;
    else if (ev.type === 'gap') gaps.push({ start: ev.start, end: ev.end });
    prevT = ev.ts;
    cur = attribution(state);
  }
  if (cur && now > prevT) segments.push({ ...cur, start: prevT, end: now, open: true });
  return { state, sessions, segments: mergeAdjacent(segments), breaks, resolutions, gaps };
}

/** Group overlapping breaks; a group is identified by its first member's id. */
export function groupBreaks(breaks, resolutions) {
  const sorted = [...breaks].sort((a, b) => a.start - b.start);
  const groups = [];
  for (const b of sorted) {
    const g = groups[groups.length - 1];
    if (g && b.start <= g.end) {
      g.end = Math.max(g.end, b.end);
      g.members.push(b.id);
    } else groups.push({ id: b.id, start: b.start, end: b.end, members: [b.id] });
  }
  for (const g of groups) {
    g.resolution = null; // null = pending, true = keep, false = drop
    for (const id of g.members) if (id in resolutions) g.resolution = resolutions[id];
  }
  return groups;
}

/** Split segments at range boundaries and transform pieces inside each range. fn returns a segment or null. */
export function transformRanges(segs, ranges, fn) {
  let out = segs;
  for (const r of ranges) {
    const next = [];
    for (const s of out) {
      if (s.end <= r.start || s.start >= r.end) {
        next.push(s);
        continue;
      }
      if (s.start < r.start) next.push({ ...s, end: r.start, open: false });
      const inner = fn({ ...s, start: Math.max(s.start, r.start), end: Math.min(s.end, r.end), open: s.open && s.end <= r.end }, r);
      if (inner) next.push(inner);
      if (s.end > r.end) next.push({ ...s, start: r.end });
    }
    out = next;
  }
  return out;
}

/**
 * Apply gaps, breaks and edits.
 * Edit ops (applied in order, skipping undone):
 *  {kind:'paint', sessionId, start, end, value: {taskId, active} | null}
 *  {kind:'merge', from, into}
 *  {kind:'session_add', sessionId, start, end}
 *  {kind:'session_delete', sessionId}
 */
export function buildTimeline(r, edits = []) {
  let segs = r.segments.map((s) => ({ ...s }));
  // Short gaps (process asleep/dead but below the long-break threshold): count as work, not active.
  segs = transformRanges(segs, r.gaps, (s) => ({ ...s, active: false }));
  const groups = groupBreaks(r.breaks, r.resolutions);
  segs = transformRanges(segs, groups, (s, g) => {
    if (g.resolution === false) return null;
    if (g.resolution === true) return { ...s, active: false };
    return { ...s, active: false, pending: true, breakId: g.id };
  });
  let sessions = r.sessions.map((s) => ({ ...s }));
  const merges = {};
  for (const op of edits) {
    if (op.undone) continue;
    if (op.kind === 'paint') {
      segs = transformRanges(segs, [{ start: op.start, end: op.end }], () => null);
      if (op.value) segs.push({ sessionId: op.sessionId, start: op.start, end: op.end, taskId: op.value.taskId, active: !!op.value.active });
      segs.sort((a, b) => a.start - b.start);
    } else if (op.kind === 'merge') {
      merges[op.from] = op.into;
    } else if (op.kind === 'session_add') {
      sessions.push({ id: op.sessionId, start: op.start, end: op.end, manual: true });
    } else if (op.kind === 'session_delete') {
      sessions = sessions.filter((s) => s.id !== op.sessionId);
      segs = segs.filter((s) => s.sessionId !== op.sessionId);
    }
  }
  const resolve = (id) => {
    const seen = new Set();
    while (merges[id] && !seen.has(id)) {
      seen.add(id);
      id = merges[id];
    }
    return id;
  };
  segs = segs.map((s) => ({ ...s, taskId: resolve(s.taskId) }));
  segs.sort((a, b) => a.start - b.start);
  segs = mergeAdjacent(segs);
  // One pass to group segments by session and by pending break.
  const bySession = new Map();
  const byBreak = new Map();
  for (const x of segs) {
    if (!bySession.has(x.sessionId)) bySession.set(x.sessionId, []);
    bySession.get(x.sessionId).push(x);
    if (x.breakId) {
      const b = byBreak.get(x.breakId) || { duration: 0, sessionIds: new Set() };
      b.duration += x.end - x.start;
      b.sessionIds.add(x.sessionId);
      byBreak.set(x.breakId, b);
    }
  }
  // Session bounds follow their segments after edits; totals are precomputed per session.
  for (const s of sessions) {
    const own = bySession.get(s.id) || [];
    if (own.length) {
      s.start = Math.min(s.start, own[0].start);
      if (s.end != null) s.end = own.reduce((m, x) => Math.max(m, x.end), s.end);
    }
    s.totals = totals(own);
  }
  sessions.sort((a, b) => a.start - b.start);
  const pendingBreaks = groups
    .filter((g) => g.resolution === null && byBreak.has(g.id))
    .map((g) => ({ ...g, duration: byBreak.get(g.id).duration, sessionIds: [...byBreak.get(g.id).sessionIds] }))
    .filter((g) => g.duration > 0);
  return { sessions, segments: segs, pendingBreaks };
}

/** Sum work/active per task over segments clipped to [from, to). Pending time is reported separately. */
export function totals(segs, from = -Infinity, to = Infinity) {
  const out = { work: 0, active: 0, pending: 0, byTask: {} };
  for (const s of segs) {
    const a = Math.max(s.start, from);
    const b = Math.min(s.end, to);
    if (b <= a) continue;
    const d = b - a;
    if (s.pending) {
      out.pending += d;
      continue;
    }
    const t = (out.byTask[s.taskId] ||= { work: 0, active: 0 });
    out.work += d;
    t.work += d;
    if (s.active) {
      out.active += d;
      t.active += d;
    }
  }
  return out;
}
