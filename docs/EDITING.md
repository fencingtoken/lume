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
- `setTabDraft(tabId, text)` / `clearTabDraft(tabId)` — unsaved editor text is kept
  in memory (switching tabs unmounts the viewer) **and** mirrored into the persisted
  state file on a 400 ms debounce, so a crash or relaunch restores it as a dirty tab
  (see §9). Clearing (save, close/discard, revert, delete) removes the persisted copy
  within 60 ms; a rename moves it to the new identity;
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

**Find / replace** (code viewer and both Markdown editors) is one floating card in
the editor's top-right corner (`findPanel.ts` via `search({ createPanel })`,
styles in `src/styles/find.css`); it never pushes the code down. Row 1: a chevron
that folds the replace row, the query field with the live "3/12" count and the
Aa / ab / .* toggles inside it, previous / next / select all, close. Row 2
(editable editors only; absent when read-only): replace field, Replace, Replace
all. Keys: Enter / ⇧Enter / ⌥Enter in the query, Enter / ⌘Enter in replace,
⌘F, ⌥⌘F (opens the replace row), ⌘G / ⇧⌘G, Esc. Matches use the theme accent.

**CodeViewer** (`src/features/viewer/code/CodeViewer.tsx`) keeps syntax highlight,
folding, find panel, go-to-line, line anchors, copy-link and reading position. When
editable it adds CodeMirror `history()` (native undo/redo keys), `defaultKeymap`,
`indentWithTab` and a `Mod-s` binding. Read-only guards: editing setting off,
`content.truncated`, encoding ≠ UTF-8 or binary kind. An empty UTF-8 file is editable
(a file just created from the tree opens straight into the editor); it shows the
"empty file" state only when editing is off. Recreating the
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

**JSON tools (task-39).** `.json` and `.jsonc` files get a JSON toolbar
cluster in the floating toolbar: **Format**, **Minify**, a validation chip and a
**Tree view** toggle. YAML, JS object literals and notebooks are deliberately
excluded. The feature lives in `src/features/viewer/code/json/`:

| File | Responsibility |
| --- | --- |
| `jsonFlavor.ts` | `.json` / `.jsonc` detection; everything else is untouched |
| `jsonUtils.ts` | pure parsing, JSONC masking, line/column mapping, format/minify |
| `jsonTree.ts` | pure tree model, filter, flatten and the visible-row cap |
| `JsonToolbar.tsx` | format/minify/status/tree controls and the JSONC badge |
| `JsonTreeView.tsx` | read-only collapsible tree with search, copy and keyboard nav |
| `json.css` | token-based tree/chip styles, reduced-motion handling |

- **Format** pretty-prints with a 2-space indent. The document EOL (`\n` or
  `\r\n`) and the trailing-newline state are preserved. It is one CodeMirror
  transaction, so ⌘Z undoes the whole transform, the tab turns dirty and ⌘S
  saves it. **Minify** writes compact one-line JSON with the same transaction,
  undo, dirty and trailing-newline rules.
- **Validate** runs on load and after a 240 ms debounce while editing. The chip
  shows `Valid` (or `Line n:m` when invalid); the invalid chip is a button that
  selects the offending character and scrolls to it, and a floating strip shows
  the full parser message. When `JSON.parse` omits a position (trailing commas
  in V8), a small built-in scanner recovers the offset.
- **Strict vs JSONC.** `.json` uses strict JSON, so comments and trailing commas
  are errors. `.jsonc` masks `//` and `/* */` comments and trailing commas
  before parsing while preserving every offset/newline, and the toolbar labels
  it **JSONC**. Format/minify on a JSONC file necessarily drop comments; the
  tooltip says so.
- **Tree view** renders objects/arrays with key, type badge, primitive preview
  and child count. Expand/collapse one row or all rows; search keys and
  primitive values (matches force-expand their ancestor chain); copy a row's
  JSONPath (`$.items[6].sku`) or compact JSON value. The tree is read-only.
  Very large documents stop at 2,000 visible rows (and 20,000 built nodes) with
  a notice — collapse or search to narrow the view.
- The CodeMirror editor stays mounted behind the tree (`visibility: hidden`),
  so switching Tree view back preserves scroll, selection and undo history. The
  floating toolbar remains above the tree in both modes.
- **Read-only JSON** (editing setting off, non-UTF-8, truncated) disables
  Format/Minify with a native hint; validation and the tree remain available.

