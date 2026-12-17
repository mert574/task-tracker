import { fmtDuration, fmtTime, fmtDateTime, fmtHours, escapeHtml as h } from '../lib/format.js';
import { send, flash, downloadBlob } from '../lib/ui.js';
import { parts, fromParts, dayKey, parseDayKey, startOfWeek, startOfMonth, addDays, addMonths, splitByDay, startOfDay } from '../lib/tz.js';
import { totals } from '../lib/engine.js';

const $ = (id) => document.getElementById(id);
const SLOTS = 8;

const ui = {
  view: localGet('view') || 'week',
  anchor: Date.now(),
  data: null,
  sessionId: null,
};

function localGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

async function load() {
  try {
    ui.data = await send('getTimeline');
  } catch (e) {
    flash(e.message, 'danger');
    return;
  }
  render();
}

async function edit(ops) {
  try {
    await send('edit', { ops });
    flash('');
  } catch (e) {
    flash(e.message, 'danger');
  }
  await load();
}

const tz = () => ui.data.settings.timezone;
const taskName = (id) => ui.data.tasks[id]?.name ?? '(unknown task)';

function range() {
  if (ui.view === 'week') {
    const start = startOfWeek(ui.anchor, tz());
    return { start, end: addDays(start, 7, tz()) };
  }
  const start = startOfMonth(ui.anchor, tz());
  return { start, end: addMonths(start, 1, tz()) };
}

/** Segments clipped to [start,end) and split at day boundaries. */
function pieces(start, end) {
  const out = [];
  for (const s of ui.data.segments) {
    const a = Math.max(s.start, start);
    const b = Math.min(s.end, end);
    if (b <= a) continue;
    for (const p of splitByDay(a, b, tz())) out.push({ ...s, start: p.start, end: p.end, day: p.day });
  }
  return out;
}

/** Colour follows the task everywhere: slot = creation index mod 8. If two visible tasks share a slot, the later one shows as "Other". */
function colorMap(segs) {
  const seen = new Set(segs.map((s) => s.taskId));
  const order = ui.data.taskOrder.filter((id) => seen.has(id));
  for (const id of seen) if (!order.includes(id)) order.push(id);
  const map = {};
  const used = new Set();
  for (const id of order) {
    const slot = Math.max(0, ui.data.taskOrder.indexOf(id)) % SLOTS;
    map[id] = used.has(slot) ? 'var(--other)' : `var(--s${slot + 1})`;
    used.add(slot);
  }
  return { map, order };
}

const toInput = (ts) => fmtDateTime(ts, tz()).replace(' ', 'T');
function fromInput(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v);
  if (!m) return null;
  return fromParts({ year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5] }, tz());
}

function dayLabel(key, opts = { weekday: 'short', day: 'numeric', month: 'short' }) {
  const { year, month, day } = parseDayKey(key);
  return new Date(Date.UTC(year, month - 1, day, 12)).toLocaleDateString(undefined, { ...opts, timeZone: 'UTC' });
}

