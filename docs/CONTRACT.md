# Lume — build contract

Lume is a **code & documentation reader with editable text** built with Tauri 2 + Rust + React 19 + TypeScript.
Previews (images, PDF, Office, archives, media, notebook, diff/commit/patch) stay read-only; text files are
editable and saved through a single scoped write command. See docs/EDITING.md.
This file is the source of truth for interfaces and file ownership. Read it before writing code.

## Commands

```bash
pnpm typecheck         # tsc --noEmit (must pass before you report)
pnpm dev               # Vite dev server on http://127.0.0.1:5183 (a shared one may already be running)
pnpm exec playwright ... # Chromium is installed for screenshots
node scripts/dev/shots.mjs # capture all mock scenes into .screenshots/
node scripts/dev/shots.mjs code-ink   # capture one scene
LUME_E2E_GREP=multiroot node tests/e2e/e2e-workspace.mjs    # multi-root .code-workspace group coverage
node tests/e2e/e2e-edit.mjs         # editing: dirty/save/conflict/markdown edit/width modes
node tests/e2e/e2e-git-write.mjs    # Git tree/flat, stage/unstage/discard/commit, context menu
node tests/e2e/e2e-fileops.mjs      # create/rename/move/trash, tab remap, dialog validation
cd src-tauri && cargo check      # Rust compile check
cd src-tauri && cargo test       # Rust tests
```

The browser build runs with a **mock backend** (`src/mock`) selected by `!isTauri`. Scenes:
`?scene=docs|diff|code|notebook|patch|commit|welcome|search|multiroot&theme=paper|linen|ink|slate&lang=zh|en`.
`?scene=multiroot` hydrates a 3-root `.code-workspace` group with tabs from two roots.

## Ownership (do not edit files outside your scope)

| Area | Owner | Files |
| --- | --- | --- |
| Foundation, shell, tabs, settings, command palette | lead | `src/types.ts`, `src/store/`, `src/lib/`, `src/i18n/*/index.ts`, `src/i18n/*/core.ts`, `src/ui/`, `src/styles/tokens.css`, `src/styles/base.css`, `src/app/App.tsx`, `src/app/layout/`, `src/features/tabs/`, `src/features/viewer/ViewerPane.tsx`, `src/features/settings/`, `src/features/command/`, `src-tauri/src/{lib,state,workspace,fsx,protocol}.rs` |
| Explorer / workspaces | explorer agent | `src/features/explorer/`, `src/features/workspace/`, `src/features/explorer/explorer.css`, `src/i18n/en/explorer.ts`, `src/i18n/zh/explorer.ts` |
| Code + image + HTML viewers | code agent | `src/features/viewer/code/`, `src/features/viewer/image/`, `src/features/viewer/html/`, their CSS, `src/i18n/*/code.ts` |
| Markdown + outline + notebook | docs agent | `src/features/viewer/markdown/`, `src/features/viewer/notebook/`, `src/features/outline/`, their CSS, `src/i18n/*/markdown.ts`, `src/i18n/*/notebook.ts` |
| Git + diff + patch | git agent | `src-tauri/src/git.rs`, `src/features/git/`, their CSS, `src/i18n/*/git.ts` |
| Search + quick open | search agent | `src-tauri/src/search.rs`, `src/features/search/`, their CSS, `src/i18n/*/search.ts` |

Only add i18n keys to **your** domain files. Never edit `types.ts`, `store/appStore.ts`, `lib/ipc.ts`, `ui/`, `styles/tokens.css`, `App.tsx`, `ViewerPane.tsx` or any other agent's files. If an interface is missing, message the lead.

## Stack & dependencies (already installed)

React 19, Zustand 5, Tauri 2, CodeMirror 6 (`codemirror`, `@codemirror/{state,view,language,language-data,commands,search,merge}`, `@lezer/highlight`),
markdown-it 15 (+ footnote/task-lists/texmath), KaTeX, Mermaid 12, highlight.js, DOMPurify, lucide-react, clsx, fontsource variable fonts.

