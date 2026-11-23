# Lume — Independent review 01 (phase 1)

**Reviewer:** reviewer (independent, task-6)
**Date:** 2026-11-23 ~11:35–12:05 CST
**Repo:** ~/Project/lume @ working tree (uncommitted)
**Scope:** foundation (types/ipc/mock/store/theme/shortcuts/styles), shell + tab bar + viewer chrome, Rust core (fsx/state/workspace/protocol/tauri.conf/capabilities), security surfaces (HTML preview, markdown, `lume://`, openExternal, CSP), and cross-cutting UX (4 themes, zh/en, 1440×900 + 980×620, empty/missing/large-file states).
**Out of scope for this phase:** feature modules owned by explorer / viewer / docs / git / search agents (audited only where they cross the shell, foundation or security boundary). Phase 2 will review the merged feature set, production build and a packaged app smoke test.

> The repo was under active parallel development during this review. Findings are a snapshot of the working tree; line numbers refer to that snapshot. Items marked *(verified)* were reproduced in a real browser/runtime.

---

## 1. How this was verified

| Check | Command | Result |
| --- | --- | --- |
| TypeScript | `pnpm typecheck` | **pass** (exit 0) |
| Rust compile | `cd src-tauri && cargo check --all-targets` | **pass**, 1 warning (`git.rs:368 fn is_unborn is never used`) |
| Rust tests | `cd src-tauri && cargo test` | **24 passed, 0 failed** |
| Web build | `pnpm build` | **pass** in 1.54 s; main chunk 1,406 kB (gzip 441 kB); 3 × INEFFECTIVE_DYNAMIC_IMPORT warnings |
| Mock scenes | `node scripts/dev/shots.mjs` (12 scenes) | **12/12 ok**, zero console errors |
| Themes | Playwright + computed tokens | paper/linen light, ink/slate dark; per-theme `--bg/--accent/--accent-soft/--selection` all switch; no hardcoded hex found in feature CSS |
| i18n | key-parity script over `src/i18n/{en,zh}/*` | 451 keys each; 0 missing in zh; 0 keys used but undefined; 0 duplicates |
| Layout | Playwright, 1440×900 and 980×620 | shell rects consistent (titlebar 46 / rail 50 / sidebar 288 / tabbar 38 / outline 248 / statusbar 26); no panel horizontal overflow at 980 |
| Interaction | Playwright: palette, settings, shortcuts modal, tabs, workspace switcher, welcome, resize, sidebar drag, copy path, language/theme toggles | see findings; probe scripts in `/tmp/lume-review/*.mjs` |
| Security | static review of `protocol.rs`, `fsx.rs`, `capabilities/default.json`, `sanitize.ts`, `HtmlPreview.tsx`, `markdown.ts`, `tauri.conf.json` | see B1/M1 |

Everything below was either reproduced through Playwright or validated by reading the exact code path; items that can only be verified inside the Tauri runtime (custom protocol, capabilities, macOS titlebar, quit-time persistence) are marked *static — verify in phase 2 packaged app*.

---

## 2. What is already good (do not regress)