// ---------------- render ----------------
function render() {
  if (!ui.data) return;
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === ui.view));
  const { start, end } = range();
  const segs = pieces(start, end);
  const colors = colorMap(segs.filter((s) => !s.pending));
  const t = totals(segs);
  const days = new Set(segs.filter((s) => !s.pending).map((s) => s.day));

  if (ui.view === 'week') {
    const last = addDays(end, -1, tz());
    $('rangeLabel').textContent = `${dayLabel(dayKey(start, tz()), { day: 'numeric', month: 'short' })}–${dayLabel(dayKey(last, tz()), { day: 'numeric', month: 'short', year: 'numeric' })}`;
  } else {
    const p = parts(start, tz());
    $('rangeLabel').textContent = new Date(Date.UTC(p.year, p.month - 1, 15)).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  }

  $('kpis').innerHTML = [
    kpi(fmtDuration(t.work), `worked (${fmtHours(t.work)} h)`),
    kpi(fmtDuration(t.active), `active (${fmtHours(t.active)} h)`),
    kpi(t.work ? `${Math.round((t.active / t.work) * 100)}%` : '–', 'of work time was active'),
    kpi(String(days.size), days.size ? `day${days.size > 1 ? 's' : ''}, ${fmtDuration(t.work / days.size)} a day on average` : 'days worked'),
    t.pending ? kpi(fmtDuration(t.pending), 'away time to decide on', 'needs') : '',
  ].join('');

  const others = colors.order.filter((id) => colors.map[id] === 'var(--other)');
  $('legend').innerHTML = colors.order.filter((id) => colors.map[id] !== 'var(--other)').map((id) => `<span><i class="sw" style="background:${colors.map[id]}"></i>${h(taskName(id))}</span>`).join('')
    + (others.length ? `<span title="${h(others.map(taskName).join(', '))}"><i class="sw" style="background:var(--other)"></i>Other (${others.length})</span>` : '')
    + `<span><i class="sw faded" style="background:var(--steel)"></i>worked, not active</span>`
    + (t.pending ? `<span><i class="sw pending"></i>undecided</span>` : '');

  $('calTitle').textContent = ui.view === 'week' ? 'Days' : 'Calendar';
  $('calendar').innerHTML = ui.view === 'week' ? weekHtml(start, segs, colors) : monthHtml(start, end, segs, colors);
  $('split').innerHTML = splitHtml(t, colors);
  $('sessions').innerHTML = sessionsHtml(start, end);
  renderDetail(colors);
}

function kpi(value, label, cls = '') {
  return `<div class="fig ${cls}"><div class="v">${value}</div><div class="l">${label}</div></div>`;
}

function weekHtml(start, segs, colors) {
  const H = 3600_000;
  let h0 = 8;
  let h1 = 18;
  for (const s of segs) {
    const ds = startOfDay(s.start, tz());
    h0 = Math.min(h0, Math.floor((s.start - ds) / H));
    h1 = Math.max(h1, Math.ceil((s.end - ds) / H));
  }
  h0 = Math.max(0, h0);
  h1 = Math.min(24, Math.max(h1, h0 + 6));
  const span = (h1 - h0) * H;
  const pct = (ts, ds) => (((ts - ds - h0 * H) / span) * 100).toFixed(3);
  const ticks = [];
  const step = h1 - h0 > 12 ? 3 : 2;
  for (let x = Math.ceil(h0 / step) * step; x <= h1; x += step) ticks.push(x);
  const todayKey = dayKey(Date.now(), tz());
  const ds0 = start;
  let html = `<div class="week"><div></div><div class="axis">${ticks.map((x) => `<span style="left:${pct(ds0 + x * H, ds0)}%">${String(x).padStart(2, '0')}:00</span>`).join('')}</div><div class="tot faint">work / active</div>`;
  for (let i = 0; i < 7; i++) {
    const ds = addDays(start, i, tz());
    const key = dayKey(ds, tz());
    const daySegs = segs.filter((s) => s.day === key);
    const t = totals(daySegs);
    const grid = '<i class="base"></i>' + ticks.map((x) => `<i class="grid" style="left:${pct(ds0 + x * H, ds0)}%"></i>`).join('');
    const blocks = daySegs.map((s) => {
      const left = pct(s.start, ds);
      const width = Math.max(0.15, (((s.end - s.start) / span) * 100)).toFixed(3);
      const cls = s.pending ? 'pending' : s.active ? '' : 'faded';
      return `<div class="blk ${cls}" style="left:${left}%;width:${width}%;background:${colors.map[s.taskId] || 'var(--other)'}"
        data-session="${s.sessionId}" data-tip="${h(tipText(s))}"></div>`;
    }).join('');
    html += `<div class="dayl ${key === todayKey ? 'today' : ''}">${dayLabel(key)}</div>
      <div class="lane">${grid}${blocks}</div>
      <div class="tot">${t.work ? `${fmtDuration(t.work)} <span class="a">/ ${fmtDuration(t.active)}</span>` : '<span class="a">–</span>'}</div>`;
  }
  return html + '</div>';
}

function tipText(s) {
  const state = s.pending ? 'away, undecided' : s.active ? 'active' : 'work, not active';
  return `${taskName(s.taskId)}\n${fmtTime(s.start, tz())}–${fmtTime(s.end, tz())}, ${fmtDuration(s.end - s.start)}\n${state}`;
}

