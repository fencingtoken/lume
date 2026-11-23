# Media preview — audio "now playing" stage

Scope: `src/features/viewer/media/` (audio branch only; the video branch keeps its native
`<video controls>` player). Read-only preview, no dependencies added.

## Layout

The audio branch is a full-stage now-playing composition, not a card:

- **Record** — up to 480px at 1440×900, 300px at 980×620, capped at 54% of the stage when the
  window/sidebar squeezes it. A two-column flex pair (record + info panel) centred in the stage;
  below a 900px viewport the pair stacks and the stage becomes scrollable.
- **Info panel** — eyebrow `LOCAL AUDIO · NOW PLAYING`, serif filename clamped to two lines,
  format/size/duration chips, custom transport, read-only hint and an open-external action.
- **Toolbar** — unchanged from the original media viewer: name, format badge, size, duration,
  read-only hint and open-external.

Measured at the contract viewports (browser mock, default 300px sidebar):

| viewport | stage | record | info panel |
| --- | --- | --- | --- |
| 1440×900 | 1083×750 | 480×480 | 380px |
| 980×620 | 623×470 | 300×300 | 247px |

No horizontal overflow at either size (`document.scrollWidth === innerWidth`, stage
`scrollWidth === clientWidth`).

## Record anatomy (`media.css`)

- `.vinyl__disc` — dark vinyl (`#0a0b0e` base) with grooves from a `repeating-radial-gradient`
  (1px cut / 3px gap, faint 1px highlight ring), a radial top-left highlight, a rotating conic
  sheen (`mix-blend-mode: screen`) and a small pressed stamp near the edge. Soft double shadow.
- `.vinyl__label` — static accent centre label (32% of the record) carrying a music note,
  the filename and the format; text stays upright while the record turns beneath it.
- `.vinyl__arm` — thin tonearm (pivot outside the top-right edge, rod over the outer grooves,
  stylus dot). It nudges inward by 5° while playing.
- The stage adds a very low-alpha accent radial so the record sits in a pool of light on any
  theme; all surfaces/text otherwise use tokens (paper/ink/slate/linen untouched).

## Rotation contract

```css
.vinyl__disc { animation: media-vinyl-spin 20s linear infinite; animation-play-state: paused; }
.media-audio[data-playing="true"] .vinyl__disc { animation-play-state: running; }
```

- Only `transform: rotate()` animates (compositor-only, `will-change: transform`).
- Paused is the resting state; the CSS animation keeps its current time, so pausing freezes at
  the current angle and resuming continues from it — no restart, no jump (asserted in e2e within
  8 degrees after the play click).
- `prefers-reduced-motion: reduce` and the in-app setting (`:root[data-reduce-motion="true"]`)
  both set `animation: none` on the record and the accent pulse; the tonearm transition is also
  removed. The record stays a still, legible image.
- The label is deliberately static (readability); the rotating sheen/stamp/tonearm carry the
  motion cue.

## Transport and accessibility

- **Hidden audio element** — `audio.media-audio__el`, `preload="metadata"`, blob URL,
  no `controls`, no autoplay, visually hidden (1×1 clipped).
- **Play/pause** — 48–58px accent circle, native button (Space/Enter), `aria-label` from
  `media.play`/`media.pause` + `aria-pressed`; shows a spinner until metadata is ready.
- **Seek** — `input[type=range]` with `aria-label="进度/Seek"`, `aria-valuetext="0:06 / 0:12"`,
  current/total time in tabular mono. Left/Right arrows move ±5s (preventDefault, then seek);
  Home/End keep native behaviour. Fill is driven by a CSS custom property (`--media-fill`).
- **Volume** — `input[type=range]` labelled `media.volume`, ±5% on Left/Right, percentage
  readout, and a mute button (`media.mute` / `media.unmute`) that restores the last audible
  level when unmuting from 0. Volume is a secondary control (muted accent fill) so the seek bar
  is the single strong accent line.
- **Focus** — custom 3px accent focus ring on the play button, ranges and the open-external
  text button; the global `:focus-visible` ring remains for the mute icon button.
- **Live region** — a visually hidden `role="status"` announces "now playing" on play.
- **Open external** — kept in the toolbar and repeated in the stage footer.

## Performance

- No `requestAnimationFrame`, no state per animation frame. The only continuous work is the
  native `timeupdate` handler, throttled to 220ms (~4.5 Hz) through a ref; it updates one
  `currentTime` state used by the seek bar and clock.
- No manual listeners or timers to dispose; React owns every handler. The blob URL is created
  and revoked in `MediaViewer` on file change and unmount.
- The video path (blob URL, native controls, error/loading overlays) is unchanged.

## States and errors

- Before the file read resolves: the existing loading card. After the blob exists but metadata
  is pending: the stage renders with a disabled transport and a spinner in the play button, so
  there is no layout jump.
- `onError` (or a rejected `play()`) reports the `MediaError.code` to `MediaViewer`, which
  swaps the stage for the existing error card (codec/unsupported copy, retry, open external).
  Retry re-reads the file and rebuilds the blob URL.

## i18n keys (already present in `src/i18n/{en,zh}/media.ts`)

`media.localAudio`, `media.nowPlaying`, `media.discAria`, `media.play`, `media.pause`,
`media.seek`, `media.volume`, `media.mute`, `media.unmute`, `media.format`, `media.size`,
`media.duration`, `media.readOnlyHint`, `media.readOnly`, `media.openExternal`.

## Verification

```bash
pnpm typecheck
node tests/e2e/e2e-media.mjs
```

The suite asserts the audio stage structure and hidden element, record size/rotation state,
play → spin, pause freeze, resume without jump, 50% seek, volume/mute, keyboard focus ring,
Space on play, arrow keys on both ranges, English paper-theme copy, 980×620 layout without
horizontal overflow, OS and in-app reduced motion, blob revocation, loading/error/retry and
zero console errors; the video scene assertions are unchanged. Screenshots (2×, 2880×1800):
`.screenshots/audio-ink.png`, `audio-paper.png`, `audio-ink-playing.png`; 980px evidence:
`.screenshots/audio-980.png`.

## Known gaps

- Volume/mute are per-tab and reset to 100% for a new file (no persisted player preference).
- No buffered ranges, playback-rate control or playlist — out of scope for a read-only preview.
- The center label text stays upright while the record spins by design; the visible rotation
  cues are the sheen, the edge stamp and the tonearm.
- Tested in the browser mock only; the packaged Tauri app was not exercised from this agent.
- `tests/e2e/e2e-media.mjs` keeps the pre-existing video codec-failure step; that step once
  exceeded 30s while Chromium demuxed the deliberately broken mp4, so its wait window is 60s.
