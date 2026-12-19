# Embedded terminal

Lume is a read-only code & docs reader. The embedded terminal is the **single intentional
exception**: when you open the drawer you get a real, writable shell. Nothing else in the
app gains write access, and the terminal is never opened automatically.

- Entry points: the terminal glyph in the activity rail, `⌘J` / `Ctrl+J`, or the
  *Toggle terminal* command in the command palette.
- It is a bottom drawer, resizable by dragging its top edge (height persists in settings).
- The terminal glyph is a custom 24px-grid mark (rounded window + prompt chevron +
  underscore) shared by the rail, drawer header and empty state; see
  `src/features/terminal/TerminalGlyph.tsx`.
- In the browser preview (`!isTauri`) the drawer shows a desktop-only notice instead of a
  fake shell, because there is no PTY behind the mock backend.

## Sessions, tabs and hiding

Multiple terminals can run at once. Each session is an independent shell process:

- The drawer header is a tab strip: one tab per session, with its own status dot and a
  close button. **Terminal N** labels are stable for the app run; a small **+** button
  creates a new shell in the current workspace directory. Arrow keys move between tabs
  while the tab strip has focus.
  In a multi-root workspace **+** opens a folder menu anchored under the button (also when
  pressed from the keyboard). The header shows the active cwd with the home folder as `~`.
- Every tab keeps its own xterm.js instance **mounted**. Inactive tabs are
  `display:none`, so scrollback, cursor position and running output survive switching.
- Closing the drawer (rail button, `⌘J`, or the chevron in the header) only **hides** the
  panel. The drawer stays in the DOM at `display:none`; every shell keeps running and
  output written while hidden is visible when you reopen (the active terminal refits).
- Only the per-tab **close** button (or quitting the app) ends a shell. Closing the active
  tab activates its neighbour; closing the last tab shows the empty state with a
  "New terminal" action.
- Before closing, the panel asks `terminal_foreground` what owns the PTY. At an idle
  prompt the tab closes at once. While a job runs (a dev server, a build) a confirmation
  names it ("「npm」还在运行…"); cancelling keeps the session. A failed probe counts as
  idle so the tab can always be closed. Shells without job control keep jobs in their own
  process group and therefore always read as idle.
- `Esc` is not intercepted: it goes to the shell. The drawer is hidden with `⌘J`, the rail
  button, the header chevron, or the command palette.
- **Find and copy**: `⌘F` (or the search button in the toolbar) opens the floating find card
  for the active tab. The card follows the buffer: new output, Clear, a restart and a
  reflow recompute the count while keeping the current match; a query with no matches (or
  an invalid regexp) drops the old highlight, and Clear forgets the selection with the
  buffer. Enter / `⇧Enter` (or `⌘G`) step, `Esc` closes and returns focus to the shell.
  `⌘A` selects the whole buffer and `⌘C` copies the selection.
- **Tab overflow**: the tab strip scrolls horizontally once it overflows; the active tab
  (new tab, click, arrow keys) is scrolled into view.

| Action | Shell processes |
| --- | --- |
| Hide drawer (`⌘J`, rail, chevron) | keep running |
| Switch tab | keep running |
| Close tab (x on the tab) | only that shell is killed; asks first while a program runs in it |
| Close last tab | all shells for that drawer are gone; empty state |
| Quit app | every shell is killed |

## Architecture

```
src-tauri/src/terminal.rs        managed PTY sessions + reader threads + events
src/features/terminal/
  TerminalPanel.tsx              session list, tab strip, header actions, empty state
  TerminalSessionView.tsx        one xterm + one PTY per session (mounted while hidden)
  TerminalGlyph.tsx              custom terminal mark matching the Lume icon family
  theme.ts                       CSS-token xterm theme, base64 decode, event constants
  types.ts                       session metadata + imperative handle types
  terminal.css                   .terminal-* styling (tokens only)
```

### Rust

- `TerminalState` is a `Mutex<HashMap<String, Session>>` managed once in `lib.rs`
  (`app.manage(...)` inside `setup`). The map holds one entry per live terminal, so
  multiple sessions are native to the backend.
