# Lume Motion

> Motion is how Lume keeps continuity while you read. It should feel like a
> well-made physical object: quick to respond, calm once it settles, and never
> in the way of the text.

Owner: motion designer (task-15). Tokens live in [src/styles/tokens.css](../src/styles/tokens.css);
this document is the source of truth for durations, curves, choreography and
reduced-motion behaviour.

## Principles

These are binding for every surface (motion pass, 2026-11).

1. **Motion explains space**: where something came from, where it went, what
   just changed. Pure state toggles get no animation.
2. **100–200ms.** Exits are faster than entrances. No bouncy curves except the
   existing chevron spring (`--motion-ease-spring` is reserved for chevrons).
3. **Never blocks.** State changes immediately and visuals catch up; the
   keyboard never waits; an interrupted animation reverses from where it is.
4. **Nothing loops unless it means something** (loading, a playing record),
   and loops pause when not visible (hidden window, cached viewer).
5. **Cheap and consistent.** Lists animate only `opacity`/`transform`;
   durations and curves come from `MOTION` and the matching `--motion-*`
   tokens (enforced by `scripts/check-motion.mjs`); exits end on
   `finish`/`animationend` with a timeout fallback, never a fixed timer that
   gates state; reduced motion (OS query or in-app setting) is instant.
6. **No new dependencies.** CSS keyframes/transitions plus the Web Animations
   API through `src/lib/motion`.

## Tokens

Defined once in `src/styles/tokens.css`. Use the `--motion-*` names in new
code; the legacy `--ease*`/`--speed*` names are aliases kept for existing CSS.

| Token | Value | Used for |
| --- | --- | --- |
| `--motion-fast` | `120ms` | hover, press, row colour, menu items, exits |
| `--motion-base` | `180ms` | small surfaces: panes, tabs, tree children, sections |
| `--motion-slow` | `280ms` | drawer, outline, palette/modal pop, theme crossfade |
| `--motion-slower` | `340ms` | reserved; nothing currently needs it |
| `--motion-ease-standard` | `cubic-bezier(0.32, 0.72, 0, 1)` | state changes, colour/row transitions |
| `--motion-ease-emphasized` | `cubic-bezier(0.16, 1, 0.3, 1)` | entrances and larger moves (fast start, soft landing) |
| `--motion-ease-spring` | `cubic-bezier(0.34, 1.16, 0.36, 1)` | chevron, tab mount, press, switch thumb (≤2% overshoot) |
| `--motion-ease-exit` | `cubic-bezier(0.4, 0, 1, 1)` | anything leaving the screen |
| `--motion-stagger-step` | `12ms` | list stagger per item |
| `--motion-stagger-cap` | `8` | stagger index cap (used in CSS `min()`) |
| `--motion-stagger-max` | `96ms` | documented total = step × cap |
| `--motion-tree-slide` | `160ms` | tree: rows below a toggled folder (FLIP) |
| `--motion-tree-enter` / `-enter-step` | `110ms` / `6ms` | tree: one entering row / top-down stagger |
| `--motion-tree-leave` / `-leave-step` | `96ms` / `8ms` | tree: one leaving row / bottom-up stagger |
| `--motion-hover-delay` | `360ms` | intent delay before a tooltip shows (a wait, not a duration) |
| `--motion-instant` | `0.01ms` | reduced-motion override (still fires `animationend`) |
| `--motion-loop-spin` / `-shimmer` / `-pulse` / `-record` | `800ms` / `1.5s` / `800ms` / `20s` | loops: spinners, skeletons, boot hint, the playing record |

Surface owners add their own tokens additively in the motion section (for
example `--motion-change-wash`, `--motion-tab-*`, `--motion-split-*`).
`--motion-slow` (280ms) is legacy: it exceeds the 200ms rule, and new code
uses `--motion-base`.

Legacy aliases: `--ease` → standard, `--ease-out` → emphasized,
`--ease-spring` → spring, `--ease-apple` → emphasized, `--speed` → base,
`--speed-fast` → fast, `--speed-slow` → slow.

JS mirrors the same numbers in `MOTION` and the curves in `EASE`, in
[src/lib/motion/timing.ts](../src/lib/motion/timing.ts) (re-exported by
`src/hooks/useMotion.ts`). A unit test fails when a `MOTION.fooBar` value and a
`--motion-foo-bar` token disagree, or when `EASE` drifts from the
`--motion-ease-*` curves:

| Constant | Value | Purpose |
| --- | --- | --- |
| `MOTION.fast / base / slow` | 120 / 180 / 280 | documentation mirror |
| `MOTION.treeSlide` | 160 | WAAPI duration of the tree FLIP slide |
| `MOTION.treeEnter / treeEnterStep / treeLeave / treeLeaveStep` | 110 / 6 / 96 / 8 | mirror the `--motion-tree-*` tokens |
| `MOTION.treeReveal` | 160 | legacy (unused since the virtualized tree) |
| `MOTION.treeCollapse` | 160 | fallback floor for the tree's exit wait (leaving rows drop on finish) |
| `MOTION.tabExit` | 120 | width/fade beat before `closeTab` |
| `MOTION.terminalExit` | 180 | legacy; the drawers now use `base` in / `fast` out (drawerMotion.ts) |
| `MOTION.outlineExit` | 200 | legacy; see above |
| `MOTION.modalExit` | 140 | palette/modal exit before unmount |
| `MOTION.staggerStep / staggerCap` | 12 / 8 | stagger math shared with CSS |

## Motion kit

[src/lib/motion/](../src/lib/motion/index.ts) is framework-free (lib must not
import React); React wrappers stay in `src/hooks/useMotion.ts`. Import from
`@/lib/motion`.

| API | What it does |
| --- | --- |
| `MOTION`, `EASE` | timing and curves, mirrored by the tokens |
| `prefersReducedMotion()`, `onReducedMotionChange(cb)` | OS query OR `<html data-reduce-motion="true">` (the in-app setting) |
| `measureFlip(els)` → `flip(els, before, opts)` | FLIP with WAAPI on the individual `translate` (and optional `scale`) property, so it composes with the element's CSS transform. Boxes are measured with any running flip, and `flip` cancels same-id flips before measuring the new box, so a re-toggle continues from what is on screen. No-op when reduced. |
| `waitForAnimations(el, { subtree, timeoutMs, signal })` | resolves `finished` / `timeout` / `none` / `aborted`. Call it right after adding the exit class. Infinite loops are ignored. The fallback is max(`timeoutMs`, remaining time + 80ms): it never cuts an exit short and fires only when `finish` never comes (paused, `display:none`, detached). |
| `playPresence(el, keyframes, open, { duration, exitDuration })` | one reversible WAAPI enter/exit. Closing plays the same Animation backwards at the faster exit rate (default ⅔ of the entrance), so toggling mid-flight turns around in place. Returns `null` when reduced. |
| `installMotionPause()` | called once in `main.tsx`; sets `<html data-motion-paused="true">` while `document.visibilityState === "hidden"` |
| `setMotionPaused(el, on)`, `pauseWhenHidden(el)` | mark a parked container (the second watches `hidden`/`inert`) |

`usePresence(open, exitMs, ref?)`: with `ref`, the unmount waits for the exit
animations under `ref` (subtree) through `waitForAnimations`, with `exitMs` as
the fallback floor. With no animation running it unmounts at once. Without
`ref` it is the legacy fixed timer; pass the ref.

### Loops

