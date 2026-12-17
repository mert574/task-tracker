import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay, buildTimeline, totals, conflicts, isRunning } from '../src/lib/engine.js';
import { splitByDay, dayKey, startOfWeek, fromParts } from '../src/lib/tz.js';

const M = 60_000;
const T0 = Date.UTC(2026, 11, 17, 9, 0, 0);
const at = (min) => T0 + min * M;

/** Tiny builder so scenarios read like a story. */
function log() {
  const evs = [];
  let seq = 0;
  const api = {
    evs,
    add(min, type, extra = {}) {
      evs.push({ seq: seq++, ts: at(min), type, ...extra });
      return api;
    },
    task(min, taskId, name = taskId) { return api.add(min, 'task_create', { taskId, name }); },
    attach(min, taskId, tabId, url = `https://x/${tabId}`) { return api.add(min, 'attach', { taskId, tabId, attId: `a${tabId}`, url }); },
    focus(min, tabId, chromeFocused = true) { return api.add(min, 'focus', { tabId, windowId: 1, chromeFocused }); },
    blur(min) { return api.add(min, 'focus', { tabId: null, windowId: null, chromeFocused: false }); },
    start(min, sessionId = 's1') { return api.add(min, 'session_start', { sessionId }); },
    stop(min) { return api.add(min, 'session_stop'); },
    idle(min, state = 'idle') { return api.add(min, 'idle', { state }); },
  };
  return api;
}

function run(l, nowMin, edits) {
  const r = replay(l.evs, at(nowMin));
  return { r, tl: buildTimeline(r, edits), tot: totals(buildTimeline(r, edits).segments) };
}

const mins = (ms) => ms / M;

test('chess clock: Discord does not change the task, only active time', () => {
  const l = log().task(0, 'A').task(0, 'B').attach(0, 'A', 1).attach(0, 'B', 2)
    .focus(0, 1).start(0)
    .blur(30) // Discord for 30 min
    .focus(60, 2) // click into window with B
    .blur(90)
    .stop(120);
  const { tot } = run(l, 200);
  assert.equal(mins(tot.work), 120);
  assert.equal(mins(tot.byTask.A.work), 60);
  assert.equal(mins(tot.byTask.B.work), 60);
  assert.equal(mins(tot.byTask.A.active), 30);
  assert.equal(mins(tot.byTask.B.active), 30);
  assert.equal(mins(tot.byTask.A.work + tot.byTask.B.work), mins(tot.work));
});

test('untracked tab keeps counting for last task without active time', () => {
  const l = log().task(0, 'A').attach(0, 'A', 1).focus(0, 1).start(0)
    .focus(10, 99) // gmail
    .focus(20, 1)
    .stop(30);
  const { tot } = run(l, 30);
  assert.equal(mins(tot.byTask.A.work), 30);
  assert.equal(mins(tot.byTask.A.active), 20);
});

test('manual switch from an untracked tab, then focus on tracked tab takes over', () => {
  const l = log().task(0, 'A').task(0, 'B').attach(0, 'A', 1).attach(0, 'B', 2).focus(0, 1).start(0)
    .focus(10, 99)
    .add(15, 'current', { taskId: 'B' })
    .focus(25, 1)
    .stop(30);
  const { tot } = run(l, 30);
  assert.equal(mins(tot.byTask.A.work), 20);
  assert.equal(mins(tot.byTask.B.work), 10);
  assert.equal(mins(tot.byTask.B.active), 0);
});

test("manual switch while on A's tab: B gets work but no active", () => {
  const l = log().task(0, 'A').task(0, 'B').attach(0, 'A', 1).attach(0, 'B', 2).focus(0, 1).start(0)
    .add(10, 'current', { taskId: 'B' })
    .stop(20);
  const { tot } = run(l, 20);
  assert.equal(mins(tot.byTask.B.work), 10);
  assert.equal(mins(tot.byTask.B.active), 0);
  assert.equal(mins(tot.byTask.A.active), 10);
});

test('idle stops active time but not work time', () => {
  const l = log().task(0, 'A').attach(0, 'A', 1).focus(0, 1).start(0)
    .idle(10).idle(13, 'active').stop(20);
  const { tot } = run(l, 20);
  assert.equal(mins(tot.work), 20);
  assert.equal(mins(tot.active), 17);
});

test('tabless mode: any input counts as active, focus is irrelevant', () => {
  const l = log().task(0, 'A').start(0).add(0, 'current', { taskId: 'A' }).blur(5).idle(10).idle(12, 'active').stop(20);
  const { tot } = run(l, 20);
  assert.equal(mins(tot.work), 20);
  assert.equal(mins(tot.active), 18);
});

function breakScenario() {
  return log().task(0, 'A').attach(0, 'A', 1).focus(0, 1).start(0)
    .idle(10)
    .idle(40, 'active')
    .add(40, 'break', { breakId: 'b1', start: at(10), end: at(40), kind: 'idle' });
}

test('long break is pending until resolved', () => {
  const { tot, tl } = run(breakScenario().stop(60), 60);
  assert.equal(mins(tot.work), 30);
  assert.equal(mins(tot.pending), 30);
  assert.equal(tl.pendingBreaks.length, 1);
  assert.equal(mins(tl.pendingBreaks[0].duration), 30);
});

test('long break dropped removes it from work time', () => {
  const l = breakScenario().add(41, 'break_resolve', { breakId: 'b1', keep: false }).stop(60);
  const { tot, tl } = run(l, 60);
  assert.equal(mins(tot.work), 30);
  assert.equal(tot.pending, 0);
  assert.equal(tl.pendingBreaks.length, 0);
});

