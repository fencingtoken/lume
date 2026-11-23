# Workspaces: folders, standalone files and multi-root `.code-workspace` groups

Lume is read-only, so "opening" something always means **registering a folder as a
read scope and showing it in the sidebar**. This document describes the multi-root
workspace model (task-28) that replaced the first-slice behaviour where a
`.code-workspace` file added one workspace entry per folder.

| Entry | Menu / palette | Shortcut | What it registers | Sidebar |
| --- | --- | --- | --- | --- |
| **Open Folder…** | File → Open Folder… · `cmd.openFolder` | `⌘O` | the chosen folder | one folder tree (unchanged) |
| **Open File…** | File → Open File… · `cmd.openFile` | `⌘⇧O` | the file's **parent folder** | single-file card (unchanged) |
| **Open Workspace File…** | File → Open Workspace File… · `cmd.openWorkspaceFile` | `⌘⌥O` | every folder in the spec | **one group**: N root sections, one tab set |

Menu labels are localized (`文件 → 打开文件…` / `打开工作区文件…` / `打开文件夹…`)
and the native File menu items are rebuilt whenever the UI language changes.

## 1. The model

`src/types.ts`:

```ts
export type WorkspaceKind = "folder" | "file" | "workspace";

export interface WorkspaceRoot {
  id: string;                 // canonical root path (unique inside the group)
  path: string;
  name: string;               // explicit spec name, else the folder basename
  isGit: boolean;
  gitBranch?: string | null;
  gitRoot?: string | null;
  available?: boolean;        // false when the folder was missing on launch
}

export interface Workspace {
  id: string;                 // canonical folder path, "file:<file>", or "workspace:<spec>"
  path: string;               // roots[0].path (kept for backward compatibility)
  name: string;
  kind?: WorkspaceKind;       // absent in old sessions ⇒ "folder"
  roots?: WorkspaceRoot[];    // one root for folders, N for a group
  specPath?: string;          // canonical .code-workspace path (kind === "workspace")
  isGit: boolean;             // any root is a git repository
  gitBranch?: string | null;  // primary root's branch (chip / status bar)
  available?: boolean;        // false when any root could not be reopened
  entryFile?: string;         // kind === "file" only
  // …addedAt / lastOpenedAt / ignore
}
```

Rules:

- **Folder workspace** — `roots = [self]`; `path = roots[0].path`. Behaviour is
  byte-for-byte the original single-folder workspace (README preview on open,
  filter, Git, search, watcher).
- **Standalone file** — `kind = "file"`, `path` = parent folder (the read scope),
  `entryFile` = the file. It has **no roots**: only `entryFile` belongs to it.
- **Workspace group** — `kind = "workspace"`, `id = "workspace:" + canonicalSpecPath`,
  `name = basename(specPath)` (e.g. `lume.code-workspace`), `roots` = every usable
  folder in the spec, `path = roots[0].path`.
- Roots are deduplicated by **canonical path** (symlinks resolved), so a spec that
  lists the same folder twice — or a folder already open by hand — never produces
  two roots, two watchers or two trees.

## 2. Open Workspace File (⌘⌥O)

The picker is filtered to `.code-workspace` / `.json`. Parsing happens in Rust
**before any folder is registered**:

```rust
#[tauri::command]
pub fn workspace_read_spec(path: String) -> Result<WorkspaceSpecInfo, String>;

pub struct WorkspaceSpecInfo {
    folders: Vec<WorkspaceFolder>, // { path, name } — canonical directories only
    skipped: usize,                // missing / non-directory / malformed entries
    spec_path: String,             // canonical spec path → group id + name
}
```

Rules (unchanged from the first slice):

- the spec must be a file, capped at 2 MiB, and contain a `folders` array; both
  `{ "path": "…", "name": "…" }` and the compact `"…"` form are accepted;
- relative paths resolve against the **spec file's directory**, not the cwd;
- every candidate is canonicalised and must be an existing directory, otherwise it
  is counted in `skipped` instead of failing the whole open;
- a spec with zero usable folders returns a user-safe error;
- parsing grants no read access: the renderer registers each returned folder
  through `workspace_open`, which is what adds the Rust read scope.

