# Lume — Independent review 02 (phase 2, release candidate)

**Reviewer:** reviewer (independent, task-8)
**Date:** 2026-11-23 ~11:50–12:25 CST
**Repo:** ~/Project/lume @ working tree (uncommitted)
**Object:** merged feature set (all 5 feature agents complete) + the 11 REVIEW-01 fixes + the packaged .app.
**Environment caveat:** the macOS desktop session is **locked** (cua sessionLocked=true, screencapture black), so the packaged app **could not be launched or interacted with**. All Tauri-runtime behaviour below is therefore a **static packaged-app audit** plus Rust-level tests; the browser mock (:5183) was used for all live UI verification. §7 is the manual smoke checklist to run once the desktop is unlocked, before public release.

---

## 1. Gate results (all green)

| # | Gate | Command | Result |
| --- | --- | --- | --- |
| 1 | TypeScript | `pnpm typecheck` | **pass** (exit 0, no output) |
| 2 | Rust compile | `cd src-tauri && cargo check --all-targets` | **pass, 0 warnings** |
| 3 | Rust tests | `cd src-tauri && cargo test` | **27 passed, 0 failed** (scope denial tests for `scope::` + `fsx` landed during the review; first run of the day saw 24) |
| 4 | Web build | `pnpm build` | **pass** in 1.49 s; main chunk 1,413.11 kB (443 kB gzip); 3 INEFFECTIVE_DYNAMIC_IMPORT warnings (N-5) |
| 5 | Packaged app | `pnpm tauri build --debug --bundles app` | **pass**: compile 38.9 s, Lume.app **46.10 MiB** at src-tauri/target/debug/bundle/macos/Lume.app |
| 6 | Mock scenes | `node scripts/dev/shots.mjs` | **12/12 scenes ok**, zero console errors |
| 7 | Team e2e suites | `pnpm test:ui` (e2e.mjs + e2e-extras.mjs) | **15/15 pass**, zero errors |
| 8 | Independent scope/protocol tests | temp crate copy + 3 review tests (§3) | **3/3 pass** |

No new console errors, page errors or React warnings appeared in ~25 Playwright navigations.

---

## 2. REVIEW-01 fixes — verified

| ID | Phase-1 finding | Status | Evidence |
| --- | --- | --- | --- |
| **B1** | lume:// + fs_read_file unscoped; wildcard CORS; permissive preview CSP | **Fixed** | New src-tauri/src/scope.rs registry; protocol.rs:31 requires scope, **ACAO removed**, x-content-type-options: nosniff, strict html CSP (default-src 'none' … connect-src 'none'); fsx.rs:97,204,283, git.rs:113, search.rs:63 all require scope. Independent tests: outside file / prefix-sibling / symlink escape denied; fs_read_file/fs_list_dir/fs_file_index outside denied; protocol 403 outside, 200 inside, headers + CSP verified. |
| M1 | opener:allow-open-path missing | **Fixed** | capabilities/default.json:16-18 adds allow-open-path / allow-open-url / allow-reveal-item-in-dir; generated gen/schemas/capabilities.json confirms resolution at build time. Runtime click still needs GUI smoke. |
| M2 | addWorkspace failure replaced app with boot error | **Fixed** | appStore.ts:326 sets workspaceError; App.tsx:203-210 renders a non-blocking role=alert toast; bootError now only from init. |
| M3 | unavailable workspaces silently pruned | **Fixed** | appStore.ts:176-199 keeps entries with available:false and prefers an available workspace; switcher/welcome/explorer render "文件夹不可用 / Folder unavailable" (explorer.unavailable*). |
| M4 | closeAllTabs closed pinned tabs | **Fixed (verified)** | appStore.ts:503-524 keeps pinned tabs of the active workspace and rewrites activeTabByWorkspace. Probe: after pin + close-all pinned tabs remain, active tab = first survivor. |
| M5 | outline hidden ≤1240 px with a lying toggle | **Fixed (verified)** | shell.css:264-268 shrinks outline to 208 px instead of hiding; App.tsx:118-123 also suppresses on Welcome. At 980×620: outline visible 208 px, viewer 432 px, no horizontal overflow. |
| M6 | modal focus/trap/a11y | **Fixed (verified)** | ui/Modal.tsx:30-64 focuses first control, traps Tab/Shift+Tab, restores focus, aria-labelledby wired, close label localized. Probe: focus inside on open, 40 Tab presses never escape, Esc restores focus. |
| M7 | macOS drag region CSS-only | **Fixed (static)** | TitleBar.tsx:24 data-tauri-drag-region; string present in built bundle. GUI drag still to confirm (locked desktop). |
| M8 | ignore textarea reverted each keystroke | **Fixed (verified)** | SettingsModal.tsx:50-71,208-235: local draft + 500 ms debounce + blur commit + activeElement guard. Probe: typing "a", pause, ",b" yields "a,b" → ["a","b"], caret preserved. |
| M9 | shortcut sheet drift + defaultPrevented | **Fixed (verified)** | shortcuts.ts:16 returns on defaultPrevented; ⌘⇧G no longer hijacked; CodeViewer binds Mod-f find + Mod-g go-to-line (CodeViewer.tsx:323-340), matching the sheet; platform.ts:26 maps ctrl → ⌃, sheet shows ⌃Tab/⌃⇧Tab. Probe: ⌘F find ("1 / 2"), ⌘G go-to-line (1–53). |
| M10 | Welcome current-workspace click no-op / Esc | **Fixed (verified)** | appStore.ts:339-343 dismisses Welcome even when selecting the active workspace; shortcuts.ts:22-26 closes it on Esc. Probe: both dismiss. |
| M11 | quit-time persistence could be lost | **Fixed (static)** | App.tsx:65-91 onCloseRequested → persistNow(true) → destroy(); appStore.ts:677-709 serialises saves behind saveChain; core:window:allow-destroy capability added. Runtime quit test still needed. |
| minors | shortcut labels, mock persistence, tab a11y, switcher placement/aria, document lang, theme-color meta, feed(!truncated), openDiff/openCommit per-workspace active, refreshGit request ids, repo hygiene | **Fixed** | Verified: mock persists theme+tabs+per-workspace active+reload; roving tabIndex (TabBar.tsx:124) and close-on-focus-visible; switcher measured before paint (placement.ready) and aligned to chip (x=82, w=306) with aria-activedescendant; document.lang=en after switch; meta theme-color added; fsx.rs:251 feed(&bytes, !truncated); refreshGit request-id guard; .gitignore covers .tmp-*/tmp-*/gen schemas, root tmp files cleaned. |

