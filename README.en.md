# Lume

[![CI](https://github.com/fencingtoken/lume/actions/workflows/ci.yml/badge.svg)](https://github.com/fencingtoken/lume/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

English · [中文](README.md)

> A quiet reading room for code, docs and AI artifacts: text is editable, previews are read-only.

Lume is a macOS app (with an untested Windows preview, see [Status](#status)) for reading a folder
of code and documents and reviewing its Git changes.
Open a folder and read its Markdown, code, diffs, Office files, archives and media. Text files
can be edited and saved with ⌘S; images, PDF, Office, archives and media stay read-only previews.
Git writes are limited to stage, unstage, discard and commit inside the workspace: no push,
branch rewriting or history edits. The built-in terminal (⌘J) is the only other exception, and it
starts only when you open it.

## Why

AI now writes code faster than people can read it. What is missing is not another editor but a
place to see the result clearly: what changed, a comfortable read of the docs, then close it.

## Features

- **Review**: staged / unstaged / untracked groups, tree or flat view, per-file and per-hunk
  stage / unstage / discard, commit box, split and unified diffs, continuous "story" diff across
  files, viewed progress, image diff (side by side, swipe, onion skin, pixel diff), commit history,
  branch and commit range compare, blame, live Git gutter.
- **Code**: CodeMirror 6, syntax highlighting, folding, find, line anchors, large-file guards,
  encoding detection, multiple cursors. Built-in go-to-definition and hover for TypeScript/JavaScript,
  Java, Go and Python, with no language server to install; outlines for Rust and C/C++ from the
  Lezer syntax tree.
- **Markdown**: GFM, Mermaid, KaTeX, GitHub alerts, outline, relative images, internal links,
  preview / split / edit modes.
- **Previews**: PDF, DOCX, PPTX, XLSX, ZIP, Jupyter notebooks, sandboxed local HTML, CSV/TSV/JSONL
  tables, images, video and audio.
- **Workspaces**: several folders, multi-root `.code-workspace` files, file operations with
  workspace-scope checks, full-text search in Rust, quick open with `#symbol` search, live refresh
  when files change on disk.
- **Comfort**: four themes, Chinese and English UI, reading position memory, command palette,
  reduced-motion support.

## Safety

File writes only touch existing UTF-8 text files inside registered workspaces (8 MiB cap, atomic
replace, mtime conflict detection). Git write commands accept workspace-relative paths only and
refuse `..`, absolute paths and `.git`. Markdown HTML is sanitised, HTML previews are sandboxed
with `connect-src 'none'`, and the `lume://` protocol only serves files from open workspaces.
Details: [docs/EDITING.md](docs/EDITING.md), [docs/GIT.md](docs/GIT.md), [SECURITY.md](SECURITY.md).

## Screenshots

![Docs](docs/screenshots/docs.jpg)
![Diff](docs/screenshots/diff.jpg)
![Code](docs/screenshots/code.jpg)

More in the [Chinese README](README.md#界面).

## Tech stack

Tauri 2 · Rust · React 19 · TypeScript · Vite · Zustand · CodeMirror 6 · markdown-it · Mermaid ·
KaTeX · highlight.js · libgit2 · pdf.js · docx-preview · pptx-preview · xterm.js · portable-pty

## Development

Requirements: macOS 11+, Node.js 24, pnpm (version in `package.json` `packageManager`), Rust
(pinned in `rust-toolchain.toml`) and Xcode Command Line Tools.

```bash
pnpm install
pnpm tauri dev        # real Tauri window
pnpm dev              # browser + mock backend for UI work
pnpm typecheck
pnpm check:structure  # module boundaries and motion tokens
pnpm test:unit        # unit tests, including IPC contract tests
cd src-tauri && cargo test --lib
LUME_E2E_TIER=fast node tests/e2e/run-all.mjs e2e-git-read   # e2e for one script, fast tier
pnpm build:app        # build the .app
```

Browser mock scenes: `http://127.0.0.1:5183/?scene=docs&theme=ink&lang=en`
(scenes: docs, diff, code, notebook, patch, commit, welcome, search, html, pdf, docx, pptx, zip,
video, audio; themes: paper, linen, ink, slate).

See [CONTRIBUTING.md](CONTRIBUTING.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and
[docs/RELEASE.md](docs/RELEASE.md).

## Status

Lume is pre-1.0. Releases are DMGs for Apple silicon Macs (macOS 11+); Intel Macs are not
supported. Builds are not yet signed or notarised: see the release notes for the first launch.
Download: [Releases](https://github.com/fencingtoken/lume/releases).

A Windows (x64) preview ships as `Lume-<version>-x64-setup.exe`. It has **only been compiled,
unit-tested (Rust), UI-tested (fast e2e on a real Windows Chromium) and silently installed on
GitHub Actions' windows-latest runner; nobody has run it on a real Windows machine yet**. The
installer is unsigned, so SmartScreen warns on first run (see the release notes). Windows now
matches macOS as far as the platform allows: a system file clipboard (files both ways, screenshots
pasted as PNG), the `lume` command installed on `PATH`, file associations for about 90
extensions, and a self-drawn title bar with window controls (no native menu bar; its commands live
in the command palette). Remaining differences and the real-machine acceptance steps are in
[docs/RELEASE.md](docs/RELEASE.md#windows).

## License

[Apache License 2.0](LICENSE). Third-party icon and asset notices: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