The renderer then (**one group, never N entries**):

1. computes `groupId = "workspace:" + specPath` and `name = basename(specPath)`;
2. dedupes the spec's folders by canonical path;
3. calls `workspace_open` for every root, collecting fresh `isGit` / branch info
   and counting failures (a missing root keeps its place with `available: false`
   so the group can still open with the remaining roots);
4. **absorbs** plain folder workspaces whose path is one of the roots: their entry
   is removed, their tabs move to the group (the relPath is already root-relative),
   and their persisted expansion is remapped to the group's per-root key. This is
   the VS Code behaviour (opening a workspace file replaces the window's folder
   workspace) and avoids duplicate roots/watch trees;
5. reuses an existing group when the same canonical spec is opened again and
   refreshes its roots instead of appending a second entry;
6. activates the group, refreshes Git for every root and shows
   `已打开工作区，包含 N 个文件夹` / `Opened workspace with N folders`
   (extended with `· 跳过 M 个不可用路径` when the parser skipped entries or a
   folder failed to open);
7. never auto-opens a README per root: opening a four-folder spec must not replace
   the reader's tabs four times.

The native picker can be simulated in the browser with `window.__lumeMockOpen`
(`workspaceSpec`, `workspaceFile`); `?scene=multiroot` loads a pre-built
three-root group for screenshots and hydration tests.

## 3. Tabs and files

- Every tab of a group has `tabs.workspaceId = group.id`, so the tab bar shows
  **one unified tab set** across all roots. Tabs from two roots coexist, pin,
  reorder and restore together.
- `tab.target.relPath` is relative to the **owning root**, while `tab.target.path`
  is absolute. Titles are unchanged (the basename).
- `openFile(path)` resolves the owner: the requested/active workspace first, then
  the deepest matching root across all workspaces. It sets `workspaceId` to that
  workspace; if the same file already has a tab in another workspace (e.g. a folder
  that was just absorbed into a group) the tab **moves** into the requested
  workspace and gets the new root-relative `relPath`.
- `openDiff` stores the absolute path (the viewer resolves the owning root);
  `openCommit` stores the originating `rootPath` on the tab so two repositories
  with the same commit id cannot collide.

## 4. Explorer: one section per root

`src/features/explorer/MultiRootExplorer.tsx` renders groups; single folders keep
using `Explorer` + one `ExplorerTree` unchanged.

- Group header: label, aggregate change count, refresh / collapse-all / show-ignored
  / add-folder actions, spec basename and a `N 个文件夹` hint.
- Per root: a collapsible header with the root name, relative path, git branch and
  change count (or a muted `文件夹不可用` badge), followed by an `ExplorerTree`.
- `ExplorerTree` gained optional props:
  - `openInWorkspaceId` — the group id used for `store.openFile`;
  - `gitEntriesOverride` — the per-root status entries;
  - `relPrefix` — namespaces persisted expansion state
    (`expanded[groupId + "\0" + rootId]`) so two roots with a `src` folder do not
    collide;
  - `rootLabel` — accessible tree label;
  - `rootPath` — the folder this tree lists (defaults to `workspace.path`).
- Collapse-all clears every root's expansion key. Removing the group removes every
  root section and its tabs.
- Git status badges were redesigned in the same pass: a solid 16px rounded-square
  badge with a bold `M/A/D/U/R/C` letter on the status colour (theme background as
  the letter colour, so it stays readable in Paper/Linen/Ink/Slate), and a small
  ring aggregate for directories. The Git panel uses the same badge language.

## 5. Search, Quick Open and Git aggregation

**Search** (`SearchPanel`) fans out one `search_text` call per available root and
merges the results:

- the shared cap is 200 hits, split across roots, and `truncated` is true when any
  root truncated or the merged cap was hit;
- results are grouped by absolute file path, so equal relPaths in two roots stay
  separate groups; each group shows a root badge and the search scope chip shows
  the group name + folder count;
- a single failing root does not hide the others (all roots failing surfaces the
  error); opening a hit passes the group id so the tab lands in the group.