Remaining phase-1 minors not addressed are folded into §5.

---

## 3. Independent security verification (B1)

I did not take the fix on trust. In a throwaway copy of the crate (/tmp/lume-rustcheck4, no repo edits) I added #[cfg(test)] review tests and ran them against the same source:

- **scope_allows_inside_rejects_outside_and_prefix_siblings** — inside file/dir allowed; /tmp/outside denied; <root>-sibling (prefix collision) denied. **PASS**
- **scope_rejects_symlink_escape** — a symlink inside the workspace pointing outside is denied after canonicalisation. **PASS**
- **protocol_and_ipc_reject_outside_workspace** — fs_read_file / fs_list_dir / fs_file_index return Err for outside paths; protocol::handle returns **200** for an in-scope .md with **no** access-control-allow-origin, with nosniff, html CSP carrying connect-src 'none' + default-src 'none', and **403** for out-of-scope files. **PASS**

The repo now also carries `scope::tests::only_registered_workspace_descendants_are_allowed`, `scope::tests::sibling_prefix_paths_are_not_allowed` and `fsx::tests::refuses_to_read_files_outside_opened_workspaces` (added after my first pass), which covers the core denial invariants. A protocol-level test (status codes, headers, preview CSP) is still worth adding — see P2-8.

I also reproduced the HTML-preview security model in a synthetic local server: a document served with the new CSP inside <iframe sandbox="allow-scripts"> (opaque origin) still loads **its own relative CSS, images and scripts**, while connect-src 'none' blocks fetch/XHR. The strict CSP fixes exfiltration **without** breaking legitimate local previews; the repo's e2e-extras also asserts "sandboxed HTML preview renders its document".

Residual risk is recorded as **P2-1** (scope widening through the IPC surface, not through preview content).

---

## 4. Packaged-app static audit (GUI blocked)

