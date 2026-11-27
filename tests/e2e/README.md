# Browser e2e suites

37 scripts (42 named suites inside the merged scripts: e2e-code, e2e-git-read,
e2e-markdown, e2e-office, ...), all running against the browser mock in Chromium
and Playwright WebKit. A script filter matches the script name exactly (the
`e2e-` prefix and `.mjs` suffix are optional); a suite filter matches suite
names as substrings.

```sh
node tests/e2e/run-all.mjs                      # full tier (default), all 37 scripts
node tests/e2e/run-all.mjs --jobs 6             # more worker slots
node tests/e2e/run-all.mjs e2e-git-read md-split  # exact script name or suite name
node tests/e2e/run-all.mjs --grep smoke         # LUME_E2E_GREP for every script
LUME_E2E_BROWSER=webkit node tests/e2e/run-all.mjs
```

A single script still runs standalone (`node tests/e2e/e2e-open.mjs`); without
`LUME_E2E_WS` it launches its own browser, and a bare `LUME_URL` can point it
at any server.

## Tiers

`LUME_E2E_TIER` selects how much of the product the run pays for:

| tier | page source | motion | mock latency | page reuse | suites |
| --- | --- | --- | --- | --- | --- |
| `fast` | `dist-e2e` static build | 1 ms (except motion suites) | random 0-5 ms | opt-in scripts | 7 scripts, key paths only |
| `full` (default) | `dist-e2e` static build | 1 ms (except motion suites) | random 0-5 ms | opt-in scripts | all 37 scripts |
| `release` | vite dev server | real `--motion-*` | fixed 25 ms | off (fresh page per suite) | all 37 scripts |

Fast tier wall is roughly 30-45 s depending on machine load. One measured run
on this repo (`LUME_E2E_TIER=fast ... --jobs 4`, 8-core machine, reused
`dist-e2e`, load ~11.4): 7 scripts, 134 steps, wall 17.8 s. `full` is ~2-4
minutes; `release` is ~5-8 minutes per browser.

**`run-all.mjs` defaults to `full` when `LUME_E2E_TIER` is unset.** A bare
`node tests/e2e/run-all.mjs` or `pnpm test:e2e:all` runs everything; daily
work and member self-checks must pass `LUME_E2E_TIER=fast` explicitly.

Team rules — who may run the full/release tiers and when to upgrade a tier — are
in the root [AGENTS.md](../../AGENTS.md).

Each preset can be overridden for one experiment:
`LUME_E2E_MODE=dev|prod`, `LUME_E2E_MOTION=real|instant`,
`LUME_E2E_REUSE=0|1`, `LUME_E2E_MOCK_DELAY=<ms>`, `LUME_E2E_SEED=<seed>`.
Fast/full print a seed; a failing order can be replayed with
`LUME_E2E_SEED=<seed>`.

`prod` builds the test bundle with `scripts/build-e2e.mjs` (once; it reuses
`dist-e2e` while inputs are unchanged) and serves it from an in-process static
server. The build keeps the browser mock and the DEV seams deliberately, so it
is not a release bundle: see `vite.config.e2e.ts`.

### Why the fast tier runs these groups

`run-all.mjs` FAST_FILTERS:

- `smoke` (e2e.mjs) — open a file, switch a tab, restore a session: the paths
  every other suite builds on.
- `e2e-edit` — edit, save, conflict/draft handling.
- `e2e-git-write` — stage, commit, discard (the Git write path).
- `md-sanitize`, `md-codelines` (e2e-markdown) — Markdown rendering and
  code-line mapping.
- `md-split` (e2e-markdown) — split preview/editor synchronisation (catches
  the WebKit "cursor back to line 1" regression).
- `md-images` (e2e-md-images) — pasted/dropped image assets (catches the
  same-second numeric-suffix regression).
- `theme-system` (e2e-theme-system) — theme switching and the crossfade
  (catches a cancelled crossfade).
- `go-ui` (e2e-code) — Go definition/hover/implementation UI.

