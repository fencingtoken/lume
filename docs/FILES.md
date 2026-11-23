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

IPC wrappers in `src/lib/ipc.ts`: `api.createPath`, `api.renamePath`,
`api.deleteToTrash`.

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
  `refreshToken` (file index/search/git), expands the destination folder and
  best-effort focuses the new row. Create-file opens the new file in a tab.
- A sidebar toast reports Created / Renamed / Moved / Moved to Trash.

## Open tabs follow the file

`renamePath` / `movePath` remap every open **file** tab whose target is the moved
path or a descendant:

- `tab.id` (`file:<abs path>`), `target.path`, `target.relPath` and the title are
  rewritten; the tab keeps its position, preview, pinned and dirty state;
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

~~~bash
pnpm typecheck
cd src-tauri && cargo test && cargo check --all-targets
pnpm build
node tests/e2e/e2e-fileops.mjs   # browser mock, .screenshots/fileops-*.png
~~~

Rust tests cover: create file/dir, duplicate + invalid names, rename/move inside
and across roots, overwrite/root/self/scope rejection, and Trash rejection for
roots and `.git` (the successful Trash path is not exercised by tests so the
test runner never pollutes the user's Trash).

## Known limits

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