test('long break kept counts as work, not active', () => {
  const l = breakScenario().add(41, 'break_resolve', { breakId: 'b1', keep: true }).stop(60);
  const { tot } = run(l, 60);
  assert.equal(mins(tot.work), 60);
  assert.equal(mins(tot.active), 30);
});

test('overlapping breaks (lock then sleep) become one prompt', () => {
  const l = log().task(0, 'A').start(0).add(0, 'current', { taskId: 'A' })
    .idle(10, 'locked')
    .add(50, 'break', { breakId: 'g1', start: at(11), end: at(50), kind: 'gap' })
    .idle(55, 'active')
    .add(55, 'break', { breakId: 'b2', start: at(10), end: at(55), kind: 'idle' })
    .stop(60);
  const { tl } = run(l, 60);
  assert.equal(tl.pendingBreaks.length, 1);
  assert.equal(mins(tl.pendingBreaks[0].duration), 45);
});

test('short gap counts as work but not active', () => {
  const l = log().task(0, 'A').start(0).add(0, 'current', { taskId: 'A' })
    .add(5, 'gap', { start: at(5), end: at(7) }).stop(10);
  const { tot } = run(l, 10);
  assert.equal(mins(tot.work), 10);
  assert.equal(mins(tot.active), 8);
});

test('mixed modes auto-pause and resume when fixed', () => {
  const l = log().start(0).task(0, 'U').add(0, 'current', { taskId: 'U' })
    .task(10, 'B').attach(10, 'B', 2) // B tabbed, U tabless -> paused
    .attach(15, 'U', 1); // fixed
  const { r, tot } = run(l, 20);
  assert.equal(mins(tot.work), 15);
  assert.ok(isRunning(r.state));
});

test('task losing all tabs pauses until reconnected', () => {
  const l = log().task(0, 'A').attach(0, 'A', 1).focus(0, 1).start(0)
    .add(10, 'tab_lost', { tabId: 1 });
  let { r } = run(l, 15);
  assert.deepEqual(conflicts(r.state).map((c) => c.type), ['tabs_lost']);
  l.add(15, 'reconnect', { attId: 'a1', tabId: 7 }).stop(20);
  const { tot } = run(l, 20);
  assert.equal(mins(tot.work), 15);
});

test('finishing the current task pauses until another is picked', () => {
  const l = log().task(0, 'A').task(0, 'B').start(0).add(0, 'current', { taskId: 'A' })
    .add(10, 'task_finish', { taskId: 'A' })
    .add(12, 'current', { taskId: 'B' })
    .stop(20);
  const { tot } = run(l, 20);
  assert.equal(mins(tot.byTask.A.work), 10);
  assert.equal(mins(tot.byTask.B.work), 8);
});

test('manual pause is not counted; running session extends to now', () => {
  const l = log().task(0, 'A').start(0).add(0, 'current', { taskId: 'A' }).add(10, 'pause').add(20, 'resume');
  const { tot } = run(l, 30);
  assert.equal(mins(tot.work), 20);
});

test('a tab can only belong to one open task', () => {
  const l = log().task(0, 'A').task(0, 'B').attach(0, 'A', 1).attach(1, 'B', 1);
  const { r } = run(l, 2);
  assert.equal(r.state.tasks.A.attachments.length, 0);
  assert.equal(r.state.tasks.B.attachments.length, 1);
});

test('edits: reassign, delete, add, undo, merge', () => {
  const l = log().task(0, 'A').task(0, 'B').start(0).add(0, 'current', { taskId: 'A' }).stop(60);
  const edits = [
    { kind: 'paint', sessionId: 's1', start: at(0), end: at(20), value: { taskId: 'B', active: true } },
    { kind: 'paint', sessionId: 's1', start: at(50), end: at(60), value: null },
    { kind: 'paint', sessionId: 's1', start: at(60), end: at(70), value: { taskId: 'A', active: false } },
    { kind: 'paint', sessionId: 's1', start: at(0), end: at(60), value: null, undone: true },
  ];
  let { tot } = run(l, 100, edits);
  assert.equal(mins(tot.byTask.B.work), 20);
  assert.equal(mins(tot.byTask.A.work), 40);
  assert.equal(mins(tot.work), 60);
  ({ tot } = run(l, 100, [...edits, { kind: 'merge', from: 'B', into: 'A' }]));
  assert.equal(mins(tot.byTask.A.work), 60);
  assert.equal(tot.byTask.B, undefined);
});

test('day split respects timezone', () => {
  const tz = 'Europe/Istanbul'; // UTC+3
  const start = Date.UTC(2026, 11, 17, 20, 0); // 23:00 local
  const end = Date.UTC(2026, 11, 17, 22, 0); // 01:00 local next day
  const pieces = splitByDay(start, end, tz);
  assert.deepEqual(pieces.map((p) => [p.day, (p.end - p.start) / M]), [['2026-12-17', 60], ['2026-12-18', 60]]);
  assert.equal(dayKey(startOfWeek(start, tz), tz), '2026-12-14');
});

test('day split across DST change', () => {
  const tz = 'Europe/Berlin';
  const day = fromParts({ year: 2026, month: 3, day: 29 }, tz); // 23h day
  const pieces = splitByDay(day, day + 48 * 60 * M, tz);
  assert.equal(pieces[0].day, '2026-03-29');
  assert.equal((pieces[0].end - pieces[0].start) / M, 23 * 60);
});