Do **not** add dependencies. Do **not** modify `package.json`, `Cargo.toml` or `tauri.conf.json` (ask lead).

## Design system

Use CSS variables from `src/styles/tokens.css`: `--bg`, `--bg-elev`, `--surface`, `--surface-2`, `--surface-3`,
`--text`, `--text-2`, `--text-3`, `--border`, `--border-strong`, `--accent`, `--accent-hover`, `--accent-soft`, `--accent-contrast`,
`--selection`, `--radius-*`, `--shadow-1..3`, `--font-ui`, `--font-serif`, `--font-mono`, `--titlebar-h`, `--statusbar-h`, `--rail-w`,
`--git-added/modified/deleted/untracked/conflicted`, `--diff-add-bg`, `--diff-add-word`, `--diff-del-bg`, `--diff-del-word`,
`--syn-keyword/string/number/comment/function/type/variable/constant/operator/tag/attribute/punctuation`, `--code-bg`, `--code-gutter`, `--md-*`.
Never hardcode theme colors for surfaces/text; use tokens so all four themes and light/dark work.

Shared UI kit (`src/ui`): `Button`, `IconButton` (icon, label, tip), `Kbd` (keys="mod+shift+f"), `TextField`,
`Modal`, `Menu` (position + items), `Switch`, `Spinner`, `EmptyState`, `Segmented`. Styles live in `src/styles/ui.css`.
Icons: lucide-react. Class names: prefix with your feature (`.explorer-*`, `.code-*`, `.md-*`, `.git-*`, `.search-*`).

Typography intent: UI in Inter, documents in Newsreader serif headings + Inter body, code in JetBrains Mono.
Be restrained: 1px borders, 6–13px radii, subtle shadows, no decorative gradients.

## Data contract (`src/types.ts`)

`Workspace`, `WorkspaceRoot`, `WorkspaceKind`, `FileNode`, `FileContent`, `GitInfo`, `GitStatusEntry`, `GitCommit`, `GitCommitDetail`, `GitDiff`,
`SearchOptions`, `SearchHit`, `SearchResult`, `Tab`, `TabTarget`, `ViewerProps`, `AppSettings`.

```ts
TabTarget =
  | { kind: "file"; path: string; relPath: string; line?: number }
  | { kind: "git-diff"; path: string; relPath: string; status: GitFileStatus; commitId?: string }
  // rootPath: which folder root the commit came from in a multi-root group
  | { kind: "commit"; commitId: string; rootPath?: string };
```

`Workspace.kind` is `"folder" | "file" | "workspace"` (optional, default folder).
Folder workspaces have `roots = [self]`; a `.code-workspace` group has one
`WorkspaceRoot { id, path, name, isGit, gitBranch?, gitRoot?, available? }` per
folder, `path = roots[0].path` and `specPath` set. Standalone files keep `kind:
"file"` + `entryFile` and own no roots. See docs/WORKSPACE.md.

## IPC (`src/lib/ipc.ts`) — already implemented, mock-backed in the browser

