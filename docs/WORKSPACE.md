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
| **Open With / `open -a`** | Finder → Open With → Lume · `lume <path>` | — | same as a Finder drop on the preview area (§13) | folder: added / switched to / revealed; file: tab |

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

- Group header: label, aggregate change count, filter / expand-all / collapse-all /
  show-ignored / new-file actions, a `…` overflow menu (add folder, reload spec,
  reveal spec, remove from Lume), and a meta row with the group name, a `N 个文件夹`
  hint and the one control that folds or unfolds the root sections.
- Each action has one home: **Add Folder to Workspace…** and **Reload Workspace
  File** are group actions (group `…` menu and the Workspace Switcher), folding the
  root sections is the meta-row button, collapsing folders inside the roots is the
  header button.
- The filter (`useExplorerFilter` + `useFileIndex`) indexes every available root
  and shows hits as `<root name>/path` like quick open; two roots with the same
  name become `name/` and `name (2)/` (`indexTargets.ts`). One failing root does
  not hide the others' files.
- Per root: a collapsible header with the root name, relative path, git branch and
  change count (or a muted `文件夹不可用` badge), a `…` overflow menu (reveal,
  remove this folder) and an `ExplorerTree`. An unavailable root shows its own
  notice in place of the tree with **Check again** (`recheckWorkspace`) and, when the
  group has more than one root, **Remove this folder from the workspace**.
- Trees are not remounted on `refreshToken`: an explicit refresh (Refresh, discard,
  file operations, a folder that came back) re-reads every loaded folder in place,
  so scroll position, expansion and keyboard focus survive. Stage, unstage and commit
  do not touch `refreshToken` at all (nothing changed on disk); they bump
  `gitMetadataVersion`, which diffs and history already follow.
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
- Welcome (`src/features/workspace/Welcome.tsx`) offers all three entries (Open
  Folder, Open File, Open Workspace File), lists the 8 most recent workspaces with a
  "Show all N" toggle, and every row has a hover / focus **Remove from Lume** button
  with the same confirmation as the switcher.
- Git status badges were redesigned in the same pass: a solid 16px rounded-square
  badge with a bold `M/A/D/U/R/C` letter on the status colour (theme background as
  the letter colour, so it stays readable in Paper/Linen/Ink/Slate), and a small
  ring aggregate for directories. The Git panel uses the same badge language.

## 5. Managing roots in an open group (task-36)

A group is manageable after it has been opened. The group `…` menu offers **Add
Folder to Workspace…**, **Reload Workspace File**, **Reveal Workspace File in
Finder** and **Remove from Lume** (confirmed, files on disk untouched — the same
wording and confirmation as the Workspace Switcher and the unavailable state). Each
root's `…` menu offers **Reveal in Finder** and **Remove this folder from the
workspace** as a danger action. The Workspace Switcher repeats the two group actions
for the current group, and every group row shows its folder count.

### Add Folder to Workspace…

- opens the native folder picker (`pickFolder`), canonicalises the choice and
  rejects a folder that is already a root of this group with an inline error —
  nothing is registered;
- calls `workspace_open` (so the native read scope exists before the root is
  appended), appends `{ id: canonicalPath, name, path, isGit, gitBranch, gitRoot }`
  and rebuilds the derived group fields (`path` = first root, `isGit` = any root);
- **expands the group**: switches the sidebar to Files, opens it, activates the
  group and seeds the new root's expansion key;
- bumps `refreshToken` / `fsRevision` so the tree, search fan-out and quick-open
  index re-query, then refreshes Git for every root;
- shows `已将「name」添加到工作区` / `Added “name” to the workspace` and persists.

### Remove Folder from Workspace

- opens a `ConfirmDialog` that names the root, states that **files on disk are not
  deleted** and that tabs from that folder close. Cancel is the safe default; there
  is no native `confirm`;
- closes every tab whose target lives under the root — `file` and `git-diff`
  targets by path, `commit` tabs by their remembered `rootPath` — then repairs the
  active tab, `activeTabByWorkspace`, reading offsets, drafts and the root's
  expansion key, drops its per-root Git caches and refreshes tree/search/Git;
