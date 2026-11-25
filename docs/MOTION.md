# Lume Motion

> Motion is how Lume keeps continuity while you read. It should feel like a
> well-made physical object: quick to respond, calm once it settles, and never
> in the way of the text.

Owner: motion designer (task-15). Tokens live in [src/styles/tokens.css](../src/styles/tokens.css);
this document is the source of truth for durations, curves, choreography and
reduced-motion behaviour.

## Principles

1. **Calm and fast.** Nothing runs longer than 340ms. Feedback (hover/press) is
   120ms; small surfaces 180ms; drawers and larger reveals 280ms.
2. **Physical, not bouncy.** Two spring curves do most of the work: a smooth
   settle (standard) and a front-loaded landing (emphasized). The spring curve
   only overshoots ~1–2% and is reserved for chevrons, tab mounts and press
   feedback. There is no bounce in reading surfaces.
3. **Motion communicates structure.** Expanding a folder reveals its children in
   reading order; collapsing retracts them before the DOM changes. A tab leaves
   by collapsing its own width so neighbours close the gap. A sidebar pane
   enters from the direction of the activity rail.
4. **Opacity + transform on hot surfaces.** Scrolling lists (tree, palette,
   search, menus) only animate `opacity` and `transform`. Width/height are
   animated only for single-element surfaces whose contract requires it (tab
   close, terminal drawer, outline panel) — never for list rows.
5. **Respect the reader.** `prefers-reduced-motion` and the in-app
   `reduceMotion` setting collapse every animation to an instant state change.
   Keyboard navigation never waits for animation.
6. **No new dependencies.** Everything is CSS keyframes/transitions plus the
   Web Animations API in tests.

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

Legacy aliases: `--ease` → standard, `--ease-out` → emphasized,
`--ease-spring` → spring, `--ease-apple` → emphasized, `--speed` → base,
`--speed-fast` → fast, `--speed-slow` → slow.

JS mirrors only the timing windows that decide when to mount/unmount, in
`src/hooks/useMotion.ts`:

| Constant | Value | Purpose |
| --- | --- | --- |
| `MOTION.fast / base / slow` | 120 / 180 / 280 | documentation mirror |
| `MOTION.treeSlide` | 160 | WAAPI duration of the tree FLIP slide |
| `MOTION.treeEnter / treeEnterStep / treeLeave / treeLeaveStep` | 110 / 6 / 96 / 8 | mirror the `--motion-tree-*` tokens |
| `MOTION.treeReveal` | 160 | lifetime of `is-revealing` = max(slide, enter + step × cap) |
| `MOTION.treeCollapse` | 160 | lifetime of the leaving copies = max(slide, leave + step × cap) |
| `MOTION.tabExit` | 120 | width/fade beat before `closeTab` |
| `MOTION.terminalExit` | 180 | drawer exit before unmount |
| `MOTION.outlineExit` | 200 | outline exit before unmount |
| `MOTION.modalExit` | 140 | palette/modal exit before unmount |
| `MOTION.staggerStep / staggerCap` | 12 / 8 | stagger math shared with CSS |

## Per-surface choreography

### File tree — the flagship

Files: [ExplorerTree.tsx](../src/features/explorer/ExplorerTree.tsx),
[tree.css](../src/features/explorer/styles/tree.css), tokens `--motion-tree-*` in
[tokens.css](../src/styles/tokens.css), mirrored by `MOTION.tree*`.

Every toggle is **one store change**: `toggle()` adds or removes the folder from
`expanded` at once, so `rows`, focus and keyboard navigation never wait for
motion. The motion around that commit has three parts, each with opacity and
transform only:

1. **Slide (both directions).** Before the commit, `captureSlide()` records the
   on-screen tops of the rows the toggle will move: the folder, the on-screen
   rows above it (a collapse near the end can clamp `scrollTop`) and one
   viewport of rows after its subtree. A layout effect then plays a FLIP:
   one WAAPI `translateY(old − new) → 0` per row, `--motion-tree-slide`
   (160ms) on the emphasized curve. Both ends are clamped to the viewport, so a
   row returning from 39,000px below (collapsing a 1,300-file folder) enters at
   the bottom edge. Tops are measured with any running slide, so reversing a
   toggle continues from what is on screen.
2. **Expand: entrance, top-down.** The folder goes into the `revealing` map with
   the number of rows that will land on screen below it. Those rows, at any
   depth, run `explorer-reveal` (opacity 0→1, `translateY(5px) scale(0.997)`
   → none, `--motion-tree-enter` 110ms) with
   `delay = min(offset, 8) × --motion-tree-enter-step` (6ms), following the
   edge that slides down. Rows past the viewport mount still. The class is
   cleared after `MOTION.treeReveal` (160ms).
