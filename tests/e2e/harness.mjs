// Shared plumbing for the e2e scripts. Each script still runs standalone
// (node tests/e2e/x.mjs); run-all.mjs sets LUME_E2E_WS so every script attaches
// to one browser server instead of paying a Chromium launch per script.
import { existsSync } from "node:fs";
import { chromium, webkit } from "playwright";

export const baseUrl = process.env.LUME_URL ?? "http://127.0.0.1:5183";

// Screenshots are review artefacts, never assertions; skipping them saves the
// 2x PNG encode on every step when only pass/fail matters.
export const shotsEnabled = process.env.LUME_E2E_SHOTS !== "0";

// LUME_E2E_BROWSER=webkit runs the suite in Playwright's WebKit, the engine
// behind the WKWebView Lume ships in on macOS; chromium (the default) is the
// everyday engine. run-all.mjs launches its shared server with the same type.
const BROWSERS = { chromium, webkit };
export const browserName = process.env.LUME_E2E_BROWSER || "chromium";
if (!Object.hasOwn(BROWSERS, browserName)) throw new Error("LUME_E2E_BROWSER must be chromium or webkit, got " + browserName);
export const browserType = BROWSERS[browserName];
export const isWebKit = browserName === "webkit";

// Permissions for scripts that read back what they copied. WebKit grants
// clipboard-read only and rejects the name clipboard-write; it lets pages
// write the clipboard without a grant.
export const clipboardPermissions = isWebKit ? ["clipboard-read"] : ["clipboard-read", "clipboard-write"];

/**
 * Launch options for every Chromium the suite starts (scripts and run-all's
 * shared server). LUME_E2E_CHANNEL=chrome (or any Playwright channel) uses
 * that installed browser; without the variable, Playwright's bundled
 * Chromium is used when it is on disk, otherwise the system Google Chrome.
 * Nothing is downloaded either way.
 */
export function launchOptions(options = {}) {
  if (isWebKit || options.channel || options.executablePath) return options;
  const channel = process.env.LUME_E2E_CHANNEL || (existsSync(chromium.executablePath()) ? "" : "chrome");
  return channel ? { ...options, channel } : options;
}

export async function getBrowser(options) {
  const ws = process.env.LUME_E2E_WS;
  return keepResourceEntries(ws ? await browserType.connect(ws) : await browserType.launch(launchOptions(options)));
}

// A dev-server page load is ~450 module requests. With the pool and other
// work sharing the CPU, reaching "networkidle" can take longer than the 10-15 s
// most scripts set as their default timeout, which then failed page.goto
// before any assertion ran. Navigations get their own allowance; per-call
// timeouts still win.
const NAVIGATION_TIMEOUT_MS = 60_000;

// Chromium keeps only 250 resource-timing entries per page, and a dev build
// loads more modules than that. Lookups such as storeImport or the
// CodeMirror dep URL then miss whichever module happened to load late, so
// every context raises the limit before the page loads anything.
function keepResourceEntries(browser) {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    await context.addInitScript(() => performance.setResourceTimingBufferSize(100_000));
    const newPage = context.newPage.bind(context);
    context.newPage = async () => {
      const page = await newPage();
      page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
      return page;
    };
    return context;
  };
  return browser;
}

// Polls check until it stops throwing and returns its value; rethrows the
// last error after timeout. Use it in place of "sleep, then assert": the
// assertion itself becomes the wait condition.
export async function until(check, { timeout = 5000, interval = 40 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    await new Promise((done) => setTimeout(done, interval));
  }
}

// Resolves after the page has painted twice, i.e. after React committed the
// work queued by the last input and the browser laid it out.
export async function frames(page, count = 2) {
  await page.evaluate(
    (n) =>
      new Promise((done) => {
        const tick = (left) => (left <= 0 ? done() : requestAnimationFrame(() => tick(left - 1)));
        tick(n);
      }),
    count,
  );
}