- **Bundle:** src-tauri/target/debug/bundle/macos/Lume.app 46.10 MiB, arm64 thin, **ad-hoc / linker-signed**, Info.plist=not bound, Sealed Resources=none. Normal for --debug, but this artifact is **not distributable** (needs Developer ID signing, hardened runtime, notarization, and a dmg built with --bundles dmg; a stale 76 MB rw.*.dmg from an earlier run sits in target/debug/bundle/ and must not be shipped).
- **Info.plist:** CFBundleIdentifier=com.lume.reader, CFBundleExecutable=lume, version 0.1.0, LSMinimumSystemVersion=11.0, icon.icns, category developer-tools, NSHighResolutionCapable. CFBundleDevelopmentRegion=English while default UI is zh (N-3).
- **Frontend embedding:** assets are embedded in the binary (Tauri codegen); the binary contains index-B3NzaARC.js, the strict preview CSP string, the scope error message and data-tauri-drag-region. No Resources web assets are required (only icon.icns) — expected.
- **Capabilities (resolved):** gen/schemas/capabilities.json lists core:default, core:window:allow-start-dragging, allow-set-theme, allow-destroy, core:webview:allow-internal-toggle-devtools, dialog:default, opener:default, opener:allow-open-path, opener:allow-open-url, opener:allow-reveal-item-in-dir, os:default — M1 compiled in.
- **Window config:** 1440×900, min 980×620, centered, titleBarStyle Overlay, hiddenTitle, traffic lights (18,20), dragDropEnabled, dark backgroundColor (#0d0f14) — light-theme flash nit (N-2).
- **CSP:** app CSP no longer allows arbitrary connect-src http(s); it still lists dev-server origins http://127.0.0.1:5183 / ws://… in the bundled config (N-1).
- **Runtime unverified:** drag/zoom from overlay titlebar, traffic-light placement, folder dialog, open-in-default-app, HTML preview inside WKWebView, quit persistence, first-launch state — §7.

---

## 5. Findings (phase 2)

No **blocker**: the single phase-1 blocker is fixed and independently verified at the Rust layer; all gates pass.

### Major

**P2-1. The scope registry can be widened by any renderer IPC caller — and is never narrowed.**
- Files: src-tauri/src/scope.rs:21-27 (register, no provenance), src-tauri/src/workspace.rs:16-22 (workspace_open(path) accepts any path and registers it), fsx.rs:97,204,283 / git.rs:113 / search.rs:63 (checks), capabilities/default.json.
- Impact: B1's containment assumes the renderer is trustworthy. If an XSS/sanitizer bypass ever lands in the main webview (markdown/notebook/mermaid are the risky surface, currently well hardened), the attacker can workspace_open("/") and then read anything — the original B1 capability returns. Separately, removeWorkspace() only updates React state; a removed workspace stays registered/readable via lume:// until the process exits.
- Repro (static/unit): packaged devtools → invoke("workspace_open",{path:"/Users"}) then invoke("fs_read_file",{path:"/Users/<you>/.ssh/config"}). Not executable here (GUI locked); Rust path is unambiguous.
- Fix: move folder picking into Rust (dialog plugin on a new workspace_open_dialog command) so registration only happens for native-dialog-selected paths; keep path-based registration only for drag-and-drop with a short-lived grant; add scope::unregister + workspace_close called from removeWorkspace; document the renderer-trust assumption in CONTRACT.md.
- Rationale: not a regression (strictly better than phase 1); requires renderer compromise to exploit. Fix before public distribution if untrusted content remains a core use case.

### Minor

- **P2-2. HTML preview "open in browser" is dead in the packaged app.** HtmlPreview.tsx:106-108 calls openExternal(src) where src=fileUrl(path) → lume://localhost/...; openUrl (now permitted) hands an unregistered scheme to macOS → nothing opens. Fix: openPath(path) for local files.
- **P2-3. opener:allow-open-url is granted without a scope.** capabilities/default.json:17 allows any URL scheme through openUrl; our code sends only http(s)/mailto/tel/lume. Fix: scope to http/https/mailto/tel and validate schemes in openExternal.
- **P2-4. Quit flush has no timeout.** App.tsx:73-80 awaits persistNow(true) before destroy(); a stalled write (disk full/slow volume) makes ⌘Q look hung. Fix: Promise.race with ~1.2 s fallback then destroy, optionally show "Saving…".
- **P2-5. Error copy is raw Rust text and mixes languages.** appStore.ts:326 stores Rust error.message (Chinese-only strings in workspace.rs:18,20,59,61 / fsx.rs), shown verbatim in the English UI at App.tsx:205; scope.rs:43 returns English into the zh UI; toast has no auto-dismiss. Fix: structured error codes + i18n + auto-dismiss. 
- **P2-6. Persisted settings are trusted verbatim.** appStore.ts:173 spreads persisted.settings over defaults with no validation; a corrupt state.json can set an unknown theme (ink tokens with no theme card selected) or out-of-range font sizes. Fix: validate unions + clamp numeric ranges in init.
- **P2-7. Filesystem edge cases remain.** fsx.rs:125 always skips .DS_Store even with show_ignored; fs_list_dir has no entry cap; in-workspace symlinked directories are rejected by the scope check (fsx.rs:100-107) rather than shown as links; explorer requests only 5,000 index entries (appStore.ts:312) while Rust allows 80,000 and truncation is not surfaced to quick open. Fix: honour show_ignored, cap+paginate listings, treat in-scope symlink dirs as dir, surface index truncation.
- **P2-8. Protocol-level regression coverage is still missing.** Scope denial is now covered (`scope::tests`, `fsx::tests::refuses_to_read_files_outside_opened_workspaces`), but nothing asserts the `lume://` handler's status codes / ACAO absence / html CSP headers. Promote the protocol half of my §3 tests into `protocol.rs` so B1 cannot regress silently.
- **P2-9. Bundle/perf.** Main JS 1,413 kB (443 kB gzip); 3 INEFFECTIVE_DYNAMIC_IMPORT warnings (src/lib/ipc.ts, @codemirror/language, language-data via src/features/viewer/code/editor.ts:20). Non-blocking locally, but the lazy-load intent is partly defeated; consider manualChunks and a runtime import for language-data.
- **P2-10. Leftover debug script.** scripts/probe.mjs (agent scratch) sits next to the real shots.mjs/e2e scripts; remove before commit.

### Nits

- **N-1.** Production CSP still lists http://127.0.0.1:5183 and ws://127.0.0.1:5183 (dev server); consider a prod config merge that drops them.
- **N-2.** tauri.conf.json:28 pins a dark backgroundColor (#0d0f14) while paper/linen are light → possible dark flash/mismatched window background.
- **N-3.** Info.plist CFBundleDevelopmentRegion=English; index.html is lang="zh-CN" until App.tsx:62 corrects it after hydration.
- **N-4.** core:webview:allow-internal-toggle-devtools is compiled into the release capability set; harmless while devtools is debug-only, but tighten for distribution.
- **N-5.** settings.css:142,146 hardcode the two theme-swatch colours (duplicate of theme.ts THEMES); tokens.css still declares unused --ui-scale/--doc-scale.
- **N-6.** appStore.ts:114 hardcodes the commit-tab subtitle "Commit" (not localized).
- **N-7.** Diff split view: long lines are clipped at the viewport edge; panes scroll horizontally but with no visible affordance (observed in the diff screenshot). Confirm in GUI whether it reads as "cut off".
- **N-8.** Titlebar tooltip still produces 12 px scrollWidth overflow at 980 px; document height is 6 px above viewport at 900/620 — both masked by overflow:hidden, harmless.

---

## 6. Merged-feature integration audit (live, browser mock)

Verified end-to-end with independent Playwright scripts (screenshots in .screenshots/ and /tmp/lume-shots2/):

- **Shell/scenes:** 12/12 scenes render with zero console errors at 1440×900 (docs ×4 themes, diff, code, notebook, patch, commit, welcome, search) plus linen/en variants.
- **Markdown:** rendered ↔ source toggle works (source is highlighted pre, back to rendered); outline scroll-sync works under real wheel scrolling ("Lume" → "一次阅读动线"); outline click scrolls the document.
- **Explorer:** tree expands/collapses, file click opens a tab, git status badges render; filter opens via "筛选文件" and typing "arch" returns "2 个匹配" (docs/architecture.md, assets/architecture.svg).
- **Search:** in atlas, query → 27 hits in 9 files (15 scanned), grouped by file; clicking a hit opens docs/architecture.md with target.line = 3.
- **Quick open:** ⌘P lists 17 files in atlas; typing "arch" + Enter opens docs/architecture.md and closes the overlay.
- **Code viewer:** CodeMirror renders; ⌘F opens the custom find panel with match count "1 / 2"; ⌘G opens go-to-line with range "1–53"; Esc closes.
- **Git:** changes panel lists 6 changes in 3 groups; clicking a row opens a split diff tab (diff-root, +39 for architecture.md); diff/commit/patch scenes render their chrome and stats.
- **Workspaces/tabs:** per-workspace active tab remembered (atlas → architecture.md, field-notes → 2026-11-18-ai-review.md) and the visible tab bar switches accordingly; after a full reload (no scene query) tabs, active tab, per-workspace map and theme are all restored (mock localStorage).
- **Themes/i18n:** 4 themes switch tokens correctly; English chrome contains **no CJK** (titlebar/statusbar/rail/tabbar/sidebar/outline/toast); document.lang=en; 460/460 i18n keys en↔zh.
- **A11y:** 0 unnamed buttons; roving tab index; modal focus trap (40 tabs), aria-labelledby, focus restore; switcher aria-activedescendant.
- **Window sizes:** 1440×900 and 980×620 both fine; at 980 outline 208 px (scrollable), viewer 432 px, palette/settings fit vertically (settings 900×484 at top 68), no horizontal document scroll.

---

## 7. Manual smoke checklist (run once the macOS session is unlocked)

Build: pnpm tauri build --debug --bundles app → open src-tauri/target/debug/bundle/macos/Lume.app.

1. **Window/chrome:** 1440×900 centered; traffic lights at (18,20); workspace chip starts ≈82 px from the edge; no white/black flash on theme switch.
2. **Overlay titlebar:** drag by empty titlebar area → window moves; buttons/search/switcher still click; double-click behaves sanely; traffic lights do not overlap content.
3. **Open folders:** ⌘O native dialog → choose a repo → explorer populates, README preview tab opens; add a second folder and switch; per-workspace tabs.
4. **Security regression (most important):** in debug devtools run window.__TAURI_INTERNALS__.invoke("fs_read_file",{path:"/etc/hosts"}) → rejected ("outside the opened workspaces"); a workspace .html with <img src="local.png"> loads it; fetch("https://example.com") and remote images are blocked; lume://<outside path> → 403.
5. **Markdown:** renders; outline click + wheel scroll keeps active; source toggle; Mermaid/KaTeX; relative repo image loads through lume://.
6. **Code:** ⌘F find, ⌘G go-to-line, wrap/line-numbers settings, >2 MB truncation notice, search line anchor lands correctly.
7. **HTML preview:** preview/source toggle; local CSS/img load; "open in browser" behaviour (currently expected to fail with lume:// — fix to openPath or relabel).
8. **Git:** changes list, split/unified, commit view, patch view, nested-workspace status scope.
9. **Search/quick open:** ⌘⇧F hits → click lands on line; ⌘P Enter opens; Ctrl+Tab / ⌘1–9 / ⌘W / ⌘⇧O / ⌘B / ⌘, / ⌘/.
10. **Settings a11y:** focus in dialog, Tab trapped, Esc closes and restores focus; ignore list accepts "a, b" typed with pauses; reduce-motion disables animations.
11. **Quit persistence:** change theme, open 3 tabs (pin one), ⌘Q quits <2 s; relaunch restores theme/tabs/pinned/active/scroll; repeat with a slow/unavailable workspace.
12. **Unavailable workspace:** rename an opened folder, relaunch → stays in recents as "文件夹不可用 / Unavailable" (not deleted); restore folder + refresh → works.
13. **Min size:** 980×620 → no horizontal scrollbar; outline visible (208 px); palette/settings usable.
14. **Distribution:** for anything beyond local testing sign (Developer ID) + notarize + build dmg; current debug bundle is ad-hoc signed.

---

## 8. Verdict

**SHIP WITH CAVEATS (release candidate).**

- **No blocker.** The phase-1 blocker B1 is properly fixed: real workspace-root scoping in Rust, wildcard CORS removed, nosniff added, strict preview CSP with connect-src 'none', and all IPC entry points (/protocol, fs read/list/index, git, search) require scope. I verified allow/deny, prefix-sibling and symlink behaviour with independent Rust tests, and verified the CSP keeps local previews working while cutting exfiltration.
- **All 11 REVIEW-01 majors are addressed**; the browser-observable ones (M4, M5, M6, M8, M9, M10 + persistence, tab a11y, mock persistence, switcher placement, i18n lang) are verified working. M1, M7 and M11 are build-verified/static only because the GUI is locked.
- **Merged feature set integrates cleanly** in the browser mock: 12/12 scenes, 15/15 team e2e, plus independent search/quick-open/diff/commit/find/outline/workspace/tab-restore flows with zero console errors; themes and zh/en remain clean; accessibility materially improved.
- **Caveats before public release:** run §7 (especially items 4, 11, 12, 14 — Tauri-runtime, quit persistence, unavailable workspace, signing); fix P2-1 (scope provenance + unregister) and the cheap P2-2/3/4/5 items; add a protocol-level regression test (P2-8); ship a signed/notarized dmg rather than the ad-hoc debug bundle. None are functional blockers for internal use.
- **Evidence:** docs/REVIEW-01.md, .screenshots/*.png (12 scenes), /tmp/lume-shots2/*.png (phase-2 interactions: search, quick open, code find/goto, explorer filter, git diff, md source, 980 layout, reload), /tmp/lume-review/*.mjs + JSON logs, and the gate outputs in §1.

No source files were modified by this review; only docs/REVIEW-02.md was written.