```ts
api.stateLoad() / api.stateSave()
api.workspaceOpen(path)                    // registers one read scope (one root)
api.readWorkspaceSpec(path)                // { folders, skipped, specPath } (native)
api.listDir(workspacePath, relPath, ignore: string[], showIgnored: boolean): FileNode[]
api.readFile(path, maxBytes?): FileContent           // kind: text|image|pdf|binary
api.writeFile(path, content, expectedMtime?): WriteResult  // { path, mtime, size }; rejects "CONFLICT: …"
api.createPath(path, kind): FileNode                       // fs_create; parent must exist, no overwrite, no .git
api.renamePath(path, newPath): FileNode                    // fs_rename; scoped source + destination parent
api.deleteToTrash(path): void                              // fs_delete_to_trash; system Trash, never permanent
api.fileIndex(workspacePath, ignore, limit?): string[]
api.searchText(options: SearchOptions): SearchResult
api.gitInfo(path): GitInfo | null
api.gitStatus(workspacePath): GitStatusEntry[]                  // exactly what git status lists; ignore patterns are explorer/search only
api.gitLog(workspacePath, relPath | null, limit?): GitCommit[]
api.gitCommitDetail(workspacePath, commitId): GitCommitDetail
api.gitWorktreeDiff(workspacePath, relPath): GitDiff
api.gitCommitDiff(workspacePath, commitId, relPath): GitDiff
api.gitFileHistory(workspacePath, relPath, limit?): GitCommit[]
api.gitStage(workspacePath, paths: string[]): number          // add/remove index entries (folder prefix ok)
api.gitUnstage(workspacePath, paths: string[]): number        // reset index from HEAD (unborn-HEAD fallback)
api.gitDiscard(workspacePath, paths, includeUntracked): number // restore tracked / delete confirmed untracked
api.gitCommit(workspacePath, message): GitCommitResult        // { id, shortId, summary }
pickFolder(), revealPath(path), openPath(path), openExternal(url), fileUrl(absPath), copyText(text)
```

`GitCommitResult = { id: string; shortId: string; summary: string }`. Git write paths are workspace-relative;
the Rust side canonicalises them and rejects absolute paths, `..`, `.git` and anything outside the opened workspace.

`fileUrl(absPath)` builds the `lume://localhost/...` URL that serves local images/assets (in browser mock it maps the
basename to `/demo/<name>`). Use it for every local image/HTML asset.

## Store (`src/store/appStore.ts`) — already implemented

State: `workspaces`, `activeWorkspaceId`, `tabs`, `activeTabId`, `activeTabByWorkspace`, `expanded`, `reading`,
`settings`, `sidebarView`, `sidebarOpen`, `outlineOpen`, `paletteOpen`, `quickOpenOpen`, `settingsOpen`, `shortcutsOpen`,
`welcomeOpen`, `gitInfo`, `gitStatus`, `gitVersion`, `refreshToken`, `searchFocusToken`, `hydrated`.

Actions: `init`, `addWorkspace(path)`, `addWorkspaceInteractive()`, `removeWorkspace`, `selectWorkspace`,
`openFile(path, { line?, preview?, workspaceId? })`, `openDiff(path, status, commitId?, workspaceId?)`,
`openCommit(commitId, { workspaceId?, rootPath? })`, `openFileInteractive()`, `openWorkspaceFileInteractive()`,
`closeTab`, `closeOtherTabs`, `closeAllTabs`, `activateTab`, `keepTab`, `reorderTab`,
`updateSettings(patch)`, `resetSettings`, `setSidebarView`, `toggleSidebar`, `setOutlineOpen`, `toggleOutline`,
`setPaletteOpen`, `setQuickOpenOpen`, `setSettingsOpen`, `setShortcutsOpen`, `setWelcomeOpen`,
`refreshGit(workspaceId?)`, `refreshWorkspace()`, `setExpanded(workspaceId, paths)`, `setReading(key, offset)`, `getActiveWorkspace()`,
`stageGit(paths, { workspaceId?, rootPath? })`, `unstageGit(paths, options?)`,
`discardGit(paths, includeUntracked, options?)`, `commitGit(message, options?) => GitCommitResult`.
Each write action refreshes Git status (and the tree) on success; failures reject so the panel can show the error.

File operations: `createFile(parentPath, name)`, `createFolder(parentPath, name)`,
`renamePath(path, newPath)`, `movePath(path, destinationDir)` and `deletePath(path)`
(all take `{ workspaceId? }` for multi-root groups). Create/rename bump
`fsRevision` + `refreshToken` and refresh Git; rename/move remap open file tabs
(id, target.path, relPath, title, drafts, reading keys); delete closes the tabs
below the path. See docs/FILES.md.

