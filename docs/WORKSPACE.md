# Workspaces: folders, standalone files and `.code-workspace` specs

Lume is read-only, so "opening" something has always meant **registering a folder as a
read scope and showing it in the sidebar**. This document describes the first slice of
VS Code-style open entries added in task-26:

| Entry | Menu / palette | Shortcut | What it registers | Sidebar |
| --- | --- | --- | --- | --- |
| **Open Folder…** | File → Open Folder… · `cmd.openFolder` | `⌘O` | the chosen folder | folder tree (unchanged) |
| **Open File…** | File → Open File… · `cmd.openFile` | `⌘⇧O` | the file's **parent folder** | single-file card |
| **Open Workspace File…** | File → Open Workspace File… · `cmd.openWorkspaceFile` | `⌘⌥O` | every folder listed in the spec | one folder tree **per folder** |

The menu labels are localized (`文件 → 打开文件…` / `打开工作区文件…` / `打开文件夹…`)
and the native File menu items are rebuilt whenever the UI language changes.

## 1. The model

`Workspace` (in `src/types.ts`) gained two optional fields:

```ts
export type WorkspaceKind = "folder" | "file";

export interface Workspace {
  id: string;              // canonical folder path, or "file:<canonical file path>"
  path: string;            // canonical read scope (parent folder for standalone files)
  name: string;            // folder name, or the file's basename
  isGit: boolean;          // always false for standalone files
  kind?: WorkspaceKind;    // absent in older sessions ⇒ "folder"
  entryFile?: string;      // absolute file path, only when kind === "file"
  available?: boolean;     // false when the parent folder is gone at launch
  // …addedAt / lastOpenedAt / ignore / git fields
}
```

Why the parent folder is the read scope: Lume's security boundary and the `lume://`
asset protocol only serve paths inside a registered workspace root. Registering the
parent folder (through the existing `workspace_open` command) is what lets relative
Markdown images (`![cover](../assets/cover.png)`), HTML previews and sibling assets
resolve without introducing a new "file scope" concept in Rust.

Standalone workspaces deliberately skip the folder-workspace extras:

- no `fs_file_index` (no quick-open / filter index),
- no automatic README preview,
- no `git_info` / `git_status`,
- no folder header actions in the explorer,
- the Git and Search sidebar panes show a short "needs a folder workspace" hint
  instead of pretending to work.

The tab is a normal `Tab` with `workspaceId` = the standalone workspace id and
`target = { kind: "file", path: entryFile, relPath: "<basename>" }`.

## 2. Open File (⌘⇧O)

1. `pickFile()` calls the native dialog plugin with
   `{ directory: false, multiple: false }`; `.code-workspace`/JSON are *not* special-cased.
2. `openStandaloneFile(path)` resolves the parent via `dirName`, then calls
   `api.workspaceOpen(parent)` — the exact command `Open Folder…` uses. This registers
   the Rust scope and canonicalises the path.
3. A `Workspace` is created with `id = "file:" + parent + "/" + basename`,
   `kind: "file"`, `entryFile`, `isGit: false`. Re-opening the same file reuses the
   existing entry (id match, or `entryFile` match after a symlink/canonical change).
4. The workspace is appended, activated, persisted (debounced 700 ms), and the file is
   opened in a normal (non-preview) tab.
5. The explorer body becomes a single-file card: large `FileTypeIcon`, file name,
   kind badge, parent path, and three actions — **Open file**, **Reveal in Finder**,
   **Open parent folder** (which adds the parent through the normal `addWorkspace`
   path and turns the sidebar back into a folder tree).

Failure handling: a cancelled dialog is a no-op; an inaccessible parent surfaces the
existing workspace-error toast and adds nothing.

## 3. Open Workspace File (⌘⌥O)

The picker is filtered:

```ts
open({ directory: false, multiple: false, filters: [
  { name: "Workspace", extensions: ["code-workspace", "json"] },
]})
```

Parsing happens in Rust, **before any folder is registered**:

```rust
#[tauri::command]
pub fn workspace_read_spec(path: String) -> Result<WorkspaceSpecInfo, String>;

pub struct WorkspaceSpecInfo {
    folders: Vec<WorkspaceFolder>, // { path, name } — canonical directories only
    skipped: usize,                // missing / non-directory / malformed entries
}
```

Rules:

- the spec itself is canonicalised, must be a file, and is capped at 2 MiB;
- `folders` must be an array; both `{ "path": "…", "name": "…" }` and the compact
  `"…"` form are accepted;
- relative paths resolve against the **spec file's directory**, not the process cwd;
- every candidate is canonicalised and must be an existing directory, otherwise it is
  counted in `skipped` instead of failing the whole open (a warning toast reports it);
- a spec with zero usable folders returns a user-safe error;
- parsing grants no read access: the renderer registers each returned folder through
  `workspace_open`, exactly like opening folders by hand.

The renderer then:

1. reuses an existing workspace entry when its canonical path matches (a duplicate
   path inside the spec or an already-open folder is never added twice);
2. appends the remaining folders as ordinary `kind: "folder"` workspaces;
3. activates the **first** folder in the spec;
4. shows a toast: `已打开 N 个文件夹` / `Opened N folders`, extended with
   `· 跳过 M 个不可用路径` / `· skipped M unavailable` when the Rust parser skipped
   entries or a folder failed to open.

README auto-preview is intentionally not run for each spec folder: opening a
four-folder spec must not replace the reader's tabs four times. Each folder's git status
is refreshed in the background when it is a repository.

**This is not multi-root.** The folders are separate workspace entries in the existing
switcher, with separate trees, tabs and search scopes. `docs/WORKSPACE.md` is also the
migration note: the limitations and the next step are listed in §5.

## 4. Persistence, hydration and removal

- `PersistedState.workspaces` already stores whole `Workspace` objects, so `kind` and
  `entryFile` persist without a schema bump. Sessions written before task-26 have no
  `kind`; hydration treats them as `kind: "folder"`.
- `init()` still calls `workspaceOpen(workspace.path)` for every entry. For standalone
  workspaces it re-registers the parent scope but **preserves** the stored
  `id` / `name` / `kind` / `entryFile` (the command returns parent-folder identity,
  which must not overwrite the standalone identity). If the parent is missing the entry
  survives with `available: false`, the tab is restored from the session, and the
  explorer shows the unavailable state with the entry file path.
- `removeWorkspace()` calls `workspaceClose(workspace.path)` — **not** `workspace.id`,
  because a standalone id (`file:/…/note.md`) is not a path. The close is skipped when
  another workspace still points at the same canonical folder, so removing a standalone
  file never breaks a folder workspace that shares its parent scope.
- Standalone tabs are removed with their workspace, like every other workspace.

## 5. What is *not* unified yet (the next migration)

A real multi-root workspace needs a model between "one folder" and "one tab"; this slice
does not fake it. Explicitly **not** unified today:

1. **File tree** — each spec folder gets its own tree; there is no group header, no
   merged root list, and no "workspace" object that owns several roots.
2. **Search** — full-text search targets the active folder only; results are not grouped
   or merged across the spec folders.
3. **Git status** — the Changes pane, branch chip and dirty dot describe the active
   folder's repository only; two roots of the same spec can show different branches and
   there is no aggregate "changes across workspace".
4. **Quick open / file index** — indexed per workspace root; no cross-root fuzzy search
   and no indication of which root a hit belongs to.
5. **Watchers** — one watcher per workspace path; they are not coordinated under a spec
   group, and a shared parent path is deduplicated only by the current flat watcher set.
   Because an fs-change event is attributed to the first workspace whose `path` matches,
   two entries sharing the same parent folder (a standalone file plus its folder) may
   refresh only one sidebar/one tab set; the other needs a manual refresh. The next
   migration should fan an event out to every workspace that references the path (or,
   better, to the owning group).
6. **Tabs** — tabs belong to a workspace id, not to a workspace group; switching the
   group does not switch a combined tab set, and there is no root badge on tabs.
7. **Spec lifecycle** — the `.code-workspace` file is read once per open. Editing it
   externally does not add/remove roots, and there is no "recent workspace files" list or
   "remove folder from workspace" action.
