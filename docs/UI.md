# Lume UI — structure, interaction and the split viewer

This document describes the visible shell and the interaction rules behind it.
It is the reference for the two-pane split view (task-44) and the surfaces it
touches (tab bar, viewer panes, outline, command palette, editor drafts).

## Shell map

```
┌──────────────────────────────── TitleBar (46) ────────────────────────────────┐
│ workspace · branch · search · palette · theme · sidebar                        │
├──────┬───────────────┬───────────────────────────────────────────┬────────────┤
│ Rail │  Sidebar      │  TabBar (38)                              │  Outline   │
│ 50   │  (220–460)    ├───────────────────────────────────────────┤  (180–360) │
│      │               │  Viewer area                              │            │
│      │               │  [ primary pane ][ divider ][ secondary ] │            │
├──────┴───────────────┴───────────────────────────────────────────┴────────────┤
│ StatusBar (26)                                                                 │
└────────────────────────────────────────────────────────────────────────────────┘
       Terminal drawer (optional, bottom, resizable)
```

**Surfaces.** The title bar, rail, status bar and the gaps between regions are
the shell: one colour, no seams. The sidebar, the main area (tab bar + viewer),
the outline and the terminal are rounded cards (`--card-radius`, 1 px
`--shell-divider` edge) separated by a `--shell-gutter` (6 px) of shell. The
sidebar resizer lives in that gutter and shows a short accent pill on hover.
Depth order: light themes go shell < panel (sidebar, outline) < content, so the
white/paper reading canvas is the brightest. Dark themes go shell < content <
panel: elevated is lighter in the dark, so the sidebar and outline cards sit
clearly above the editor and the near-black shell (as in JetBrains / VS Code
dark UIs). Bounds live in `src/styles/shellDepth.test.ts`.

The viewer area is the only region that can hold two documents at once. The
sidebar, outline, terminal, title bar and status bar keep their existing
behaviour; a split never duplicates them.

## Tab bar

- One tab set per workspace (multi-root groups share it across roots).
- Clicking a tab activates it in the **primary** pane. Single-clicking a file in the tree opens it as an italic preview tab that the
  next preview replaces; double-click (or editing it) keeps it open.
- Right-click opens the tab menu: Close / Close Others / Close All, Keep Open (preview tabs only), then
  **Open to the Side** and **Close Split** (when a split is open), then the
  copy/reveal actions.
- A small split glyph before the dirty dot marks the tab currently shown in the
  secondary pane. The marker uses `currentColor` + accent and is decorative
  (`aria-label` states "Shown in the split pane").
- Open to the Side is disabled for the active tab (it already owns the primary
  pane) and for the tab already shown on the side.

## Split viewer

### Opening

- Tab context menu → **Open to the Side** for any file, diff, comparison or
  commit tab of the active workspace.
- Command palette → **Open Active Tab to Side**. With no split yet, the active
  tab moves to the secondary pane and its left neighbour becomes primary; with a
  split already open the two panes swap (and focus follows the active tab).
- There is no way to show the same tab in both panes: activating the secondary
  tab from the tab bar closes the split instead of duplicating it.

### Layout

- Horizontal two-pane layout inside the viewer area. Each pane is its own
  `flex` column, so every viewer keeps its own height, scroll position and
  internal toolbars; nothing is stretched across the divider.
- The **primary** pane has no extra header; the tab bar already names it.
- The **secondary** pane has a quiet 33 px header with the file-type icon, the
  tab title (full path in the tooltip), the dirty dot, and three small controls:
  focus, swap with the main pane, close split.
- The divider is a **1 px hairline inside a 5 px hit area** (`col-resize`). It
  straddles the panes with a −2 px margin so the visible gap stays hairline-thin.
- Ratio semantics: the number is the **secondary pane's share** of the viewer
  width, clamped to **25–75%**. Default is 50%.
- Drag with the pointer, use ←/→ on the focused separator (2% steps), or
  double-click to reset to 50%.
- The committed ratio is persisted in `localStorage` under
  `lume.split.ratio` and restored on the next launch. It is deliberately not
  part of the persisted session blob, so it survives even when a scene/state
  reset replaces the tab session.

### Focus, outline and save

- `focusedPane` is `primary` or `secondary`; clicking either pane moves it.
  Activating a tab from the tab bar (or opening a file) returns focus to the
  primary pane; open-to-side and swap keep the explicit focus.
- The outline follows the focused pane: the Markdown viewer of the focused pane
  is the only one that publishes headings / the active heading to the shared
  outline store, and only it answers outline clicks. The outline panel reads the
  focused tab, so switching panes switches the table of contents.
- Save commands follow the focused pane: the palette / native File → Save save
  the focused tab, and ⌘S inside either CodeMirror saves that editor's own tab.
  `Save All` still covers both panes of the workspace.
- Drafts, dirty dots, external-change banners and conflict handling are keyed by
  tab id, so they behave identically in either pane. Closing the split never
  closes or discards a tab: a cached viewer simply parks in the hidden pool and
  flushes its draft when it is evicted or unmounted. Closing a dirty tab still
  asks first.

### Cached text viewers

Switching between recently opened code and Markdown tabs must not re-read the
file, rebuild CodeMirror or re-render the Markdown DOM — scroll position, undo
history and the text selection must survive.

- The app keeps an **LRU of at most four text viewers** (code and Markdown,
  JSON included) mounted at all times, including the primary and secondary
  panes. Every other viewer still mounts on demand, exactly as before.