Reading position key convention: `reading:` + tab.id (value = scrollTop px).
Editing settings triggers re-render; theme is applied by the lead's hook.

Editing state lives on `Tab`: `dirty?: boolean`, `savedMtime?: number`, `saveToken?: number`,
`externalChange?: boolean`. Store editing actions: `setTabDirty(tabId, dirty)`, `markTabSaved(tabId, mtime)`,
`requestSave(tabId)`, `requestSaveAll()`, `setTabExternalChange(tabId, value)`, `setTabDraft(tabId, text)`,
`clearTabDraft(tabId)`; `drafts: Record<tabId, string>` holds unsaved text in memory only (never persisted).
`AppSettings.editableText` (default `true`) turns the editors off. `closeTab`/`closeOtherTabs`/`closeAllTabs`
confirm before discarding dirty tabs; the native close handler confirms before quitting. `applyFsChange` never
bumps `reloadToken` for a dirty tab — it sets `externalChange` instead.

Multi-root helpers exported from the store (used by explorer/search/git):
`rootsOf(workspace)`, `isWorkspaceGroup(workspace)`, `expandedStateKey(workspaceId, rootId?)`,
`rootPathForFile(workspace, path)`. Expansion state for a group root lives under
`expanded[groupId + "\0" + rootId]`. Git data is kept both merged (`gitInfo` /
`gitStatus` by workspace id) and per root (`rootGitInfo` / `rootGitStatus` by root id).

## i18n

`import { useT } from "@/i18n"; const t = useT(); t("markdown.rendered")`.
Keys already exist for every feature in `src/i18n/en/<domain>.ts` and `src/i18n/zh/<domain>.ts`.
Add missing keys **only** to your domain pair; zh must stay key-complete (`Record<keyof typeof en, string>`).
Follow the existing naming style. Chinese and English must both read naturally.

## Component contracts (lead imports these exact paths/names)

```tsx
// src/features/explorer/Explorer.tsx
export function Explorer(): JSX.Element;                 // sidebar file tree, no props
// src/features/explorer/MultiRootExplorer.tsx (rendered by Explorer for groups)
export function MultiRootExplorer({ workspace, onAddFolder }: {
  workspace: Workspace;
  onAddFolder: () => void;
}): JSX.Element;                                          // one header + tree per root
// src/features/explorer/ExplorerTree.tsx
export function ExplorerTree(props: {
  workspace: Workspace;
  onAddFolder: () => void;
  openInWorkspaceId?: string;   // group id used for store.openFile
  gitEntriesOverride?: GitStatusEntry[];
  relPrefix?: string;           // namespaces expansion + tab relPath collisions
  rootLabel?: string;
  rootPath?: string;            // folder this tree lists (default workspace.path)
}): JSX.Element;
// src/features/workspace/WorkspaceSwitcher.tsx
export function WorkspaceSwitcher({ compact }: { compact?: boolean }): JSX.Element; // titlebar chip
// src/features/workspace/Welcome.tsx
export function Welcome(): JSX.Element;

// src/features/viewer/code/CodeViewer.tsx
export function CodeViewer(props: ViewerProps): JSX.Element;      // editable CodeMirror (read-only guards)
// src/features/viewer/code/useFileSave.ts
export function useFileSave(options): FileSave;                  // optimistic save + CONFLICT + drafts
// src/features/viewer/markdown/MarkdownViewer.tsx
export function MarkdownViewer(props: ViewerProps): JSX.Element; // Preview/Edit + width modes
// src/features/viewer/image/ImageViewer.tsx
export function ImageViewer(props: ViewerProps): JSX.Element;
// src/features/viewer/html/HtmlPreview.tsx
export function HtmlPreview(props: ViewerProps): JSX.Element;
// src/features/viewer/markdown/MarkdownViewer.tsx
export function MarkdownViewer(props: ViewerProps): JSX.Element;
// src/features/viewer/notebook/NotebookViewer.tsx
export function NotebookViewer(props: ViewerProps): JSX.Element;
// src/features/outline/OutlinePanel.tsx
export function OutlinePanel(): JSX.Element;            // reads active tab, rendered by lead's right panel
// src/features/git/GitPanel.tsx
export function GitPanel(): JSX.Element;                // sidebar, no props
// src/features/git/DiffViewer.tsx
export function DiffViewer(props: ViewerProps): JSX.Element;
// src/features/git/CommitView.tsx
export function CommitView(props: ViewerProps): JSX.Element;
// src/features/git/PatchViewer.tsx
export function PatchViewer(props: ViewerProps): JSX.Element;
// src/features/search/SearchPanel.tsx
export function SearchPanel(): JSX.Element;             // sidebar, no props
// src/features/search/QuickOpen.tsx
export function QuickOpen(): JSX.Element;               // portal overlay, visible when store.quickOpenOpen
```