function monthHtml(start, end, segs, colors) {
  const gridStart = startOfWeek(start, tz());
  const todayKey = dayKey(Date.now(), tz());
  const monthNum = parts(start, tz()).month;
  let html = '<div class="month">';
  for (let i = 0; i < 7; i++) html += `<div class="dow">${dayLabel(dayKey(addDays(gridStart, i, tz()), tz()), { weekday: 'short' })}</div>`;
  for (let i = 0; i < 42; i++) {
    const ds = addDays(gridStart, i, tz());
    if (i % 7 === 0 && ds >= end) break;
    const key = dayKey(ds, tz());
    const inMonth = parts(ds, tz()).month === monthNum;
    const daySegs = segs.filter((s) => s.day === key && !s.pending);
    const t = totals(daySegs);
    const stack = colors.order
      .filter((id) => t.byTask[id])
      .map((id) => `<span style="flex:${t.byTask[id].work};background:${colors.map[id]}" title="${h(taskName(id))}: ${fmtDuration(t.byTask[id].work)}"></span>`)
      .join('');
    html += `<div class="cell ${inMonth ? '' : 'out'} ${key === todayKey ? 'today' : ''}" data-day="${ds}">
      <div class="d">${parseDayKey(key).day}</div>
      ${t.work ? `<div class="w">${fmtDuration(t.work)}</div><div class="a">${fmtDuration(t.active)} active</div>` : ''}
      <div class="stack">${stack}</div></div>`;
  }
  return html + '</div>';
}

function splitHtml(t, colors) {
  const rows = Object.entries(t.byTask).sort((a, b) => b[1].work - a[1].work);
  if (!rows.length) return '<div class="empty">No tracked time in this range.</div>';
  const max = rows[0][1].work;
  const openTasks = ui.data.taskOrder.map((id) => ui.data.tasks[id]);
  return `<table><thead><tr><th>Task</th><th class="n">Worked</th><th class="n">Active</th><th class="n">Share</th><th></th><th></th></tr></thead><tbody>
    ${rows.map(([id, v]) => `<tr>
      <td><span class="row"><i class="dot" style="background:${colors.map[id]}"></i><span class="ellipsis">${h(taskName(id))}</span>${ui.data.tasks[id]?.status === 'finished' ? '<span class="tag">finished</span>' : ''}</span></td>
      <td class="n">${fmtDuration(v.work)}</td>
      <td class="n">${fmtDuration(v.active)}</td>
      <td class="n">${Math.round((v.work / t.work) * 100)}%</td>
      <td style="width:28%"><div class="bar" title="solid = active, faded = work"><span class="faded" style="width:${(v.work / max) * 100}%;background:${colors.map[id]}"></span><span class="act" style="width:${(v.active / max) * 100}%;background:${colors.map[id]}"></span></div></td>
      <td><select data-merge="${id}" title="Move all of this task's time into another task">
        <option value="">Merge into…</option>
        ${openTasks.filter((x) => x.id !== id).map((x) => `<option value="${x.id}">${h(x.name)}</option>`).join('')}
      </select></td>
    </tr>`).join('')}
    <tr class="total"><td>Total</td><td class="n">${fmtDuration(t.work)}</td><td class="n">${fmtDuration(t.active)}</td><td></td><td></td><td></td></tr>
  </tbody></table>`;
}

function sessionsInRange(start, end) {
  const now = ui.data.now;
  return ui.data.sessions.filter((s) => s.start < end && (s.end ?? now) > start).sort((a, b) => b.start - a.start);
}

function sessionsHtml(start, end) {
  const list = sessionsInRange(start, end);
  if (!list.length) return '<div class="empty">No sessions in this range.</div>';
  return `<table><thead><tr><th>Date</th><th>Time</th><th class="n">Worked</th><th class="n">Active</th><th>Tasks</th></tr></thead><tbody>
    ${list.map((s) => {
      const t = s.totals;
      const names = Object.keys(t.byTask).map(taskName);
      const endTs = s.end ?? ui.data.now;
      return `<tr class="click ${ui.sessionId === s.id ? 'sel' : ''}" data-session="${s.id}">
        <td>${dayLabel(dayKey(s.start, tz()))}</td>
        <td>${fmtTime(s.start, tz())}–${s.end == null ? 'now' : fmtTime(endTs, tz())}</td>
        <td class="n">${fmtDuration(t.work)}</td>
        <td class="n">${fmtDuration(t.active)}</td>
        <td class="ellipsis" style="max-width:220px" title="${h(names.join(', '))}">${h(names.join(', ')) || '<span class="faint">–</span>'}${t.pending ? ' <span class="tag alert-text">away time to decide</span>' : ''}</td>
      </tr>`;
    }).join('')}
  </tbody></table>`;
}