- Each cached viewer lives in a **layer** that App moves between the pane bodies
  and a hidden pool inside the viewer stage. Layers are moved with plain DOM
  re-parenting (the viewer is rendered into a stable portal container), so React
  never unmounts a cached instance; only its container's position changes.
- The layers of the primary and secondary panes are the visible slots; every
  other layer is parked in `.viewer-cache` (zero-size, absolute, no layout
  impact) with `display: none`, `aria-hidden` and `inert`. A hidden viewer is
  never focusable, cannot be clicked and receives `active={false}`, so it never
  publishes outline headings or answers outline clicks. The viewer never
  affects layout, scrollbars or the pane entrance animation.
- Entries are tab ids and are re-read from the store on every render, so dirty
  dots, titles and `reloadToken` changes propagate. Each instance is keyed by
  `tab.id + ":" + reloadToken` — an external file change still remounts the
  viewer (and restores its saved reading position), while a plain tab switch
  does not.
- The active/secondary tabs are touched on every switch; eviction drops the
  oldest hidden entry. Closing a tab, closing a workspace, switching workspace
  or losing a tab target removes its entry immediately, so the layer (and its
  CodeMirror instance) unmounts and flushes its draft exactly like before.
- Only one instance per tab exists at any time: a tab moving between panes is
  the same viewer, not a second copy. Both panes still never show the same tab.
- Hidden layers keep their scroll offsets: a layer captures its scroll surfaces
  (`.cm-scroller`, `.md-scroll`, the JSON tree body) before it is hidden and
  re-applies them over the next frames when it becomes visible again.

### Cleanup invariants

The store repairs the split after every mutation instead of relying on each
action:

| Event | Result |
| --- | --- |
| Close split | Secondary tab stays open; focus returns to primary. |
| Close the secondary tab (or its file deleted / workspace removed) | Split closes. |
| Switch workspace | Split closes (a split never spans workspaces). |
| Activate the tab shown on the side | Split closes — no duplicate panes. |
| Rename/move/close the secondary tab | The stale id is cleared; the tab keeps its identity in the tab bar. |
| Welcome screen / no workspace | Split stays in memory but hidden; it returns when a workspace is active again. |

The secondary tab may belong to **any root of the active multi-root group**; the
viewer receives the active workspace (as the primary pane does), so cross-root
read, save and compare behave like a single-root tab.

### Responsive behaviour (980 × 620)

- The outline gives its width to the two viewers while a split is open
  (`window.innerWidth < 1100`), so both panes keep a readable measure.
- Panes are container-query contexts: under 380 px a pane's Markdown toolbar
  drops the document-width segmented control; under 340 px it drops the trailing
  action icons. The hidden controls remain available through settings, the
  palette and keyboard shortcuts.
- No horizontal shell overflow; the divider remains draggable at the minimum
  window size.

## Motion and accessibility

- Pane mount, tab transitions and theme crossfades reuse the existing motion
  tokens; the divider only animates its hairline colour, never its position
  (dragging is instant, no transition lag).
- `prefers-reduced-motion` and Settings → Reduce motion remove the pane/divider
  transitions.
- The divider is a real `role="separator"` with `aria-orientation`,
  `aria-valuemin`/`max`/`now` and is keyboard adjustable. Pane headers are
  labelled regions; the three header controls have localized accessible names.

## File map

| Area | Files |
| --- | --- |
| Store, invariant, ratio persistence | `src/store/appStore.ts` |
| Types (`PaneFocus`) | `src/types.ts` |
| Shell layout + divider | `src/app/App.tsx`, `src/styles/shell.css` |
| Tab context menu + split marker | `src/features/tabs/TabBar.tsx`, `src/features/tabs/tabs.css` |
| Secondary pane component | `src/features/viewer/SplitPane.tsx`, `src/features/viewer/split.css` |
| Viewer cache (LRU, layers, hidden pool) | `src/features/viewer/ViewerCache.tsx`, `src/features/viewer/viewerCache.css` |
| Viewer focus pass-through | `src/features/viewer/ViewerPane.tsx` |
| Focused-pane outline | `src/features/viewer/markdown/MarkdownViewer.tsx`, `src/features/outline/OutlinePanel.tsx` |
| Palette commands | `src/features/command/commands.ts` |
| Strings | `src/i18n/en/core.ts`, `src/i18n/zh/core.ts` |
| Browser coverage | `tests/e2e/e2e-split-view.mjs` |

## Verification

```bash
pnpm typecheck
pnpm build
node tests/e2e/e2e-split-view.mjs
node tests/e2e/e2e-viewer-cache.mjs
```

The split e2e suite covers the context-menu and palette entry points, two
visible viewers with their titles, split marker, close/swap/focus controls,
divider drag + keyboard + double-click + persistence, editing and saving in the
secondary pane, tab-close / tab-activation / workspace-switch cleanup, cross-root
multi-root tabs, the 980 px layout, and ink/linen screenshots
(`.screenshots/split-view-*.png`).

The viewer-cache suite covers DOM/CodeMirror instance reuse across tab switches,
Markdown DOM reuse, code and Markdown scroll preservation, undo history, the
reloadToken remount, tab-close eviction, the four-viewer LRU cap, hidden-layer
layout neutrality, split-view cache hits (including swap and close-split),
outline ownership with three mounted Markdown viewers, the 980 px layout and
ink/linen screenshots (`.screenshots/viewer-cache-*.png`).