- **Architecture matches docs/CONTRACT.md.** `types.ts` ↔ `ipc.ts` ↔ mock ↔ store are coherent; the mock backend covers every command and every scene renders. `tabIdFor`/`buildTab` keep tab identity stable and preview-tab replacement works.
- **Theme system is genuinely token-based.** All four themes define the full token set; active tree/outline rows, status badge, markdown links, tab bar, code chrome and dialogs all resolve through `--*` tokens (verified by computed styles in all four themes). No theme-color leaks found in feature CSS.
- **zh/en parity is complete and typed.** `zh: Record<keyof typeof en, string>` plus the 451/451 parity check caught nothing; both dictionaries read naturally.
- **Rust core is read-only and defensive.** `cargo test` 24/24 covers fs listing/ignore, encoding, large-file truncation, binary detection, nested-workspace git status, binary/non-UTF-8 diffs, search caps/regex errors, include globs. Search caps results at 500, skips >2 MB and binary files; git never writes (writes appear only in `#[cfg(test)]` fixtures).
- **Markdown/HTML security baseline is solid.** markdown-it `html:false` + DOMPurify with a `SAFE_URI` scheme allowlist, `FORBID_TAGS` for script/iframe/object/embed/form; Mermaid SVG re-sanitised with an explicit `foreignObject` integration point; HTML preview iframe uses `sandbox="allow-scripts allow-forms allow-popups allow-modals"` **without** `allow-same-origin` and `referrerPolicy="no-referrer"`.
- **Keyboard-first basics work.** ⌘K palette opens with input focused and Esc closes it; ⌘P quick open focused; ⌘, settings; ⌘/ shortcuts; ⌘B sidebar; ⌘W tab; Ctrl+Tab cycles; ⌘L cycles themes; ⌘⇧E/G/F switches Files/Changes/Search; ⌘1–9 activates tabs; Esc closes overlays. ⌘⇧O now toggles the outline and ⌘⇧C copies the active path (verified).
- **Tab UX is good.** Hover/active close button, middle-click close (verified), context menu with close-others/close-all/pin/copy path/reveal, pinned/preview visual states, drag reorder, overflow scroll, long-name ellipsis (verified at 980 with a CJK long name).
- **Empty/error states exist and don't crash.** Empty workspace → Welcome; workspace with no tab → EmptyViewer; missing file → viewer error card with retry; boot has a loading screen. Sidebar resizer works (288 → 385 persisted).
- **Focus visibility** is preserved (`:focus-visible` 2 px accent ring) and icon buttons all have accessible names (0 unnamed buttons in the shell).
- **Resolved during this review** (kept as record): default rustc 1.88 vs deps requiring 1.90 → `rust-toolchain.toml` pins 1.99.1; missing `src-tauri/icons/*` broke `generate_context!`; `fsx.rs` used a 3-tuple `decode_with_bom_removal`; TypeScript 7 removed `baseUrl` so `pnpm typecheck` failed for everyone (fixed by relative `paths`); `fsx` GBK test failed (now green). All current gates are green.

---

## 3. Findings

### Blocker

#### B1. `lume://` and `fs_read_file` are not scoped to opened workspaces — any file with an allowed extension anywhere on disk is readable, and the sandboxed HTML preview can exfiltrate it *(static — confirm in packaged app)*
- **Files:** `src-tauri/src/protocol.rs:14-86` (canonicalize + extension allowlist, no root check; `Access-Control-Allow-Origin: *` at :76; permissive CSP for html at :78-83), `src-tauri/src/fsx.rs:196-200` (`fs_read_file` canonicalizes any absolute path, no workspace containment), `src/lib/ipc.ts:85-97` (`fileUrl` builds `lume://localhost/<abs path>`), `src/features/viewer/html/HtmlPreview.tsx:173-179` (iframe src = `fileUrl(path)`), `src-tauri/tauri.conf.json:33` (app CSP also allows `http:`/`https:`).
- **Impact:** the product's purpose is previewing artifacts from repos you did not write. A malicious `.html` previewed in the sandboxed iframe (scripts intentionally allowed) can `fetch("lume://localhost/Users/<user>/.../secret.json")` — the response carries `Access-Control-Allow-Origin: *`, and the html CSP inherited from `protocol.rs` allows `lume:` plus `http(s):` in `default-src`/`connect-src`. It can therefore read any `.md/.json/.txt/.js/.css/.html/.svg`/font/image file anywhere on disk and POST it to a remote host. Independently, a compromised renderer can call `fs_read_file` on `~/.ssh/config`, tokens in `.json`, etc. The browser mock hides this (it maps to `/demo/<name>`).
- **Repro (phase 2, packaged app):** open a workspace containing an HTML file with `fetch("lume://localhost" + <abs path of a .json outside workspace>)` then a remote POST; observe the response. For IPC: devtools `window.__TAURI_INTERNALS__.invoke("fs_read_file", {path:"/etc/hosts"})`.
- **Fix:** (1) keep an `AppState { workspaces: Mutex<Vec<PathBuf>> }` populated by `workspace_open`, and reject `fs_read_file`/protocol paths that are not under a registered root (also reject symlink escapes — canonicalize then check); (2) drop `Access-Control-Allow-Origin: *`, or restrict CORS to the app origin; (3) serve HTML previews with `connect-src 'none'; img-src 'self' lume: data:` so a preview cannot phone home or read other `lume://` paths; (4) consider a per-session nonce in the `lume://` host. This is a small, contained change — do it before shipping.

