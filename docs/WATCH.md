# Live refresh (external changes)

Lume is a **read-only** reader: it never writes to a workspace. Live refresh is the
mirror image of that promise — the files on disk *do* change while you read (an editor
save, a `git checkout`, an AI agent writing files), and the reader should follow them
without a manual refresh.

- One recursive watcher per **opened** workspace, owned by Rust.
- Changes are debounced in Rust (`~250 ms`) and delivered as one narrow event.
- The renderer refreshes the **file tree silently**, refreshes **git status**, re-indexes
  **quick open**, and re-reads **open file tabs** in place.
- A short **"File updated" / "文件已更新"** notice confirms the refresh (auto-dismiss ~2 s).
- `Settings → Privacy → Auto-refresh external changes` turns the tab reload off; the tree
  and git status still refresh, so you can keep a pinned reading position.

## Architecture

```
src-tauri/src/watcher.rs          WatchState + debounced notify watcher + event contract
src-tauri/src/lib.rs              manages WatchState, registers fs_watch_start/stop,
                                  stops every watcher on RunEvent::Exit
src-tauri/src/scope.rs            workspace registry (unchanged; used for containment)

src/lib/ipc.ts                    api.fsWatchStart(path) / api.fsWatchStop(path)
src/types.ts                      FsChangeEvent, AppSettings.autoRefresh, Tab.reloadToken
src/store/appStore.ts             fsRevision / fsChangedAt / fsChangedPaths / fsNotice,
                                  applyFsChange(), dismissFsNotice()
src/app/App.tsx                       watcher lifecycle + native event listener + notice toast
src/features/explorer/ExplorerTree.tsx   silent in-place directory refetch
src/features/search/QuickOpen.tsx         debounced index invalidation
src/features/settings/SettingsModal.tsx   Privacy → auto-refresh switch
```

### Rust

- `WatchState` is a `Mutex<HashMap<PathBuf, Debouncer<RecommendedWatcher>>>` managed once
  in `lib.rs`. One debouncer (and one backend thread) per workspace root.
- `fs_watch_start(path)` canonicalises the path, rejects anything that is not a
  directory, requires `scope::is_allowed` (i.e. the folder was explicitly opened), then
  starts a `RecursiveMode::Recursive` watch. Duplicate starts are idempotent.
- `fs_watch_stop(path)` drops the debouncer, which signals its backend loop to exit.
  Unknown paths are a no-op (a workspace on an unmounted drive must not error).
- `RunEvent::Exit` calls `WatchState::stop_all()`; `Drop for WatchState` is the backstop.
- macOS uses **FSEvents** (`notify` `macos_fsevent` feature, on by default). The event
  path reported by FSEvents is the resolved path, so the watcher strips against a
  canonicalised root (`/var` vs `/private/var`).
- The debouncer is deliberately free of Tauri types (`watch_workspace(root, emit)`), which
  is what the unit tests exercise — no GUI or app handle needed.
- **External git dirs are watched too.** When the repository's common git dir lies
  outside the workspace root (a linked worktree whose `.git` is a `gitdir:` file,
  a submodule, or a workspace opened on a subfolder of a repository),
  `external_git_dir(root)` finds it through `Repository::discover` +
  `commondir()` and `watch_workspace` adds a recursive watch on it (best effort).
  Events below it are folded into workspace-relative `.git/...` paths
  (`fold_git_dir_events`), so `.git/worktrees/<name>/index`, `HEAD`, `MERGE_HEAD`
  and shared `refs` become the same `.git` refresh marker; object churn is still
  dropped by the normal metadata filter. A repository top (its `.git` is a
  directory inside the root) gets no second watch. The whole
  `.git/worktrees` subtree counts as metadata (`is_git_metadata`), so a
  `git worktree add/remove` that only surfaces a folder event under
  `.git/worktrees/` still emits the marker and an open branch popover re-reads
  its worktree list.
- A `.git/info/exclude` event that arrives through the shared git dir invalidates
  the real file `ignore_rules::exclude_path(root)` resolves to (gitfile →
  `commondir`), plus the workspace-relative path, before the batch is filtered.
 - **Other worktrees of the repository are watched too (best effort).** The
   watch on the opened root does not see files in its sibling linked checkouts,
   yet the branch popover shows a dirty flag for each of them. So after
   watching the root, `watch_workspace` also adds the repository's other
   worktree roots (`git::worktree_watch_roots`) to the same recursive watch.
   These extra roots are only read for cache invalidation: their events never
   reach the renderer (the filter drops paths outside the workspace root) and
   never emit `lume://fs-change`. If an extra root fails to watch, only its
   dirty flag loses caching (it is walked fresh on each listing). A workspace
   opened on a subfolder of a checkout does not get this coverage, so its
   checkout's flag is also walked fresh.