function renderDetail(colors) {
  const s = ui.data.sessions.find((x) => x.id === ui.sessionId);
  $('detailCard').hidden = !s;
  if (!s) return;
  const own = ui.data.segments.filter((x) => x.sessionId === s.id);
  const t = s.totals;
  $('detailTitle').textContent = `${dayLabel(dayKey(s.start, tz()), { weekday: 'long', day: 'numeric', month: 'long' })}${s.manual ? ' (added by hand)' : ''}`;
  const tasks = ui.data.taskOrder.map((id) => ui.data.tasks[id]);
  const opts = (sel) => tasks.map((x) => `<option value="${x.id}" ${x.id === sel ? 'selected' : ''}>${h(x.name)}${x.status === 'finished' ? ' (finished)' : ''}</option>`).join('');
  const breaks = ui.data.pendingBreaks.filter((b) => b.sessionIds.includes(s.id));
  const blocks = toBlocks(own);
  $('detail').innerHTML = `
    <p class="summary">${fmtDuration(t.work)} worked, ${fmtDuration(t.active)} active${t.pending ? `, ${fmtDuration(t.pending)} away time to decide on` : ''}.
      Edits are stored separately from what was recorded, and Undo reverses them.</p>
    ${breaks.map((b) => `<div class="alert danger">You were away for ${fmtDuration(b.duration)}, from ${fmtTime(b.start, tz())} to ${fmtTime(b.end, tz())}. Count it as work?
      <div class="actions"><button data-break="${b.id}" data-keep="0" class="primary">Don't count it</button><button data-break="${b.id}" data-keep="1">Count it</button></div></div>`).join('')}
    <table class="edit"><thead><tr><th></th><th>Start</th><th>End</th><th class="n">Length</th><th class="n">Active</th><th>Task</th><th></th></tr></thead><tbody>
    ${blocks.map((x, i) => `<tr data-i="${i}">
      <td><i class="dot" style="background:${x.pending ? 'var(--alert)' : colors.map[x.taskId] || 'var(--other)'}"></i></td>
      <td><input type="datetime-local" data-f="start" value="${toInput(x.start)}" ${x.open ? 'disabled' : ''}></td>
      <td><input type="datetime-local" data-f="end" value="${toInput(x.end)}" ${x.open ? 'disabled title="Still running"' : ''}></td>
      <td class="n">${fmtDuration(x.end - x.start)}</td>
      <td class="n">${x.pending ? '<span class="alert-text">away, decide above</span>' : `${fmtDuration(x.active)} <select data-f="active" title="Change active time for this block" ${x.open ? 'disabled' : ''}><option value=""></option><option value="all">Mark all active</option><option value="none">Mark none active</option></select>`}</td>
      <td><select data-f="task" ${x.open ? 'disabled' : ''}>${opts(x.taskId)}</select></td>
      <td>${x.open ? '<span class="faint">running</span>' : '<button class="icon" data-f="delete" title="Delete this time">✕</button>'}</td>
    </tr>`).join('') || '<tr><td colspan="7" class="empty">No time in this session.</td></tr>'}
    </tbody></table>
    <div class="foot">
      <button id="addSeg">Add time</button>
      <div class="grow"></div>
      ${s.end != null ? '<button id="delSession" class="danger">Delete session</button>' : ''}
    </div>`;
  ui.detailSegs = blocks;
}

/** Consecutive time on the same task (active and not-active pieces together) as one editable block. */
function toBlocks(segs) {
  const out = [];
  for (const s of segs) {
    const b = out[out.length - 1];
    if (b && b.end === s.start && b.taskId === s.taskId && !!b.pending === !!s.pending) {
      b.end = s.end;
      b.segs.push(s);
      if (s.active) b.active += s.end - s.start;
      if (s.open) b.open = true;
    } else {
      out.push({ sessionId: s.sessionId, start: s.start, end: s.end, taskId: s.taskId, pending: !!s.pending, open: !!s.open, active: s.active ? s.end - s.start : 0, segs: [s] });
    }
  }
  return out.filter((b) => b.open || b.end - b.start >= 5000); // hide sub-5s slivers
}

// ---------------- CSV ----------------
function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function download(name, rows) {
  downloadBlob(name, new Blob([rows.map((r) => r.map(csvCell).join(',')).join('\n')], { type: 'text/csv' }));
}
function rangeName() {
  const { start, end } = range();
  return `${dayKey(start, tz())}_to_${dayKey(addDays(end, -1, tz()), tz())}`;
}

$('csvSegments').onclick = () => {
  const { start, end } = range();
  const rows = [['date', 'session', 'task', 'start', 'end', 'minutes', 'active']];
  for (const s of pieces(start, end)) {
    if (s.pending) continue;
    rows.push([s.day, s.sessionId, taskName(s.taskId), fmtDateTime(s.start, tz()), fmtDateTime(s.end, tz()), ((s.end - s.start) / 60000).toFixed(2), s.active ? 'yes' : 'no']);
  }
  download(`task-tracker-segments_${rangeName()}.csv`, rows);
};

$('csvSummary').onclick = () => {
  const { start, end } = range();
  const segs = pieces(start, end).filter((s) => !s.pending);
  const rows = [['date', 'task', 'work_hours', 'active_hours', 'work_minutes', 'active_minutes']];
  const nums = (v) => [fmtHours(v.work), fmtHours(v.active), (v.work / 60000).toFixed(1), (v.active / 60000).toFixed(1)];
  const byDay = Map.groupBy(segs, (s) => s.day);
  for (const d of [...byDay.keys()].sort()) {
    for (const [id, v] of Object.entries(totals(byDay.get(d)).byTask)) rows.push([d, taskName(id), ...nums(v)]);
  }
  const t = totals(segs);
  for (const [id, v] of Object.entries(t.byTask)) rows.push(['TOTAL', taskName(id), ...nums(v)]);
  rows.push(['TOTAL', 'ALL TASKS', ...nums(t)]);
  download(`task-tracker-summary_${rangeName()}.csv`, rows);
};

// ---------------- events ----------------
document.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => {
  ui.view = b.dataset.view;
  localSet('view', ui.view);
  render();
}));
document.querySelectorAll('[data-nav]').forEach((b) => (b.onclick = () => {
  const n = Number(b.dataset.nav);
  if (n === 0) ui.anchor = Date.now();
  else ui.anchor = ui.view === 'week' ? addDays(startOfWeek(ui.anchor, tz()), 7 * n, tz()) : addMonths(ui.anchor, n, tz());
  render();
}));
for (const cmd of ['undo', 'redo']) {
  $(cmd).onclick = async () => {
    try { await send(cmd); flash(''); } catch (e) { flash(e.message); }
    load();
  };
}
$('closeDetail').onclick = () => { ui.sessionId = null; render(); };

$('addSession').onclick = async () => {
  const task = ui.data.taskOrder.map((id) => ui.data.tasks[id]).reverse().find((t) => t.status === 'open') || ui.data.tasks[ui.data.taskOrder.at(-1)];
  if (!task) return flash('Create a task in the popup first.');
  const { start } = range();
  const base = Math.min(Date.now(), Math.max(start, startOfDay(Date.now(), tz())));
  const s0 = startOfDay(base, tz()) + 9 * 3600_000;
  const sessionId = `m_${Date.now().toString(36)}`;
  await edit([
    { kind: 'session_add', sessionId, start: s0, end: s0 + 3600_000 },
    { kind: 'paint', sessionId, start: s0, end: s0 + 3600_000, value: { taskId: task.id, active: false } },
  ]);
  ui.sessionId = sessionId;
  render();
  flash('Added a 1-hour session at 09:00. Adjust its times and task below.', 'info');
};

document.addEventListener('click', async (e) => {
  const merge = e.target.closest('[data-merge]');
  if (merge) return;
  const blk = e.target.closest('[data-session]');
  if (blk) {
    ui.sessionId = blk.dataset.session;
    render();
    $('detailCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  const cell = e.target.closest('[data-day]');
  if (cell) {
    ui.anchor = Number(cell.dataset.day);
    ui.view = 'week';
    localSet('view', ui.view);
    render();
    return;
  }
  const br = e.target.closest('[data-break]');
  if (br) {
    try { await send('resolveBreak', { breakId: br.dataset.break, keep: br.dataset.keep === '1' }); } catch (err) { flash(err.message); }
    return load();
  }
  if (e.target.id === 'addSeg') {
    const s = ui.data.sessions.find((x) => x.id === ui.sessionId);
    const own = ui.detailSegs || [];
    const from = own.length ? own[own.length - 1].end : s.start;
    const last = own[own.length - 1];
    const taskId = last?.taskId || ui.data.taskOrder.at(-1);
    if (!taskId) return flash('Create a task first.');
    return edit([{ kind: 'paint', sessionId: s.id, start: from, end: from + 30 * 60_000, value: { taskId, active: false } }]);
  }
  if (e.target.id === 'delSession') {
    if (!confirm('Delete this whole session? You can undo this.')) return;
    const id = ui.sessionId;
    ui.sessionId = null;
    return edit([{ kind: 'session_delete', sessionId: id }]);
  }
  const del = e.target.closest('[data-f="delete"]');
  if (del) {
    const x = ui.detailSegs[Number(del.closest('tr').dataset.i)];
    return edit([{ kind: 'paint', sessionId: x.sessionId, start: x.start, end: x.end, value: null }]);
  }
});

document.addEventListener('change', (e) => {
  const merge = e.target.closest('[data-merge]');
  if (merge && merge.value) {
    const from = merge.dataset.merge;
    const into = merge.value;
    if (!confirm(`Move all time from “${taskName(from)}” into “${taskName(into)}”? You can undo this.`)) {
      merge.value = '';
      return;
    }
    return edit([{ kind: 'merge', from, into }]);
  }
  const tr = e.target.closest('#detail tr[data-i]');
  if (!tr) return;
  const x = ui.detailSegs[Number(tr.dataset.i)];
  const f = e.target.dataset.f;
  const paint = (start, end, value) => ({ kind: 'paint', sessionId: x.sessionId, start, end, value });
  if (f === 'task') return edit(x.segs.map((p) => paint(p.start, p.end, { taskId: e.target.value, active: p.active })));
  if (f === 'active' && e.target.value) return edit([paint(x.start, x.end, { taskId: x.taskId, active: e.target.value === 'all' })]);
  if (f === 'start' || f === 'end') {
    const v = fromInput(e.target.value);
    if (v == null) return;
    const ns = f === 'start' ? v : x.start;
    const ne = f === 'end' ? v : x.end;
    if (ne <= ns) {
      flash('End must be after start.');
      return render();
    }
    if (ne > Date.now()) {
      flash("Can't add time in the future.");
      return render();
    }
    // Shrinking removes time; extending adds work time (not active) on this task.
    const ops = [];
    if (ns > x.start) ops.push(paint(x.start, ns, null));
    if (ns < x.start) ops.push(paint(ns, x.start, { taskId: x.taskId, active: false }));
    if (ne < x.end) ops.push(paint(ne, x.end, null));
    if (ne > x.end) ops.push(paint(x.end, ne, { taskId: x.taskId, active: false }));
    return edit(ops);
  }
});

// tooltip
const tip = $('tip');
document.addEventListener('mousemove', (e) => {
  const el = e.target.closest('[data-tip]');
  if (!el) { tip.hidden = true; return; }
  tip.textContent = el.dataset.tip;
  tip.hidden = false;
  const x = Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 8);
  tip.style.left = `${x}px`;
  tip.style.top = `${e.clientY + 14}px`;
});

load();
setInterval(() => {
  // Keep the running session fresh, but never clobber an edit in progress.
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) return;
  load();
}, 30_000);