## Behaviour rules

1. **Previews are read-only; text is editable; Git worktree is writable.** Text saves go through `fs_write`
   (workspace-scoped, UTF-8, atomic, mtime-conflict aware). Git stage/unstage/discard/commit go through the four
   `git_*` write commands and the store actions above; never fake a write in the renderer. No `dangerouslySetInnerHTML`
   without DOMPurify. Diff/commit/patch and other previews stay read-only.
2. **Every asynchronous view** has loading, error and empty states; no layout jump after load.
3. **Keyboard-first.** Esc closes overlays; Enter opens; arrow keys navigate lists. Do not steal global shortcuts
   (lead owns mod+K/P/F/Shift+F/B/,/W/1-9). In-file search in CodeMirror is `mod+f` while the viewer is focused.
4. **Performance.** Lazy-load heavy libs (mermaid, CodeMirror language packs) with dynamic `import()`; cap list sizes;
   virtualise or cap search results; never parse a 2 MB file synchronously in the render path without a guard.
5. **Themes.** Never read hardcoded colors. Mermaid/CodeMirror/KaTeX must follow `document.documentElement.dataset.theme`.
6. **No emojis in UI.** Use lucide icons. Keep copy concise (Chinese and English).
7. **Verify.** `pnpm typecheck` must pass; capture a screenshot of your feature with Playwright before reporting.
8. **No git commits.** The lead commits. Do not modify `package.json`, lockfiles, or files outside your scope.
9. If you need a shared change (types/IPC/store/i18n index/UI kit), message the lead with the exact request. Do not
   work around it by duplicating state.
10. **Viewer context menus.** Code and Markdown surfaces must `preventDefault()` on `contextmenu` and render the
    shared `Menu` via `src/features/viewer/code/contextMenu.ts` (`viewerMenuItems`), never the WebView's native
    menu. Actions are localized (`viewer.*` keys) and disabled when they do not apply (Copy without a selection,
    Cut/Paste on read-only surfaces). `Shift+F10` / the context-menu key opens it from the keyboard.

## Security boundary

- The IPC surface is read-only **except** `fs_write(path, content, expectedMtime?)` (UTF-8 text saves),
  `fs_create` / `fs_rename` / `fs_delete_to_trash` (scoped create/rename/move-to-Trash; see
  docs/FILES.md) and the four Git write commands.
  It rejects paths outside a registered workspace, non-files, binary/UTF-16 targets, NUL bytes and content above
  8 MiB; it writes through a temp file in the same directory and renames atomically (permissions preserved);
  `expectedMtime` older/newer than the file by more than 1 ms returns `CONFLICT: …` without writing.
