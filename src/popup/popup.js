import { fmtDuration, fmtTime, fmtDateTime, escapeHtml as h } from '../lib/format.js';
import { dayKey } from '../lib/tz.js';
import { send } from '../lib/ui.js';

const app = document.getElementById('app');
let view = null;
let fetchedAt = 0;
let error = '';
const expanded = new Set();
let renaming = null;

async function act(cmd, args) {
  error = '';
  try {
    await send(cmd, args);
  } catch (e) {
    error = e.message;
  }
  await refresh(true);
}

async function refresh(force = false) {
  try {
    view = await send('getView');
    fetchedAt = Date.now();
  } catch (e) {
    error = e.message;
  }
  const typing = document.activeElement?.tagName === 'INPUT' && document.activeElement.type === 'text';
  if (force || !typing) render();
  else tick();
}

const taskName = (id) => view.tasks.find((t) => t.id === id)?.name ?? 'a deleted task';

/** Clock digits with dimmed seconds. */
function digits(ms) {
  const full = fmtDuration(ms, { seconds: true });
  const i = full.lastIndexOf(':');
  return `${full.slice(0, i)}<span class="sec">${full.slice(i)}</span>`;
}

function conflictHtml(c) {
  if (c.type === 'mixed') {
    return `<div class="alert warn">Paused. Some open tasks have tabs and some don't. Attach a tab to ${c.tabless.map((id) => `<b>${h(taskName(id))}</b>`).join(', ')}, or finish the tasks you're not using.</div>`;
  }
  if (c.type === 'tabs_lost') {
    return `<div class="alert warn">Paused. <b>${h(taskName(c.taskId))}</b> has no open tab.
      <div class="actions">
        <button data-act="attachTab" data-task="${c.taskId}">Attach this tab</button>
        <button data-act="clearTabs" data-task="${c.taskId}">Track it without a tab</button>
        <button data-act="finishTask" data-task="${c.taskId}">Finish it</button>
      </div></div>`;
  }
  if (c.type === 'no_task') return `<div class="alert warn">Paused. Click the task you're working on to continue.</div>`;
  return '';
}

function breakHtml(b) {
  const tz = view.settings.timezone;
  const from = dayKey(b.start, tz) === dayKey(view.now, tz) ? fmtTime(b.start, tz) : fmtDateTime(b.start, tz);
  return `<div class="alert danger">
    You were away for ${fmtDuration(b.duration)}, from ${from} to ${fmtTime(b.end, tz)}. Count it as work?
    <div class="actions">
      <button data-act="resolveBreak" data-break="${b.id}" data-keep="0" class="primary">Don't count it</button>
      <button data-act="resolveBreak" data-break="${b.id}" data-keep="1">Count it</button>
    </div></div>`;
}

function suggestionHtml(s) {
  return `<div class="alert info">Is <span title="${h(s.url)}">“${h(s.title || s.url)}”</span> the tab for <b>${h(s.taskName)}</b>?
    <div class="actions">
      <button class="primary" data-act="reconnect" data-att="${s.attId}" data-tab="${s.tabId}">Yes, reconnect</button>
      <button data-act="denyReconnect" data-att="${s.attId}" data-tab="${s.tabId}">No</button>
      <button class="link" data-act="focusTab" data-tab="${s.tabId}">Show me the tab</button>
    </div></div>`;
}