### Major

#### M1. `openPath` is not permitted in `capabilities/default.json` — "Open in default app" is dead in the packaged app
- **Files:** `src-tauri/capabilities/default.json:8-16`, `src/lib/ipc.ts:70-74`, `src/features/viewer/ViewerPane.tsx:38-45`, `src/features/viewer/{code,image,html}/*` (all call `openPath`).
- **Impact:** `opener:default` grants `open-url`, `reveal-item-in-dir` and `default-urls` only — **not** `open_path`. The PDF/binary fallback and the "open in default app" affordances silently fail with a permission rejection (`ipc.ts` also swallows nothing; the promise rejects into the console). In the browser mock `openPath` returns early, so this is invisible during development.
- **Fix:** add `"opener:allow-open-path"` to the capability list (plus a scope if you want to limit it to workspace paths); or route these buttons through `revealPath`/`openExternal`.

#### M2. A recoverable workspace-open failure replaces the entire app with the full-screen boot error
- **Files:** `src/store/appStore.ts:288-291` (`addWorkspace` catch sets global `bootError`), `src/app/App.tsx:106-117` (`bootError` short-circuits the whole shell into the boot screen), `src-tauri/src/workspace.rs:18,20,59,61` (raw Chinese error strings).
- **Impact:** pick an unavailable folder / unplugged volume / permission-denied path and the app is replaced by the boot screen with only "Reload"; the shell, tabs and session are lost from view even though they are still valid. An English UI also displays a Chinese Rust error verbatim.
- **Repro:** in the browser console (mock can't fail) call `useAppStore.getState().addWorkspace("/nonexistent/x")` after forcing `workspaceOpen` to throw, or in the packaged app use ⌘O on an inaccessible path.
- **Fix:** introduce a separate non-fatal `workspaceError` (toast/inline in the switcher); keep `bootError` only for `init()` failure; localise Rust errors (return stable codes + parameters, or English messages).

#### M3. Workspaces that are temporarily unavailable are silently deleted from the persisted list
- **Files:** `src/store/appStore.ts:171-187` (validation maps failures to `null` and filters them out), `:631-661` (`persistNow` writes `workspaces` back), `src/app/App.tsx:119` (welcome if no workspace).
- **Impact:** one launch with an external drive unmounted permanently removes that workspace (and its persisted tabs) from "Recent". This is silent data loss in the session store.
- **Fix:** keep the entry with an `available: false`/missing flag, skip IPC for it, resolve lazily when selected, and never persist the deletion of a path that failed to open. Show a "missing workspace" state in the switcher/welcome.

#### M4. `closeAllTabs` closes pinned tabs in the active workspace and leaves a stale `activeTabByWorkspace`
- **Files:** `src/store/appStore.ts:480-492`.
- **Impact:** *verified*: pin a tab, run "Close all tabs" (⌘K → command, or ... menu) → `tabs = []`; the pin is gone. Pinned tabs in other workspaces survive, which is the opposite of the intended semantics. `activeTabByWorkspace[workspace]` still points to the closed id until the next reload (`init` filters it, so it is only a live-session inconsistency).
- **Fix:** `tabs.filter(t => t.workspaceId !== activeWorkspaceId || t.pinned)`; delete/rewrite `activeTabByWorkspace` for removed tabs; set `activeTabId` to the first surviving pinned tab.

#### M5. The outline is hidden by CSS below 1240 px, but its state and controls still say "on" — outline is unreachable at the 980 px minimum width
- **Files:** `src/styles/shell.css:264-268` (`.app-outline { display: none }` under `max-width: 1240px`), `src/app/App.tsx:81-85,154-158`, `src/app/layout/ActivityRail.tsx:69-75` (outline button shows `active`), `src/app/shortcuts.ts:62-66` (⌘⇧O toggles state only).
- **Impact:** *verified at 980×620*: `outlineOpen: true`, outline `display: none`, rail button rendered active/highlighted; clicking it or pressing ⌘⇧O flips state true↔false with no visible change. Long markdown documents have no navigable outline at the minimum window size, and the toggle is a dead control.
- **Fix:** pick one: (a) render the outline as an overlay/drawer between ~980–1240 px; (b) keep the panel and let the viewer shrink (with a min-width), only hiding it under 980; (c) disable the rail/shortcut with a tooltip when it cannot show, and never report "active" while hidden.

#### M6. Dialogs have no focus management: focus stays on `<body>`, Tab escapes to the background, no focus restore, no `aria-labelledby`
- **Files:** `src/ui/Modal.tsx:19-56` (only an Escape listener; no focus/focus-trap/aria wiring; hardcoded `label="Close"` at :48), `src/features/settings/SettingsModal.tsx:63-64`, `src/features/settings/ShortcutsModal.tsx:46-47`.
- **Impact:** *verified*: open Settings (⌘,) or Shortcuts (⌘/): `document.activeElement` is `BODY`; the first Tab lands on the titlebar workspace switcher (outside the modal), i.e. the dialog is not trapped. A keyboard/screen-reader user can interact with hidden background controls while `aria-modal="true"` claims otherwise; closing returns focus to body. This is a keyboard-first app, so it matters.
- **Fix:** focus the first useful control (or the close button) on open; trap Tab/Shift+Tab within the dialog; restore focus to the trigger on close; wire `aria-labelledby` to the title; localise the close label.

#### M7. macOS window cannot be dragged by the titlebar — drag region is CSS-only
- **Files:** `src/styles/base.css:171-182` (`.drag-region { -webkit-app-region: drag }`), `src/app/layout/TitleBar.tsx:22` (`className="titlebar drag-region"`, no `data-tauri-drag-region` anywhere — verified by DOM query `[data-tauri-drag-region]` → false).
- **Impact:** WKWebView does not implement `-webkit-app-region`; Tauri's drag capability is driven by `data-tauri-drag-region` (that's why `core:window:allow-start-dragging` is in the capability list). With `titleBarStyle: "Overlay"` + `hiddenTitle: true` there is no native title bar left to drag, so the window cannot be moved and double-click-to-zoom is unavailable. *Static — confirm in phase 2 packaged app.*
- **Fix:** add `data-tauri-drag-region` to the `<header>` (and keep interactive children out of it / mark them as no-drag targets), then remove the dead `-webkit-app-region` rules. Test drag + double-click + traffic-light spacing (paddingLeft 82 vs traffic lights at x=18 y=20).

