# Lume — Independent review 03 (phase 3: performance & regression sign-off)

**Reviewer:** reviewer (task-17) · **Date:** 2026-11-23 13:12–13:55 CST · **Tree:** ~/Project/lume (uncommitted)
**Scope:** new PDF/DOCX/PPTX/ZIP/video/audio viewers, embedded PTY terminal, motion system, Office/media icons, localized native menu, improved light-theme syntax colours. Focus: lazy chunking, leaks/duplicated buffers, hot paths; gates + all e2e suites; regressions.
**Environment:** the user's running Lume.app was not touched; no bundled rebuild/GUI run was performed (desktop in active use). Packaged behaviour below is a static config/Rust audit; phase-3 UI verification ran against the production Vite build (pnpm preview, dist rebuilt during the review) and the shared dev server for e2e.

---

## 1. Gates

| Gate | Result |
| --- | --- |
| pnpm typecheck | **pass** |
| cargo check --all-targets | **pass, 0 warnings** |
| cargo test | **31 passed / 0 failed** (incl. 2 real PTY tests, 2 protocol scoping tests, scope/git/search/fsx suites) |
| pnpm build | **pass** in 2.00 s |
| Browser e2e (all suites) | **61 checks, 0 failures, 0 console errors**: e2e 9, e2e-extras 6, e2e-office-pdf 19, e2e-office-archive 12, e2e-media 6, e2e-terminal 9 |
| node scripts/motion-check.mjs | **56/57** first run, **55/57** second run — a different single frame assertion each time (flaky suite; see P-4) |
| node scripts/shots.mjs | **19/19 scenes ok**, zero console errors |
| i18n parity | **547/547 keys** en↔zh, 0 missing/extra |

Build output (dist): main entry index-*.js **1,500 kB (468 kB gzip)**; heavy libs are **separate chunks**: pdf 403 kB, pdf.worker 1,134 kB (+64 B stub), docx-preview 75 kB, jszip 96 kB, pptx-preview 1,227 kB, xterm 331 kB.

---

## 2. What is verified good (do not regress)

- **Startup stays lean:** 31 JS chunks on first paint, **no heavy viewer/terminal chunks**, heap **16.2 MB**, 1,740 DOM nodes, 288 listeners; one 77 ms long task. Opening a viewer loads exactly its chunk on demand (pdf+worker / docx+jszip / pptx / zip; xterm never loads in the browser mock).
- **PDF:** lazy pdf.js + real worker; only near-viewport pages paint (IntersectionObserver preload/release, canvas backing store released off-screen: 0 canvases after close); DPR capped by an 8 MP per-page budget; password/error/loading states; doc.destroy() on teardown. Demo 3-page PDF: 3 canvases, no long tasks.
- **PPTX:** lazy pptx-preview (1.2 MB) + jszip only when normalisation runs; **single-slide DOM confirmed** — navigating 1/3 to 3/3 keeps the viewer subtree at ~89/81/124 nodes; destroy() + innerHTML="" on teardown; wheel zoom throttled 80 ms, resize 100 ms.
- **DOCX:** lazy docx-preview; renders detached then swaps nodes, styles in a separate host cleared on retry/unmount; no blob URLs (inline base64 images).
- **ZIP:** lazy JSZip; archive parsed once, **only the selected entry is decompressed**; text 512 KB / image 24 MB limits; 5000-entry / 3000-row caps; object URL revoked on change and unmount (e2e asserts).
- **Media:** one Blob URL per read, revoked on change/unmount (e2e asserts); metadata/error/retry states.
- **Terminal:** xterm 6 lazy; PTY output **never touches React state** (base64 to term.write(Uint8Array)); 8 KiB bounded reader buffer; pending buffer capped at 32; scrollback 5000; fit/resize debounced 90 ms and de-duped; every addon/listener/observer/timer disposed and terminal_close called on unmount; 2 real PTY tests (echo + interactive write/resize/exit) pass; browser mock shows a desktop-only notice and downloads no xterm.
- **No viewer lifecycle leak found:** opening/closing PDF, DOCX, PPTX, ZIP, video and markdown through the store repeatedly leaves **listeners and DOM nodes flat (0/cycle)** after forced GC; only bounded module/heap caches grow (<=0.14 MB/cycle worst case, markdown caches). Rendered scenes leave 0 canvases/video/audio elements behind.
- **Motion:** tokens in tokens.css; reduced-motion verified (OS query and in-app toggle collapse animations to 1e-05 s; tree/tab/palette shortcuts skip exit beats); drawer/outline/tab/palette/settings frame checks pass; scroll/page indicators are rAF-throttled; terminal fit is debounced; prefers-reduced-motion + data-reduce-motion covered globally.
- **Icons:** one FileTypeIcon/GlyphSvg family for tree, tabs, quick open and search, token-driven tones, decorative (aria-hidden), file-icons.css honours reduced motion; no per-row listeners; tree rows memoised.
- **Localized native menu:** menu.rs rebuilds on language change via set_app_language; role items keep native copy/paste/quit behavior; custom items emit lume://menu handled in App.tsx.
- **Earlier-review fixes stay fixed:** modal focus trap (6/6 Tab presses inside, focus lands in dialog), quit flush timeout, settings validation/clamps, .DS_Store with show-ignored, workspace_close scope unregister, HTML "open in browser" now uses openPath in Tauri, search 27 hits/9 files, 980 px outline 208 px visible, 4 themes, zh/en chrome clean, shortcut labels correct.

