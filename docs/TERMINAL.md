# Embedded terminal

Lume is a read-only code & docs reader. The embedded terminal is the **single intentional
exception**: when you open the drawer you get a real, writable shell. Nothing else in the
app gains write access, and the terminal is never opened automatically.

- Entry points: the terminal icon in the activity rail, `⌘J` / `Ctrl+J`, or the
  *Toggle terminal* command in the command palette.
- It is a bottom drawer, resizable by dragging its top edge (height persists in settings).
- In the browser preview (`!isTauri`) the drawer shows a desktop-only notice instead of a
  fake shell, because there is no PTY behind the mock backend.

## Architecture

```
src-tauri/src/terminal.rs        managed PTY sessions + reader threads + events
src/features/terminal/
  TerminalPanel.tsx              xterm.js instance, toolbar, states, lifecycle
  terminal.css                   .terminal-* styling (tokens only)
```

### Rust

- `TerminalState` is a `Mutex<HashMap<String, Session>>` managed once in `lib.rs`
  (`app.manage(...)` inside `setup`). One session per created terminal; the current UI
  uses a single session at a time.
- `Session` owns the portable-pty master, the writer and a `ChildKiller`. Dropping the
  session (explicit close or app shutdown) kills the shell.
- `terminal_create` opens a PTY with the requested `cols`/`rows` (clamped to 2..500),
  picks the shell with `$SHELL` → `/bin/zsh` → `/bin/bash` → `/bin/sh` (Windows:
  `%COMSPEC%` → `cmd.exe`), and spawns it in the requested cwd. A cwd that does not exist
  falls back to the user's home, then the process directory. `TERM=xterm-256color` is set.
- The reader thread owns the read half and a shared child handle. It reads into a fixed
  8 KiB stack buffer and forwards each chunk immediately; no output is accumulated in Rust.
  On EOF it reaps the child, emits the exit event with the exit code and removes the
  session from the map (so a naturally exited shell does not leak a session).
- Errors are `Result<_, String>` with user-safe messages; no `unwrap`/`panic` on the
  command path. IDs are unique (`terminal-<pid>-<counter>`).

### Frontend

- xterm.js 6 is **lazy-loaded** (`Promise.all([import(...)])`) only in Tauri, so the
  browser mock never downloads the terminal emulator.
- `Terminal` options: JetBrains Mono Variable/monospace, 12.5px, blinking bar cursor,
  scrollback **5000**, `allowProposedApi: false`, `macOptionIsMeta`.
- `FitAddon` + `WebLinksAddon` (links open through the opener plugin). Fitting is debounced
  (~90 ms) and resize is only sent to the PTY when the grid actually changed. A
  `ResizeObserver` tracks the drawer drag; a `MutationObserver` on
  `documentElement[data-theme|data-mode]` re-applies the xterm theme.
- **The PTY output path never touches React state.** Base64 chunks are decoded and written
  straight to `term.write(Uint8Array)`. React state is only used for lifecycle metadata
  (loading/running/exited/error, shell, cwd, exit code), which changes at most a few times
  per session. Startup bytes that arrive before `terminal_create` resolves are buffered
  (bounded to 32 chunks) and flushed once the session id is known.
- Unmount disposes the `Terminal`, every addon/listener, both observers and the pending
  timers, then calls `terminal_close` for the live session. Closing the drawer therefore
  kills the shell and leaves no callback or process behind.
- Theme is computed from live CSS tokens at mount and on theme changes:
  `--code-bg` (background), `--text` (foreground), `--selection`, `--accent`/`--cursor`
  (cursor), and the `--syn-*` tokens for the 16 ANSI slots so `ls`/git colors fit each of
  the four themes. There are no hardcoded surface colors.
- The drawer surface has no animation or backdrop filter; the terminal repaint path stays
  cheap.

## IPC contract

Commands (registered in `lib.rs`, wrappers in `src/lib/ipc.ts`):

| Command | Args | Result |
| --- | --- | --- |
| `terminal_create` | `{ cwd: string \| null, cols: number, rows: number }` | `TerminalInfo { id, shell, cwd, cols, rows }` |
| `terminal_write` | `{ id: string, data: string }` | `void` — raw bytes of the keystroke/paste string |
| `terminal_resize` | `{ id: string, cols: number, rows: number }` | `void` — clamps to 2..500 |
| `terminal_close` | `{ id: string }` | `void` — kills the shell and drops the session |