3. **Collapse: exit, bottom-up.** The same commit adds *leaving copies* of the
   on-screen descendants (`ghosts` map) in a zero-height `.explorer-ghosts`
   layer right under the folder. They fade with `explorer-row-leave` (opacity
   1→0, `translateY(-4px)`, `--motion-tree-leave` 96ms, standard curve) and
   `delay = min(slot from the bottom, 8) × --motion-tree-leave-step` (8ms).
   Bottom-up because the rows below slide up over the copies and paint on top:
   the lowest copy is reached first, so it starts fading first; the fast-start
   standard curve keeps a copy mostly gone before it is covered. After
   `MOTION.treeCollapse` (160ms) one commit drops the copies. No per-row
   timers or state. Copies are skipped when the folder's rows are off screen or
   when removing them clamps `scrollTop` (the layer would hold the old scroll
   height and jump at the end); the slide alone carries those cases.

- Clicking the folder again (or ArrowRight) mid-collapse is an
  ordinary expand: the copies go, the rows re-enter, the slide reverses from
  where it is.
- The chevron rotates 0→90° (spring, 180ms) and the folder glyphs crossfade
  (120ms) the moment the state flips.
- Reduced motion: no copies, no slide, no `revealing` entry; one instant commit.
- Animation count per toggle is bounded by the viewport (about 40 rows at
  1440×1300), whatever the folder size.

**Keyboard.** Arrow keys operate on the `rows` array, which already reflects
the toggle; leaving copies have no index, id or role. Scroll-into-view uses
`block: "nearest"` and has no transition.

Measured (1440×1300, Chromium headless, median of 3 runs of a per-frame
recorder; the shape is guarded by `tests/e2e/e2e-tree-motion.mjs`). Rows below
the folder reach their place in 160ms and their y-trace is monotonic with 10–12
positions in both directions (before: a 113ms hold, then 30px steps on
collapse; a single jump on expand):

| toggle | commits | final state | frames > 20ms |
| --- | --- | --- | --- |
| 3-file folder, expand / collapse | 3 / 3 (was 3 / 9) | 179 / 180ms | 0 / 0 |
| folder with open subfolders, collapse | 3 (was 14) | 180ms | 0 |
| 1,303-row folder, collapse | 3 (was 248) | 195ms (was 4,027ms) | 0 (was 74) |
| 1,303-row folder, expand | 3 | 263–395ms | 1–2 (one 150–220ms mount task, unchanged) |

"Final state" includes the 180ms chevron transition.

### Tabs

Files: [TabBar.tsx](../src/features/tabs/TabBar.tsx),
[shell.css](../src/styles/shell.css).

- **Mount:** `lm-tab-in 180ms spring` — opacity 0→1, `translateY(2px) scale(0.96)`
  → identity. Existing DOM nodes are reused on reorder, so drag reorder does not
  replay the animation; `draggable` stays true.
- **Close:** the close button, middle click and context-menu `Close` call
  `requestClose()`. It measures the tab width, applies `.is-closing` (fade via
  `lm-tab-out 120ms`), then on the next frame collapses width/min/max to 0
  (120ms) so neighbours slide over; the store `closeTab` runs after 120ms.
  This is the **only** tab-layout animation and it affects one element.
- Shortcut closes (⌘W) still go straight to the store: the exit beat is a
  visual nicety, not a behavioural gate.

| beat | tab open | tab close |
| --- | --- | --- |
| 0ms | opacity 0, `scale(0.96) translateY(2px)` | width 157px, opacity 1 |
| 60ms | opacity 0.879 | width 1px, opacity 0.675 |
| 120ms | opacity 1, scale 1.0003 (spring) | width 0, opacity 0 |
| 200ms | opacity 1 | removed from the store |

### Sidebar view switch

Files: [Sidebar.tsx](../src/app/layout/Sidebar.tsx), `shell.css`.

All three panes stay mounted (hidden attribute), preserving scroll/filter state.
The active pane gets `is-enter-forward` or `is-enter-back` based on the activity
rail order (files → git → search). Entering from a lower rail item slides up
from `+4px`; returning slides down from `-4px`; both fade in over 180ms with the
emphasized curve. Because hidden→shown restarts the CSS animation, no re-mount
is needed. The stack and tab bar never move: measured `tabbar` geometry is
identical before/after.

### Terminal drawer

Files: [App.tsx](../src/app/App.tsx), `shell.css`.

`usePresence(terminalOpen, 180ms)` in App keeps the drawer mounted for its exit.
Open animates height from 0 to `--terminal-height` (the resizable setting) plus
a 14px rise and fade over 280ms. Close reverses in 180ms, then unmounts. The
resizer fades out with the drawer; the status bar stays pinned. During a drag
resize (`data-resizing-terminal="true"`) the drawer animation is disabled so the
pointer owns the height.

