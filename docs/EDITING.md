# Editing text files

Lume started as a read-only reader. It still treats **previews** as read-only, but
**text files are now editable by default** (task-29). This document describes the
model, the write security boundary, conflict handling, what remains read-only, and
how to verify it.

## 1. The model

| File type | Viewer | Editable? |
| --- | --- | --- |
| text / code (ts, js, rs, py, go, json, yaml, toml, sh, css, html source, …) | CodeMirror | **Yes** — edit in place, ⌘S saves |
| Markdown | rendered preview by default, Edit tab = CodeMirror source | **Yes** — Edit / Preview toggle |
| diff, commit, patch | merge / diff / patch viewer | No |
| notebook (.ipynb) | cell renderer | No |
| images, PDF | image / pdf.js | No |
| DOCX, PPTX, XLSX | Office renderers | No |
| ZIP | archive browser | No |
| video, audio | media player | No |
| HTML (.html) | sandboxed preview + source toggle | No (source is read-only) |
| binary, large (> 2 MB preview), non-UTF-8 (UTF-16/GBK) | read-only guards | No |

The setting **Code → Enable text editing** (`settings.editableText`, default `true`)
turns the editable path off globally; text files then behave exactly like the old
read-only viewer.

## 2. Write security (`fs_write`)

`src-tauri/src/fsx.rs` adds exactly one write command:

```rust
#[tauri::command]
pub fn fs_write(path: String, content: String, expected_mtime: Option<i64>)
    -> Result<WriteResult, String>;
// WriteResult { path, mtime, size }
```

Rules, in order:

1. **Existing file only.** `fs::canonicalize` + `is_file()`. New files and
   directories are rejected (`该路径不是文件`).
2. **Workspace containment.** `scope::require(&canonical)` — the canonical target must
   live inside a folder registered by `workspace_open`. Symlinks are resolved, so a
   link inside the workspace that points outside is rejected; prefix siblings
   (`/repo-evil` vs `/repo`) are rejected. The renderer can open a new workspace, but
   that is the same trust boundary as before.
3. **UTF-8 text only.**
   - the submitted string must be valid UTF-8 (guaranteed by the IPC type) and must
     not contain NUL bytes;
   - the *existing* file's first 8 KiB are probed: a UTF-16 BOM (FE FF / FF FE) or a
     NUL byte rejects the write, so a binary/UTF-16 file can never be clobbered by a
     decoded preview;
   - the frontend additionally keeps non-UTF-8 encodings (the reader decodes them
     with chardetng) read-only.
4. **Size cap.** 8 MiB per save. Files above the 2 MiB preview limit are not editable
   anyway.
5. **Atomic replace.** The content is written to a hidden temp file in the same
   directory (`.name.lume-<pid>-<nanos>.tmp`), best-effort `fsync`, original
   permissions are copied with `set_permissions`, then `rename(temp, target)`.
   A crash or a full disk leaves the old file intact; the temp file is removed on
   failure. Writing in the same directory keeps the rename atomic on one filesystem.
6. **Optimistic concurrency.** With `expectedMtime`, the current mtime is compared to
   the caller's snapshot; a difference larger than 1 ms returns
   `Err("CONFLICT: …")` **before** writing. The renderer uses the `CONFLICT:` prefix to
   distinguish a conflict from an I/O error.

The command is registered in `lib.rs` (`generate_handler!`). `lume://`,
`fs_read_file`, git and search remain read-only.

## 3. Frontend save lifecycle

`src/lib/ipc.ts`: `api.writeFile(path, content, expectedMtime?)`.
`src/types.ts`: `Tab` gained `dirty`, `savedMtime`, `saveToken`, `externalChange`.

`src/store/appStore.ts` owns the bookkeeping:

- `setTabDirty(tabId, dirty)` / `markTabSaved(tabId, mtime)` — dirty dot + saved mtime;
- `requestSave(tabId)` / `requestSaveAll()` — bump `saveToken` on dirty text tabs; every
  editor watches the token, so ⌘S, the native **File → Save** menu, the command
  palette and the Save button all take the same path;