- `scope.rs` keeps the set of opened workspace roots (`root_for` / `is_root` expose the owning
  root to file operations). `fs_read_file`, `fs_list_dir`, `fs_file_index`, all `git_*`,
  `search_text`, the `lume://` protocol, `fs_write` and the four Git write commands require the canonical target to be
  inside one of those roots (symlinks are resolved, prefix siblings are rejected). Git write paths must be
  workspace-relative; absolute paths, `..`, any `.git` component and paths resolving outside the workspace are rejected.
  `workspace_close` unregisters a root when the user removes it.
- HTML previews are served with `default-src 'none'; connect-src 'none'` and run in an iframe sandbox without
  `allow-same-origin`, so preview content cannot read other local files or phone home.
- **Trust assumption:** the main renderer is trusted (it can ask to register a workspace path). Hardening the renderer
  against XSS is therefore part of the security boundary: markdown/notebook HTML goes through DOMPurify, external links
  go through the opener plugin, and no renderer input is interpolated into shell commands.

## Rust rules

- `git.rs`: git2 0.20 (`default-features = false`). Read commands never mutate the repo. The write commands are limited to
  the working tree and index: `git_stage` (add_path / remove_path, folder prefixes), `git_unstage`
  (`reset_default(Some(HEAD), …)`, unborn-HEAD removes index entries), `git_discard` (`checkout_index` + force for tracked
  worktree changes, file-by-file deletion of untracked files only when `includeUntracked`), `git_commit` (non-empty message,
  staged tree must differ from HEAD, repo/global signature, `repo.commit(Some("HEAD"), …)`, refreshed index). A repository
  whose commit hooks exist (pre-commit, prepare-commit-msg, commit-msg, post-commit, pre-merge-commit, under
  `core.hooksPath` or `$GIT_DIR/hooks`) commits through the git binary instead (`git commit --file <temp>`, no shell), so
  those hooks behave exactly as in the terminal; no hooks, or no git installed, keeps the libgit2 path. `git_amend` replaces
  the tip the same way (original author and parents kept; `allowPublished` is the caller's consent for a commit already on its
  upstream branch, and it is refused as `GIT_AMEND_PUBLISHED` without it).
  `git_sync` fetches the tracked remote (ssh agent / https credential helper) and fast-forwards only: a diverged branch, tracked
  changes or untracked files in the way are refused (`GIT_SYNC_DIVERGED`, `GIT_SYNC_DIRTY`) instead of merged or forced. Never touch
  `.git` internals, never delete directories, never push, never rewrite history without the caller's explicit consent. Worktree paths are relative to the
  workspace; use `Repository::discover`. Handle deleted files, renames, binary blobs (UTF-8 lossy is fine). Cap log/diff sizes;
  return `Result<_, String>` with user-safe messages and cover every write path in `#[cfg(test)]` temp-repo tests.
- `search.rs`: walk with `ignore::WalkBuilder`, honour workspace ignore patterns + .gitignore, skip binary files and files > 2 MB,
  cap results (default 200, max 500), return line/column/preview/match offsets. Support regex, case sensitivity, whole word,
  include glob. Never panic on invalid regex — return a friendly error.
- `fsx.rs`: write paths are `fs_write` (scoped/atomic/UTF-8-only, `CONFLICT: …` for stale mtimes),
  `fs_create` (canonical parent in scope, `create_new`, no `.git`), `fs_rename` (scoped source and
  destination parent, no overwrite/roots/`.git`/self-move) and `fs_delete_to_trash` (the `trash` crate;
  never a permanent delete, no roots/`.git`). Rust tests cover scoped create/rename, duplicate and
  invalid names, cross-root move, escaping paths and root/`.git` Trash rejection.
- Both modules are already declared in `lib.rs` and wired to `generate_handler!`; keep the existing `#[tauri::command]` signatures and
  public struct shapes. Add private helpers and `#[cfg(test)]` tests as needed. Run `cargo check` and `cargo test`.
- Tests: create temporary repositories with git2 in `std::env::temp_dir()`; clean up.