#### M8. Ignore-pattern textarea reverts on every keystroke — you cannot type a comma-separated list
- **Files:** `src/features/settings/SettingsModal.tsx:49-61` (`commitIgnore` on each `onChange`, then `useEffect([settings.ignorePatterns])` resets the local text).
- **Impact:** *verified*: clear the field, type `a,b` → textarea ends as `ab` and store `ignorePatterns: ["ab"]`. Each keystroke commits, the store array identity changes, the effect reformats the value and deletes the trailing comma/space and line breaks. Pasting works; typing a list does not.
- **Fix:** keep the textarea as uncontrolled draft; commit on blur/Enter or a 300 ms debounce; never reset local state while focused (or only when the incoming value differs semantically).

#### M9. Shortcut documentation and actual bindings disagree, and the global handler does not respect `defaultPrevented`
- **Files:** `src/app/shortcuts.ts:14-46` (no `event.defaultPrevented` / editable-target guard), `:72-76` (⌘⇧G → Changes panel), `src/features/settings/ShortcutsModal.tsx:14-16` (documents ⌘⇧G = "上一处匹配"/previous match and ⌃G = go-to-line), `node_modules/@codemirror/search` `searchKeymap` (`Mod-g` = find next, `Shift-Mod-g` = find previous, scope "editor search-panel").
- **Impact:** *verified*: with the code viewer focused, ⌘⇧G sets `sidebarView = "git"`; nothing performs "previous match". ⌃G does nothing. Once the in-file search keymap is active, ⌘⇧G will both run find-previous and switch the sidebar. Documented ⌃G is unimplemented. Users cannot trust the shortcuts sheet.
- **Fix:** at the top of the handler `if (event.defaultPrevented) return;`; skip destructive global keys when the target is editable/inside CodeMirror (or only when the viewer/chrome has focus); add CM-compatible find-next/prev (⌘G/⌘⇧G) and route the global Changes shortcut to something non-conflicting (e.g. ⌘⇧E is already Files; use the palette or ⌘⇧G only outside the editor); update `ShortcutsModal` to match reality and add ⌘L/⌘1–9.