**Quick Open** (`QuickOpen`) builds one index per root and merges it:

- display paths are prefixed with the root name (`research/docs/plan.md`), so
  roots are distinguishable; the index cache is keyed by group id and invalidated
  by the group's fs revision;
- opening a hit passes the group id; recent tabs are also root-prefixed; the footer
  shows `<group name> · N 个文件夹`.

**Git** (`GitPanel`) aggregates per root:

- the store keeps `rootGitInfo` / `rootGitStatus` keyed by root id (canonical path)
  alongside the merged `gitInfo` / `gitStatus` keyed by workspace id; refreshing a
  group refreshes every root in parallel (one request id guards stale responses);
- Changes renders one bordered section per root with its name, branch and change
  count (clean repos say "clean", non-repositories say "not a git repository");
- History has a root selector when the group has more than one repository and then
  lists that root's commits; commit tabs remember `rootPath`;
- the status bar shows the primary root's branch plus the aggregate change count
  and the folder count.

## 6. Watchers

- `App.tsx` derives the desired watcher set from **every available root** of every
  workspace, deduplicated by path: a shared root has exactly one watcher.
- `fs_watch_start` is still native-only and still requires the root to be in the
  Rust scope registry; the browser mock emits the same payload on
  `window.lume:fs-change`.
- `applyFsChange` maps the event root to **every workspace that owns it** and fans
  the batch out: each affected workspace (and every root section of a group) bumps
  its fs revision, reloads matching open tabs (root-relative comparison), shows the
  debounced "File updated" notice when auto-refresh is on, and refreshes Git for
  all roots.
- Removing a workspace stops its watchers through the same derived-set diff; the
  watcher is not closed while another workspace still references the root.

## 7. Persistence, hydration and removal

- `PersistedState.workspaces` stores whole `Workspace` objects, so `kind`,
  `roots` and `specPath` persist without a schema bump. Old sessions have no
  `roots`; `rootsOf()` derives `[self]` for them at runtime.
