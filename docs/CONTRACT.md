# Lume — build contract

Lume is a **read-only code & documentation reader** built with Tauri 2 + Rust + React 19 + TypeScript.
This file is the source of truth for interfaces and file ownership. Read it before writing code.

## Commands

```bash
pnpm typecheck         # tsc --noEmit (must pass before you report)
pnpm dev               # Vite dev server on http://127.0.0.1:5183 (a shared one may already be running)
pnpm exec playwright ... # Chromium is installed for screenshots
node scripts/shots.mjs # capture all mock scenes into .screenshots/
node scripts/shots.mjs code-ink   # capture one scene
cd src-tauri && cargo check      # Rust compile check
cd src-tauri && cargo test       # Rust tests
```

The browser build runs with a **mock backend** (`src/mock`) selected by `!isTauri`. Scenes:
`?scene=docs|diff|code|notebook|patch|commit|welcome|search&theme=paper|linen|ink|slate&lang=zh|en`.

## Ownership (do not edit files outside your scope)

| Area | Owner | Files |
| --- | --- | --- |
| Foundation, shell, tabs, settings, command palette | lead | `src/types.ts`, `src/store/`, `src/lib/`, `src/i18n/*/index.ts`, `src/i18n/*/core.ts`, `src/ui/`, `src/styles/tokens.css`, `src/styles/base.css`, `src/App.tsx`, `src/features/shell/`, `src/features/tabs/`, `src/features/viewer/ViewerPane.tsx`, `src/features/settings/`, `src/features/command/`, `src-tauri/src/{lib,state,workspace,fsx,protocol}.rs` |
| Explorer / workspaces | explorer agent | `src/features/explorer/`, `src/features/workspace/`, `src/features/explorer/explorer.css`, `src/i18n/en/explorer.ts`, `src/i18n/zh/explorer.ts` |
| Code + image + HTML viewers | code agent | `src/features/viewer/code/`, `src/features/viewer/image/`, `src/features/viewer/html/`, their CSS, `src/i18n/*/code.ts` |
| Markdown + outline + notebook | docs agent | `src/features/viewer/markdown/`, `src/features/viewer/notebook/`, `src/features/viewer/outline/`, their CSS, `src/i18n/*/markdown.ts`, `src/i18n/*/notebook.ts` |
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

`Workspace`, `FileNode`, `FileContent`, `GitInfo`, `GitStatusEntry`, `GitCommit`, `GitCommitDetail`, `GitDiff`,
`SearchOptions`, `SearchHit`, `SearchResult`, `Tab`, `TabTarget`, `ViewerProps`, `AppSettings`.

```ts
TabTarget =
  | { kind: "file"; path: string; relPath: string; line?: number }
  | { kind: "git-diff"; path: string; relPath: string; status: GitFileStatus; commitId?: string }
  | { kind: "commit"; commitId: string };
```

## IPC (`src/lib/ipc.ts`) — already implemented, mock-backed in the browser

```ts
api.stateLoad() / api.stateSave()
api.workspaceOpen(path)
api.listDir(workspacePath, relPath, ignore: string[], showIgnored: boolean): FileNode[]
api.readFile(path, maxBytes?): FileContent           // kind: text|image|pdf|binary
api.fileIndex(workspacePath, ignore, limit?): string[]
api.searchText(options: SearchOptions): SearchResult
api.gitInfo(path): GitInfo | null
api.gitStatus(workspacePath, ignore): GitStatusEntry[]
api.gitLog(workspacePath, relPath | null, limit?): GitCommit[]
api.gitCommitDetail(workspacePath, commitId): GitCommitDetail
api.gitWorktreeDiff(workspacePath, relPath): GitDiff
api.gitCommitDiff(workspacePath, commitId, relPath): GitDiff
api.gitFileHistory(workspacePath, relPath, limit?): GitCommit[]
pickFolder(), revealPath(path), openPath(path), openExternal(url), fileUrl(absPath), copyText(text)
```

`fileUrl(absPath)` builds the `lume://localhost/...` URL that serves local images/assets (in browser mock it maps the
basename to `/demo/<name>`). Use it for every local image/HTML asset.

## Store (`src/store/appStore.ts`) — already implemented

State: `workspaces`, `activeWorkspaceId`, `tabs`, `activeTabId`, `activeTabByWorkspace`, `expanded`, `reading`,
`settings`, `sidebarView`, `sidebarOpen`, `outlineOpen`, `paletteOpen`, `quickOpenOpen`, `settingsOpen`, `shortcutsOpen`,
`welcomeOpen`, `gitInfo`, `gitStatus`, `gitVersion`, `refreshToken`, `searchFocusToken`, `hydrated`.