- unregisters the native read scope **only when no other open workspace still
  references the folder** (another group's root, a folder workspace, or the parent
  folder of a standalone file). The renderer owns this guard because `scope.rs` is
  still a set, not a refcount (gap #3);
- **removing the last root closes the group** (the documented choice, close to
  VS Code behaviour): `removeWorkspace(groupId)` runs, so the Welcome screen
  returns when it was the only workspace; otherwise the next workspace is
  activated. The confirmation explains this before the destructive action.

### Reload Workspace File

- re-reads `workspace.specPath` through `workspace_read_spec`. A parse error, a
  deleted file or a spec with no usable folders is shown **inline** above the roots
  and the open roots are left untouched (the spec is parsed before any state
  changes);
- re-registers every folder — a folder that came back becomes available, a new one
  is added, a branch rename is picked up — keeps the root id stable (canonical
  path) and applies the spec's names;
- removes stale roots with the same scope and tab cleanup as "remove folder" while
  preserving every tab whose root survives (including same-named files in another
  root);
- updates the group name from the spec basename and refreshes tree/search/Git;
- shows `工作区文件已重新加载 · N 个文件夹` + `新增 X` / `移除 Y` and
  `· K 个不可用` when a folder could not be opened.

**Read-only caveat:** add/remove/reload change Lume's session model, not the
`.code-workspace` file. Root changes persist across relaunches (they are part of
the persisted `Workspace`), but **Reload workspace file** re-applies the file as
the source of truth: roots added from the UI disappear again and roots removed from
the UI come back, unless the user also edits the spec outside Lume. Writing the
spec back is a deliberate non-goal of read-only Lume and a possible follow-up.

The browser suite drives all three flows through the existing dialog seams in
`src/lib/ipc.ts`: `window.__lumeMockOpen.folder` overrides `pickFolder`,
`workspaceSpec` overrides the open picker, and `specFiles[specPath]` (or `null`
to simulate a missing/unreadable file) overrides the reload read.

## 6. Search, Quick Open and Git aggregation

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

## 7. Watchers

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

## 8. Persistence, hydration and removal

- `PersistedState.workspaces` stores whole `Workspace` objects, so `kind`,
  `roots` and `specPath` persist without a schema bump. Old sessions have no
  `roots`; `rootsOf()` derives `[self]` for them at runtime.
- `init()` re-opens **every root** through `workspaceOpen`, preserving the stored
  group `id` / `name` / `specPath` (and each root's explicit spec name), while
  refreshing `isGit`, branch and git root. A missing root keeps its place with
  `available: false`; the group is marked `available: false` when any root is
  missing, but the remaining roots still render and stay usable. If every root is
  missing the sidebar shows the unavailable state with **Check again**, **Reload
  Workspace File** (when there is a spec) and **Remove from Lume**.
- **Check again** (`recheckWorkspace(workspaceId)`, `src/store/workspaceRecheck.ts`)
  works for a folder, a standalone file (its parent scope) and a group with or
  without a spec: it re-registers every root through `workspaceOpen`, marks each by
  the answer, keeps id / name / spec path / root names / recent order, and bumps
  `fsRevision` / `refreshToken` and refreshes Git when something came back. The
  watcher hook derives its set from `available`, so restored roots are watched again
  without a restart. A root that is still missing says so inline.
- Tabs restore with the group id; the active tab per group is restored from
  `activeTabByWorkspace[groupId]` exactly like a folder workspace.
- `removeWorkspace(groupId)` unregisters **every root** whose canonical path is not
  still referenced by another workspace (another group's root, a folder workspace,
  or the parent folder of a standalone file), then drops the group, its tabs and
  its expansion keys. There is no native refcount yet — the renderer owns the
  shared-path guard (see §9).
- Adding a root, removing a root and reloading the spec all rewrite the same
  persisted group object (`roots`, `path`, `name`, `specPath`), so the current root
  set survives a relaunch. Removing the **last** root routes through
  `removeWorkspace`, which is why Welcome returns (or the next workspace opens).

## 9. What is *not* VS Code-compatible yet

Deliberate, documented gaps (no fakes):

1. **Per-root / per-spec settings** — `.code-workspace` `settings`, `launch`,
   `tasks` and `extensions` are ignored. Ignore patterns and display settings stay
   global; there is no per-root override.
2. **Spec lifecycle** — the spec can be reloaded from the UI (group/root overflow
   menu, Workspace Switcher) and single roots can be added or removed, but the
   `.code-workspace` file itself is still **not watched**: an external edit needs a
   manual **Reload Workspace File**. Add/remove actions do not write the spec back
   (read-only product), so a reload re-applies the file and can undo them — the
   session persistence keeps the current roots between relaunches. There is no root
   reordering or drag-and-drop and no recent-workspace-file list separate from the
   group itself (the group *is* the recent entity).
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
9. **Unavailable roots** — surfaced in the root header, the group header warning and
   a notice in the root's section. A missing root can be removed (files on disk
   untouched) or, once the folder is back, restored with **Check again**; there is
   no "relocate this root" picker yet.

### Possible follow-ups

1. Native scope refcount + `workspace_close_all` to make removal robust for shared
   roots.
2. Watch the spec file and offer an automatic "reload workspace" prompt when it
   changes.
3. Write the `.code-workspace` file back after add/remove (guarded by an explicit
   user confirmation) so the UI edits and the file stop disagreeing.
4. Root-level ignore settings and a root selector for Search.
5. Optional root badge/monogram in tabs for same-named files.

## 10. Shortcuts

No shortcut changed in task-28 (`⌘⇧O` was already moved to `⌘⇧U` in task-26):

| Shortcut | Action |
| --- | --- |
| `⌘O` | Open folder |
| `⌘⇧O` | Open file (standalone) |
| `⌘⌥O` | Open workspace file (multi-root group) |
| `⌘R` | Refresh workspace (all roots) |
| `⌘⇧U` | Toggle document outline |
| `⌘B` | Toggle sidebar |

## 11. Verification and QA

```bash
pnpm typecheck
cd src-tauri && cargo check --all-targets && cargo test   # incl. spec_path parser tests
pnpm build
node tests/e2e/e2e-open.mjs        # single folder + standalone file + group-open semantics
node tests/e2e/e2e-watch.mjs       # watcher regression
node tests/e2e/e2e.mjs            # smoke + extras suites
LUME_E2E_GREP=multiroot node tests/e2e/e2e-workspace.mjs   # 3-root group end to end
LUME_E2E_GREP=workspace-manage node tests/e2e/e2e-workspace.mjs  # add / remove / reload roots (task-36)
```

`tests/e2e/e2e-workspace.mjs` (suite `multiroot`) drives the real store through the browser mock:
opening a 3-root spec creates **one** group (one switcher entry, three root
headers), files from two roots share one tab set, Quick Open hits a non-first root
with a root prefix, Search merges atlas + research hits with root badges, Git
renders per-root sections and a history root selector, an fs-change event on a
non-first root refreshes the group tab, a relaunch restores the group id / roots /
cross-root tabs, the same spec reuses the group, and removing it closes every root.
Screenshots: `.screenshots/multiroot-ink.png`, `multiroot-paper.png`,
`multiroot-tabs-ink.png`, `multiroot-quickopen-ink.png`, `multiroot-search-ink.png`,
`multiroot-git-ink.png`, `multiroot-watch-ink.png`.

`tests/e2e/e2e-workspace.mjs` (suite `workspace-manage`) covers the root-management surface end to end:
the group and root overflow menus (items, Escape and outside-click dismissal), a
root removal that names the folder, closes only its tabs and proves the files stay,
adding a mock folder (keyboard-activated menu) with root count / tree / tab / search
updates, the duplicate-folder inline error, a switcher-initiated spec reload that
adds and removes roots while preserving surviving tabs, a missing-spec inline error
that leaves the roots untouched, relaunch persistence, and finally removing the last
root back to Welcome. Screenshots: `.screenshots/workspace-manage-menu-ink.png`,
`workspace-manage-remove-confirm-ink.png`, `workspace-manage-added-ink.png`,
`workspace-manage-paper.png`, `workspace-manage-reloaded-ink.png`,
`workspace-manage-error-ink.png`, `workspace-manage-switcher-ink.png`,
`workspace-manage-last-root-ink.png`, `workspace-manage-welcome-ink.png`.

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
9. Group `…` menu → **Add Folder to Workspace…**, pick a folder that is not a root:
   a new section appears, the tree/sidebar expands, the folder count grows in the
   header, switcher and status bar, and files from the new root open in the same tab
   set. Repeat with the same folder: an inline "already part of this workspace" error
   appears and the roots are unchanged.
10. Root `…` menu → **Remove Folder from Workspace**: the dialog names the folder,
    says files stay on disk and cancels safely. Confirm: only that root's tabs close,
    the other roots keep their tabs, the folder count drops, and Finder still shows
    the folder and its files. Remove the last root: the group closes and Welcome
    returns.
11. Edit the `.code-workspace` file externally (add and remove a folder), then
    **Reload Workspace File** from the group `…` menu or the switcher: the toast
    reports the new count plus added/removed, the removed root's tabs close, the
    surviving tabs stay, and added roots appear. Delete or corrupt the spec and
    reload: an inline error appears above the roots and nothing is lost. Relaunch and
    confirm the group/roots/tabs restore.


## 12. Command line (命令行)

Lume ships a `lume` shell command, similar to VS Code's `code`. The script lives
inside the app bundle at `Lume.app/Contents/Resources/bin/lume` (source:
`src-tauri/resources/bin/lume`, bundled through `bundle.resources` in
`src-tauri/tauri.conf.json`; the QA config inherits it).

### Install

Lume menu → **Install 'lume' Command…** (安装 'lume' 命令…), or the same command in
the command palette (⌘K). It creates the symlink
`/usr/local/bin/lume` → `<this app>/Contents/Resources/bin/lume`. When
`/usr/local/bin` is not writable, macOS asks for an administrator password; the
privileged step runs only `mkdir -p /usr/local/bin` and `ln -sfn <script> /usr/local/bin/lume`.
Installing replaces an existing symlink (for example one left by Lume QA), but
never a regular file. Once installed, the menu item reads **Reinstall 'lume'
Command… (Installed)** (已安装 'lume' 命令，重新安装…). The result is shown in the app toast.

### Usage

```bash
lume                 # bring Lume to the front
lume .               # open the current directory
lume README.md docs/ # open files and folders; relative paths use the current directory
lume "my notes/笔记.md"
lume -- -draft.md    # a name starting with -
lume --help          # -h
lume --version       # -v, CFBundleShortVersionString of the bundle
```

Every path must exist; otherwise `lume` prints an error (Chinese when
`LC_ALL` / `LC_MESSAGES` / `LANG` starts with `zh`) and exits with status 1 without
opening anything. Other options are rejected as unknown; there is no `--wait` or
`--diff`. Paths are made absolute and handed to `/usr/bin/open -a <bundle>`, the
same system open request Finder's "Open With" sends, so Lume routes them like a drop
(see the open-with handling of `RunEvent::Opened`). The bundle is found from the
script's own resolved location, so the release and QA apps each open themselves.

### Uninstall

Lume menu → **Uninstall 'lume' Command…** (卸载 'lume' 命令…). It removes
`/usr/local/bin/lume` only when that symlink points at this bundle's script, asking
for an administrator password if needed. A link to another app or a file not created
by Lume is left alone and the toast says so. Removing it by hand also works:
`rm /usr/local/bin/lume`.

### Tests

- `tests/cli/lume.test.mjs` (part of `pnpm run test:unit`) builds a fake `.app`
  under `/tmp/lume-cli/` and replaces `/usr/bin/open` through the test-only
  `LUME_OPEN` variable.
- `src-tauri/src/app/cli_install.rs` unit tests cover the link-state checks, the
  install/uninstall decisions and the quoting of the privileged command, using
  links under `/tmp/lume-cli/` (never `/usr/local/bin`).

## 13. Finder "Open With" and `open -a` (打开方式)

Lume appears in Finder's **Open With** menu (右键 → 打开方式) for folders, plain
text and source code, Markdown, JSON, images, PDF, Word/Excel/PowerPoint
(docx/xlsx/pptx), zip, audio/video and Jupyter notebooks. Every declaration is
role **Viewer** with `LSHandlerRank` **Alternate**: Lume is only offered as an
alternative and never becomes the default app for any type. The list lives in
`bundle.fileAssociations` of `src-tauri/tauri.conf.json` (Tauri writes it as
`CFBundleDocumentTypes`); `tauri.qa.conf.json` inherits it unchanged. Entries are
split by content type (`LSItemContentTypes`, e.g. `public.folder`,
`public.plain-text`, `public.source-code`, `net.daringfireball.markdown`) and by
extension (`.md`, `.markdown`, `.go`, `.rs`, `.ipynb`, …), because macOS ignores
`CFBundleTypeExtensions` in an entry that also has content types.

`/usr/bin/open -a Lume <paths…>` (or `-b com.lume.reader`; QA: `com.lume.reader.qa`)
and the `lume` command (§12) send the same request. Opening a type Lume does not
declare also works this way; Finder just does not list Lume for it.

Handling (`src-tauri/src/app/open_request.rs`, `src/app/hooks/useOpenRequests.ts`):

1. macOS delivers the paths through `application:openURLs:` → `RunEvent::Opened`.
   Each `file://` URL is resolved (canonical parent folder) and granted like a
   Finder drop (`clipboard::grant_opened`): `os_drop_describe` describes it and
   `fs_grant_read_dir` grants an outside file, under the usual outside rules
   (sensitive or too broad folders: the file only). Opened paths are not import
   sources; copying them into a workspace still needs the pasteboard or a drop.
2. **Cold launch**: the request is queued until the renderer has restored its
   session and calls `open_requests_ready`, which returns the queue. A page
   reload makes the renderer "not ready" again until it asks.
3. **Running app**: the request is emitted as `lume://open-request` and the
   window is brought to the front (unminimised, focused).
4. The renderer routes each path exactly like a drop on the preview area
   (`planDrop` / `openDroppedEntries`): a folder not open yet is added as a
   workspace and switched to; an open workspace (or root of a group) is switched
   to; a folder inside a workspace is revealed in the tree; a file inside a
   workspace opens as a kept tab; a file outside every workspace opens as a
   read-only outside tab in the current workspace, or as a standalone file when
   none is current. Several paths open in turn and the last file is the active
   tab. Paths that no longer exist are reported in the toast.

Browser mock / e2e: `window.__lumeMockOpenQueue` (set in an init script) is a
cold-launch request, `window.__lumeMockSystemOpen(paths)` one to the running app.
`node tests/e2e/e2e-open-with.mjs` covers the queue and every routing rule;
`cargo test --lib open_request` covers the queue, URL parsing and the grants.
