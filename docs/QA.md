# Lume QA / smoke checklist

This document covers verification that the browser mock suite cannot reach. The
automated suite (Playwright) runs against the mock backend:

```bash
pnpm test:e2e:all             # every tests/e2e/e2e*.mjs: own vite (free port, private dep
                              # cache, no watcher/HMR), one shared browser, 4 jobs,
                              # PASS/FAIL table, non-zero exit on any failure
pnpm test:e2e:all git json    # scripts whose name contains "git" or "json"
pnpm test:e2e:all zip-tree    # one suite of a merged script (LUME_E2E_GREP=zip-tree)
node tests/e2e/run-all.mjs --jobs 1 --shots   # serial, keep .screenshots/ artefacts
LUME_E2E_BROWSER=webkit pnpm test:e2e:all     # the same suite in Playwright's WebKit
LUME_E2E_PORT=5209 pnpm test:e2e:all          # private server on a fixed port
LUME_URL=http://127.0.0.1:5183 pnpm test:e2e:all  # reuse a running dev server

pnpm dev                      # http://127.0.0.1:5183 (single scripts read LUME_URL)
pnpm test:ui                  # e2e.mjs: smoke + extras suites
node tests/e2e/e2e-edit.mjs     # editing/save/conflict/markdown edit/width modes
node tests/e2e/e2e-git-write.mjs # Git tree/flat, stage/unstage/discard/commit, context menu
node tests/e2e/e2e-fileops.mjs  # create/rename/move/trash, tab remap, validation errors, ink/paper
node tests/e2e/e2e-file-clipboard.mjs # copy/cut/paste/duplicate, conflict naming,
                                   # recursive folder copy, cut-tab remap, keyboard,
                                   # background/root paste, cross-root, errors, ink/linen
LUME_E2E_GREP=workspace-manage node tests/e2e/e2e-workspace.mjs # add/remove root + reload .code-workspace, last root -> Welcome
node tests/e2e/e2e-file-compare.mjs # Select for Compare / Compare with…, file-diff tab,
                                   # split/unified, swap, prev/next, multi-root,
                                   # persistence, binary/error, ink/linen screenshots
node tests/e2e/e2e-split-view.mjs # open-to-side, two panes, divider ratio/persistence,
                                   # swap/focus/close, edit+save on the side, cleanup,
                                   # multi-root cross-root, palette, 980 px, ink/linen
LUME_E2E_GREP=zip-tree node tests/e2e/e2e-office.mjs # ZIP folder tree, counts, keyboard, large-archive cap, ink/paper 1440+980
node tests/e2e/e2e-json-tools.mjs # JSON toolbar, format/minify/validate/error jump, read-only tree, ink/linen 1440+980
node tests/e2e/e2e-search-replace.mjs # search replace current/all, regex groups, case/word, dirty skip, CONFLICT, ink/linen 980
node tests/e2e/e2e-draft-recovery.mjs # unsaved drafts: persist/reload/restore, save clears,
                                   # conflict mtime, rename remap, stale-drop, oversize caps
pnpm shots                    # all mock scenes -> .screenshots/
```

> 团队协作时不要直接跑上面的全量 `test:e2e:all`：成员只跑相关 suite 的
> `LUME_E2E_TIER=fast`，`full`/`release` 的时机与分工见根目录 `AGENTS.md`。

