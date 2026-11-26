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

// Navigates and waits for the app to finish its startup burst.
export async function openApp(page, url) {
  await page.goto(url, { waitUntil: "networkidle" });
  await quiet(page);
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