The nine filter items select 7 scripts / 134 steps: script filters match exact
names, so `e2e-edit` runs `e2e-edit.mjs` only and no longer drags in
`e2e-editor-habits.mjs` (which stays in `full`). `extras` and the remaining
suites stay in `full`.

The three regression suites were added after a deliberate bug-injection run: a
fast gate that cannot catch a reverted fix is a weaker gate, not a smaller one.

## Page reuse and reset

A merged script runs several suites in one worker slot. With
`LUME_E2E_REUSE=1` (full/fast preset) the scripts listed in
`run-all.mjs` REUSE_SCRIPTS share one page: the first load of a suite may
become an in-page reset, later `gotoApp()` calls inside the same suite stay
real navigations (they are deliberate re-boots, e.g. write mock files then load
again).

The reset lives in the test-only `src/app/e2eReady.ts` module
(`window.__lumeE2e.reset()`): it restores a store snapshot captured right after
the first ready, clears storage, drops the case's mock session scopes and
closes transient overlays. It then **asserts** the page is clean — no visible
overlay and every store data field equal to the snapshot — so a suite that
starts against dirty state fails instead of passing quietly. `resetApp()` uses
the same reset when the page already shows the target URL.

Only add a script to REUSE_SCRIPTS once all its suites work from a shared page
(no assumption of a fresh context/localStorage/route table).

## Writing a suite

```js
import { baseUrl, createRunner, finish, getBrowser, gotoApp, openApp } from "./harness.mjs";

const { step, watch, done } = createRunner();
const browser = await getBrowser();
const page = watch(await browser.newPage());
await openApp(page, baseUrl + "/?scene=docs&theme=ink&lang=en");

await step("opens a file", async () => {
  // locator assertions
});
await browser.close();
done();
finish();
```

Merged suites use `await suite("name", async () => { ... })`, which is what
`LUME_E2E_GREP` / `run-all.mjs <suite-name>` select.

### Reaching the app's own modules

Do **not** write `import("/src/store/appStore.ts")`. That URL only exists on
the dev server; the static test build has hashed chunk names, and importing a
copy would give a second store/mock instance that the app never sees. Use the
probe instead — it returns the same instance the app runs:

```js
const { useAppStore } = await window.__lumeE2e.module("appStore");
const { mockInvoke } = await window.__lumeE2e.module("mock");
const { EditorView } = await window.__lumeE2e.module("codemirrorView");
```

Available names (`src/app/e2eReady.ts` moduleLoaders):
`appStore`, `persistence`, `defaults`, `ipc`, `mock`, `markdown`,
`sanitize`, `devHarness`, `nativeDrop`, `codemirrorView`.

For the store there is also a shorthand, `appStore(page, "return s.tabs.length")`
(plus `persisted(page)` to wait for the debounced state write). A new module a
suite needs must be added in both places: `E2E_MODULES` in
`vite.config.e2e.ts` (so the build emits it) and `moduleLoaders` in
`src/app/e2eReady.ts` (so the page can load it).

### Timing rules

- Prefer `until()`, `quiet()`, element waits and the `appReady` probe over
  fixed sleeps.
- The harness sets `data-motion-instant` on `<html>` unless the script is a
  motion suite (`MOTION_SCRIPTS`: e2e-motion-check, e2e-reduced-motion,
  e2e-tree-motion, e2e-tab-motion, e2e-change-highlight). Do not assert real
  motion durations outside those suites, and put any new motion assertion in
  one of them.
- Mock latency is random 0-5 ms. A case whose result depends on answer order
  or a loading state pins it for itself:
  `await setMockDelay(page, 25)` ... `await setMockDelay(page, null)`.
  Keep the random default everywhere else; it is what exposes
  stale-response bugs.
- `shot()` is a review artefact, never an assertion; `LUME_E2E_SHOTS=0`
  (run-all default) skips the PNG encode. Screenshots go to `.screenshots/`.
- A run prints one `STATS` line per script (page loads, in-page resets,
  reloads, waits); run-all aggregates them into the summary table.
