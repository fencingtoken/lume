# Architecture

Lume is small on purpose. The directory layout follows one rule: **a file lives
next to the domain it serves, and dependencies point downwards**.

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
  e2e/                 Playwright suites, one file per feature
  motion-check.mjs     frame-level motion assertions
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
- Rust stays flat by command module (`fsx.rs`, `git.rs`, `search.rs`, ...):
  it is one small binary and the command surface is the boundary.

## Backend

`src-tauri/src/` is organized by capability, not by HTTP-style layers:

- `fsx.rs` — scoped file reads/writes and file operations
- `git.rs` — libgit2 read/write surface
- `search.rs` — ignore/regex walker
- `workspace.rs`, `scope.rs`, `watcher.rs` — workspace lifecycle and safety
- `terminal.rs`, `protocol.rs`, `menu.rs`, `state.rs` — platform adapters

Every filesystem-related command resolves through `scope::require` first.

## Tests

- `tests/e2e/e2e-*.mjs` are browser flows against the dev server (default
  `http://127.0.0.1:5183`).
- `tests/motion-check.mjs` validates animation timing, not static snapshots.
- Rust unit tests live beside the module they test.
- Add a feature test when changing behavior, not just when adding a screen.
