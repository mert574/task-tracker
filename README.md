# Task Tracker

Chrome extension: a chess-clock work timer that splits your time across tasks by browser tab. See [SPEC.md](SPEC.md) for the behaviour and [ROADMAP.md](ROADMAP.md) for what's next.

## Install (unpacked)
1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → select this folder.
3. Pin the extension. Open **Settings** and choose a backup folder inside your Google Drive folder.

After pulling changes, press the reload icon on the extension card. Your data is kept. Only **removing** the extension deletes its local data, so keep backups on.

## Layout
- `src/lib/engine.js`: pure tracking logic (event log → timeline). Unit tested.
- `src/background.js`: service worker. Turns Chrome signals into durable events.
- `src/popup/`, `src/stats/`, `src/options/`: UI.
- `src/offscreen/`, `src/lib/backup.js`: writes snapshots to the backup folder.
- `src/lib/ui.js`: helpers shared by the pages (messaging, notices, downloads).
- `preview/`: runs the pages as plain HTML with a fake `chrome` API (`npm run preview`, port 5173 on 0.0.0.0).

## Tests
`npm test` (Node 20+, no dependencies).

## License
[MIT](LICENSE)
The Barlow fonts in `src/fonts/` are under the [SIL Open Font License 1.1](src/fonts/OFL.txt).