function taskRow(t) {
  const isCur = t.id === view.currentTaskId && t.status === 'open';
  const waiting = t.attachments.filter((a) => a.tabId == null).length;
  const open = expanded.has(t.id);
  const ft = view.focusedTab;
  let dot = '<span></span>';
  if (isCur && view.session) dot = `<span class="dot ${view.running ? (view.active ? 'live' : 'ring') : 'off'}"></span>`;
  const name = renaming === t.id
    ? `<input type="text" data-rename="${t.id}" value="${h(t.name)}">`
    : `<span class="name ellipsis" ${t.status === 'open' ? `data-act="switchTask" data-task="${t.id}" title="Work on this task"` : ''}>${h(t.name)}</span>`;
  let sub = '';
  if (waiting && t.status === 'open') sub = `<div class="sub alert-text">${waiting === t.attachments.length ? 'Tab closed' : `${waiting} tab${waiting > 1 ? 's' : ''} closed`}</div>`;
  let details = '';
  if (open) {
    const atts = t.attachments.map((a) => `
      <div class="att row ${a.tabId == null ? 'alert-text' : ''}">
        <span class="grow ellipsis" title="${h(a.url)}">${h(a.title || a.url)}${a.tabId == null ? ' (closed)' : ''}</span>
        ${a.tabId != null ? `<button class="icon" data-act="focusTab" data-tab="${a.tabId}" title="Go to this tab">Go</button>` : ''}
        <button class="icon" data-act="detach" data-att="${a.id}" title="Detach this tab">Detach</button>
      </div>`).join('');
    const canAttach = t.status === 'open' && ft && ft.taskId !== t.id && ft.attachable;
    details = `<div class="details">
      ${atts || '<div class="att">No tabs. You switch to this task yourself.</div>'}
      <div class="acts">
        ${canAttach ? `<button data-act="attachTab" data-task="${t.id}">Attach this tab</button>` : ''}
        <button data-act="startRename" data-task="${t.id}">Rename</button>
        ${t.status === 'open' ? `<button data-act="finishTask" data-task="${t.id}">Finish</button>` : `<button data-act="reopenTask" data-task="${t.id}">Reopen</button>`}
      </div></div>`;
  }
  return `<div class="trow ${isCur ? 'is-current' : ''}">
    ${dot}${name}
    <span class="n" data-live="task-work" data-task="${t.id}">${fmtDuration(t.today.work)}</span>
    <span class="n" data-live="task-active" data-task="${t.id}">${fmtDuration(t.today.active)}</span>
    <button class="icon" data-act="toggle" data-task="${t.id}" title="${open ? 'Hide' : 'Tabs and options'}" aria-expanded="${open}">${open ? '−' : '+'}</button>
    ${sub}${details}
  </div>`;
}

function stateLine() {
  const s = view.session;
  if (!s) return `<span class="dot off"></span>Not running`;
  if (view.conflicts.length) return `<span class="dot alert"></span>Paused until the issue below is fixed`;
  if (s.manualPaused) return `<span class="dot off"></span>Paused`;
  if (view.active) return `<span class="dot live"></span>Active <span data-live="session-active">${fmtDuration(view.totals.session.active)}</span> of this session`;
  return `<span class="dot ring"></span>Counting, but you're not active. Active <span data-live="session-active">${fmtDuration(view.totals.session.active)}</span> so far`;
}

function render() {
  if (!view) {
    app.innerHTML = error ? `<div class="err alert-text">${h(error)}</div>` : '';
    return;
  }
  const s = view.session;
  const blocked = view.conflicts.length > 0;
  const cur = view.tasks.find((t) => t.id === view.currentTaskId && t.status === 'open');
  const controls = !s
    ? `<button class="primary" data-act="start">Start</button>`
    : `${s.manualPaused ? `<button class="primary" data-act="resume" ${blocked ? 'disabled title="Fix the issue below first"' : ''}>Resume</button>` : `<button data-act="pause">Pause</button>`}
       <button data-act="stop">Stop</button>`;
  const open = view.tasks.filter((t) => t.status === 'open');
  const touched = (t) => t.today.work > 0 || t.session.work > 0;
  const finished = view.tasks.filter((t) => t.status === 'finished' && touched(t));
  const olderFinished = view.tasks.filter((t) => t.status === 'finished' && !touched(t));
  const ft = view.focusedTab;
  const showTab = ft?.attachable;
  const b = view.backup;
  const backup = !view.hasBackupDir
    ? `<button class="link backup alert-text" data-act="options">Backups off</button>`
    : b?.needsPermission || b?.lastError
      ? `<button class="link backup alert-text" data-act="options">Backup needs attention</button>`
      : `<span class="backup">${b?.lastOk ? `Backed up ${fmtTime(b.lastOk, view.settings.timezone)}` : ''}</span>`;

  app.innerHTML = `
    <div class="clock">
      <div class="digits num" data-live="session-work">${digits(view.totals.session.work)}</div>
      <div class="controls">${controls}</div>
    </div>
    <div class="current ellipsis">${s ? (cur ? h(cur.name) : 'No task selected') : `${fmtDuration(view.totals.today.work)} worked today`}</div>
    <div class="state">${stateLine()}</div>
    ${view.totals.session.pending ? `<div class="state alert-text">${fmtDuration(view.totals.session.pending)} away time waiting for a decision</div>` : ''}
    ${view.pendingBreaks.map(breakHtml).join('')}
    ${s ? view.conflicts.map(conflictHtml).join('') : ''}
    ${view.suggestions.map(suggestionHtml).join('')}
    ${error ? `<div class="err alert-text">${h(error)}</div>` : ''}
    <hr>
    ${open.length ? `<div class="thead"><span></span><span>Tasks today</span><span class="n">Worked</span><span class="n">Active</span><span></span></div>${open.map(taskRow).join('')}`
      : '<div class="muted">No tasks yet. Press Start and time goes to an untitled task, or name one below.</div>'}
    ${showTab ? `<div class="thistab">This tab <span class="t ellipsis grow" title="${h(ft.url)}">${h(ft.title || ft.url)}</span> ${ft.taskId ? `belongs to ${h(taskName(ft.taskId))}` : 'isn’t attached'}</div>` : ''}
    <form class="newtask" id="newtask">
      <input type="text" id="newname" placeholder="New task" autocomplete="off" aria-label="New task name">
      <button type="submit">Add</button>
      ${showTab && !ft.taskId ? `<button type="button" data-act="addWithTab" title="Create the task with this tab attached">Add with this tab</button>` : ''}
    </form>
    ${finished.length ? `<div class="group">Finished, worked on today</div>${finished.map(taskRow).join('')}` : ''}
    ${olderFinished.length ? `<details><summary>${olderFinished.length} older finished task${olderFinished.length > 1 ? 's' : ''}</summary>${olderFinished.map(taskRow).join('')}</details>` : ''}
    <footer>
      <button class="link" data-act="stats">History</button>
      <button class="link" data-act="options">Settings</button>
      ${backup}
    </footer>`;
  const ri = app.querySelector('[data-rename]');
  if (ri) { ri.focus(); ri.select(); }
}