## Event contract

Event name: **`lume://fs-change`** (Tauri event, Rust → renderer).

```ts
interface FsChangeEvent {
  workspace: string; // canonical workspace root, e.g. /Users/me/project
  paths: string[];   // workspace-relative, forward slashes, deduped, max 200
  kind: string;      // coarse batch hint: "modified" | "deleted" | "mixed"
}
```

- `paths` are **relative to the workspace root**, so the renderer never has to normalise
  platform separators or match prefixes itself.
- The list is **deduped** and **capped at 200**. A `git checkout` of a large branch can
  touch thousands of files; the renderer only needs to know that *something* changed,
  and a silent refresh is cheaper than a 10k-string IPC payload.
- `kind` is intentionally coarse: `notify-debouncer-mini` only exposes
  `Any`/`AnyContinuous`. We derive it from whether the batch's paths still exist
  (all exist → `modified`, none → `deleted`, otherwise → `mixed`). The UI does not
  branch on it; it exists for debugging and future stale hints.
- The event is **not** persisted and carries no content — only paths.

### Browser mock seam

The browser build (`!isTauri`) has no filesystem, so `api.fsWatchStart/Stop` resolve
immediately and `App.tsx` additionally listens for a `lume:fs-change` **DOM
CustomEvent** with the same `detail` payload. That is the seam `tests/e2e/e2e-watch.mjs`
drives; it is not a polling fallback.

## Debounce and ignore rules

- **Debounce window:** 250 ms. Long enough to merge an editor's temp-file-rename dance,
  short enough that "the file changed" still feels immediate.
- **Ignored path components** (dropped in Rust, never cross IPC):
  `.git`, `.hg`, `.svn`, `.DS_Store`, `node_modules`, `target`, `dist`, `build`, `out`,
  `coverage`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.cache`, `.venv`, `venv`,
  `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.gradle`, `.idea`,
  `.vscode`.
- **Ignored file names:** editor swap/backup leftovers — `file~`, `.#lock`, `.~lock`,
  `*.swp`, `*.swx`, `*.tmp`, `*.temp`, and vim's numeric probe files (`4913`).
- A path **inside** an ignored directory is ignored too (any component matches).
- Matching is case-insensitive for the directory list; `Cargo.lock`/`pnpm-lock.yaml` are
  **not** ignored (they are readable content).

## Renderer behaviour

`applyFsChange({ workspace, paths })` in `appStore.ts` is the single entry point:

1. **Revision bump.** `fsRevision[workspaceId]++`, `fsChangedAt` and `fsChangedPaths` are
   updated. Subscribers react to the revision, not to the paths.
2. **Git.** `refreshGit(workspaceId)` re-reads branch/status (existing action).
3. **Open file tabs.** For every tab in that workspace whose `target.kind === "file"`
   and whose relative path is in `paths`, `reloadToken++`. `App.tsx` keys
   `<ViewerPane key={tab.id + ":" + reloadToken}>`, so the viewer remounts and re-reads
   from disk. Diff/commit tabs are never touched (their paths are not in the set, and the
   rule only matches `kind === "file"`).
4. **Notice.** `fsNotice = Date.now()`; App renders the "File updated" toast and
   auto-dismisses it after 2 s.

Reading position is preserved because the existing viewers persist
`reading:${tab.id}` (scrollTop) and restore it on mount — Markdown debounces saves by
280 ms and also saves on unmount, CodeMirror saves on scroll.

`ExplorerTree` subscribes to `fsRevision[workspace.id]`:

- It waits **120 ms** to coalesce a burst of batches, then re-runs `listDir` for every
  directory that is currently **loaded** (root + expanded paths).
- The silent refetch never flips an entry to `loading`, so there is **no skeleton flash**;
  rows are replaced in place and keep their stable `n:<relPath>` keys/expansion state.
- A directory that disappeared keeps its last rows until the user re-opens it (the reader
  should not have content yanked away mid-scroll).

`QuickOpen` keeps its file index cache keyed by `refreshToken:fsRevision` (revision
debounced 200 ms), so created/deleted files show up on the next open and the index is not
walked on every keystroke.

## Security