8. **Recent / Welcome** — a spec is not persisted as its own recent entity; only its
   individual folders appear in Recent.
9. **Settings scoping** — `ignorePatterns` and `showIgnored` remain global; there is no
   per-spec or per-root override.
10. **Scope registry** — `scope.rs` is a set of paths without reference counts. The
    renderer guards shared parent paths when removing workspaces, but a native
    refcount would be the robust fix once one group can reference a folder twice.

### Proposed migration order

1. **Model** — add `WorkspaceGroup { id, name, roots: string[], specPath?, addedAt }`
   and persist `groups`; keep `workspaces` as the flat, derived read model so existing
   sessions and code keep working. Derive a group per folder workspace for backward
   compatibility.
2. **Scope registry** — make Rust `scope` refcounted (`HashMap<PathBuf, usize>`) so
   roots shared between groups are closed only when the last reference goes away.
3. **Explorer** — group header + per-root subtrees; the `Workspace` object becomes a
   root, the switcher lists groups, and Open Folder creates/uses a single-root group.
4. **Search** — `search_text(workspacePaths[], …)` or a renderer-side fan-out with
   per-root grouping, cancellation and a shared result cap.
5. **Git** — status/log per root, grouped sections in Changes, per-root branch chips;
   no cross-repository commit tabs.
6. **Tabs / quick open** — tabs carry `groupId + rootId`; file index merges roots with a
   root label; restore stays per group.
7. **Lifecycle** — persist spec path, watch the spec file, "reload workspace", recent
   workspace files, remove-root action.
8. **Menu/i18n** — promote "Open Workspace File…" to the primary workspace entry if
   groups land; keep `⌘O` / `⌘⇧O` / `⌘⌥O` unchanged.

## 6. Shortcut changes

`⌘⇧O` was previously **Toggle document outline**. To match VS Code and make room for
Open File, the outline toggle moved to **`⌘⇧U`** (also updated in the native View menu
and the shortcuts modal). No other shortcut changed:

| Shortcut | Action |
| --- | --- |
| `⌘O` | Open folder |
| `⌘⇧O` | Open file (standalone) |
| `⌘⌥O` | Open workspace file |
| `⌘R` | Refresh workspace |
| `⌘⇧U` | Toggle document outline |
| `⌘B` | Toggle sidebar |

## 7. Verification

```bash
pnpm typecheck
cd src-tauri && cargo check && cargo test   # incl. workspace spec parser tests
node scripts/e2e-open.mjs                   # browser mock coverage + screenshots
pnpm test:ui && node scripts/e2e-watch.mjs  # regression suites
```

`scripts/e2e-open.mjs` covers: palette labels/accelerators, `⌘⇧O` standalone card,
light/dark card rendering, file-mode Git/Search hints, the mock native-menu event
(`lume:menu`), duplicate-folder reuse, skipped-folder toast, `⌘⌥O`, cancelled dialogs,
persistence + hydration of a standalone workspace and its tab, and the
"open parent folder" card action. It writes `.screenshots/open-file-sidebar-ink.png`,
`open-file-sidebar-paper.png`, `open-file-sidebar-restored.png`,
`open-workspace-toast-ink.png` and `open-palette-ink.png`.

### Manual smoke checklist (desktop build)

1. File → Open File…, pick `docs/architecture.md` in a repo. Expect: card with the
   file icon, name and parent path; tab opens; relative images in a Markdown file still
   load; Git/Search panes show the folder hint.
2. Quit and relaunch. Expect the standalone entry and its tab to restore. Move/rename
   the parent folder, relaunch, expect the entry to stay marked unavailable.
3. File → Open Workspace File…, pick a `.code-workspace` with two folders, one
   relative and one missing. Expect: two folder entries, the first activated, a toast
   with the opened and skipped counts; the switcher lists the folders separately.
4. Remove the standalone entry while the parent folder is also open as a folder
   workspace; expect the folder tree to keep working (no scope loss).
5. Switch UI language and reopen the File menu; expect localized titles and the same
   accelerators.
