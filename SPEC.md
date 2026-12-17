# Task Tracker — Spec

A Chrome extension (Manifest V3) that tracks billable work time with a manual main timer and splits it across user-defined tasks, based on which task's tab was last in use.

## 1. Concepts

### Timers
- **Work time**: counts while the main timer is running. At any moment it goes to exactly one **current task**. The task totals for a session always add up to the session's work time.
- **Active time**: a subset of work time. It counts only while the main timer is running **and** the user is actually working on the current task (see §4). It is never more than work time.

### Session
- Starts when you start the main timer and ends when you press **Stop**. **Pause** and **Resume** happen inside a session.
- Sessions are **not** split automatically at day boundaries. Stats divide a session's time across days at the boundary (midnight in the selected timezone). Automatic splitting could be added later as an option.

### Task
- Created by the user. Fields: name, status (`open` | `finished`), and zero or more **tab attachments**.
- A finished task stays visible in its sessions and in stats, and it can be reopened.
- **Mode**: a task is *tabbed* if it has at least one attachment, otherwise *tabless*.
- A tab can be attached to at most one **open** task.
- Choosing the current task and attaching tabs are separate actions.

### Blocking issues (auto-pause)
Some situations pause the main timer automatically. There's no big popup: the popup shows a short line saying what to fix, and the badge changes colour. Once it's fixed, the timer resumes automatically (you didn't pause it yourself). Time spent paused isn't counted, but you can add it back by editing history.
- **Mixed modes**: some open tasks are tabbed and others are tabless.
- **Tabs lost**: an open tabbed task has no live tab left (closed, or Chrome restarted). Fix it by confirming a reconnect suggestion, attaching a tab, removing its attachments (making it tabless) or finishing it.
- **No current task**: e.g. the current task was finished and no other task's tab is focused. Fix it by picking a task.

Pressing start with no open tasks creates a tabless task named "Untitled task" and starts counting for it.

## 2. Choosing the current task

**Tabbed mode**
- Focusing a tab attached to task X (active tab of the focused Chrome window) makes X current.
- Focusing a tab that isn't attached to any task, or leaving Chrome entirely (Discord, etc.), doesn't change the current task.
- **Manual switch** to task Y works as if Y's tab had been the last tracked tab focused: Y becomes current and keeps work time until a tracked tab is focused again. If you switch while looking at X's tab, Y gets work time but no active time. The next tab or window focus change goes back to normal behaviour.
- Scrolling an unfocused window doesn't switch the task.

**Tabless mode**
- The current task changes only when you switch it manually.

## 3. Tab attachments
- Attach or detach the currently focused tab to or from a task from the popup.
- An attachment records the tab ID, the full URL and the title, and follows the tab when it navigates.
- **Reconnecting**: when an attached tab closes, or when Chrome restarts (tab IDs change), the attachment becomes *waiting to reconnect* and keeps its last URL. When a tab with exactly that URL appears, the popup asks: "Is this the tab for *X*?" Answers: **Yes**, **No** (stop suggesting this tab), or attach a different tab by hand.
- A task whose attachments are all waiting to reconnect is still tabbed, but it triggers the **Tabs lost** auto-pause (§1).

## 4. Activity rules
- **Idle threshold**: 90 s with no input anywhere on the system, detected with `chrome.idle`. A locked screen counts as idle.
- **Active time, tabbed mode**: the focused Chrome window's active tab is attached to the current task, and the user isn't idle. In practice that means input in the focused tab, without needing permission to read every site.
- **Active time, tabless mode**: the user isn't idle, whatever app they're in.
- **Long break** (idle for ≥ 5 min, sleep/lock, or a heartbeat gap ≥ 5 min after a crash): when the user comes back, the break time is held as *pending* and a prompt asks:
  - **Drop it**: the break is removed from both work time and task time.
  - **Keep it**: it counts as work time, not active time, for the task that was current.
  - The prompt shows the break's start, end and length. Until it's answered, pending time appears separately in the UI.

## 5. Data and durability

Local-first. Nothing goes over the network.

- **Raw event log** (IndexedDB, append-only, never edited): `session_start`, `session_stop`, `pause`, `resume`, `focus` (window ID, tab ID, whether Chrome is focused), `idle`, `current` (manual switch), `task_create`/`task_rename`/`task_finish`/`task_reopen`, `attach`, `detach`, `tab_lost`, `tab_url`, `tab_replaced`, `reconnect`, `break`, `break_resolve`, `gap`. Conflicts aren't logged; they're derived from state. Every event is written the moment it happens, with strict durability (`durability: "strict"`).
- **Heartbeat** every 30 s (`chrome.alarms`) records a last-alive timestamp. On startup, any open interval is closed at the last heartbeat. Gaps ≥ 5 min go through the long-break prompt. Worst-case loss is about 30 s.
- No in-memory counters. The service worker can be killed at any time, so all state is rebuilt from storage when it wakes.
- **Segments** (derived from the log): `{sessionId, start, end, taskId, active: bool}`. All stats and the UI read from segments.
- **Edits**: every historical record is editable (§7). Edits are stored as their own operations and can be undone. Sessions without edits can be recalculated from the raw log after a bug fix. Edited sessions keep their edits.
- **Backups to Google Drive**:
  - Uses the File System Access API. The user picks a folder (e.g. inside the Google Drive sync folder) once on the settings page. If Chrome asks for permission again, the popup shows a warning with a one-click re-grant.
  - A full JSON snapshot is written every 10 min while a session is running, and again when a session stops.
  - Retention: every snapshot from the last 30 days, then one per month.
  - Settings has **Restore from backup**.
- `unlimitedStorage` permission.

## 6. UI

**Toolbar badge**: elapsed session work time (h:mm), with a colour per state (running / paused / pending break / conflict / backup warning).

**Keyboard shortcut**: toggles play/pause (configurable in `chrome://extensions/shortcuts`).

**Popup**
- Main timer with Start / Pause / Resume / Stop.
- Current task, with today's work and active time.
- Task list, each with session work/active time. Actions: make current, attach/detach the focused tab, rename, finish/reopen.
- New task.
- Banners: mode conflict (lists the tasks that don't match), pending break prompt, reconnect suggestions, backup permission lost.

**Stats page** (full tab)
- Week and month calendar views showing sessions as blocks.
- Totals for the selected range: work and active time per day, week and month.
- Split by task for the selected range (work and active).
- Session detail: timeline of segments, with edits (§7).
- CSV export for the selected range: one row per segment (date, session, task, start, end, work minutes, active flag), plus a per-task summary.

**Settings page**: timezone (default: system), idle threshold, long-break threshold, backup folder, restore, raw-log export.

## 7. Editing history
On any session:
- Change a session's or segment's start and end.
- Move a segment to a different task.
- Split a segment, or delete one.
- Add a manual segment (e.g. forgot to start the timer).
- Turn a segment's active flag on or off.
- Rename, merge or reopen tasks.

Every edit can be undone. The raw log is never changed.

## 8. Tech
- Manifest V3 with plain ES modules and no build step.
- Permissions: `tabs`, `idle`, `alarms`, `storage`, `unlimitedStorage`, `notifications`, `offscreen`.
- The rules that turn events into segments are pure functions, unit-tested with `node --test`: tab switches, focus loss, idle, long breaks, crash gaps, mode conflicts, manual switches, midnight boundaries.
- Known quirk: on some systems `windows.onFocusChanged` briefly reports "no window focused" when switching between Chrome windows. Focus changes are double-checked with `windows.getLastFocused` and briefly delayed.
- Backups are written from an offscreen document, which has the File System Access API that the service worker lacks. The folder handle is stored in IndexedDB.
- Open work is tracked in [ROADMAP.md](ROADMAP.md).

## 9. Out of scope (for now)
Multiple Chrome profiles, incognito, tracking apps outside Chrome by name, cloud sync beyond the Drive folder, billing/rates, team features.