- **Watch only opened workspaces.** `fs_watch_start` canonicalises the path (resolving
  symlinks and `..`) and requires `scope::is_allowed`, exactly like every read command.
  A symlink that points outside the registered roots is resolved *before* the check, so
  it cannot smuggle a different tree into the watcher.
 - **Sibling worktrees are watched only as a cache hint.** When a repository has
   linked worktrees, their roots are added to the opened workspace's watcher so the
   branch popover's dirty dots can be cached. They are read-only observers: events
   under them are discarded before the filter and are never emitted to the webview,
   and the roots are not registered as readable/writable workspaces. Closing the
   opened workspace drops the whole watcher, extra roots included.
- **No writes.** There is no write IPC. The watcher only observes; the event payload
  contains paths, never file contents. Nothing is written to the workspace, and no temp
  files are created there.
- **Stop on close/remove.** Removing a workspace stops its watcher (`fs_watch_stop`) and
  unregisters the scope root; quitting the app calls `WatchState::stop_all()`.
- **No telemetry, no network.** Events stay on the local Tauri channel.

## Performance

- One OS watcher per workspace (FSEvents on macOS), not one per directory. FSEvents is
  event-driven, so idle workspaces cost nothing.
- Debounce + renderer-side coalescing mean a 100-file save burst produces at most a
  couple of refreshes, not 100.
- Refreshes are **targeted**: only loaded directories are re-listed; the tree is never
  rebuilt from scratch, expanded state is untouched, and no scroll container is replaced.
- Raw event paths never enter React state; only the capped batch does.
- A very large batch (`git checkout`) still re-lists every loaded directory once; that is
  bounded by how many folders the user expanded.

## Limitations

- **Domain-level changes are not reported by FSEvents for newly created subdirectories**
  in some cases; the next event/refresh catches up. Manual refresh is always available.
- The **browser mock** has no filesystem. Live refresh works only in the desktop app; the
  e2e suite drives the CustomEvent seam instead.
- **Auto-refresh off** still refreshes tree/git, and an open tab can therefore show stale
  content until re-opened. There is no stale dot in v1 (kept simple).
- Watchers are per **workspace root**, not per tab; a file opened from outside the opened
  workspaces is impossible by construction (the reader refuses it).
- A linked worktree's git dir lives in the main repository's `.git/worktrees/<name>`
  and is not covered by the workspace root's recursive watch; the extra common-git-dir
  watch above closes that gap. It is best effort: if the extra watch cannot start,
  the workspace watch still runs and the app's own writes still refresh.
- Network filesystems (SMB/NFS) may not deliver FSEvents; behavior degrades to "no live
  refresh" rather than errors.
- `reloadToken` is session-only (not persisted), which is intentional: a cold start reads
  fresh content anyway.

## Testing

```bash
cd src-tauri && cargo test watcher     # 3 tests: ignore rules, batching/cap, live debounce
pnpm typecheck
node tests/e2e/e2e-watch.mjs             # browser: toast, remount + scroll restore, tree,
                                       # quick open, auto-refresh off/on
```

Rust tests:

- `ignored_components_are_dropped` — ignored dirs/files/swap files never produce paths.
- `batches_are_relative_deduped_and_capped` — relative paths, dedupe, 200 cap, outside
  paths rejected, `kind` derivation.
- `debouncer_batches_a_file_write_into_one_event` — real temp dir + two writes, asserts a
  batched event arrives with `note.md` (the watcher helper is Tauri-free).
- `external_git_dir_points_at_the_shared_common_dir_for_a_linked_worktree` — a linked
  worktree's common dir is the main `.git`, a subfolder of a repository resolves to it
  too, a plain folder has none; folded `worktrees`, `worktrees/<name>`,
  `worktrees/<name>/index|HEAD|MERGE_HEAD|gitdir` and `info/exclude` events
  become the `.git` marker, object churn stays out. `ignored_components_are_dropped`
  also checks `.git/worktrees` paths map to the marker.
- `linked_worktree_external_git_metadata_reaches_the_watcher` — a live watcher on a
  linked worktree sees an index write made only in the shared git dir.
- `linked_worktree_reads_the_shared_info_exclude` (read.rs) — shared
  `.git/info/exclude` hides files in the linked worktree's tree, subfolder
  (outer rules), index and search.

Manual smoke (desktop app): open a workspace, edit a `.md` file in an external editor,
confirm the tree stays expanded, the tab re-renders the new text, the scroll position is
kept, the "File updated" notice appears and fades, and no files in the workspace changed.
