# Lume QA / smoke checklist

This document covers verification that the browser mock suite cannot reach. The
automated suite (Playwright) runs against the mock backend:

```bash
pnpm dev                      # http://127.0.0.1:5183
pnpm test:ui                  # e2e.mjs + e2e-extras.mjs
node tests/e2e/e2e-edit.mjs     # editing/save/conflict/markdown edit/width modes
node tests/e2e/e2e-git-write.mjs # Git tree/flat, stage/unstage/discard/commit, context menu
node tests/e2e/e2e-fileops.mjs  # create/rename/move/trash, tab remap, validation errors, ink/paper
node tests/e2e/e2e-workspace-manage.mjs # add/remove root + reload .code-workspace, last root -> Welcome
node tests/e2e/e2e-zip-tree.mjs # ZIP folder tree, counts, keyboard, large-archive cap, ink/paper 1440+980
pnpm shots                    # all mock scenes -> .screenshots/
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
8. **HTML preview** — open a local `.html` with inline CSS/JS; it renders in the
   sandboxed frame, Source toggle works, reload works.
9. **Copy / paste** — text selection, ⌘C/⌘V inside inputs works (native Edit menu);
   CodeMirror undo/redo (⌘Z / ⇧⌘Z) works in editable text.
10. **Quit-time save** — make a change and immediately ⌘Q; the unsaved-changes prompt
    appears; accept or cancel; on accept, relaunch and confirm the saved (not dirty)
    text is what was last written.
11. **File operations** — "+" → New file/folder in the workspace root; right-click a
    folder → New file/folder inside it; rename an open file (tab path, title and
    reading position follow); move it to another folder (tab follows, no duplicate
    tab); move to Trash (confirmation names the item, tab closes, the entry appears
    in Finder's Trash and can be restored). Try duplicates, "bad/name", ".." moves,
    an existing destination, "move folder into itself", deleting a workspace root
    (must be refused) and renaming inside `.git` (must be refused). Verify the tree,
    quick open and search all show the same result, and that a multi-root group
    creates inside the expected root.
12. **Workspace root management** — open a `.code-workspace` with two or more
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
13. **Archive preview** — open a ZIP containing nested folders. Only root entries
    are listed and folders start collapsed; clicking a folder (or Right arrow)
    expands it, the chevron rotates and children indent; the folder row shows its
    item count and the footer the expanded count / total size; collapsing hides
    the descendants; clicking a file still previews text and images in memory
    (blob URLs revoked when switching); the filter still returns flat matches;
    `__MACOSX`, `.DS_Store` and AppleDouble entries are hidden. Switch ink/paper
    and the 980 px minimum width: no horizontal overflow.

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
- Resize to the 980×620 minimum: no horizontal shell overflow; outline remains
  reachable.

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