- `setTabDraft(tabId, text)` / `clearTabDraft(tabId)` — unsaved editor text is kept in
  memory (never persisted to disk), because switching tabs unmounts the viewer. Up to
  one draft per dirty tab (≤ 8 MiB each); closing the tab drops its draft;
- `setTabExternalChange(tabId, value)` — a watcher batch touched a tab that has unsaved
  edits. The store **does not** bump `reloadToken` for dirty tabs; it flags
  `externalChange` and the editor shows “Changed on disk” with **Reload from disk** /
  **Keep editing**. Clean tabs keep the old behaviour and reload in place.

The shared hook `src/features/viewer/code/useFileSave.ts` implements the optimistic
save: `saving → saved` (subtle inline status, 1.6 s), `CONFLICT` (banner with
**Reload** = re-read and discard local text, **Overwrite** = write without
`expectedMtime`), or a plain failure banner with retry. It is used by both CodeViewer
and the Markdown source editor.

Closing affordances:

- a dirty tab shows a small accent dot before its close button;
- closing a dirty tab (button, ⌘W, palette, context menu) asks
  `放弃「文件」中未保存的修改？` via `window.confirm`;
- the native window close/quit handler asks `还有未保存的修改，确定要退出吗？` before
  persisting and destroying the window.

## 4. Editors

**CodeViewer** (`src/features/viewer/code/CodeViewer.tsx`) keeps syntax highlight,
folding, find panel, go-to-line, line anchors, copy-link and reading position. When
editable it adds CodeMirror `history()` (native undo/redo keys), `defaultKeymap`,
`indentWithTab` and a `Mod-s` binding. Read-only guards: editing setting off,
`content.truncated`, encoding ≠ UTF-8, binary kind, or an empty file. Recreating the
editor (theme/font/wrap changes, conflict reload) starts from the draft when one
exists, so a re-render cannot lose text.

**Context menu.** Right-clicking inside code or Markdown content no longer shows
the macOS WebView menu (Look Up / Translate / spelling). Both viewers intercept
`contextmenu`, clamp a Lume `Menu` at the viewport edges and expose localized
actions: Copy (selection only), Cut/Paste (editable surfaces only), Select all, Find
in file (CodeViewer panel; the Markdown source editor uses a localized CodeMirror
search panel), Go to line (code only), Copy path, Copy relative path, Reveal in
Finder and Open in default app. `Shift+F10` / the context-menu key opens the same
menu from the keyboard. ⌘C/⌘V/⌘X/⌘A and typing keep working normally.

**MarkdownViewer** keeps the rendered preview as the default. The toolbar toggle is
**Preview / Edit** when editing is enabled (it stays **Rendered / Source** when
disabled). Edit mounts a small CodeMirror Markdown editor with the same save/dirty/
conflict behaviour; Preview re-renders the current source, including unsaved text.
Relative images, links and the outline keep working. Returning to a dirty tab
re-opens Edit mode.

## 5. Document width

`settings.docWidth` now has three values: `narrow` (720 px measure), `wide`
(900 px) and `full` (viewer width). The toolbar exposes the same three modes in
Preview; Settings → Reading also lists them.

Layout rules (`markdown.css`):

- the text column keeps `--md-measure`; paragraphs, headings, lists and blockquotes
  are centred within it;
- fenced code blocks, tables and Mermaid diagrams break out of the measure
  (full document width) and scroll horizontally inside their own wrapper;
  Mermaid centres when the diagram fits and does not clip at the edges;
- the read-only **Source** view and the **Edit** view use the full viewer width
  (no prose measure, standard code padding, horizontal scroll) at every viewport
  size, including 980 px.

## 6. Tests

Browser mock (`src/mock/index.ts`): `fs_write` stores text in an in-memory map (also
mirrored to `sessionStorage` so a reload re-reads it), `fs_read_file`, the file index
and search read that map back, and a stale `expectedMtime` returns the same
`CONFLICT:` error. `window.__lumeMockTouch(path)` simulates an external save for the
conflict tests.