// Resolves once the scrollTop of the first visible element matching selector
// (a CSS selector) has held still for
// stableFrames consecutive frames (wheel and smooth scrolls included).
export async function scrollSettled(page, selector, { stableFrames = 4, timeout = 3000 } = {}) {
  await page.evaluate(
    ([sel, want, limit]) =>
      new Promise((done) => {
        const started = performance.now();
        let last = null;
        let still = 0;
        const tick = () => {
          const visible = [...document.querySelectorAll(sel)].find((element) => element.getClientRects().length > 0);
          const top = visible?.scrollTop ?? 0;
          still = top === last ? still + 1 : 0;
          last = top;
          if (still >= want || performance.now() - started > limit) done();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    [selector, stableFrames, timeout],
  );
}

// Waits until the DOM has stopped changing for idleMs (capped at timeout).
// Scripts used to sleep ~2 s after navigation while the mock workspace, tree
// and restored tabs loaded; this waits for exactly that burst to end.
export async function quiet(page, { idleMs = 250, timeout = 6000 } = {}) {
  await page
    .waitForFunction(
      (idle) => {
        const state = (window.__lumeE2eQuiet ??= (() => {
          const value = { last: performance.now() };
          new MutationObserver(() => (value.last = performance.now())).observe(document, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
          return value;
        })());
        return document.querySelector("#root")?.childElementCount > 0 && performance.now() - state.last >= idle;
      },
      idleMs,
      { timeout, polling: 50 },
    )
    .catch(() => {});
}

// Resolves once the app reports itself ready: window.__lumeE2e.ready() is
// true when the store has hydrated and the primary pane shows its first
// viewer (src/app/e2eReady.ts, installed by the dev-server browser mock
// only). Pages that pose as the desktop build (__TAURI_INTERNALS__) get no
// probe; for them a rendered #root is the signal.
export async function appReady(page, { timeout = NAVIGATION_TIMEOUT_MS } = {}) {
  await page.waitForFunction(
    () => {
      const probe = window.__lumeE2e;
      if (probe) return probe.ready();
      return "__TAURI_INTERNALS__" in window && document.querySelector("#root")?.childElementCount > 0;
    },
    null,
    { timeout, polling: 25 },
  );
}

// Navigation for app pages. "networkidle" waited for 500 ms without a request
// after every load (~1 s per navigation on the dev server); the load event
// plus the app's own readiness probe replace it (~0.3 s). Pass quietMs to
// also wait for the startup burst (tree entrance, restored tabs) to end, as
// openApp does; most scripts wait for the element they need instead.
export async function gotoApp(page, url, { quietMs = 0 } = {}) {
  await page.goto(url, { waitUntil: "load" });
  await appReady(page);
  if (quietMs) await quiet(page, { idleMs: quietMs });
}

export async function reloadApp(page, { quietMs = 0 } = {}) {
  await page.reload({ waitUntil: "load" });
  await appReady(page);
  if (quietMs) await quiet(page, { idleMs: quietMs });
}

// Clears the app origin's storage and then loads the app once. The clear runs
// on a blank same-origin page that Playwright serves itself (the dev server
// never sees it), so a reset no longer boots the app twice (load, clear, load
// again). clear is a page function called with arg; the default empties
// sessionStorage (mock disk edits) and localStorage.
const RESET_PAGE = "/__lume_e2e_reset__";
export async function resetApp(page, url, clear, arg) {
  const blank = new URL(RESET_PAGE, url).href;
  const serve = (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><link rel="icon" href="data:,">' });
  await page.route(blank, serve);
  try {
    await page.goto(blank, { waitUntil: "load" });
  } finally {
    await page.unroute(blank, serve);
  }
  await page.evaluate(
    clear ??
      (() => {
        sessionStorage.clear();
        localStorage.clear();
      }),
    arg,
  );
  await gotoApp(page, url);
}

// Navigates and waits for the app to finish its startup burst.
export async function openApp(page, url) {
  await gotoApp(page, url, { quietMs: 250 });
}

/* ------------------------------------------------------------------ */
/* Steps, suites and LUME_E2E_GREP                                     */
/* ------------------------------------------------------------------ */

// LUME_E2E_GREP selects suites by name (case-insensitive substring; several
// filters separated by commas). A script without suite() is one suite named
// after its file, so the filter also works on unmerged scripts.
const grep = (process.env.LUME_E2E_GREP ?? "")
  .split(",")
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);
export const suiteSelected = (name) => !grep.length || grep.some((filter) => name.toLowerCase().includes(filter));

let failures = 0;
let ran = 0;

const firstLine = (error) => String(error?.stack ?? error).split("\n")[0];

/**
 * One result collector: step() prints PASS/FAIL lines (what run-all counts),
 * watch() records page errors, done() prints the summary and returns the
 * number of failed steps plus page errors.
 */
export function createRunner(label = "") {
  const results = [];
  const errors = [];
  const prefix = label ? label + ": " : "";
  async function step(name, fn) {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log("PASS " + prefix + name);
    } catch (error) {
      results.push({ name, ok: false, error: firstLine(error) });
      console.log("FAIL " + prefix + name + " :: " + firstLine(error));
    }
  }
  function watch(page, tag = "") {
    const where = tag ? "(" + tag + ")" : "";
    page.on("pageerror", (error) => errors.push("pageerror" + where + ": " + error));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push("console" + where + ": " + message.text());
    });
    return page;
  }
  function done() {
    const failed = results.filter((result) => !result.ok).length;
    if (errors.length) console.log("page errors" + (label ? " in " + label : "") + ":\n  " + errors.slice(0, 12).join("\n  "));
    console.log(prefix + (results.length - failed) + "/" + results.length + " passed");
    failures += failed + errors.length;
    ran += 1;
    return failed + errors.length;
  }
  return { results, errors, step, watch, done };
}

/**
 * Runs body as one independently selectable suite. A merged script is a
 * sequence of suites, each with its own context, so any one of them runs
 * alone with LUME_E2E_GREP=<name> (run-all <name> does that).
 */
export async function suite(name, body) {
  if (!suiteSelected(name)) return;
  ran += 1;
  console.log("SUITE " + name);
  const started = Date.now();
  try {
    await body();
  } catch (error) {
    failures += 1;
    console.log("FAIL " + name + ": suite aborted :: " + firstLine(error));
  }
  console.log("SUITE-END " + name + " " + ((Date.now() - started) / 1000).toFixed(1) + " s");
}

/** Counts a failure reported outside createRunner (a merged script's own tally). */
export function markFailed(count = 1) {
  failures += count;
}

/** Sets the exit code from every runner and suite of this process. */
export function finish() {
  if (grep.length && ran === 0 && failures === 0) {
    console.log("no suite matches LUME_E2E_GREP=" + process.env.LUME_E2E_GREP);
    process.exitCode = 2;
    return;
  }
  process.exitCode = failures ? 1 : 0;
}

// Takes a page or locator screenshot unless LUME_E2E_SHOTS=0.
// Waits for finite CSS transitions/animations first, since the condition
// waits no longer leave the slack that fixed sleeps used to.
export async function shot(target, options) {
  if (!shotsEnabled) return undefined;
  await animationsDone(typeof target.page === "function" ? target.page() : target);
  return target.screenshot(options);
}

// Page-side expression for the store module URL the app actually loaded.
// After HMR Vite imports it as /src/store/appStore.ts?t=..., and a bare
// import("/src/store/appStore.ts") would then return a second, unused store.
export const storeImport =
  "(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/src/store/appStore.ts')) ?? '/src/store/appStore.ts')";

const persistenceImport =
  "(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/src/store/persistence.ts')) ?? '/src/store/persistence.ts')";

// Resolves once the app's own debounced state write (700 ms after a change,
// 60-400 ms for drafts) has fired and finished: nothing is scheduled and the
// save chain has settled. Use it before a reload that must see the saved
// state instead of sleeping past the debounce.
export async function persisted(page, { timeout = 8000 } = {}) {
  await page.waitForFunction(
    "(async () => { const { persistState } = await import(" + persistenceImport + ");" +
      " if (persistState.pending || persistState.timer !== null) return false;" +
      " await persistState.saveChain; return !persistState.pending && persistState.timer === null; })()",
    null,
    { timeout, polling: 50 },
  );
}

// Resolves once the viewer of the tab whose id ends with tabIdSuffix has saved
// its reading position (code: 200 ms, Markdown: 280 ms debounce after scroll)
// within tolerance of scrollTop.
export async function readingSaved(page, tabIdSuffix, scrollTop, { tolerance = 3, timeout = 3000 } = {}) {
  await until(
    async () => {
      const saved = await appStore(
        page,
        "return Object.entries(s.reading).find(([key]) => key.startsWith('reading:') && key.endsWith(a))?.[1] ?? null",
        tabIdSuffix,
      );
      if (saved === null || Math.abs(saved - scrollTop) > tolerance) throw new Error("reading position not saved: " + saved + " vs " + scrollTop);
    },
    { timeout },
  );
}

// Runs body (a function body with s = useAppStore.getState() and a = arg) in
// the page against the app's own store instance and returns its result.
export function appStore(page, body, arg) {
  return page.evaluate(
    "(async () => { const { useAppStore } = await import(" + storeImport + ");" +
      " return new Function('s', 'a', " + JSON.stringify(body) + ")(useAppStore.getState(), " + JSON.stringify(arg ?? null) + "); })()",
  );
}

// Resolves when every finite CSS transition/animation has finished (at most
// timeout ms). Infinite ones such as spinners are ignored.
export async function animationsDone(page, timeout = 1000) {
  await page
    .evaluate((limit) => {
      const finite = document.getAnimations().filter((animation) => {
        const timing = animation.effect?.getComputedTiming?.();
        return timing && Number.isFinite(timing.endTime);
      });
      return Promise.race([
        Promise.all(finite.map((animation) => animation.finished.catch(() => {}))),
        new Promise((done) => setTimeout(done, limit)),
      ]);
    }, timeout)
    .catch(() => {});
}
