# File operations (create · rename · move · delete to Trash)

Lume can now manage the files it reads. The explorer exposes four safe
operations; each one is a scoped Tauri command with a matching mock for the
browser build, and every write path is guarded by `scope.rs`.

## Commands

| Command | Arguments | Result |
| --- | --- | --- |
| `fs_create` | `path`, `kind: "file" \| "dir"` | `FileNode` (name/path/relPath/kind/size) |
| `fs_rename` | `path`, `new_path` | `FileNode` at the new path |
| `fs_delete_to_trash` | `path` | `()` — the entry is in the system Trash |
| `fs_copy` | `source`, `destination` (folder), `name?` | `FileNode` of the copy |

IPC wrappers in `src/lib/ipc.ts`: `api.createPath`, `api.renamePath`,
`api.copyPath`, `api.deleteToTrash`.

## Safety rules (Rust)

Every command starts from the canonicalised path and calls `scope::require`:

- **Create** – the parent must exist, be a directory, be inside a registered
  workspace and must not be inside `.git`. The target must not exist
  (`create_new` for files, so a race cannot clobber anything). Names are
  validated: non-empty, not `.`/`..`, no separators or NUL, at most 255 bytes,
  not `.git`.
- **Rename / move** – source and destination parent are canonicalised; both may
  live in *any* opened workspace root (moving between roots of one multi-root
  group works). Refused: workspace roots, `.git` contents, overwriting an
  existing destination, moving a folder into itself, and anything that escapes
  the opened scopes. A cross-volume move of a single file falls back to
  copy + delete; cross-volume folder moves return a clear error instead of a
  half-move.
- **Delete to Trash** – uses the `trash` crate (system Trash, restorable from
  Finder). Refused: workspace roots, `.git` contents, paths outside the opened
  scopes. Lume never permanently deletes.
- `fs_write` (editing) is unchanged: existing UTF-8 text files only.

New helpers in `scope.rs`: `root_for(path)` (deepest registered root, used for
`relPath` and root protection) and `is_root(path)` (used to refuse deleting or
renaming a workspace root). They are additive; read commands behave exactly as
before.

## Explorer UI

- **Header "+" menu** — New file / New folder in the workspace root. Hidden in
  stand-alone file mode (there is no folder tree). A multi-root group creates in
  its first available root; each tree's context menu creates inside that root.
- **Context menu** — files: Rename… / Move… / Move to Trash (plus the existing
  open/preview/reveal/copy actions); folders additionally get New file / New
  folder inside them.
- **PromptDialog** — one input, Enter confirms, Escape cancels, the default name
  of a rename is selected, validation and native errors render inline (the
  dialog stays open on failure).
- **Move dialog** — asks for a destination folder *relative to the owning
  workspace root* (`.` or empty = root). It validates traversal (`..`), absolute
  paths, `.git` and folder-into-itself before calling the backend; a missing
  destination folder is reported inline by the command.
- **ConfirmDialog for Trash** — names the item, says it goes to the system Trash,
  and warns how many open tabs with unsaved edits will be closed.
- After any operation the store bumps `fsRevision` (silent tree refresh) and
  `refreshToken` (file index/search/git; the tree re-reads its loaded folders in
  place instead of remounting, so scroll and focus stay), expands the destination
  folder and best-effort focuses the new row. Create-file opens the new file in a tab.
- A sidebar toast reports Created / Renamed / Moved / Moved to Trash.

## Open tabs follow the file

`renamePath` / `movePath` remap every open **file** tab whose target is the moved
path or a descendant:

- `tab.id` (`file:<abs path>`), `target.path`, `target.relPath` and the title are
  rewritten; the tab keeps its position, preview and dirty state;
- `activeTabId` and `activeTabByWorkspace` follow the new ids;
- drafts (`drafts[tabId]`) and reading positions (`reading:tabId`) move with the
  tab;