---

## 3. Findings

### Blocker

**B-1. Quick Open cannot find common files once the query hits a repeated letter after a separator — e.g. readme, README.md, agent-demo return "没有匹配的文件".**
- **Files:** src/features/search/QuickOpen.tsx:80-120 (fuzzyMatch, boundary look-ahead loop).
- **Repro (verified on dev server and rebuilt production build):** ⌘P, type `readme` → "没有匹配的文件" though README.md is in the index; `arch`, `agent`, `lume-cover`, `getting-started`, `spec.docx`, `main.rs` all work. `agent-d` finds the file, `agent-demo` does not. Enter therefore opens nothing (this blocked opening the demo video/README via Quick Open in my first pass).
- **Root cause:** for each query char the matcher searches up to 8 chars ahead for the same char on a word boundary and jumps to it (`if (boundary !== null && !isBoundary(target, found)) found = boundary`). For "readme", the "m" at index 4 is followed by a boundary "m" in ".md" (index 7), so the cursor jumps to 7; the final "e" can no longer be found and the whole match returns null. Same shape for "agent-demo" ("m" in "demo" vs "m" in ".mp4"). Files with the same letter on both sides of the extension dot are exactly the common case (README.md, CHANGELOG.md, package…).
- **Fix:** (a) score boundary hits without moving the cursor, or (b) only accept a boundary jump if the remainder of the query still matches from that point (fallback to the first occurrence otherwise), or (c) drop the look-ahead and add contiguous-run/boundary bonuses to the score (the previous fuzzyRank did this correctly). Add the failing queries to the e2e quick-open test.
- **Impact:** core navigation command silently unusable for very common file names; highest-priority fix before tagging.

### Major

**P-1. Typed overlays retain detached DOM/listeners per open-close cycle (Quick Open ~+74 nodes/+2 listeners, Settings ~+219/+24 per cycle; forced GC does not release).**
- **Files:** src/features/search/QuickOpen.tsx, src/ui/Modal.tsx + src/features/settings/SettingsModal.tsx. Measured with CDP Performance.getMetrics after HeapProfiler.collectGarbage.
- **Evidence:** typing one query and pressing Escape 6-10 times grows JSEventListeners and Nodes linearly (attached node count stays constant, so retention is detached subtrees); typing in the non-portal search panel is 0/cycle, and store-driven viewer open/close cycles are 0/cycle. Blurring or moving focus before close does not clear it. Heap growth is small (~0.02-0.2 MB/cycle) but unbounded over a long session.
- **Assessment:** likely Chromium portal/focus retention rather than missing app cleanup (these components clean up their effects/listeners; no addEventListener without removal was found). Worth one heap-snapshot pass (retained quickopen-*/lm-modal* subtrees) before long sessions; if it is focus-chain retention, force focus to a persistent element before unmounting the dialog.
- **Release impact:** non-blocking; note in known issues if not chased.

**P-2. PDF mounts one component + two IntersectionObservers per page for the whole document.**
- **Files:** src/features/viewer/office/PdfViewer.tsx (Array.from over numPages), src/features/viewer/office/pdf/PdfPage.tsx:96-126.
- **Impact:** canvas painting is lazy and memory-safe, but a 1000-page PDF mounts 1000 wrappers, 2000 observers and runs 1000 getPage calls in eager-measure mode for documents <=100 pages. Normal documents scroll smoothly; very large PDFs pay a mount/open cost. Suggest a windowed page list (visible +/-10 placeholders, or one shared observer in the parent) and a cap on eager measurement.

**P-3. Media path duplicates the buffer ~3-4x and cannot stream.**
- useBinaryFile always decodes base64 to Uint8Array and, for media, also keeps the base64 string (keepBase64: true); MediaViewer then decodes base64 a second time into another array and wraps it in a Blob (office/utils.ts:11-14, MediaViewer.tsx:135-145, useBinaryFile.ts:39-60). Peak is about base64 (1.37x) + bytes (1x) + decoded copy (1x) + Blob (1x). Rust caps fs_read_binary at 64 MB and base64-encodes over IPC, so any video >64 MB is refused with a Chinese error string.
- Suggest: a bytesOnly mode (skip base64 for office/media), build the Blob directly from bytes, and add a scoped lume:// streaming/Range path for large media (protocol currently has no Range support). PDF similarly keeps the source bytes in state and copies them for pdf.js (2x; note only).