#### M10. Welcome: clicking the already-active workspace does nothing (and Esc does not dismiss Welcome)
- **Files:** `src/features/workspace/Welcome.tsx:109-119` (`onClick={() => selectWorkspace(workspace.id)}`), `src/store/appStore.ts:324-326` (early return when the id is already active), `src/app/shortcuts.ts:19-34` (Esc list has no `welcomeOpen`).
- **Impact:** *verified*: open Welcome via ⌘K → "Welcome screen"; click the first (current, highlighted) recent workspace → nothing happens, Welcome stays; Esc also leaves it open (only the ✕ or opening a file/other workspace exits). The most obvious affordance on the welcome screen is a no-op.
- **Fix:** in `selectWorkspace`, when the id is already active still `set({ welcomeOpen: false })`; add `welcomeOpen` to the Esc chain (when a workspace exists so the close button is available).

#### M11. Session persistence can be lost on quit: `beforeunload` fires an async IPC save that may never complete
- **Files:** `src/store/appStore.ts:234-239` (`beforeunload` + `visibilitychange` → `void persistNow()`), `:631-661`, `src-tauri/src/state.rs:43-50` (async command writes temp + rename).
- **Impact:** closing the window (⌘Q / red button) destroys the WKWebView; the promise returned by the Tauri IPC may be cut off before `state_save` finishes, so up to the last 700 ms of session changes (debounce) plus the final flush can be lost. Additionally, two overlapping saves on the same fixed temp path can race. *Static — verify in phase 2 packaged app by changing the theme and quitting immediately.*
- **Fix:** listen to `getCurrentWindow().onCloseRequested` and `await state_save` before `event.preventDefault()` + close; or move persistence to Rust (write on every debounced mutation from the frontend with an awaited queue); serialise saves inside `state_save` (mutex + unique temp file).

### Minor