```bash
pnpm typecheck
cd src-tauri && cargo test        # includes 4 fs_write tests
cd src-tauri && cargo check --all-targets
node tests/e2e/e2e-edit.mjs         # 21 browser steps, screenshots in .screenshots/
```

Rust tests: scoped write to a temp file (content + fresh mtime + no temp leftovers),
outside-scope rejection (file unchanged), binary/UTF-16 rejection + NUL rejection, and
stale `expectedMtime` → `CONFLICT:`.

E2E: editable CodeMirror, dirty dot, ⌘S + saved status, reload re-reads the saved text,
CONFLICT banner → Reload / Overwrite, stale watcher notice, close-confirm discard,
right-click Lume menu (zh + en, copy path → clipboard, typing/⌘C still work),
Markdown Edit/Preview + save + conflict + context menu + localized find panel,
narrow/wide/full widths, wide code/table breakout with scrolling, full-width source
pane at 980 px, read-only fallback when the setting is off, and unsaved drafts
surviving a tab switch.

Screenshots: `.screenshots/edit-code-dirty-ink.png`, `edit-conflict-ink.png`,
`edit-stale-ink.png`, `edit-context-ink.png`, `edit-context-paper.png`,
`edit-context-md-ink.png`, `edit-context-md-edit-ink.png`,
`edit-markdown-preview-ink.png`, `edit-markdown-conflict-ink.png`,
`edit-markdown-paper.png`, `edit-code-paper.png`, `edit-width-full-ink.png`,
`edit-source-980-ink.png`, `edit-wide-980-ink.png`,
`edit-source-readonly-980-ink.png`, `edit-draft-restored-980-ink.png`, `edit-readonly-980-ink.png`.

## 7. Manual smoke (packaged app)

1. Open a folder, open a `.ts` file, type — the tab shows a dirty dot and the toolbar
   a Save button. ⌘S saves; the dot disappears and “Saved” flashes. Quit and relaunch:
   the text is there.
2. Edit the same file in another editor; type in Lume and ⌘S → **Changed on disk**
   banner. Reload discards the local text; editing again and Overwrite writes it.
3. With unsaved edits, modify the file externally: the tab shows the stale banner and
   is **not** reloaded under the cursor.
4. Right-click inside code and Markdown: only the Lume menu appears (no Look Up /
   Translate / spelling). Copy path, Reveal in Finder, Find in file and Go to line
   work; the items follow the UI language.
4. Close a dirty tab / quit: a confirmation appears; cancelling keeps the tab/window.
5. Markdown: Edit → change a heading → ⌘S → Preview shows it. Relative images still
   load through `lume://`; the outline follows the preview.
6. Width: Preview → 窄 / 宽 / 通栏; a wide fenced block and a wide table scroll inside
   their own frame instead of clipping.
7. Settings → Code → Enable text editing off: code/Markdown return to read-only, no
   Save button, images/PDF/Office/media unchanged.
8. Security: try to open a symlink inside the workspace that points to a file outside
   it, edit and save — the write must be rejected; the original outside file must be
   unchanged.

## 8. Known gaps

- UTF-16 and legacy-encoded text files (GBK…) stay read-only; there is no encoding
  switch on save.
- No autosave, no multi-file atomic save, no three-way merge: conflicts are
  reload-or-overwrite.
- External change detection is mtime-based (±1 ms). A same-mtime rewrite by another
  program is not detected.
- Mermaid diagrams that are wider than the viewer are scaled by Mermaid's own
  `useMaxWidth` instead of scrolling; the container breaks out and never clips, but a
  truly scrollable wide diagram needs `useMaxWidth: false` in `mermaid.ts` (out of
  this task's write scope).
- The status bar still shows the global “Read only” label (owned by the shell); it
  should become per-tab (“Editable” for text, “Read only” for previews).