| beat | open height | close height |
| --- | --- | --- |
| 0ms | 1px | 260px |
| 60ms | 202px | 218px |
| 120ms | 247px | 125px |
| 200ms | 259px | unmounted |

### Outline panel

`usePresence(showOutline, 200ms)` + CSS `lm-outline-in/out`: width eases
0→`--outline-width` (inline setting) with a 6px slide and fade over 280ms; exit
shrinks to 0 in 180ms before unmount. At `max-width: 1240px` the panel is capped
with `max-width` (not `width !important`) so the close animation still works.

### Command palette

[CommandPalette.tsx](../src/features/command/CommandPalette.tsx),
[overlays.css](../src/styles/overlays.css). Layer fade 170ms + panel
`lm-pop-in 280ms spring`; on open only, items use `lm-reveal 120ms` with a
**9ms step capped at index 12 (108ms)**. Typing/filtering does not re-stagger.
Exit is a 120ms fade, unmount after 140ms.

### Settings & modals

[Modal.tsx](../src/ui/Modal.tsx), `ui.css`, `settings.css`. The layer fades in
180ms; the panel pops with the spring curve (300ms). Settings sections reveal in
DOM order with 14ms increments (0/14/28/…/84ms cap) so the dialog reads
top-to-bottom. `usePresence` keeps the modal mounted 140ms for the exit
(`lm-fade-out` + 4px/0.99 `lm-surface-out`).

### Menus, tooltips, welcome

- Menu: `lm-pop-in 170ms` panel, items `lm-reveal 120ms` with an 8ms step capped
  at 5 (≤40ms). Press feedback: `scale(0.985)`.
- Tooltip: 360ms hover delay, 120ms opacity + 180ms spring rise, right-side
  tooltips keep their vertical anchor (fixed a pre-existing transform bug).
- Welcome: eyebrow 0ms, title 40ms, sub 80ms, actions 120ms, recent list items
  180/194/208/222/236ms, pills 200ms, shortcuts 220ms; 280ms emphasized each.
- Empty-viewer actions: `translateY(-1px)` hover lift and `scale(0.985)` press.

### Theme switch

App watches `documentElement.dataset.theme` with a MutationObserver and adds
`lm-theme-transition` to `<html>` for 320ms. [base.css](../src/styles/base.css)
applies a 280ms colour transition to chrome/surface selectors only — code,
Markdown content, syntax tokens and diff text are deliberately excluded, because
shifting reading colours mid-sentence is noise.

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

CSS collapses every animation/transition to `0.01ms` with `delay: 0ms`
(`base.css`), including the global theme transition. JS reads the same state
through `useReducedMotion()` (store setting OR media query) and:

- `usePresence` unmounts immediately instead of waiting for an exit beat;
- the tree draws no leaving copies, plays no FLIP slide and does not populate
  the `revealing` map, so expand and collapse are one instant commit;
- `TabBar.requestClose` calls `closeTab` immediately.

Verified with Playwright `reducedMotion: "reduce"` and with the in-app switch:
transitions compute to `1e-05s`, tree collapse draws no `.explorer-ghosts`,
expanded rows are at opacity 1 immediately, tab close removes the tab within one
tick, and the palette is fully visible without stagger.

## Performance rules

- Lists/scrolling surfaces: **opacity + transform only**. No width/height/top/
  filter/backdrop-filter/box-shadow animation in the tree, palette, menus,
  search results or editor content.
- Stagger is a CSS `animation-delay`; no JS per-frame loop, no `setState` on a
  timer for visual properties. The only stateful motion bookkeeping is the
  transient tree `revealing`/`ghosts` maps (one set and one clear per toggle,
  never per row or per frame) and the two presence flags. The tree slide is one
  WAAPI `animate()` per on-screen row, started in a layout effect.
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
- Animate entrances with `emphasized`, exits with `exit`, physical details with
  `spring`.
- Keep stagger totals under ~100ms; cap by item count.
- Delay unmounts only through `usePresence` / a cleared timer.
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
node tests/motion-check.mjs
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

Enlarged UI metrics verified in the same run: tree rows 30px / 13.5px labels /
18px icons; explorer header 11.5px; activity rail 54px wide, 20px glyphs, 32px
hit area; shell has no horizontal scroll at 1440×900 or 980×620.

## Known gaps

- Search results and Git change-list rows are owned by the search/git agents;
  the requested 12.5→13px typography nudge there is outside this task's file
  scope and was handed back to the lead.
- ⌘W and other store-level closes skip the tab exit beat (still correct, just
  not animated).
- The terminal drawer animates height by contract; it is a single surface and
  the inner xterm is not animated.