**P-4. Motion verification is flaky (56/57 then 55/57, different assertion each run).**
- Failures observed: "terminal close: height shrinks, then unmounts" and "tree collapse: frame 0 children still mounted" on separate runs; all other checks passed and functional e2e for the same surfaces passed. Frozen-clock frame-capture race, not a visual regression, but the suite cannot be a hard release gate until stabilised (advance one more frame, or assert final state + is-closing class instead of exact heights).

**P-5. Bundle composition / main-chunk growth.**
- Main entry grew to **1,500 kB (468 kB gzip)** because viewers are imported statically in ViewerPane.tsx; heavy libs are correctly split, but viewer components + icon glyph tables + office CSS land in the entry. Vite also emits a 64-byte pdf.worker.min-* stub alongside the real 1.13 MB worker, and pdfjs-dist/legacy requires 'unsafe-eval' (build emits an [EVAL] warning) which keeps unsafe-eval in the app CSP. Suggest React.lazy for office/media viewers, the modern pdf.js build (drops eval), and removing the worker stub duplication.

### Minor / nits

- **Terminal hot path & lifecycle:** each 8 KiB PTY read emits one Tauri event and one base64 decode (no coalescing); a flooding command (yes, find /) can generate thousands of events/s. Consider coalescing in Rust (flush every <=16 ms / 64 KiB). Sessions are killed on unmount and EOF, but **not on webview reload/crash** (no WindowEvent::Destroyed/app-exit hook), so a dev HMR reload or renderer crash can orphan a shell until quit; add a cleanup hook in lib.rs.
- **Terminal security posture:** a renderer compromise now escalates from workspace-scoped reads to a full user shell (deliberate, documented in TERMINAL.md; note in threat model). workspace_open registration provenance is still renderer-controlled (REVIEW-02 P2-1); consider moving folder picking into Rust.
- **Native menu vs JS shortcuts:** custom items reuse the global accelerators (⌘O, ⌘R, ⌘B, ⌘⇧O, ⌘/). WKWebView normally lets the menu consume them first; smoke-test in the packaged app for double actions.
- **DOCX** renders the whole document DOM in one pass (no pagination virtualisation); prepareDeck can hold original + JSZip + recompressed buffers (<=48 MB cap, peak ~3x). Fine for normal files; note for very large documents.
- **Protocol:** lume:// still reads whole files with Cache-Control: no-cache, no Range support; fine for images/docs, limits media streaming (P-3).
- **Light-theme syntax colours** are much better (Paper/Linen 4.89-7.2 on code backgrounds). Comments are weakest: Ink 3.49, Slate 4.07 (below WCAG AA 4.5 for normal text); acceptable for de-emphasised comments, worth a small lift if accessibility is a goal.
- **Packaged app not rebuilt:** phase-3 changes verified in the production Vite bundle + Rust tests; the running .app predates them. tauri.conf/capabilities reviewed statically (media-src blob/data/lume added, no new plugin permissions needed for custom terminal commands, opener:allow-open-url scope removed per REVIEW-02). Final pnpm tauri build + short manual smoke (terminal in-app, PDF in WKWebView, menu accelerators, quit persistence) is the remaining release step.
- CSS-variable sweep found no undefined-var bugs (inline/fallback vars only); .screenshots, dist, target and tmp artefacts are gitignored; no stray debug scripts remain.

---

## 4. Verdict

**SHIP WITH CAVEATS — conditional.**

The performance work is solid: heavy libraries are genuinely lazy (verified by network at startup and on demand), PDF/PPTX/ZIP/media lifecycles release canvases, blob URLs, previewers and observers (store-driven open/close cycles are flat), the PTY never routes output through React and disposes cleanly, motion respects reduced motion, and all functional e2e suites (61 checks) plus all gates are green on the current tree.

**Before tagging:** fix **B-1** (Quick Open matcher, a small well-understood change), add the failing queries to e2e, rebuild the app and run the short packaged-app smoke (terminal, PDF in WKWebView, menu accelerators, quit persistence). **Follow-up, not blocking:** P-1 detached-node retention investigation, P-2 huge-PDF page windowing, P-3 media bytes-only/streaming, P-4 motion-check stabilisation, P-5 entry-chunk split/modern pdf.js, terminal event coalescing + reload cleanup.

No source files were modified by this review; only docs/REVIEW-03.md was written.