tokens.css sets `animation-play-state: paused !important` on everything under
`[data-motion-paused="true"]`. Pausing goes through CSS on purpose:
`Animation.pause()` on a CSS animation detaches it from later
`animation-play-state` rules (the record's `data-playing` toggle). Hidden
cached viewer layers are `display: none`, which already removes their
animations; ViewerCache also marks them paused, so a later switch to
`visibility`/`content-visibility` keeps the guarantee. Measured with the record
playing and the page reported hidden: without the attribute, 1 running loop
and 10.8° of drift in 600ms; with it, 0 running and 0° drift. Both resume on
show.

### Guard

`node scripts/check-motion.mjs` (part of `pnpm check:structure`) fails on a
literal duration (non-zero ms/s, delays included) or `cubic-bezier()` in any
`transition*`/`animation*` declaration outside `tokens.css`. Use
`var(--motion-*)` and `calc(n * var(--motion-stagger-step))`. Literals that
owners have not converted yet are listed in `scripts/check-motion.allow.json`
(owner, file, exact declaration, TODO). An entry matches only that exact
declaration, so a new literal still fails. Entries whose declaration no
longer exists are reported as stale.

## Per-surface choreography

### File tree — the flagship

Files: [ExplorerTree.tsx](../src/features/explorer/ExplorerTree.tsx),
[virtualRows.ts](../src/features/explorer/virtualRows.ts) (pure geometry, unit
tested), [tree.css](../src/features/explorer/styles/tree.css), tokens
`--motion-tree-*` and `--tree-row-h` in [tokens.css](../src/styles/tokens.css),
mirrored by `MOTION.tree*`.

**Virtualized, position is data.** The tree flattens its listings into one
`rows` array. Row *i* is absolutely positioned at `top = i × --tree-row-h`
inside `.explorer-tree-spacer` (height `rows.length × row height`). Rows are
uniform; the height is read from `--tree-row-h` on mount and on resize (an
interface text size setting will change it). The DOM holds the visible rows
plus a lead in the scroll direction of one screen and two scroll steps
(`scrollWindow`), plus the focused row (the roving tab stop) and rows a running
slide still shows. The window is replaced only when that lead runs low,
extending one more screen; if a jump uncovers rows that are not rendered, the
scroll listener commits them with `flushSync` in the same frame. A 1,303-row
folder keeps ~64–240 rows in the DOM; a fling of one screen per frame through
GOROOT (10.8k rows) shows 0/219 blank probes at 58 fps. `content-visibility` is gone.

Every toggle is **one store change**: `toggle()` adds or removes the folder
from `expanded` at once, so `rows`, focus and keyboard navigation never wait
for motion. The motion is derived from how indices change between the old and
the new `rows` (`deriveTransition`, computed during render so the leaving rows
are in the same React commit that removes them). Only a user toggle animates
(`intent`, 1.5s TTL for a listing still in flight); refreshes, Expand All and
reduced motion are instant.

1. **Slide (both directions).** Rows that keep their key move from
   `oldIndex × h` to `newIndex × h`: one WAAPI `translate` per row,
   `--motion-tree-slide` (160ms) on the emphasized curve. Both ends are
   clamped to the viewport, so a row arriving from 39,000px below enters at the
   edge. The old position includes the running slide (read from the
   Animation's eased progress), so reversing continues from what is on screen.
   Rows that were on screen and now sit far away stay rendered until the slide
   ends (animation-aware overscan); rows arriving from far away are in the new
   window already.
2. **Expand: entrance, top-down.** New keys that land on screen fade/rise in
   (opacity 0→1, `translateY(5px) scale(0.997)` → none, `--motion-tree-enter`
   110ms, delay `min(slot, 8) × 6ms`). Rows past the viewport mount still.
3. **Collapse: exit, bottom-up.** Removed keys that were on screen stay in the
   render list at their old y (`.is-leaving`: no `data-rel`, role or tab
   stop, `aria-hidden`, no pointer) and fade (opacity 1→0, `translateY(-4px)`,
   `--motion-tree-leave` 96ms, standard curve, delay `min(slot from bottom, 8)
   × 8ms`) while the rows below slide up over them. When every exit and slide
   of the toggle has finished (`waitForAnimations`, `MOTION.treeCollapse` as
   fallback floor) **one commit** drops them. No timers gate state; there is no
   zero-height copies layer any more. Rows past the new end are dropped at once
   only when the removal clamps `scrollTop` (otherwise they would hold the
   old scroll height and jump when they drop).

- Clicking the folder again (or ArrowRight) mid-collapse is an ordinary
  expand: the leaving rows become rows again (same element), turn around from
  their current opacity without a stagger delay, and the slide reverses.
- **Scroll anchoring.** The tree sets `overflow-anchor: none` and anchors
  itself: the row under the viewport's top edge keeps its screen position when
  rows change above it (`anchorShift`); if that row left the list, the
  nearest surviving row before it moves to the top edge. Toggling a folder
  that is on screen never scrolls.
- **Multi-root.** Roots stack in one scroller (`.explorer-multiroot`,
  `[data-tree-scroller]`). Each `ExplorerTree` keeps its own listings, focus and
  `role="tree"`, and virtualizes against the shared scroller from its spacer's
  offset (read on scroll and on resize of the scroller and its sections).
  Flattening all roots into one list would move every root's listing, git
  status and file-op wiring into the group for no gain: each tree's window is
  already viewport-bounded, and a tree entirely above the viewport anchors by
  its own height change.
- The chevron rotates 0→90° (spring, 180ms) and the folder glyphs crossfade
  (120ms) the moment the state flips.
- Reduced motion: no intent, no slide, no entrance, no leaving rows; one
  instant commit (anchoring still applies).
- Animation count per toggle is bounded by the viewport (about 40 rows at
  1440×1300), whatever the folder size.

**Keyboard and ARIA.** Arrow keys, Home/End and type-ahead (printable keys,
700ms buffer) operate on `rows`, so they reach rows that are not rendered.
`role="tree"` / `treeitem` with `aria-level`, `aria-setsize`,
`aria-posinset`, `aria-expanded`, `aria-selected`. Roving tabindex: the
focused row is always rendered, holds DOM focus and `tabindex=0`; the tree is
the tab stop only while no row is focused. If the focused row is removed (or
becomes a leaving row) focus moves to the row that took its place.
Scroll-into-view is computed from row data (`block: "nearest"`), not from the
possibly mid-slide element.

Measured (Chromium headless, 1440×1300, `?bigtree=1`, 1,303-row `bulk` folder,
`/tmp/motion/vtree-core/measure.mjs`; shape guarded by
`tests/e2e/e2e-tree-motion.mjs`):

| | before (content-visibility) | after (virtualized) |
| --- | --- | --- |
| DOM rows, folder open | 1,336 | 64 |
| expand: long tasks / max frame | 112 + 268ms / 300ms | none / 33ms |
| collapse: long tasks / max frame | 94ms / 83ms | none / 17ms |
| scroll through it (300px/frame): max frame, frames > 20ms | 117ms, 5 | 17–33ms, 0–3 |

### Tabs

Files: [TabBar.tsx](../src/features/tabs/TabBar.tsx),
[tabMotion.ts](../src/features/tabs/tabMotion.ts),
[tabbar.css](../src/styles/shell/tabbar.css); tokens `--motion-tab-*`.

Every tab change (open, close, activate, keep, reorder) is one store update
and one React commit. A store subscription measures the bar synchronously
inside that update, before React re-renders, so "first" is what the reader
sees, running animations included; a layout effect plays the motion after the
commit. Nothing gates state, and ⌘W gets the same motion as the close button.

- **Close: ghost + FLIP.** The store drops the tab at once. A copy of it
  (`.tabbar__ghost`, renamed classes, no id/role/aria, inert) fades where it
  was (`--motion-tab-exit`, 120ms) while the neighbours FLIP into the gap
  (`--motion-tab-slide`, 160ms, emphasized). No width collapse.
- **Drag reorder: make way.** Tabs under the pointer slide aside with the same
  FLIP; the dragged tab never waits for them.
- **Active indicator.** One indicator slides between tabs
  (`--motion-tab-indicator`, 160ms) when the tab set is unchanged; it jumps when
  tabs were added or removed in the same commit.
- **Keep (preview → kept).** The italic preview label crossfades to the kept
  label (`--motion-tab-keep`, 180ms).
- **Viewer switch.** A View Transition cross-dissolves only the viewer
  (`lume-viewer`). While it runs, `<html data-vt-live>` opts the root out of
  the snapshot and `::view-transition` ignores pointer events, so the tab bar
  and shell stay live: a second tab click 30ms after the first lands (6/6
  in Chromium; before, every hit test went to `<html>` and 6/6 were lost).
- Reduced motion or a hidden document: no ghosts, no FLIP, no transition.

### Split view

The secondary pane enters with `lm-viewer-in` (`--motion-split-enter`, 180ms)
and leaves in `--motion-split-exit` (120ms); the store opens/closes the split at
once. Dragging the divider disables pane motion (`data-resizing-split`).

### Sidebar view switch

Files: [Sidebar.tsx](../src/app/layout/Sidebar.tsx), `shell.css`.

All three panes stay mounted (hidden attribute), preserving scroll/filter state.
The active pane gets `is-enter-forward` or `is-enter-back` based on the activity
rail order (files → git → search). Entering from a lower rail item slides up
from `+4px`; returning slides down from `-4px`; both fade in over 180ms with the
emphasized curve. Because hidden→shown restarts the CSS animation, no re-mount
is needed. The stack and tab bar never move: measured `tabbar` geometry is
identical before/after.

### Terminal drawer and outline panel

Files: [drawerMotion.ts](../src/app/layout/drawerMotion.ts),
[TerminalDrawer.tsx](../src/app/layout/TerminalDrawer.tsx),
[OutlineDrawer.tsx](../src/app/layout/OutlineDrawer.tsx), `shell/statusbar.css`,
`shell/layout.css`.

Neither drawer animates height or width. Each is a fixed-size frame
(`overflow: hidden`, never moves) holding a layer that translates, so every
frame is a compositor-only transform. Each toggle costs one layout; where it
happens depends on the drawer's surface:

- **Terminal (overlay, opaque `--code-bg`).** Open: the frame takes its final
  size at once (xterm fits once) but gets a negative margin, so it overlays the
  viewer while its layer slides up from the status bar (`--motion-base` 180ms,
  emphasized); when it lands the margin goes and the viewer shrinks under the
  opaque drawer, hidden. Close: the viewer takes the space back at once, under
  the drawer, which slides out (`--motion-fast` 120ms, exit curve); the frame
  is then `display: none` (PTYs survive).
- **Outline (inset, translucent `--panel-bg`).** It never passes over the
  document card, whose text would show through the material. Open: the frame
  takes its space at once (the document shrinks, the outline fits once) and the
  layer slides in from the window edge over the shell. Close: the layer slides
  out of its space, then the outline unmounts and the document takes the space
  back. Same durations and curves as the terminal.
- Toggling mid-flight reverses from the on-screen position, with the duration
  scaled to the remaining distance. The exit ends on the animation's
  `finish` with a timeout fallback. While the terminal overlays the viewer its
  frame has `pointer-events: none`, so whatever is under it still takes a click.
- Reduced motion: no animation, no margin, hidden in the same commit.

Measured (1440×900, Chromium headless, 6 runs each, before → after): layouts per
toggle 11–18 → 2–3, layout time 2–5.6ms → 0.3–0.8ms, style recalcs 14–22 →
13–14, long tasks 0 → 0. An animated `clip-path` was tried first and dropped
frames; the clipping frame replaced it.

### Command palette and quick open

[CommandPalette.tsx](../src/features/command/CommandPalette.tsx),
[QuickOpen.tsx](../src/features/search/QuickOpen.tsx),
[slidingHighlight.ts](../src/features/command/slidingHighlight.ts). Panel
`lm-pop-in` 180ms emphasized; on open only, items reveal with a
`--motion-stagger-step` step capped at `--motion-stagger-cap` (the class goes
when those animations finish or on the first keystroke). Result lists stay
instant; **one highlight element slides between rows** (`transform`,
`--motion-fast`) on arrow keys and hover. The active row's colour flips in the
same commit as the index, so the keyboard never waits; a held key retargets
from where the highlight is. It snaps on a new query or result list, on
reopen, and on jumps longer than the visible list (wrap-around). The palette
unmounts when its exit finishes (`usePresence` with the layer ref).

### Settings & modals

[Modal.tsx](../src/ui/Modal.tsx), `ui.css`, `settings.css`. The layer fades in
180ms; the panel pops with the spring curve (300ms). Settings sections reveal in
DOM order with 12ms increments (0/12/24/…/60ms cap) so the dialog reads
top-to-bottom. `usePresence` keeps the modal mounted 140ms for the exit
(`lm-fade-out` + 4px/0.99 `lm-surface-out`).

### Git staging

[stagingFlip.ts](../src/features/git/stagingFlip.ts),
[ChangesTree.tsx](../src/features/git/ChangesTree.tsx). Staging is async (IPC,
then a status refresh), so row positions are captured at intent time (row
action, Stage/Unstage All, context menu) and the FLIP plays in the first
commit whose rows differ. A file that left its section slides across from
where it was (Changes ↔ Staged); rows that stay close or open the gap; new
folder rows fade in; rows that start or end off screen fade at the edge they
cross. One duration (`MOTION.treeSlide`, 160ms, emphasized), no stagger, so
Stage All moves as one group; at most 120 rows animate, only those on screen.
Measured with 200 changed files (`?benchgit=200`): Stage All starts 18–24
animations; React commits (6) and long tasks per action are the same before
and after (the cost is GitPanel's render, not the motion).

### Toasts

[AppToasts.tsx](../src/app/layout/AppToasts.tsx). One bottom-anchored stack
(error nearest the edge). Before a commit that adds or removes a toast the
boxes are recorded in render; after it, the toasts that stayed FLIP to their
slot (`--motion-base`), a new one pops in, and a dismissed one leaves as an
inert copy (`.lm-toast-ghost`, renamed classes) that fades where it was, under
the stack (`--motion-fast`, exit). The store has already dropped it.

### Change highlight and jump scroll

Code viewer and Markdown (motion-code). An external reload marks what changed:
a wash over the changed lines fades over `--motion-change-wash` (2.4s), gutter
bars and scrollbar ticks stay until the reader leaves the tab. A reload of
the reader's own write (save, replace) marks nothing; a reload caused by the
capped watcher recheck carries `tab.externalReload` so it still marks. A
same-file jump glides (`--motion-jump-scroll`, 180ms) when the target is within
two viewports and cuts otherwise. Reduced motion: a static tint that clears
after scrolling away; jumps cut.

### Menus, tooltips, welcome

- Menu: `lm-pop-in` panel at `--motion-base` (emphasized; it used the spring),
  items `lm-reveal` at `--motion-fast` with a `--motion-stagger-step` step capped
  at 5 (≤60ms). Press feedback: `scale(0.985)` on the standard curve.
- Tooltip: `--motion-hover-delay` (360ms), fast opacity + base rise on the
  standard curve; right-side tooltips keep their vertical anchor.
- Welcome: every block reveals for `--motion-base` (was 280ms), delayed by
  n × `--motion-stagger-step`: eyebrow 0, title 1, sub 2, actions 3, recent items
  4–8, pills 5, shortcuts 6. The last item settles at 276ms (was 500ms, measured
  from `getAnimations()` end times).
- Empty-viewer actions: `translateY(-1px)` hover lift and `scale(0.985)` press.

### Theme switch

App watches `documentElement.dataset.theme` with a MutationObserver and adds
`lm-theme-transition` to `<html>` until the colour transitions it starts have
finished (`waitForAnimations`, fallback `--motion-slow`). [base.css](../src/styles/base.css)
applies a `--motion-slow` (280ms) colour transition to chrome/surface selectors only — code,
Markdown content, syntax tokens and diff text are deliberately excluded, because
shifting reading colours mid-sentence is noise.
The main card's canvas and border (`.app-main`) fade on the same beat without
transitioning inherited text colour, so the whole outer frame changes together.

A second theme switch while the colour transition is still running aborts the
previous wait and lets CSS retarget the running colour transitions from their
current values, so rapid theme clicks stay interruptible and never queue stale
animations.

### Press & hover micro-interactions

Buttons `scale(0.97)`, icon buttons `scale(0.94)`, tabs `scale(0.975)`,
segmented items `scale(0.97)`, menu items `scale(0.985)`, switch thumb
`scaleX(1.12)` squish, welcome pills `scale(0.97)`. Row/background transitions
are 120–180ms so selection never feels laggy.

## Reduced motion

Two signals are honoured, and either one disables choreography:

1. `prefers-reduced-motion: reduce` (media query).
2. In-app `settings.reduceMotion`, which App mirrors to
   `<html data-reduce-motion="true">`.

CSS collapses every animation/transition to `--motion-instant` (0.01ms) with
`delay: 0ms` (`base.css`), including the global theme transition. That override
does not reach WAAPI animations or the `::view-transition-*` pseudo-elements,
so those paths check in JS: `flip` and `playPresence` read
`prefersReducedMotion()`, and `runViewTransition` applies the update directly. JS reads the same state
through `useReducedMotion()` (store setting OR media query) and:

- `usePresence` unmounts immediately instead of waiting for an exit beat;
- the tree keeps no leaving rows and plays no slide or entrance, so expand
  and collapse are one instant commit;
- `TabBar.requestClose` calls `closeTab` immediately.

Verified with Playwright `reducedMotion: "reduce"` and with the in-app switch:
transitions compute to `1e-05s`, tree collapse keeps no `.explorer-row.is-leaving`,
expanded rows are at opacity 1 immediately, tab close removes the tab within one
tick, and the palette is fully visible without stagger.

Coverage: [e2e-reduced-motion.mjs](../tests/e2e/e2e-reduced-motion.mjs) drives
16 surfaces (welcome, tree toggle, tab open/switch/close/menu, tooltip, sidebar
switch and toggle, palette, quick open, settings, terminal, outline, split view,
the record and its arm) three times. A per-frame recorder collects every
`document.getAnimations()` entry longer than 1ms or looping. With motion on, all
16 surfaces animate (the control). With the in-app setting, and with the OS
query, the set is empty on every surface (2026-11-26).

## Performance rules

- Lists/scrolling surfaces: **opacity + transform only**. No width/height/top/
  filter/backdrop-filter/box-shadow animation in the tree, palette, menus,
  search results or editor content.
- Stagger is a CSS `animation-delay`; no JS per-frame loop, no `setState` on a
  timer for visual properties. The only stateful motion bookkeeping is the
  tree's per-toggle transition (leaving rows and slide keep-alive: one set per
  toggle, one clear when its animations finish, never per row or per frame) and
  the two presence flags. The tree slide is one WAAPI `animate()` per on-screen
  row, started in a layout effect.
- Animation counts are capped by design: stagger cap 8 (≤96ms), the tree animates
  only rows that are on screen (about one viewport, whatever the folder size),
  palette stagger cap 12, menu cap 5.
- Timers (§`window.setTimeout`) and the theme MutationObserver are cleared on
  unmount. Tab timers live in a ref map and are cleared on TabBar unmount.
- Drag-resize disables animations/transitions on the resized surface and its
  rows (`.app[data-resizing]`, `.app[data-resizing-terminal]`).
- No animation of code text colour during theme changes.

## Do / Don't

**Do**

- Use `--motion-*` tokens; pick the shortest duration that still explains the
  change.
- Animate entrances with `emphasized` and exits with `exit` (or the entrance
  played backwards via `playPresence`). Only chevrons use `spring`.
- Keep stagger totals under ~100ms; cap by item count.
- Delay unmounts only through `usePresence(open, ms, ref)` or
  `waitForAnimations`, which end on finish with a fallback.
- Test the surface with reduced motion on and with keyboard-only input.

**Don't**

- Don't animate list row height/spacing, scroll position, filters or shadows.
- Don't add motion that blocks input, focus, drag or shortcuts.
- Don't stagger every row of a huge directory, and don't re-stagger on filter
  keystrokes.
- Don't animate colours inside code/Markdown documents.
- Don't add animation libraries or per-frame requestAnimationFrame loops.

## Verification

```bash
pnpm typecheck
pnpm check:structure          # includes scripts/check-motion.mjs
pnpm test:unit                # src/lib/motion/motion.test.ts: kit + token sync + guard
node tests/e2e/e2e-reduced-motion.mjs
node tests/e2e/e2e-motion-check.mjs
```

The script drives the shared dev server (`http://127.0.0.1:5183`), pauses
Playwright's clock so delayed unmounts cannot race captures, freezes each
surface's animations through the Web Animations API and seeks them to
0/60/120/200ms for deterministic screenshots. It also measures layout before/
after, runs a reduced-motion + in-app-setting pass and fails on console errors.

Latest run: **57/57 checks passed**, no console errors.

Evidence: `.screenshots/motion/` (64 files)

- `tree-expand-{000,060,120,200}ms.png`, `tree-collapse-*`
- `tab-open-*`, `tab-close-*`
- `sidebar-git/search/files-*`
- `terminal-open-*`, `terminal-close-*`
- `palette-open-*`, `palette-close-*`
- `settings-open-*`, `settings-close-*`
- `outline-open-*`, `outline-close-*`
- `layout-1440x900.png`, `layout-980x620.png`, `welcome-stagger.png`
- `report.json` — every frame's probe data, layout metrics and pass/fail list.

Enlarged UI metrics verified in the same run: tree rows 30px / 13px labels /
18px icons; explorer header 11px; activity rail 62px wide, 20px glyphs, 40px
hit area; shell has no horizontal scroll at 1440×900 or 980×620.

## Known gaps

- Search results and Git change-list rows are owned by the search/git agents;
  the requested 12.5→13px typography nudge there is outside this task's file
  scope and was handed back to the lead.
- ⌘W and other store-level closes skip the tab exit beat (still correct, just
  not animated).
- The terminal drawer animates height by contract; it is a single surface and
  the inner xterm is not animated.
