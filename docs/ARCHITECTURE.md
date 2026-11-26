# Architecture

Lume is small on purpose. The directory layout follows one rule: **a file lives
next to the domain it serves, and dependencies point downwards**.

## Repository root

```text
lume/
├── src/            WebView frontend (Vite)
├── src-tauri/      Rust shell, commands, bundle config
├── tests/          Playwright e2e + motion checks
├── scripts/        asset generators, dev helpers, boundary check
├── docs/
└── public/         demo fixtures
```

`src` / `src-tauri` are Tauri conventions, not generic layer names. The Tauri
CLI, capabilities, bundle paths and CI all resolve these locations by default;
renaming them to `apps/*` + `crates/*` would add configuration surface without
improving the single-app architecture.

## Directory contract

```text
src/
  app/                 application composition and chrome
    App.tsx            top-level layout, boot, global effects
    main.tsx           React entry
    layout/            TitleBar, ActivityRail, Sidebar, StatusBar, Logo
    shortcuts.ts
    theme.ts / useTheme.ts
  features/            product domains; no app imports
    explorer/          file tree, filtering, folder drop, git status badges
    workspace/         workspace switcher and welcome/onboarding
    file-ops/          create/rename/move/trash dialogs and operation hook
    git/               changes, diff, history, commit composer, branch switcher
    search/            full-text search and quick open
    command/           command palette and command registry
    tabs/              tab model UI and closing motion
    terminal/          embedded PTY panel
    settings/          settings and shortcuts modals
    outline/           document outline panel
    viewer/            file rendering
      ViewerPane.tsx   format router
      code/            CodeMirror text/code viewer
      markdown/        Markdown, Mermaid, KaTeX, outline analysis
      html/ image/ media/ notebook/
      pdf/ docx/ pptx/ xlsx/ zip/   one folder per binary format
      shared/          binary loader + shared office layout primitives
  ui/                  dumb, reusable controls (Button, Menu, Modal, ...)
  hooks/               reusable React hooks (motion, view transitions)
  lib/                 framework-free adapters (ipc, path, language, format)
  store/               Zustand store and persisted state
  i18n/                dictionaries, one folder per locale
  styles/               design tokens and global chrome styles
  mock/                browser-only Tauri mock for e2e/screenshots
  assets/               static app assets
  types.ts             cross-domain domain types
tests/
  e2e/                 Playwright suites, one file per feature area
                       (e2e-motion-check.mjs: frame-level motion assertions)
scripts/
  assets/              demo/icon generators
  dev/                 screenshot helpers
  build-app-fast.sh    release build helper
```

## Dependency rules

```text
app  ->  features  ->  ui / hooks / lib / store / i18n
                    ->  types
```

- `features/*` must not import `app/*`.
- `ui/*` is presentation-only: no store or feature imports.
- `lib/*` is framework-free: no React and no feature imports.
- `store/*` may import `types` and `lib`, but not UI.
- A feature owns its CSS next to its components. Cross-feature visual tokens
  live in `src/styles/`.
- Viewer formats are independent: adding a format means adding one folder under
  `features/viewer/<format>/` and one case in `ViewerPane.tsx`.

## Naming

- Components and their files: `PascalCase.tsx`.
- Hooks: `useThing.ts`; pure helpers: `camelCase.ts`.
- Feature folders: singular domain nouns (`explorer`, `terminal`, `outline`).
- CSS: `<feature>.css` or `<component>.css`, imported by the component that
  owns it; no global format-specific stylesheets.
- Rust keeps one module per capability (`git/`, `files/`, `search.rs`,
  `workspace.rs`, ...). `lib.rs` is bootstrap plus command registration only;
  the two largest domains are split by behavior inside their folder.

## Verification

```bash
pnpm typecheck
pnpm check:structure   # enforces the dependency rules above
pnpm test:ui
cd src-tauri && cargo test
```

## Backend

`src-tauri/src/` is organized by capability, not by HTTP-style layers. `lib.rs`
builds the Tauri app and registers every command; it implements no command
itself except `app_info` / `set_app_language`. The two largest command domains
are split by behavior and re-export their handlers through `git/mod.rs` and
`files/mod.rs`, so `generate_handler!` stays flat.

```text
src-tauri/src/
  main.rs              process entry (lume_lib::run)
  lib.rs               app bootstrap + command registration
  git/
    mod.rs             mod declarations + pub use of handlers and payloads
    types.rs           GitInfo/GitStatusEntry/GitBranch(es)/GitCheckoutResult/
                       GitCommitRef/GitCommit/GitCommitFile/GitCommitDetail/
                       GitDiff/GitCommitResult
    repo.rs            open_repo, scope/path mapping, shared status/blob helpers
    status.rs          git_info, git_status
    history.rs         git_log, git_commit_detail, git_file_history, refs/walk
    diff.rs            git_worktree_diff, git_commit_diff, diff model helpers
    write.rs           git_stage/unstage/discard/commit + write validation
    branch.rs          git_branches, git_checkout
  files/
    mod.rs             mod declarations + pub use of handlers and payloads
    types.rs           FileNode/BinaryFile/FileContent/WriteResult
    read.rs            fs_list_dir/fs_read_binary/fs_read_file/fs_file_index
    write.rs           fs_write + atomic write/validate
    ops.rs             fs_create/fs_rename/fs_delete_to_trash + name/root checks
    encoding.rs        EOL detection/binary probe/classification/read_head
  search.rs            ignore/regex walker
  workspace.rs         workspace lifecycle and .code-workspace parsing
  scope.rs             workspace containment registry
  protocol.rs          lume:// asset protocol
  terminal.rs          PTY sessions
  file_watcher.rs      debounced workspace watching
  app_menu.rs          native macOS menu
  app_state.rs         persisted renderer state
```

- Command names and signatures are the IPC contract: they are unchanged by the
  module split and registered from the re-exported `git::` / `files::` paths.
- Helpers shared by siblings live in `git/repo.rs` and `files/encoding.rs` and
  are `pub(super)`; everything else stays private to its behavior module.
- Unit tests live beside the behavior they cover (`git/status.rs`,
  `files/ops.rs`, ...). Temp-repository and temp-workspace fixtures live in a
  `#[cfg(test)] test_support` module beside the mod declarations.
- Every filesystem-related command resolves through `scope::require` first.

## Tests

- `tests/e2e/e2e-*.mjs` are browser flows against the dev server (default
  `http://127.0.0.1:5183`).
- `tests/e2e/e2e-motion-check.mjs` validates animation timing, not static snapshots.
- Rust unit tests live beside the module they test.
- Add a feature test when changing behavior, not just when adding a screen.