/** Advance live counters between refreshes. */
function tick() {
  if (!view?.running) return;
  const d = Date.now() - fetchedAt;
  const a = view.active ? d : 0;
  app.querySelectorAll('[data-live="session-work"]').forEach((el) => (el.innerHTML = digits(view.totals.session.work + d)));
  const set = (sel, ms) => app.querySelectorAll(sel).forEach((el) => (el.textContent = fmtDuration(ms)));
  set('[data-live="session-active"]', view.totals.session.active + a);
  const cur = view.tasks.find((t) => t.id === view.currentTaskId);
  if (cur) {
    set(`[data-live="task-work"][data-task="${cur.id}"]`, cur.today.work + d);
    set(`[data-live="task-active"][data-task="${cur.id}"]`, cur.today.active + a);
  }
}

app.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || !el.dataset.act) return;
  const { act: a, task, att, tab, keep } = el.dataset;
  switch (a) {
    case 'toggle':
      expanded.has(task) ? expanded.delete(task) : expanded.add(task);
      return render();
    case 'startRename':
      renaming = task;
      return render();
    case 'stats':
      return chrome.tabs.create({ url: chrome.runtime.getURL('src/stats/stats.html') });
    case 'options':
      return chrome.runtime.openOptionsPage();
    case 'clearTabs':
      return act('clearTabs', { taskId: task });
    case 'addWithTab':
      return act('createTask', { name: document.getElementById('newname').value, attachFocused: true });
    case 'resolveBreak':
      return act('resolveBreak', { breakId: el.dataset.break, keep: keep === '1' });
    case 'focusTab':
      return act('focusTab', { tabId: Number(tab) });
    case 'reconnect':
    case 'denyReconnect':
      return act(a, { attId: att, tabId: Number(tab) });
    case 'detach':
      return act('detach', { attId: att });
    case 'finishTask':
      if (!confirm('Finish this task? Its tabs are released. You can reopen it later.')) return;
      return act('finishTask', { taskId: task });
    default:
      return act(a, task ? { taskId: task } : {});
  }
});

app.addEventListener('submit', (e) => {
  e.preventDefault();
  act('createTask', { name: document.getElementById('newname').value });
});

app.addEventListener('keydown', (e) => {
  const ri = e.target.closest('[data-rename]');
  if (!ri) return;
  if (e.key === 'Enter') {
    renaming = null;
    act('renameTask', { taskId: ri.dataset.rename, name: ri.value });
  } else if (e.key === 'Escape') {
    e.preventDefault();
    renaming = null;
    render();
  }
});

refresh(true);
setInterval(tick, 1000);
setInterval(() => refresh(false), 10_000);