Actions: `init`, `addWorkspace(path)`, `addWorkspaceInteractive()`, `removeWorkspace`, `selectWorkspace`,
`openFile(path, { line?, preview?, workspaceId? })`, `openDiff(path, status, commitId?)`, `openCommit(commitId)`,
`closeTab`, `closeOtherTabs`, `closeAllTabs`, `activateTab`, `pinTab`, `reorderTab`,
`updateSettings(patch)`, `resetSettings`, `setSidebarView`, `toggleSidebar`, `setOutlineOpen`, `toggleOutline`,
`setPaletteOpen`, `setQuickOpenOpen`, `setSettingsOpen`, `setShortcutsOpen`, `setWelcomeOpen`,
`refreshGit(workspaceId?)`, `refreshWorkspace()`, `setExpanded(workspaceId, paths)`, `setReading(key, offset)`, `getActiveWorkspace()`.

Reading position key convention: `reading:` + tab.id (value = scrollTop px).
Editing settings triggers re-render; theme is applied by the lead's hook.

## i18n

`import { useT } from "@/i18n"; const t = useT(); t("markdown.rendered")`.
Keys already exist for every feature in `src/i18n/en/<domain>.ts` and `src/i18n/zh/<domain>.ts`.
Add missing keys **only** to your domain pair; zh must stay key-complete (`Record<keyof typeof en, string>`).
Follow the existing naming style. Chinese and English must both read naturally.

## Component contracts (lead imports these exact paths/names)

```tsx
// src/features/explorer/Explorer.tsx
export function Explorer(): JSX.Element;                 // sidebar file tree, no props
// src/features/explorer/WorkspaceSwitcher.tsx
export function WorkspaceSwitcher({ compact }: { compact?: boolean }): JSX.Element; // titlebar chip
// src/features/explorer/Welcome.tsx
export function Welcome(): JSX.Element;

// src/features/viewer/code/CodeViewer.tsx
export function CodeViewer(props: ViewerProps): JSX.Element;      // read-only CodeMirror
// src/features/viewer/image/ImageViewer.tsx
export function ImageViewer(props: ViewerProps): JSX.Element;
// src/features/viewer/html/HtmlPreview.tsx
export function HtmlPreview(props: ViewerProps): JSX.Element;
// src/features/viewer/markdown/MarkdownViewer.tsx
export function MarkdownViewer(props: ViewerProps): JSX.Element;
// src/features/viewer/notebook/NotebookViewer.tsx
export function NotebookViewer(props: ViewerProps): JSX.Element;
// src/features/viewer/outline/OutlinePanel.tsx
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

1. **Read-only.** No write IPC exists. Do not fake editing. No `dangerouslySetInnerHTML` without DOMPurify.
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

## Security boundary

- Rust exposes **read-only** commands only. There is no write command in the IPC surface.
- `scope.rs` keeps the set of opened workspace roots. `fs_read_file`, `fs_list_dir`, `fs_file_index`, all `git_*`,
  `search_text` and the `lume://` protocol require the canonical target to be inside one of those roots
  (symlinks are resolved, prefix siblings are rejected). `workspace_close` unregisters a root when the user removes it.
- HTML previews are served with `default-src 'none'; connect-src 'none'` and run in an iframe sandbox without
  `allow-same-origin`, so preview content cannot read other local files or phone home.
- **Trust assumption:** the main renderer is trusted (it can ask to register a workspace path). Hardening the renderer
  against XSS is therefore part of the security boundary: markdown/notebook HTML goes through DOMPurify, external links
  go through the opener plugin, and no renderer input is interpolated into shell commands.

## Rust rules

- `git.rs`: git2 0.20 (`default-features = false`), read-only. Never mutate repo. Worktree paths are relative to the workspace;
  use `Repository::discover`. Handle deleted files, renames, binary blobs (UTF-8 lossy is fine). Cap log/diff sizes; return
  `Result<_, String>` with user-safe messages.
- `search.rs`: walk with `ignore::WalkBuilder`, honour workspace ignore patterns + .gitignore, skip binary files and files > 2 MB,
  cap results (default 200, max 500), return line/column/preview/match offsets. Support regex, case sensitivity, whole word,
  include glob. Never panic on invalid regex — return a friendly error.
- Both modules are already declared in `lib.rs` and wired to `generate_handler!`; keep the existing `#[tauri::command]` signatures and
  public struct shapes. Add private helpers and `#[cfg(test)]` tests as needed. Run `cargo check` and `cargo test`.
- Tests: create temporary repositories with git2 in `std::env::temp_dir()`; clean up.