- `Session` owns the portable-pty master, the queue of its input thread and a `ChildKiller`.
  Dropping the session (per-tab close or app shutdown) kills that shell; other sessions are
  untouched. `terminal_close` drops it while holding the map lock, so the kill can never
  reach a PID that was already reaped.
- `terminal_create` opens a PTY with the requested `cols`/`rows` (clamped to 2..500) and
  spawns the shell in the requested cwd. On macOS it is `$SHELL` (or the account's shell)
  started as a login shell, like Terminal.app, so an app opened from Finder still gets the
  PATH from the login profile; elsewhere `$SHELL` → `/bin/zsh` → `/bin/bash` → `/bin/sh`
  (Windows: `%COMSPEC%` → `cmd.exe`). A cwd that does not exist falls back to the user's
  home, then the process directory. `TERM=xterm-256color` is set.
- Each session gets a unique id (`terminal-<pid>-<counter>`) and three threads. The reader
  reads into a fixed 8 KiB buffer and hands every chunk to the output thread. The output
  thread emits the first chunk after a quiet period at once and merges a busy stream into at
  most one event per 5 ms (64 KiB cap). On EOF it removes the session from the map, reaps the
  child and emits the exit event after the last output. The input thread writes
  `terminal_write` data in order: the command only queues it, because a PTY whose foreground
  program is not reading accepts about 1 KB and would otherwise block the main thread.
- Errors are `Result<_, String>` with user-safe messages; no `unwrap`/`panic` on the
  command path.

### Frontend

- xterm.js 6 is **lazy-loaded** (`Promise.all([import(...)])`) only in Tauri, so the
  browser mock never downloads the terminal emulator. xterm's base CSS is imported with it.
- `Terminal` options: JetBrains Mono Variable/monospace, 12.5px, blinking bar cursor,
  scrollback **5000**, `allowProposedApi: false`, `macOptionIsMeta`.
- `FitAddon` + `WebLinksAddon` (links open through the opener plugin). Fitting is debounced
  (~90 ms), deduplicated by grid size, and **skipped while the drawer is hidden or
  closing** so the exit animation never shrinks the PTY. A `ResizeObserver` tracks the
  drawer drag; a `MutationObserver` on `documentElement[data-theme|data-mode]` re-applies
  the xterm theme per session.
- **The PTY output path never touches React state.** Base64 chunks are decoded and written
  straight to `term.write(Uint8Array)`; each session's listener filters by PTY id *before*
  decoding, so an inactive terminal costs one string comparison per chunk. React state is
  only lifecycle metadata (status, shell, cwd, exit code) used by the tab strip and header,
  which changes at most a few times per session. Prompt bytes that arrive before
  `terminal_create` resolves are buffered (bounded to 32 chunks) and flushed once the id is
  known.
- The drawer is mounted once on first open and never unmounted while the app runs. Closing
  it animates the existing exit motion, then the App sets `display:none` on the section
  while keeping `TerminalPanel` mounted. Reopening runs the normal enter animation and
  refits the active terminal. `TerminalPanel` disposes xterm instances, listeners and
  observers only when the app itself unmounts.
- Theme is computed from live CSS tokens at mount and on theme changes:
  `--code-bg` (background), `--text` (foreground), `--selection`, `--accent`/`--cursor`
  (cursor), and the `--syn-*` tokens for the 16 ANSI slots so `ls`/git colors fit each of
  the four themes. There are no hardcoded surface colors.
- The drawer surface has no animation or backdrop filter beyond the existing drawer motion;
  the terminal repaint path stays cheap.
- **A click stays a click while output scrolls.** xterm anchors a selection on the buffer
  row under the pointer at mousedown; when a command keeps printing between press and
  release, that row scrolls away and a 1–2 px pointer jitter would make the click select
  every line printed in between. `terminalClickGuard.ts` watches the primary press on the
  terminal grid in the window capture phase and stops xterm's document `mousemove`
  listener from seeing moves within 6 px of the press; once the pointer passes that slop,
  moves reach xterm normally (drag selection, double-click word, triple-click line, and
  programs that capture the mouse all keep working).

## IPC contract

Commands (registered in `lib.rs`, wrappers in `src/lib/ipc.ts`):

| Command | Args | Result |
| --- | --- | --- |
| `terminal_create` | `{ cwd: string \| null, cols: number, rows: number }` | `TerminalInfo { id, shell, cwd, cols, rows }` |
| `terminal_write` | `{ id: string, data: string }` | `void` — raw bytes of the keystroke/paste string |
| `terminal_resize` | `{ id: string, cols: number, rows: number }` | `void` — clamps to 2..500 |
| `terminal_close` | `{ id: string }` | `void` — kills that shell and drops the session |
| `terminal_foreground` | `{ id: string }` | `TerminalForeground { busy, name }` — `busy` when the PTY's foreground process group (tcgetpgrp) is not the shell's; `name` from `proc_name` (macOS) or `/proc/<pid>/comm`, else `null`. An ended session is idle. |

Events (Tauri `listen`; names are literal, not shell URIs):

| Event | Payload | When |
| --- | --- | --- |
| `lume://terminal-output` | `{ id: string, data: string }` | PTY output, merged while a shell keeps printing. `data` is **base64 (standard alphabet)** of the raw bytes, so non-UTF8 or split multi-byte sequences are preserved for xterm.js. |
| `lume://terminal-exit` | `{ id: string, code: number }` | That session's reader thread hit EOF. `code` is the shell exit code, or `-1` if the status is unknown. |

The renderer routes every event by `id`, so multiple sessions share the same two event
names without crosstalk; a late event from a closed shell cannot corrupt a new session.

## Security note

A writable shell is a deliberate product decision, not an IPC leak:

- It is **explicit**: the user opens the drawer and starts typing. No markdown, HTML
  preview, search hit or external content can type into a PTY; the only writers are
  xterm's `onData` (real user input) and the create/close/resize lifecycle.
- Shells run as the desktop user with their normal environment and privileges; they are
  not sandboxed and can write files. That is the point of a terminal — but it also means
  the usual care applies: do not paste untrusted commands.
- No new filesystem-write IPC was added. The read-only `lume://` protocol, workspace
  scope registry, HTML preview sandbox and DOMPurify sanitisation are unchanged.
- Terminal links are opened through `tauri-plugin-opener` (same policy as the rest of the
  app), not through a raw `window.open`.
- `lume://terminal-output` payloads are base64 so terminal output is data only; nothing
  from the PTY is interpolated into a command line or HTML.

## Performance notes

- Fixed 8 KiB reader buffer per session; output is coalesced to at most one event per 5 ms
  (64 KiB cap) while a shell keeps printing, and an idle session's next chunk goes out at once.
- No React state per chunk; each inactive session only pays an id comparison per event.
- Scrollback capped at 5000 lines per session.
- Fit/resize debounced to 90 ms, de-duplicated by grid size, disabled while hidden.
- Bounded pending buffer during session startup (32 chunks).
- Terminal, addons, listeners and timers are disposed when the session's tab is closed or
  the app unmounts; hiding the drawer disposes nothing.

## Limitations

- Tabs are per app run: session ids, scrollback and the tab list are not persisted across
  app restarts (the drawer open/closed state and height are).
- No splits, no reordering tabs, no renaming tabs; titles are "Terminal 1…N".
- The header has one shell/cwd meta line for the active tab; each tab can live in a
  different workspace cwd if you create it after switching workspaces.
- Scrollback has no export; find works on what is in the 5000-line buffer.
- Find searches each buffer row on its own, so a query that spans a soft-wrapped line is
  not found; a match inside one row (including on a continuation row) is.
- ANSI colors follow Lume's `--syn-*` tokens, not the user's own terminal theme.
- macOS is the tested platform. Windows compilation is handled (`%COMSPEC%`, ConPTY via
  portable-pty) but has not been smoke-tested.
- Only macOS starts `$SHELL` as a login shell (`-zsh`, matching Terminal.app); other
  platforms start the resolved shell directly. Interactive shells still load their normal
  rc files.

## Verification

```bash
pnpm typecheck
cd src-tauri && cargo test terminal::tests  # PTY, foreground, output-pump and input tests
cd src-tauri && cargo check --all-targets
node tests/e2e/e2e-terminal.mjs       # browser mock + mocked-Tauri PTY suites
node scripts/dev/shots.mjs docs-ink-zh  # regression shot for the docs scene
```

`tests/e2e/e2e-terminal.mjs` runs two suites:

1. **Browser mock** — rail glyph, desktop-only state, no fake shell, hide keeps the panel
   mounted (same DOM node), `⌘J` reopens, enter animation restarts, both theme screenshots.
2. **Mocked Tauri IPC** — injects a minimal `__TAURI_INTERNALS__` bridge so the real panel,
   xterm, tabs and hide logic run in Chromium with simulated PTY bytes: one restored
   session, output rendering, typing → `terminal_write`, New tab (2 independent PTYs),
   scrollback preserved across tabs, hide keeps both shells and output written while hidden
   flushes on reopen, per-tab close kills only that PTY, empty state + recreate, viewport
   resize → `terminal_resize`, exit banner + restart, a 1 px jitter click while output
   scrolls selects nothing while a real drag and double-click still select, terminal find
   follows new output / drops stale matches and highlights on Clear, Clear forgets its
   old selection, `⌘A` selects the whole buffer, and the active tab stays visible when
   the strip overflows.

Screenshots: `.screenshots/terminal-ink.png`, `.screenshots/terminal-paper.png` (drawer
chrome) and `.screenshots/terminal-tabs-ink.png` (two live sessions/tabs).

## Real-app smoke checklist

Run against the packaged/debug app (`pnpm tauri dev` or the built `Lume.app`):

1. Open a workspace, press `⌘J`: the drawer slides up and a shell prompt appears in the
   workspace directory. The header shows a "Terminal 1" tab plus `zsh` and the cwd.
2. Type `echo hello` + Enter, then `pwd`; both behave normally and `pwd` matches the
   workspace.
3. Press `⌘F` (or the toolbar search button), search for a word in the output: the first
   match is highlighted and the count shows `1/N`; Enter / `⇧Enter` step and scroll.
   Run another command that prints the word while the card is open: the count updates.
   Clear: the card says no matches and no old highlight remains. Esc closes the card.
4. Select a word with the mouse, press `⌘A`: the whole scrollback is highlighted and
   `⌘C` copies it. Plain click clears the selection.
5. Click **+**: a second tab "Terminal 2" appears with its own prompt. Run `sleep 30` in
   one tab, switch back and forth: both keep running and scrollback is preserved.
6. Hide the drawer with the chevron (or `⌘J`), wait, reopen with `⌘J`: both tabs are
   still there, the shells still running, output produced while hidden is visible.
7. Close "Terminal 2" with its tab x while `sleep 30` runs in it: a confirmation names
   `sleep`; Cancel keeps it. Close again and confirm: only that shell exits; "Terminal 1"
   (idle prompt) closes later without asking. Confirm with `pgrep -fl 'zsh|bash'` that only
   the remaining shell exists.
8. Close the last tab: the empty state appears; **New terminal** starts a fresh shell in
   the current workspace.
9. Drag the drawer's top edge: the prompt reflows; `stty size` reports the new rows/cols.
   Resizing while another tab is active must not disturb it.
10. Open 10+ terminal tabs: the strip scrolls and the new active tab stays visible; click
    the first tab, it scrolls back into view.
11. Type `exit` in a tab: the exit banner shows "Process exited · Exit code 0"; Restart
    respawns a shell in that tab.
12. Switch theme (Paper/Ink): every terminal's background, text and ANSI colors follow
    without restarting shells.
13. Run `seq 1 20000` and click in the terminal while it prints: no text gets selected.
    Dragging across lines, double-clicking a word and triple-clicking a line still select.
14. Quit the app: no orphaned shell process remains.
