# Lume QA / smoke checklist

This document covers verification that the browser mock suite cannot reach. The
automated suite (Playwright) runs against the mock backend:

```bash
pnpm dev                      # http://127.0.0.1:5183
pnpm test:ui                  # e2e.mjs + e2e-extras.mjs
pnpm shots                    # all mock scenes -> .screenshots/
pnpm typecheck
cd src-tauri && cargo test    # fsx / scope / git / search (27 tests)
pnpm build:app                # release .app (macOS)
```

The **packaged app** must be smoke-tested manually (or via CUA when the desktop
session is unlocked). It exercises Tauri IPC, the `lume://` protocol, native
window chrome and permissions that the browser build stubs out.

## Packaged app checklist

Launch `src-tauri/target/release/bundle/macos/Lume.app` (or the debug bundle).

1. **Window chrome** — drag the window by the titlebar; double-click zooms; traffic
   lights sit inside the 46 px bar without overlap; the search field is centered.
2. **Workspace** — Open folder… (⌘O), pick a Git repository. Tree loads, branch and
   change count appear in the status bar.
3. **Persistence** — change theme + open two tabs, quit (⌘Q or red button), relaunch.
   Workspace, tabs, theme, sidebar width and read positions are restored.
4. **Code viewer** — open a Rust/TS file; highlight, fold, ⌘F find, ⌘G go-to-line,
   copy a line link, open with default app.
5. **Markdown** — open a README containing Mermaid + KaTeX + relative images; diagram
   labels visible in all four themes; internal links open tabs; images load via
   `lume://`; external links open the system browser.
6. **Git** — Changes/History lists, split/unified diff toggle, commit detail, patch
   viewer. No Git write operations exist.
7. **Search** — ⌘⇧F content search returns grouped hits and jumps to the line; ⌘P quick
   open fuzzy-matches files.
8. **HTML preview** — open a local `.html` with inline CSS/JS; it renders in the
   sandboxed frame, Source toggle works, reload works.
9. **Copy / paste** — text selection, ⌘C/⌘V inside inputs works (native Edit menu).
10. **Quit-time save** — make a change and immediately ⌘Q; relaunch and confirm the
    change survived.

## Security regression (packaged app)

Create `security-check.html` inside a workspace:

```html
<script>
  fetch("lume://localhost/Users/<you>/Library/Application Support/com.lume.reader/state.json")
    .then(r => r.text()).then(t => document.title = "LEAK " + t.length)
    .catch(e => document.title = "BLOCKED");
</script>
```

Open the file in Lume. Expected:

- The iframe CSP is `default-src 'none'; connect-src 'none'` — the fetch is blocked.
- The Rust `lume://` handler rejects paths outside opened workspaces (403).
- `fs_read_file` rejects the same path through IPC (workspace containment).
- The app window has no network access requirement beyond `ipc:`.

Also try a symlink inside the workspace pointing outside; it must be rejected after
canonicalisation.

## Performance sanity

- Open a repository with >5k files: tree expansion stays responsive, quick open
  index is capped (80k), search reports truncation instead of freezing.
- Open a >2 MB text file: 512 KB preview with a banner, no UI freeze.
- Open a 20k-character single-line file: horizontal scrolling works, no document
  overflow.
- Resize to the 980×620 minimum: no horizontal shell overflow; outline remains
  reachable.