## 5. Document width

`settings.docWidth` now has three values: `narrow` (720 px measure), `wide`
(900 px) and `full` (viewer width). The toolbar exposes the same three modes in
Preview; Settings → Reading also lists them.

Layout rules (`markdown.css`):

- the text column keeps `--md-measure`; paragraphs, headings, lists and blockquotes
  are centred within it;
- when the viewer pane is 880 px or narrower (sidebar and outline open on a
  laptop), the side padding drops from 44 px to 28 px (16 px in `full`), so
  `wide` still widens past the 720 px measure;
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
node tests/e2e/e2e-json-tools.mjs   # 18 JSON steps: format/minify/validate/jump/tree
node tests/e2e/e2e-draft-recovery.mjs # 10 draft steps: persist/reload/restore, save,
                                    # conflict mtime, rename remap, stale-drop, oversize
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

JSON fixtures live in `src/mock/fixtures.ts` under `config/`:
`app.json` (compact nested/unicode), `workspace.jsonc` (comments + trailing
commas), `broken.json` (invalid, line 6:3), `settings.yaml` (gating) and a
generated 600-record `inventory.json` (tree search + node cap). The suite checks
JSON-only toolbar gating, Format (2-space indent, trailing newline, dirty,
undo/redo, ⌘S save + reload), Minify, strict vs JSONC validation, the line:column
error jump, tree expand/collapse/search/copy/2,000-row cap, keyboard navigation,
read-only JSON, linen theme + English labels and the 980 px minimum width.

Screenshots: `.screenshots/edit-code-dirty-ink.png`, `edit-conflict-ink.png`,
`edit-stale-ink.png`, `edit-context-ink.png`, `edit-context-paper.png`,
`edit-context-md-ink.png`, `edit-context-md-edit-ink.png`,
`edit-markdown-preview-ink.png`, `edit-markdown-conflict-ink.png`,
`edit-markdown-paper.png`, `edit-code-paper.png`, `edit-width-full-ink.png`,
`edit-source-980-ink.png`, `edit-wide-980-ink.png`,
`edit-source-readonly-980-ink.png`, `edit-draft-restored-980-ink.png`, `edit-readonly-980-ink.png`.

JSON screenshots: `.screenshots/json-tools-ink.png`, `json-tree-ink.png`,
`json-tree-search-ink.png`, `json-tree-cap-ink.png`, `json-invalid-ink.png`,
`json-readonly-ink.png`, `json-tools-linen.png`, `json-tree-linen.png`,
`json-tree-980.png`.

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
9. JSON: open a `.json` file — the floating toolbar shows Format, Minify, a Valid
   chip and Tree view. Format indents by 2 spaces and ⌘Z undoes it; ⌘S saves and the
   dirty dot clears. Open a JSONC file with comments: it validates and is labelled
   JSONC. Open invalid JSON: the chip shows line:column, clicking it jumps to the
   error, and a floating strip shows the parser message. Toggle Tree view: expand a
   branch, search a key/value (matches auto-expand), copy a path and a value, expand
   all on a large file (the 2,000-row notice appears), then return to the editor —
   scroll and undo still work. Turn off Settings → Code → Enable text editing: Format
   and Minify are disabled but validation and Tree view still work.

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
- JSON format/minify drop comments and trailing commas in `.jsonc` files. There is
  no comment-preserving CST; validation is the only non-destructive JSONC path.
- Formatting normalizes number notation (`1e6` → `1000000`) and keeps
  `JSON.stringify`'s insertion-ordered keys; it does not sort keys.
- The tree builds up to 20,000 nodes in memory and renders up to 2,000 rows; very
  large documents are not virtualized (search or collapse is the escape hatch).
- JSON tooling is extension-gated: YAML, JSON5, `.ipynb` and JS object literals keep
  the plain code viewer.

## 9. Crash-safe drafts (task-43)

Unsaved editor text is no longer only in memory: a debounced copy rides in the
**persisted state file**, so a full quit, a crash or a page reload restores it as a
dirty tab with the exact text.

### 9.1 Where it lives

- Transport: the existing `state_save` payload. Drafts live inside `session.drafts`
  (`PersistedDraft[]`) — the native `state.json` keeps `session` as opaque JSON, so
  no Rust schema change is needed. The browser mock persists the same blob in
  `localStorage` (`lume.mock.state.v1`), and the e2e suite reads it directly.