- expanded folder rows are rewritten to the new relative paths (and the moved
  destination's parent is expanded).

`deletePath` closes every tab below the deleted path (choosing the nearest
surviving tab as active), drops its drafts and reading positions, and prunes the
expansion state. A dirty tab inside the deleted subtree is closed after the
confirmation dialog warns about it.

Git status is refreshed after every operation when the workspace (or any root of
a group) is a repository.

## Store API

~~~ts
createFile(parentPath: string, name: string, options?: { workspaceId?: string }): Promise<FileNode>
createFolder(parentPath, name, options?): Promise<FileNode>
renamePath(path: string, newPath: string, options?): Promise<FileNode>
movePath(path: string, destinationDir: string, options?): Promise<FileNode>
deletePath(path: string, options?): Promise<void>
fileOpNotice / dismissFileOpNotice
~~~

`options.workspaceId` routes multi-root groups (the group owns the tabs and the
expansion state), the owning root is resolved from the path itself.

## Browser mock

`src/mock/index.ts` keeps an in-memory overlay over the fixture map:

- created files/folders, renames/moves and Trash deletions are persisted in
  `sessionStorage` (`lume.mock.fileops.v1`) so a reload shows the same tree;
- `fs_list_dir`, `fs_read_file`, `fs_write`, `fs_file_index` and `search_text`
  all read the same effective view (created/renamed entries appear; trashed ones
  disappear; moved seed files keep their content);
- the mock mirrors the Rust refusals (root protection, `.git`, overwrite,
  missing parent, folder-into-itself).

## Verification

```bash
pnpm typecheck
cd src-tauri && cargo test && cargo check --all-targets
pnpm build
node tests/e2e/e2e-fileops.mjs        # browser mock, .screenshots/fileops-*.png
node tests/e2e/e2e-file-compare.mjs  # compare menu/indicator, tab, split/unified,
                                     # swap, prev/next, multi-root, persistence,
                                     # binary/error, ink/linen screenshots
```

The comparison suite also covers the mock-only test seam
`window.__lumeMockRemovePath(path)` (hide a seed file so `fs_read_file` fails)
and its `__lumeMockRestorePath` counterpart.

Rust tests cover: create file/dir, duplicate + invalid names, rename/move inside
and across roots, overwrite/root/self/scope rejection, and Trash rejection for
roots and `.git` (the successful Trash path is not exercised by tests so the
test runner never pollutes the user's Trash).

## Compare two files (Select for Compare)

VS Code-style "Select for Compare" / "Compare with Selected" for arbitrary text
files. It is read-only: a comparison tab is never dirty and has no save path.

### Explorer

- Right-click a **file** row → **Select for Compare** (选择以进行比较). Only
  files can be selected; directories never show the item. The row gets a quiet
  marker (a small ⇄ glyph + a neutral tint) that is deliberately distinct from
  the active-tab row.
- Right-click a different file → **Compare with “{name}”** (与“{name}”比较)
  opens the comparison. The selected file's menu offers **Clear Compare
  Selection** (清除比较选择).
- Exactly **one** selection is kept per workspace. Switching workspace or
  closing the workspace clears it, as does opening the comparison. It is
  transient store state and is not persisted across launches.
- Multi-root groups: select in one root and compare against a file in another
  root; both trees share the group id, so the action is available everywhere.

### Store API

```ts
compareSelection: CompareFileSelection | null   // { path, relPath, name, workspaceId, rootPath }
selectForCompare(file: CompareFileSelection): void
clearCompareSelection(workspaceId?: string): void
openFileCompare(left: CompareFileRef, right: CompareFileRef, workspaceId?: string): void
```

`openFileCompare` resolves each side to its owning workspace/root, normalises
the relative paths, opens (or focuses) the tab and clears the selection.

### The `file-diff` tab

```ts
{ kind: "file-diff"; left: { path, relPath, name }; right: { … }; workspaceId: string }
```

- Tab id: `file-diff:<left.path>\0<right.path>` (order matters; swapping is a
  viewer preference, so it never creates a second tab).
- Label: `left.name ↔ right.name`; tooltip: both absolute paths joined by `↔`.
  The tab uses the `FileDiff` icon and no dirty dot.
- Persisted in the session like any other tab and rebuilt on launch. A stored
  target missing either side or its workspace is dropped safely.
- Rename/move remaps both sides (and the tab id/title); delete-to-Trash closes a
  comparison that references the deleted path; removing a root (or reloading a
  `.code-workspace`) closes comparisons that lived under it. External fs
  changes bump `reloadToken` so both files re-read in place.
- Tab context menu disables Copy path / Copy relative path / Reveal for compare
  tabs; ⌘⇧C is ignored for them as well.

### FileCompareViewer

`src/features/git/FileCompareViewer.tsx` reads both sides with the existing
`api.readFile` (UTF-8), then reuses `DiffSurface` — the same CodeMirror merge
view as Git diffs — so syntax highlighting, split/unified mode (shared persisted
preference), the draggable split ratio and Alt+↑/↓ navigation behave identically.

- Header: left/right file chips (icon, name, relative directory; full path in the
  tooltip), a swap button, +/− line stats, prev/next change with a
  `current/total` counter, split/unified Segmented and reload.
- Swap flips the two sides in place; the tab id, label and persisted target do
  not change.
- States: loading; per-side read error (with the native error text and Retry);
  binary/PDF/image side (clear “Not a text file” state); truncated/oversized side
  (“File is too large to compare” — Lume never shows a misleading partial diff);
  identical files; and the diff itself.
- No editing, saving, dirty flag or conflict handling: the surface is read-only
  by construction.

## Known limits

- File comparison is text-only: a binary/PDF/image side shows an empty state
  instead of a byte/hex diff, and files over the read cap are not compared.
- The selection is in-memory per session (switching workspace discards it); it
  is intentionally not restored on launch.
- Comparing files from two *different* workspaces is not offered — the menu pair
  belongs to the active workspace. Multi-root groups do compare across roots.
- A comparison reads the saved files on disk. Unsaved drafts in an editor tab are
  not included (a comparison never writes, so it cannot use an unsaved buffer).
- Move is expressed as a folder path inside the same workspace *root*, not a
  cross-root folder picker; the backend accepts cross-root moves but the UI does
  not expose a root selector yet.
- Trailing-name rename (`README.md` → `INDEX.md`) is supported; extension-change
  warnings are not.
- Symlinked entries are moved as entries; creating inside a symlinked directory is
  held to the canonical scope rule.
- Cross-volume folder moves are refused with a clear message.
- The mock's overlay is per browser tab/session; the native app writes the real
  filesystem.
## File clipboard (copy · cut · paste · duplicate)

VS Code-style clipboard operations for the explorer. The clipboard is **in-memory
store state** (`FileClipboard { mode: "copy" | "cut"; items: ClipboardItem[] }`);
it never touches the system clipboard (a desktop clipboard cannot carry file
paths portably) and is not persisted across launches.

### Commands and safety

- `fs_copy(source, destination, name?)` — `destination` is the **destination
  folder**, not a full path. `name` is an optional override the explorer uses for
  conflict naming. Source and destination are canonicalised and must both pass
  `scope::require`; workspace roots, any `.git` component, existing target names,
  self-descendants (`docs` → `docs/guide`) and scope escapes are refused.
- Directories copy recursively; nested `.git` metadata is skipped and symlinks are
  recreated as links (never followed), so a copy cannot pull in content from
  outside the opened workspaces. Directory permissions are applied after their
  children, so read-only source folders stay copyable; `fs::copy` keeps file mode
  bits and works across volumes. A failed recursive copy removes its partial tree.
- **Cut** reuses `fs_rename` unchanged: same scope/overwrite/root/`.git` rules, and
  cross-root moves inside one group are allowed. Open tabs, drafts and reading
  positions follow the new path through the existing rename remap.

### Explorer UX

- **Context menu** (files and folders): Copy (⌘C), Cut (⌘X), Paste (⌘V),
  Duplicate, then Rename / Move / Move to Trash. A file row pastes into its parent
  folder; a folder row pastes inside itself. Paste is disabled while the clipboard
  is empty.
- **Tree background / root area**: right-click → **Paste here** into the folder
  being viewed. A multi-root group also accepts a right-click on a root header, so
  a file can be copied or moved between roots of the same group.
- **Keyboard while the tree is focused**: ⌘C / ⌘X on the focused row, ⌘V into the
  focused folder (or the parent of a focused file). The handler lives on the tree
  container only, so the code editor and every input keep their native clipboard.
- **Copy paste** never overwrites: a conflicting name becomes `name copy`,
  `name copy 2`… with the extension kept (`README copy.md`, `README copy 2.md`);
  the localized suffix is `副本` in Chinese. The backend is the source of truth for
  conflicts, so the client advances candidates on a `已存在` error instead of
  guessing from a filtered listing.
- **Duplicate** copies the entry beside itself under the generated copy name
  (folders keep their whole tree).
- After a paste/duplicate the store bumps `fsRevision` + `refreshToken` (silent
  tree refresh, quick-open index rebuild), refreshes Git status, expands the target
  folder, focuses the new row and shows a toast. Files are never opened
  automatically. Failures (self-descendant, existing cut target, scope, native
  error) show a localized error toast and keep the clipboard so another target can
  be tried.

### Store API

```ts
clipboard: FileClipboard | null
copySelection(items: ClipboardItem[]): void
cutSelection(items: ClipboardItem[]): void
pasteClipboard(targetDir: string, options?: { workspaceId?: string }): Promise<FileNode | null>
duplicateSelection(item: ClipboardItem, options?): Promise<FileNode | null>
clearClipboard(): void
```

`ClipboardItem` is `{ path, relPath, name, kind, workspaceId, rootPath }`; the
array keeps multi-select paste possible later, the current UI puts one entry on
it. Cut paste is refused across two *different* workspaces (the moved tab would
lose its relative path); multi-root groups are one workspace, so cross-root cut
works.

### Browser mock

`src/mock/index.ts` implements `fs_copy` as a deep copy of the effective fixture
view (seed files, session-created files, earlier renames) into the overlay, with
the same refusals. A cross-root move of a seeded file materialises an overlay
entry in the destination root so both trees agree.

### Verification

```bash
pnpm typecheck
cd src-tauri && cargo test files::
node tests/e2e/e2e-file-clipboard.mjs
```

Rust tests: copy a file (content + source kept), explicit conflict name, duplicate
rejection, recursive nested folder copy with `.git` skipped, permission
preservation, root/self-descendant/scope-escape rejection, `.git` source and
destination rejection, and cross-root copy. The browser suite covers the menus,
conflict numbering, recursive folder copy, cut + open-tab remap, Duplicate,
keyboard (and that inputs/editor keep ⌘C), self-descendant error, background/root
paste, cross-root copy **and** cut, plus ink/linen screenshots.