Every script exits non-zero when a step fails or the page logged an error, and
still runs standalone (`node tests/e2e/x.mjs` launches its own Chromium).
Related small scripts are merged into one file of `suite()`s (e2e-code,
e2e-markdown, e2e-settings, e2e-workspace, e2e-git-read, e2e-office, e2e.mjs);
each suite has its own browser context and runs alone with
`LUME_E2E_GREP=<suite> node tests/e2e/<file>.mjs`. Navigation uses
`gotoApp()`: the load event plus the app's readiness probe
(`window.__lumeE2e.ready()`, dev-server mock only) instead of "networkidle";
`resetApp()` clears storage without booting the app twice and `persisted()`
waits for the debounced state write instead of sleeping past it.
`tests/e2e/harness.mjs` holds the shared pieces: `getBrowser()` attaches to
`LUME_E2E_WS` when run-all provides it, `shot()` is a no-op under
`LUME_E2E_SHOTS=0` (run-all's default; pass `--shots` to keep them), and
`until()` / `quiet()` / `animationsDone()` replace fixed sleeps. Wait on the
condition the next assertion checks; a fixed `waitForTimeout` is only for an
absence check, a debounce or an animation under test, with a comment saying
which. run-all logs each script to `$TMPDIR/lume-e2e-logs/` and schedules
longest-first from the previous run's timings; scripts that read the
browser-wide clipboard never overlap.

```bash
pnpm typecheck
cd src-tauri && cargo test    # fsx / scope / git / search (incl. 4 fs_write tests)
pnpm build:app                # release .app (macOS)
```

The **packaged app** must be smoke-tested manually (or via CUA when the desktop
session is unlocked). It exercises Tauri IPC, the `lume://` protocol, native
window chrome and permissions that the browser build stubs out.

## Packaged app checklist

Launch `src-tauri/target/release/bundle/macos/Lume.app` (or the debug bundle).

1. **Window chrome** — drag the window by the titlebar; double-click zooms; traffic
   lights sit inside the 46 px bar without overlap; the search field is centered.
2. **Workspace** — Open folder… (⌘O), pick a Git repository. Tree loads, branch and
   change count appear in the status bar.
3. **Persistence** — change theme + open two tabs, quit (⌘Q or red button), relaunch.
   Workspace, tabs, theme, sidebar width and read positions are restored.
4. **Code viewer** — open a Rust/TS file; highlight, fold, ⌘F find, ⌘G go-to-line,
   copy a line link, open with default app.
5. **Markdown** — open a README containing Mermaid + KaTeX + relative images; diagram
   labels visible in all four themes; internal links open tabs; images load via
   `lume://`; external links open the system browser.
6. **Editing** — type in a code/Markdown file; the tab shows a dirty dot; ⌘S saves and
   flashes “Saved”; quit and relaunch, the text survives. Modify the file in another
   editor, type in Lume and ⌘S: a CONFLICT banner offers Reload from disk / Overwrite.
   With unsaved edits, trigger an external change: the tab is not reloaded and shows
   “Changed on disk”. Close the dirty tab / quit and cancel the confirmation: the
   tab/window stays. Markdown Edit → change a heading → ⌘S → Preview re-renders it.
7. **Document width** — Preview 窄 / 宽 / 通栏; wide fenced code, tables and Mermaid
   break out of the prose measure and scroll instead of clipping. The Markdown
   source/edit view spans the whole viewer at 1440 and 980 px (no narrow column).
8. **Context menu** — right-click inside code and Markdown (preview and source). Only
   the Lume menu appears (no Look Up / Translate / spellcheck / AutoFill). Copy
   requires a selection; Cut/Paste only in editable surfaces; Find in file opens the
   in-file panel (code) or the localized CodeMirror panel (Markdown source); Copy
   path / Copy relative path / Reveal in Finder / Open in default app work; the menu
   is keyboard-navigable and follows zh/en. ⌘C/⌘V and normal typing still work.
6. **Git** — Staged/Changes/Untracked sections as a directory tree (toggle to flat,
   persisted), file-type icons + compact status badges, folder/file stage, unstage
   and discard/delete with confirmation, commit composer (button + ⌘↵), then
   Changes/History, split/unified diff toggle, commit detail and patch viewer still
   work. Row text is not selectable; diff content is. Right-click a file row:
   Open diff / Open file / Reveal / Copy relative path / Copy absolute path / Open
   original file (opens a Lume tab, not the OS app). Verify with `git status`/`git log`
   that stage, discard and commit did what the UI shows. No push/branch operations.
7. **Search** — ⌘⇧F content search returns grouped hits and jumps to the line; ⌘P quick
   open fuzzy-matches files.
8. **Search & replace** — the Replace row is folded by default. The Replace toggle
   in the option toolbar (or ⌘⌥F anywhere in the panel) unfolds it and focuses
   the field; Esc on an empty Replace field folds it back. The match count shows
   once, in the results summary; the Replace row only says "Replacing…" while a
   batch runs. While folded, ⌘↵ in the search field does nothing. Actions
   stay disabled while searching, on a regex error, and when there are no results.
   "Replace" (or Enter in the Replace field) rewrites only the active hit — no
   other match on the same line; "Replace All" (or ⌘↵ in either field while the
   row is open) rewrites
   every occurrence on the matched lines and must not replace its own output
   again. Regex mode expands `$1`/`$2` capture groups; literal mode keeps `$1`
   literal. Case-sensitive and whole-word follow the same search options, and
   include/exclude filters bound the files touched. A file with an unsaved tab
   opens a dialog naming it; confirming skips that file and leaves the draft and
   the saved file untouched (Replace additionally shows a skip toast). After a
   successful batch the results, file tree and Git status refresh and a toast
   reports replaced / files / skipped / failed; the modified file re-reads in its
   open tab. Change the file in another editor after the search and hit Replace:
   the optimistic mtime check stops the batch with "changed on disk", writes
   nothing for that file and leaves the results stale until the next search.
   Nothing is written for binary, oversized or unreadable files; those are
   counted as skipped. Test in ink/linen and at 980×620 — the replace row must fit
   the narrow sidebar without horizontal overflow.
9. **HTML preview** — open a local `.html` with inline CSS/JS; it renders in the
   sandboxed frame, Source toggle works, reload works.
10. **Copy / paste** — text selection, ⌘C/⌘V inside inputs works (native Edit menu);
   CodeMirror undo/redo (⌘Z / ⇧⌘Z) works in editable text.
11. **Quit-time save** — make a change and immediately ⌘Q; the unsaved-changes prompt
    appears; accept or cancel; on accept, relaunch and confirm the saved (not dirty)
    text is what was last written.
12. **File operations** — "+" → New file/folder in the workspace root; right-click a
    folder → New file/folder inside it; rename an open file (tab path, title and
    reading position follow); move it to another folder (tab follows, no duplicate
    tab); move to Trash (confirmation names the item, tab closes, the entry appears
    in Finder's Trash and can be restored). Try duplicates, "bad/name", ".." moves,
    an existing destination, "move folder into itself", deleting a workspace root
    (must be refused) and renaming inside `.git` (must be refused). Verify the tree,
    quick open and search all show the same result, and that a multi-root group
    creates inside the expected root.
13. **Workspace root management** — open a `.code-workspace` with two or more
    folders. Group `…` menu and each root `…` menu list Add Folder / Reload
    Workspace File / Reveal / Refresh; the root menu also lists Remove Folder.
    Add a folder through the native picker: the new section appears, the sidebar
    switches to Files, the folder count grows in header/switcher/status bar, and
    the tree, search and quick open include it. Add the same folder again: an
    inline error appears and no duplicate root is created. Remove a folder: the
    dialog names it, says files on disk stay, Cancel changes nothing; Confirm
    closes only that root's tabs, keeps the other roots and their tabs, and the
    folder is still in Finder. Remove the last root: the group closes and Welcome
    returns. Edit the spec externally (add/remove a folder) and use Reload
    Workspace File: the toast reports the new count + added/removed, stale root
    tabs close, surviving tabs stay. Rename/delete the spec file and reload: an
    inline error appears above the roots, nothing is lost. Relaunch and confirm the
    group, its roots and tabs restore.
14. **Archive preview** — open a ZIP containing nested folders. Only root entries
    are listed and folders start collapsed; clicking a folder (or Right arrow)
    expands it, the chevron rotates and children indent; the folder row shows its
    item count and the footer the expanded count / total size; collapsing hides
    the descendants; clicking a file still previews text and images in memory
    (blob URLs revoked when switching); the filter still returns flat matches;
    `__MACOSX`, `.DS_Store` and AppleDouble entries are hidden. Switch ink/paper
    and the 980 px minimum width: no horizontal overflow.
15. **JSON tools** — open a `.json` file. The floating toolbar shows Format,
    Minify, a Valid chip and Tree view; a `.yaml` or `.ts` file shows none of
    them. Format indents by 2 spaces, preserves the trailing newline, marks the tab
    dirty, ⌘Z undoes it as one step and ⌘S saves it (reload the app: formatted text
    is on disk). Minify writes one compact line. Open a JSONC file with comments
    and trailing commas: it validates and shows the JSONC chip. Open invalid JSON:
    the chip shows line:column and a floating strip shows the message; clicking it
    selects the offending line. Toggle Tree view: branches expand/collapse,
    search matches expand their ancestors, copy path/value work, “expand all” on a
    large file stops at 2,000 rows with a notice, and returning to the editor keeps
    scroll and undo. Turn off Settings → Code → Enable text editing: Format/Minify
    are disabled (with a hint) but validation and Tree view still work. Verify in
    all four themes and at 980 px width.

## Security regression (packaged app)

Create `security-check.html` inside a workspace:

```html
<script>
  fetch("lume://localhost/Users/<you>/Library/Application Support/com.lume.reader/state.json")
    .then(r => r.text()).then(t => document.title = "LEAK " + t.length)
    .catch(e => document.title = "BLOCKED");
</script>
```

Open the file in Lume. Expected:

- The iframe CSP is `default-src 'none'; connect-src 'none'` — the fetch is blocked.
- The Rust `lume://` handler rejects paths outside opened workspaces (403).
- `fs_read_file` rejects the same path through IPC (workspace containment).
- The app window has no network access requirement beyond `ipc:`.

Also try a symlink inside the workspace pointing outside; it must be rejected after
canonicalisation.

Write-path security (editing):

- edit a file inside the workspace and save: content changes, mtime is fresh, file
  permissions are unchanged and no `.lume-*.tmp` file is left behind;
- edit the same file externally, then save in Lume: `CONFLICT:` banner, file unchanged
  until the user picks Reload or Overwrite;
- a symlink inside the workspace pointing to `/etc/hosts`: open it read-only and try
  to save — `fs_write` must reject it (canonical path outside the workspace);
- a UTF-16/GBK/binary file opens read-only; there is no Save button.

## Performance sanity

- Open a repository with >5k files: tree expansion stays responsive, quick open
  index is capped (80k), search reports truncation instead of freezing.
- Open a >2 MB text file: 512 KB preview with a banner, no UI freeze.
- Open a ZIP with >2,000 entries: only root rows render initially; expanding one
  huge folder stops at 1,200 visible rows with a cap notice, and collapsing it
  restores the short list without jank.
- Open a 20k-character single-line file: horizontal scrolling works, no document
  overflow.
- Open `config/inventory.json` (600 nested records, ~100 KB) and use Tree view:
  the tree opens with the large array collapsed, “expand all” renders exactly 2,000
  rows plus the cap notice instead of freezing, search narrows to a handful of
  rows, and switching back to the editor keeps the scroll position and undo.
- Resize to the 980×620 minimum: no horizontal shell overflow; outline remains
  reachable.

## File comparison (Select for Compare)

Browser coverage: `node tests/e2e/e2e-file-compare.mjs` (context menu, row marker,
file-diff tab label/tooltip, split/unified, swap, prev/next, multi-root across
roots, session restore, binary and unreadable-file states).

Packaged app:

1. Right-click a text file in the tree → **Select for Compare**. The row shows the
   quiet ⇄ marker; the active tab does not change. The item is absent on folders.
2. Right-click a different file (any folder, any root of a multi-root group) →
   **Compare with “…”**. A tab labelled `A ↔ B` opens; hovering it shows both
   absolute paths. The pending selection clears.
3. Header: both file names + relative directories (full path in the tooltip), swap,
   +/− stats, prev/next with `current/total`, Split/Unified and Reload. Swap flips
   the sides but keeps one tab; Alt+↑/↓ and the split drag handle behave like Git
   diffs. The tab never shows a dirty dot and ⌘S does nothing.
4. Compare a PDF/image (or any binary) against a text file: a clear “Not a text
   file” state, no crash, header still usable. Rename the file outside Lume and
   press Reload: the error/updated content re-reads.
5. Rename/move one side via the explorer: the comparison tab title, tooltip and
   paths follow. Move either side to Trash: the comparison tab closes. Switch
   workspace: the pending selection is gone.
6. Quit and relaunch: the comparison tab is restored and re-reads both files
   (autoRefresh on). Change one file in another editor: both sides refresh in
   place without losing the split/unified choice.
7. Compare files with unsaved editor drafts open: the comparison shows the saved
   disk content, not the draft (expected; a comparison never writes).

## Split viewer (two panes)

Browser coverage: `node tests/e2e/e2e-split-view.mjs` (19 checks: context-menu and
palette entry points, two viewers/titles, split marker, divider drag + keyboard +
double-click + localStorage persistence, swap/focus/close controls, editing and
⌘S in the secondary pane, tab-close / tab-activation / workspace-switch cleanup,
cross-root multi-root tabs, 980×620 layout, ink/linen screenshots
`split-view-*.png`).

Packaged app:

1. Open two files (or a file and a diff/commit). Right-click the inactive tab →
   **Open to the Side**. The viewer splits: the active tab stays on the left, the
   chosen tab appears on the right with a small header (title + focus / swap /
   close). The chosen tab shows the split marker in the tab bar. The active tab's
   **Open to the Side** item is disabled.
2. Drag the divider: the two panes resize live, the cursor is `col-resize` and
   the ratio stops at 25% / 75%. Double-click resets 50%; ←/→ on the focused
   divider moves by 2%. Quit and relaunch: the ratio is restored from
   `localStorage` (the split itself is runtime-only and starts closed).
3. Type in the secondary editor: its tab and header show the dirty dot; ⌘S saves
   that file (the primary file is untouched) and the split stays open. The
   primary pane's own scroll position and toolbar are unaffected.
4. Right-click the secondary tab → **Close Split**: the tab stays open in the tab
   bar. Close the secondary tab itself: the split closes automatically. Switch
   workspace with a split open: the split closes. In a `.code-workspace` group,
   open a tab from another root on the side: it reads and saves like a normal tab.
5. With two Markdown files split, focus the secondary pane: the outline switches
   to that document's headings and back when the primary pane is focused. The
   command palette lists **Open Active Tab to Side** and **Close Split** in the
   current UI language.
6. At 980×620 with a split open: the outline hides to give both panes room, the
   panes stay ≥250 px wide, the Markdown toolbar stays inside each pane, and the
   shell has no horizontal overflow.

## Settings (two-pane preferences window)

Open with ⌘, or the command palette. The dialog is 940×680 (capped by the
viewport) with a 220 px icon nav, a sticky search field and one scrolling pane.

- **Focus** — the search field receives focus on open; Tab stays inside the
  dialog and its focus is restored to the trigger on close. Escape in the search
  field clears the query before it closes the dialog.
- **Search** — typing filters rows by label and hint (section titles match the
  whole section); the nav only lists sections with matches and shows
  "No matching settings" when nothing matches. The X button uses the same clear
  action. Escape from the field clears it.
- **Appearance** — theme cards (Follow system + four themes) apply instantly and
  persist; language segmented; Reduce motion; Material transparency slider
  (45–100%) updates `--material-alpha` live and the modal chrome follows it.
- **Reading / Code** — document size stepper, document width, outline; code font
  family, code size, wrap and line numbers. Every value survives a relaunch.
- **Terminal** — height stepper (180–480 px, step 20) changes the drawer height
  immediately and persists; no shell is spawned from settings.
- **Code** — Enable text editing (default on) turns the editable CodeMirror and the
  Markdown Edit toggle off/on live; with it off every text file is a read-only view
  again (no Save button, no dirty dot).
- **Privacy** — ignored-folder textarea commits after a 0.5 s debounce and on
  blur; Show ignored files. Check that editing ignored patterns refreshes the
  explorer and search after closing.
- **About** — Lume / version / one-line product statement; Reset asks for
  confirmation, restores defaults, keeps the dialog open and remains usable.
- **Responsive** — at 980×620 the dialog is 932×548 with no horizontal scrolling
  in any section; below 820 px the nav collapses to icons only.
- **Reduced motion** — with "Reduce motion" on, section reveals and theme
  crossfades become instant.
## File clipboard (copy / cut / paste / duplicate)

Browser coverage: `node tests/e2e/e2e-file-clipboard.mjs` (13 checks: menus,
conflict numbering, recursive folder copy, cut + open-tab remap, Duplicate,
keyboard, input/editor clipboard isolation, self-descendant error, background and
multi-root root-header paste, cross-root copy and cut, ink/linen screenshots).

Packaged app:

1. Right-click a file → Copy; right-click a folder → Paste. The copy appears
   inside the folder and is selected, the source is untouched, no tab opens and a
   toast names the new file (a Finder/`ls` check shows the real bytes).
2. Copy `README.md` and paste it into its own folder twice: the copies are named
   `README copy.md` then `README copy 2.md` (zh: `README 副本.md`,
   `README 副本 2.md`), keep their extension icon and open correctly.
3. Copy a folder with nested files, paste it elsewhere and open a file inside the
   copy: contents match, nested `.git` metadata was not cloned, permissions of
   executables are preserved (`ls -l`).
4. Open a file in a tab, Cut it (`⌘X`), paste into another folder: the file moves,
   the tab keeps its label and now reads the new path; `git status` shows one
   delete + one add (not a broken tab).
5. Duplicate a file and a folder: copies sit beside the originals as
   `name copy.ext` / `name copy` (zh `副本`) and the originals stay.
6. Focus the tree (click a row) and use `⌘C`, `⌘X`, `⌘V`: the focused row is
   copied/cut and pasted into the focused folder (or a focused file's parent).
   Then focus the code editor and an input: `⌘C`/`⌘V` stay native (no file toast,
   text copy/paste works).
7. Right-click the empty area below the tree → Paste here pastes into the
   workspace root. In a `.code-workspace` group, right-click a root header and
   paste: the entry lands in that root, and Cut + root paste moves a file between
   roots of the same group.
8. Try invalid moves: copy a folder and paste it inside itself (refused with a
   toast, nothing created, clipboard kept); cut into a folder that already has the
   same name (refused); verify `.git` and workspace roots are never offered.

## Crash recovery for unsaved drafts (task-43)

Browser coverage: `node tests/e2e/e2e-draft-recovery.mjs` (10 steps: persist →
reload → restore, save clears, conflict mtime, Markdown, rename remap, stale-drop,
oversize caps; screenshots `draft-recovery-*.png`). The mock persists drafts in
`localStorage` under `lume.mock.state.v1` → `session.drafts`.

Packaged app (Tauri `state_save` → `state.json` → `session.drafts`; no Rust schema
change):

1. Open a text file, type a distinctive line (do **not** save). Quit within ~1 s via
   the red button / ⌘Q; relaunch. The tab restores **dirty**, the editor shows the
   exact text, the status bar says “Unsaved changes”, and a toast reports
   “Restored unsaved edits in 1 tab”. The file on disk is unchanged (check with
   another editor / `git diff`).
2. Type again and wait ~1 s, then kill the app process (`kill -9`) or force-quit.
   Relaunch: the draft is restored (the write is a 400 ms debounce into the atomic
   `state.json` rename, so a hard crash loses at most the last fraction of a second).
3. Save (⌘S), then quit and relaunch: the tab is clean, the disk text is what was
   saved, and `state.json` contains no draft for that path (`session.drafts`).
4. With a draft restored, modify the file in another editor, then ⌘S in Lume: the
   normal “Changed on disk” CONFLICT banner appears — the recorded mtime was kept
   with the draft. Reload from disk clears the draft.
5. Rename the file in the explorer while it has a draft, then quit and relaunch: the
   tab comes back at the new path, dirty with the draft (identity remapped). Close
   the tab before quitting instead: on relaunch no draft/tab for it is restored and
   the record is pruned from `state.json`.
6. Close a dirty restored tab: the usual confirmation appears; cancelling keeps tab
   and draft; confirming discards both (the payload no longer carries the draft).
7. Paste > 512 KiB of text into an editor without saving: a toast says the draft is
   too large to recover; relaunch and confirm the tab is clean and the huge text is
   gone. Drafts for image/PDF/Office/media/diff/commit tabs never appear in
   `session.drafts`.
8. Move the workspace folder away while Lume is closed, relaunch: drafts for that
   workspace/root are dropped (the folder entry stays “unavailable”).

