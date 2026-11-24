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

The viewer area is the only region that can hold two documents at once. The
sidebar, outline, terminal, title bar and status bar keep their existing
behaviour; a split never duplicates them.

## Tab bar

- One tab set per workspace (multi-root groups share it across roots).
- Clicking a tab activates it in the **primary** pane. Double-click pins.
- Right-click opens the tab menu: Close / Close Others / Close All, Pin, then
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
  closes or discards a tab (drafts are flushed by the unmounting viewer); closing
  a dirty tab still asks first.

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
```

The e2e suite covers the context-menu and palette entry points, two visible
viewers with their titles, split marker, close/swap/focus controls, divider drag
+ keyboard + double-click + persistence, editing and saving in the secondary
pane, tab-close / tab-activation / workspace-switch cleanup, cross-root
multi-root tabs, the 980 px layout, and ink/linen screenshots
(`.screenshots/split-view-*.png`).