Events (Tauri `listen`; names are literal, not shell URIs):

| Event | Payload | When |
| --- | --- | --- |
| `lume://terminal-output` | `{ id: string, data: string }` | Every PTY read. `data` is **base64 (standard alphabet)** of the raw bytes, so non-UTF8 or split multi-byte sequences are preserved for xterm.js. |
| `lume://terminal-exit` | `{ id: string, code: number }` | Reader thread hit EOF. `code` is the shell exit code, or `-1` if the status is unknown (e.g. wait failed). |

The renderer ignores output/exit events whose `id` is not the active session, so a
restart or a late event from a closed shell cannot corrupt the new session.

## Security note

A writable shell is a deliberate product decision, not an IPC leak:

- It is **explicit**: the user opens the drawer and starts typing. No markdown, HTML
  preview, search hit or external content can type into the PTY; the only writers are
  xterm's `onData` (real user input) and the create/close/resize lifecycle.
- The shell runs as the desktop user with their normal environment and privileges; it is
  not sandboxed and can write files. That is the point of a terminal — but it also means
  the usual care applies: do not paste untrusted commands.
- No new filesystem-write IPC was added. The read-only `lume://` protocol, workspace
  scope registry, HTML preview sandbox and DOMPurify sanitisation are unchanged.
- Terminal links are opened through `tauri-plugin-opener` (same policy as the rest of the
  app), not through a raw `window.open`.
- `lume://terminal-output` payloads are base64 so terminal output is data only; nothing
  from the PTY is interpolated into a command line or HTML.

## Performance notes

- Fixed 8 KiB reader buffer, one event per read, no Rust-side buffering.
- No React state per chunk; xterm write queue is the only per-chunk work.
- Scrollback capped at 5000 lines.
- Fit/resize debounced to 90 ms and de-duplicated by grid size.
- Bounded pending buffer during session startup (32 chunks).
- Terminal, addons, listeners and timers are all disposed on unmount; the PTY is closed
  with the drawer.

## Limitations

- One terminal session. No tabs, splits, or multiple shells.
- Closing the drawer ends the session; scrollback is not restored on reopen.
- No terminal session persistence across app restarts.
- Scrollback has no export/search UI; use the shell itself.
- ANSI colors follow Lume's `--syn-*` tokens, not the user's own terminal theme.
- macOS is the tested platform. Windows compilation is handled (`%COMSPEC%`, ConPTY via
  portable-pty) but has not been smoke-tested.
- The shell is spawned without login-shell semantics (`zsh` without `-l`); shell rc files
  still load for interactive zsh/bash in the normal way.

## Verification

```bash
pnpm typecheck
cd src-tauri && cargo test          # includes the PTY echo test and the interactive write/resize test
cd src-tauri && cargo check --all-targets
node scripts/e2e-terminal.mjs       # browser drawer toggle, desktop-only state, screenshots
node scripts/shots.mjs docs-ink-zh  # regression shot for the docs scene
```

Browser screenshots: `.screenshots/terminal-ink.png`, `.screenshots/terminal-paper.png`.

## Real-app smoke checklist

The browser mock cannot exercise the PTY; run this against the packaged/debug app
(`pnpm tauri dev` or the built `Lume.app`):

1. Open a workspace, press `⌘J`: the drawer slides up and a shell prompt appears in the
   workspace directory. The toolbar shows the shell name (e.g. `zsh`) and the cwd.
2. Type `echo hello` + Enter: the output appears; cursor/echo behave normally.
3. Type `pwd` + Enter: prints the active workspace path.
4. Drag the drawer's top edge: the prompt reflows; `stty size` reports the new rows/cols.
5. Type `exit` + Enter: the exit banner shows "Process exited · Exit code 0" and the
   Restart button starts a fresh shell in the same cwd.
6. Click Clear: scrollback clears, the prompt stays usable.
7. Switch theme (Paper/Ink via the rail sun/moon): terminal background, text and ANSI
   colors follow immediately without restarting the shell.
8. Close the drawer with the X (or `⌘J`): no shell process remains
   (`pgrep -fl 'zsh|bash'` should not show a child of Lume).
9. Quit the app with the drawer open: no orphaned shell process remains.