1. **Shortcut labels render as `CTRLTab`, `CTRLG`, `CTRL⇧Tab`** — `src/lib/platform.ts:21-38`: the `shortcut()` parser handles `mod/alt/shift` but not `ctrl`, so `"ctrl+tab"` falls into `out += part.toUpperCase()` → "CTRL" with no separator. *Verified* in the Shortcuts modal. Fix: map `ctrl` → macOS `⌃` / Windows `Ctrl+`, and build labels from an explicit token table.
2. **Browser mock cannot exercise persistence (and returns invalid tab ids)** — `src/mock/index.ts:301-302` (`state_save` is a no-op) and `:100` (`activeTabByWorkspace` built as `"file:file:<path>"`, which never matches `tabIdFor` → silently discarded by `init`). *Verified*: theme → paper + 2 tabs, reload → theme back to ink + 1 tab. Fix: persist mock state to `localStorage`; reuse the store's id rule for the mock session.
3. **Tab bar accessibility** — `src/features/tabs/TabBar.tsx:114-150` gives every tab `tabIndex={0}` (ARIA tabs pattern expects roving tabindex/arrow navigation) and `shell.css:369-385` hides the close button (`opacity: 0`) until hover/active, so keyboard users cannot see the per-tab close affordance; right-click also activates the tab (mousedown path at :132-139). Fix: roving tabindex + `aria-controls`; show close on `:focus-visible`/selected only if intended; ignore non-left buttons for activation.
4. **Workspace switcher popup opens detached from its chip** — `src/features/workspace/WorkspaceSwitcher.tsx:97-118`: two competing `useLayoutEffect`s; the clamp pass runs once with the initial `{0,0}` position and wins, so the popup opens at x≈10 instead of the chip's x≈82 (*verified in screenshot*: popup overlaps the traffic-light area). Fix: measure chip and popup in one layout pass; clamp only after the first real position is set.
5. **Popover focus is not moved into the popup** — *verified* `focusWithinPop: false` for the workspace switcher; `src/ui/Menu.tsx:65-82` and the switcher use global key listeners with a highlighted index but no focus/aria-activedescendant, so screen readers cannot follow the active item and Tab leaves the popup. Fix: focus the popup, `aria-activedescendant` or roving focus, restore to trigger on close.
6. **Hardcoded English in UI chrome** — `src/ui/Modal.tsx:48` close button label "Close"; `src/features/settings/SettingsModal.tsx:28,35` aria-labels "Decrease"/"Increase"; `src/store/appStore.ts:107-119` commit tab subtitle "Commit". Chinese UI exposes English to assistive tech (and "Commit" visibly). Fix: add i18n keys or take labels via props.
7. **`<html lang>` never updates and `theme-color` meta is dead code** — `index.html:3` is `lang="zh-CN"`; `src/app/theme.ts:73-76` queries `meta[name="theme-color"]` that does not exist. *Verified*: switching the UI to en leaves `document.documentElement.lang === "zh-CN"`. Fix: set `lang` in `useThemeSync`/a language effect; add the meta tag or delete the query.
8. **`fs_read_file` encoding path is semantically inverted and partial reads under-report metadata** — `src-tauri/src/fsx.rs:243-253`: `detector.feed(&bytes, truncated)` passes `last = true` for a **truncated prefix** and `last = false` for the **complete file** (chardetng's `last` means end-of-stream; should be `!truncated`). The GBK unit test currently passes either way (probed both flags on the fixture), so this is a latent mis-detection risk for non-UTF-8 files, not a failing gate. Also `lines` counts only the 512 KB prefix while `size` is the full size, and UTF-16 text files (NUL bytes) are classified `binary` at `:189-192`. Fix: pass `!truncated`, compute line count lazily/mark `linesPartial`, and detect UTF-16 BOMs before the NUL probe.
9. **Directory listing edge cases** — `fsx.rs:197,270-331`: `fs_list_dir` has no entry cap (a 50k-file directory is fully serialised), `.DS_Store` is skipped even when `show_ignored` (`:124-126`), a symlinked directory inside the workspace is rejected by the canonicalize-outside-root check (`:100-107`) instead of being shown as a link, and the explorer's file index is requested with a 5,000-entry limit from `appStore.ts:276` while the Rust default is 80,000 — big repos silently lose quick-open coverage. Fix: cap/stream listings, honour `show_ignored` for `.DS_Store`, treat in-workspace symlinked dirs as `dir` with `is_symlink`, and surface index truncation.
10. **`refreshGit` has no request generation/abort** — `appStore.ts:578-610`; two overlapping refreshes for the same workspace can resolve out of order and the older status wins. Fix: per-workspace request counter or AbortController equivalent.
11. **`openDiff`/`openCommit` activate a tab without updating `activeTabByWorkspace`** — `appStore.ts:405-425,427-447` (the same-workspace `existing` branches only `set({ activeTabId })`). Switching workspace away and back loses the diff/commit selection. Fix: mirror `activateTab`.
12. **Slight document overflow** — `documentElement.scrollHeight` is 906 at a 900 px viewport and 626 at 620 (body/html `overflow: hidden` masks it); at 980 px the titlebar's `scrollWidth` is 992 vs 980 due to the tooltip pseudo-element (`base.css:129-169`). Harmless today but it means an absolutely-positioned element escapes the last 6/12 px — worth clamping tooltips on the right edge.
13. **Very small type in chrome** — status bar `10.5px` (`shell.css:417`), theme card descriptions `9.8px` (`settings.css:197`), palette group labels `9.8px` (`overlays.css:71-78`). Below comfortable reading size at 2× Retina; consider ≥11 px for meta text.
14. **Build output: 1.4 MB main chunk + 3 ineffective dynamic imports** — `pnpm build` emits `index-*.js` 1,406 kB (441 kB gzip) and warns that `src/lib/ipc.ts` (dynamically imported by `shortcuts.ts`/`appStore.ts`) and `@codemirror/language(-data)` (dynamic in `src/features/git/DiffSurface.tsx` but static in `src/features/viewer/code/editor.ts:20`) stay in the main chunk. Not blocking for a desktop reader (local load), but contradicts the contract's lazy-load intent; audit for a statically imported heavy dependency and add `manualChunks`.
15. **Persisted settings are trusted verbatim** — `appStore.ts:168` merges stored settings without validation/clamping; a corrupt `theme`/`codeFontSize` yields a theme that resolves to ink defaults while no theme card appears selected, and out-of-range font sizes are applied. Fix: validate against `THEME_IDS`/`CodeFontId`/ranges on load.

### Nits

1. **Garbled shortcut docs vs implementation** also include undocumented-but-implemented ⌘L (cycle theme) and ⌘1–9 (tab switch); add them to the sheet or remove from code.
2. **EmptyViewer reuses `welcome.pillReview` ("Read-only by default"/"默认只读") as its hint** (`EmptyViewer.tsx:43`) and draws a radial accent gradient (`shell.css:519-522`) though the design rule says no decorative gradients.
3. **tokens.css** declares `--ui-scale`/`--doc-scale` (unused) and does not define `--syn-invalid` for slate/linen (they inherit ink's value); `--chart-2` is used by the logo gradient only.
4. **`tauri.conf.json`** hardcodes `app.windows[0].backgroundColor: "#0d0f14"` (dark flash on light themes) and the CSP keeps `'unsafe-eval'` / `connect-src http: https:` (broad; B1 covers the important part).
5. **`protocol.rs`** does not set `X-Content-Type-Options: nosniff`/`Content-Disposition` and serves `.map/.js/.css/.json` for HTML previews; consider tightening once B1's scoping exists.
6. **Rust duplication/dead code** — `git.rs:368 fn is_unborn` triggers the only `cargo check` warning; `build_globs`/`is_ignored` are duplicated across `fsx.rs`, `git.rs`, `search.rs` (divergent implementations); `git.rs:204` has `unwrap_or_else(...unwrap())` on a default builder (safe but noisy). Consolidate into one module.
7. **Repo hygiene** — untracked `.tmp-*.cjs`, `tmp-debug*.png`, `tmp-search-*.png` at the repo root from parallel agents; `.gitignore` does not cover `.tmp-*`/`tmp-*`. Clean before the lead's commit (contract says the lead commits; stray debug files should not land).
8. **Sidebar resize can only be changed by dragging** — `sidebarWidth` is persisted on pointer-up only, and there is no reset-to-default in settings; a mis-drag can leave a 220 px or 460 px sidebar with no discoverable way back. Add "Reset layout" or keyboard resizing on the separator.

---

## 4. Verdict

**Conditionally pass for phase 1.** The foundation and shell are in materially better shape than a typical phase-1 snapshot: contracts are respected, the app renders all twelve mock scenes with zero console errors, both build gates are green (typecheck, cargo check/test 24/24), all four themes are token-clean, and zh/en is key-complete at 451/451. Interaction quality is high (palette/quick-open focus, tab drag/preview/pin, resizer, switcher, empty/missing states).

The review is **not** a clean pass because of one release-blocking security boundary issue and a cluster of major UX/robustness defects that are in the lead's own files:

- **Blocker:** B1 — scope `lume://` and `fs_read_file` to opened workspaces and stop wildcard CORS/permissive preview CSP (needs a decision before shipping; all other security basics are good).
- **Must fix before sign-off:** M1 (capability, dead button), M2/M3 (workspace error handling + silent workspace loss), M4 (pinned tabs), M6 (dialog focus), M7 (macOS drag), M8 (ignore textarea), M9 (shortcut contract), M10 (welcome no-op).
- **Should fix during polish:** M5 (outline at 980), M11 (quit-time persistence, verify with packaged app), the minors (labels, a11y, encoding edge cases, mock persistence).
- **Phase 2 checklist for me:** packaged-app smoke test (protocol scoping, capabilities, drag, quit persistence, window traffic lights), production build review, and a re-check of feature-owned surfaces that were still landing during this review (git diff/patch/commit, quick open, notebook, markdown internals).

No source files were modified by this review except this report.