- Identity: `workspaceId + kind + absolute path` (`draftKeyFor`), **not** the runtime
  tab id. `tabId` is stored for debugging only and recomputed on hydrate, so a draft
  follows a file across a rename and across a restart. Helpers: `src/lib/drafts.ts`.
- Runtime: `drafts: Record<tabId, text>` still feeds the editors (tab switch), while
  `collectPersistedDrafts` serialises only dirty, non-preview, `kind: "file"` tabs
  whose path still belongs to an available root. Binary/diff/commit/preview tabs are
  never serialised.
- Size caps: **512 KiB per draft** and **2 MiB total** (UTF-8 bytes). The active tab
  wins the total cap; a skipped draft stays in memory and a localized toast
  (`edit.draftTooLarge` / `edit.draftTooMuch`) explains why it will not survive a
  restart.
- Timing: editor → store hops at 200 ms, store → state file at 400 ms (a keystroke
  storm writes the file at most ~2.5×/s), and clearing (save/close/rename/delete)
  flushes in 60 ms. `beforeunload`/`pagehide` flush the last un-hopped text and force
  a persist; the native quit handler calls `flushPendingDrafts()` before its forced
  persist. Nothing blocks the UI and no file is ever written automatically.

### 9.2 Hydration rules

On launch each restored tab is matched by identity. A matching record:

1. must still belong to an **available** workspace and an available root (standalone
   file workspaces use `entryFile`); otherwise it is dropped;
2. must be non-empty and within the caps; otherwise it is dropped;
3. otherwise it becomes `drafts[tab.id]`, the tab is marked **dirty**, and the
   recorded `savedMtime` is restored as the save baseline.

Dropped records are pruned from the state file immediately (a forced persist runs
when anything was dropped). The active tab, tab order, reading positions and sidebar
state still come from the normal session restore. A restored dirty tab keeps the
usual close/quit confirmation. A restored draft **never** overwrites the file: the
editor shows the text and marks the tab dirty; the first save still uses the
optimistic mtime check, so a file that changed while Lume was closed produces the
normal CONFLICT banner (Reload from disk / Overwrite).

If the file's tab was closed before the crash (so it is not in the persisted
session), its draft record is dropped — closed tabs do not resurrect.

### 9.3 Clearing triggers

| Event | Effect |
| --- | --- |
| Save (⌘S / button / menu) | draft removed in memory + state file within 60 ms (`markTabSaved`) |
| Reload from disk / overwrite | draft removed (`markTabSaved` / `clearTabDraft`) |
| Close tab / close others / close all | draft removed (after the dirty confirmation) |
| Rename or move | draft remapped to the new identity |
| Delete to Trash / remove root / remove workspace | drafts for the closed tabs removed |
| App quit | pending text flushed, then a forced persist |

`setTabMtime(tabId, mtime)` records the mtime of the version an editor loaded, without
touching the dirty flag. It is skipped for dirty tabs, so a restored draft keeps the
mtime that was captured with it and the first save can still detect an external
change.

### 9.4 Tests

`tests/e2e/e2e-draft-recovery.mjs` (browser mock, 10 steps, no console errors):

- typing writes a draft with the stable key, `tabId`, `savedMtime` and `updatedAt`,
  and the tab is persisted alongside it;
- a full reload restores a dirty tab with the exact editor text and the
  “Unsaved edits restored” toast;
- saving removes the persisted draft immediately and a reload shows clean disk text;
- an external mtime bump while “closed” still yields the CONFLICT banner after a
  restore (the draft text is kept);
- Markdown restores into edit mode and saves/renders again (Linen screenshot);
- rename remaps the draft identity and a session restore (plain URL, no scene
  fixture) reopens the renamed tab dirty;
- a ghost draft record without a matching/valid tab is dropped **and pruned** from
  the state file; a draft whose persisted tab was removed is not restored;
- a 540 KiB draft is skipped, reported by a localized toast and does not come back;
- the payload only ever contains absolute text-file paths.

Screenshots: `.screenshots/draft-recovery-code-ink.png`,
`draft-recovery-conflict-linen.png`, `draft-recovery-markdown-linen.png`,
`draft-recovery-oversize-linen.png`, `draft-recovery-rename-ink.png`.

Packaged-app smoke is listed in `docs/QA.md` (“Crash recovery for unsaved drafts”).