- `init()` re-opens **every root** through `workspaceOpen`, preserving the stored
  group `id` / `name` / `specPath` (and each root's explicit spec name), while
  refreshing `isGit`, branch and git root. A missing root keeps its place with
  `available: false`; the group is marked `available: false` when any root is
  missing, but the remaining roots still render and stay usable. If every root is
  missing the sidebar shows the unavailable state with a remove action.
- Tabs restore with the group id; the active tab per group is restored from
  `activeTabByWorkspace[groupId]` exactly like a folder workspace.
- `removeWorkspace(groupId)` unregisters **every root** whose canonical path is not
  still referenced by another workspace (another group's root, a folder workspace,
  or the parent folder of a standalone file), then drops the group, its tabs and
  its expansion keys. There is no native refcount yet — the renderer owns the
  shared-path guard (see §9).

## 8. What is *not* VS Code-compatible yet

Deliberate, documented gaps (no fakes):

1. **Per-root / per-spec settings** — `.code-workspace` `settings`, `launch`,
   `tasks` and `extensions` are ignored. Ignore patterns and display settings stay
   global; there is no per-root override.
2. **Spec lifecycle** — the spec is read on open. Editing it externally does not
   add/remove roots and `.code-workspace` itself is not watched; re-open the spec
   (`⌘⌥O`, same file) to resync. There is no "reload workspace" command, no
   add/remove-single-root UI, no root reordering or drag-and-drop, and no
   recent-workspace-file list separate from the group itself (the group *is* the
   recent entity).
3. **Scope registry refcount** — `scope.rs` is a set of canonical paths. The
   renderer skips closing shared roots, but a native `HashMap<PathBuf, usize>`
   would be the robust fix once one group can reference a folder twice (currently
   dedup prevents that).
4. **Relative asset edge case** — relative Markdown images resolve against the
   file's own directory, which is correct per root. An **absolute** path like
   `/assets/cover.png` still resolves against `workspace.path` (the primary root),
   because the shared viewers receive the group workspace; files in roots 2+ that
   use root-absolute asset paths can therefore miss. Relative paths are unaffected.
5. **Tab root badges** — tabs are unified but do not print a root name; two files
   with the same basename in different roots show the same title (the subtitle
   still shows the root-relative directory).
6. **Cross-repository history** — History is scoped to one root at a time; there is
   no merged commit graph or cross-repo search.
7. **Search/Quick Open caps** — one shared cap, split across roots; there is no
   per-root result cap UI and no "search only this root" selector (Quick Open covers
   targeted navigation).
8. **Git scope** — a root is a workspace, so Git status is walked from that root
   (matching the existing single-folder rule). A root nested inside a larger repo
   shows only the root's subtree; branches are per root.
9. **Unavailable roots** — surfaced in the root header and the group header warning;
   there is no per-root "remove from workspace" action, only removing the group or
   re-opening the spec.

### Possible follow-ups

1. Native scope refcount + `workspace_close_all` to make removal robust for shared
   roots.
2. Watch the spec file and offer "reload workspace" when it changes.
3. Root-level ignore settings and a root selector for Search.
4. A "remove folder from workspace" action (rewrites the spec, which is a write —
   out of scope for read-only Lume unless the user confirms).
5. Optional root badge/monogram in tabs for same-named files.

## 9. Shortcuts

No shortcut changed in task-28 (`⌘⇧O` was already moved to `⌘⇧U` in task-26):

| Shortcut | Action |
| --- | --- |
| `⌘O` | Open folder |
| `⌘⇧O` | Open file (standalone) |
| `⌘⌥O` | Open workspace file (multi-root group) |
| `⌘R` | Refresh workspace (all roots) |
| `⌘⇧U` | Toggle document outline |
| `⌘B` | Toggle sidebar |

## 10. Verification and QA

```bash
pnpm typecheck
cd src-tauri && cargo check --all-targets && cargo test   # incl. spec_path parser tests
pnpm build
node scripts/e2e-open.mjs        # single folder + standalone file + group-open semantics
node scripts/e2e-watch.mjs       # watcher regression
node scripts/e2e.mjs && node scripts/e2e-extras.mjs
node scripts/e2e-multiroot.mjs   # new: 3-root group end to end
```

`scripts/e2e-multiroot.mjs` drives the real store through the browser mock:
opening a 3-root spec creates **one** group (one switcher entry, three root
headers), files from two roots share one tab set, Quick Open hits a non-first root
with a root prefix, Search merges atlas + research hits with root badges, Git
renders per-root sections and a history root selector, an fs-change event on a
non-first root refreshes the group tab, a relaunch restores the group id / roots /
cross-root tabs, the same spec reuses the group, and removing it closes every root.
Screenshots: `.screenshots/multiroot-ink.png`, `multiroot-paper.png`,
`multiroot-tabs-ink.png`, `multiroot-quickopen-ink.png`, `multiroot-search-ink.png`,
`multiroot-git-ink.png`, `multiroot-watch-ink.png`.

### Manual smoke checklist (desktop build)

1. File → Open Workspace File…, pick a spec with three folders (one relative, one
   missing). Expect: **one** workspace named after the spec, a toast with the opened
   and skipped counts, three root headers (the missing one marked unavailable) and a
   single sidebar entry with a `3 folders` hint.
2. Open files from root 1 and root 2: both appear in the same tab bar; switch
   between them; relaunch and verify the group and both tabs restore.
3. Press ⌘P and type a filename that only exists in root 3: the hit is prefixed with
   the root name and opens in the group's tab set.
4. Search for a term that exists in two roots: results are grouped per file with a
   root badge; open a hit from the second root at the right line.
5. Changes: one section per root with its own branch; open a diff from root 2; the
   diff loads from that repository. History: switch the root chip and compare
   commits.
6. Edit a file in root 2 externally: tree sections refresh silently, the open tab
   reloads, a "File updated" notice appears (unless auto-refresh is off), and the
   group's change counts update.
7. Remove the group from the switcher: all roots unregister, tabs disappear, the
   welcome screen returns. Re-open a folder that shared a root earlier and confirm
   it still works.
8. Re-open the same spec: the existing group is reused (no duplicate entries).
