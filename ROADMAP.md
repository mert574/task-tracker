# Roadmap

What's left. Finished work is in git history and described in [SPEC.md](SPEC.md).

**Already working:** event-sourced engine with tests, service worker with heartbeat, gap and idle handling, auto-pause on conflicts, reconnect suggestions, away-time prompt, popup, History page (week and month views, task split, session editor with undo and redo, CSV export), settings, Drive-folder backups through the offscreen document, export and restore, and the browser preview harness (`npm run preview`).

Milestones are in order. Each phase is sized for about one session.

---

## M1. Field test in a real browser
Goal: trust the numbers in day-to-day use. Headless tests can't cover these, so they need a person at the keyboard.

### Phase 1.1: Manual checklist (installed unpacked)
- [ ] Two windows side by side: focusing a tracked tab switches tasks. Switching to Discord or an unattached tab keeps the last task counting.
- [ ] Scrolling an unfocused window doesn't switch tasks.
- [ ] Idle after 90 s stops active time. Coming back after 5 min or more shows the away prompt, and both "Count it" and "Don't count it" give correct totals.
- [ ] Laptop sleep and screen lock produce a break, not silent work time.
- [ ] Killing Chrome (force quit) mid-session gives a gap or break on the next start, with no lost events.
- [ ] Chrome restart: attached tabs show as closed, reconnect suggestions match by URL, and Yes, No and "Show me the tab" all work.
- [ ] Backups: choose a folder in Google Drive, confirm a snapshot appears and that pruning works. After a Chrome restart, check whether permission persists or the re-grant flow works.
- [ ] The Alt+Shift+P shortcut and the badge colours in every state.
- [ ] A full day of real use: the session's task totals add up exactly to the main timer.

### Phase 1.2: Fix what the field test finds
- [ ] Triage and fix the issues. Add an engine test for each logic bug before fixing it.

---

## M2. Correctness hardening
Goal: one source of truth for every rule, and tests for it.

### Phase 2.1: One status for badge and popup
- [ ] Add a pure `status(state, timeline)` in the engine (`pending`, `blocked`, `paused`, `active`, `idle`, `stopped`). The badge, the popup's status line and the task dot all read it. Today the badge can say "away time needs a decision" while the popup says "Active".

### Phase 2.2: Move the session editor's rules into the engine
- [ ] Move `toBlocks` (merging consecutive same-task pieces, hiding slivers) and the start/end resize into tested engine helpers (`blocks()`, `resizeOps()`).
- [ ] Check edit operations in the background `edit` command: end after start, nothing in the future, and the session exists.
- [ ] Use one default-task rule for "Add session" and "Add time". They currently disagree.

### Phase 2.3: Tests for the background
- [ ] Run `background.js` under node against the fake `chrome` from `preview/chrome-shim.js`, or a smaller one. Test gap detection, idle backdating, restart reconciliation, conflict auto-pause and undo/redo.

---

## M3. Editing completeness
Goal: everything in SPEC §7 is possible from the History page.

### Phase 3.1: Missing edit actions
- [ ] Split a block at a chosen time.
- [ ] Rename, finish and reopen tasks from the History page. Today only the popup can.
- [ ] Make hidden slivers under 5 s reachable, or fold them into a neighbouring block on display, so the editor never has invisible gaps.

### Phase 3.2: Chart cleanup
- [ ] Task colours as classes (`.c1`–`.c8`, `.other`) instead of `var(--sN)` strings. This removes the `!important` on the hatched pending style.
- [ ] A keyboard-accessible table view for the week chart (dataviz accessibility pass).

---

## M4. Performance at scale
Goal: stay fast after a year of history. Not urgent at a few thousand events a month, but it grows forever.

### Phase 4.1: Incremental state in the service worker
- [ ] Fold appended events into a cached state, and do a full replay only when an event is backdated (idle `since`).
- [ ] Cache the timeline by event count and edits version. Refresh only the open segment's end.
- [ ] Return early in `tabs.onUpdated`, `onRemoved` and `onReplaced` using a set of attached tab IDs.

### Phase 4.2: Cheaper engine and pages
- [ ] Keep `openTasks`, a tab-to-task map and attribution inside the state, so replay doesn't scan every task on every event.
- [ ] Batch paint edits in `buildTimeline` instead of re-sorting after each one.
- [ ] Have `getTimeline` return only the visible range. Skip the History page's 30 s re-render when nothing changed.
- [ ] Keep `backupStatus` in memory, and skip badge updates when nothing changed.

---

## Later, maybe
Not planned. Revisit after M1–M3.
- Multiple Chrome profiles and incognito.
- Billing rates per task and invoice-ready exports.
- Pick the CSV columns and rounding (for example, to the nearest 6 minutes).
- Cloud sync beyond the Drive folder.
