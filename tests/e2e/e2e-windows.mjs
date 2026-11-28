// Windows shell: the custom title bar's window controls and the commands that
// only the macOS menu bar used to expose. Both suites skip on macOS (the same
// script runs in the full tier there, and the Windows CI job runs it for real
// Windows user agents against the browser mock).
// One suite alone: LUME_E2E_GREP=titlebar-controls node tests/e2e/e2e-windows.mjs
import * as harness from "./harness.mjs";

const { baseUrl: base, getBrowser, gotoApp, quiet, until } = harness;

/** The browser mock decides the shell from the user agent, as the app does. */
const isWindows = (page) => page.evaluate(() => /Windows/i.test(navigator.userAgent));

/**
 * LUME_E2E_UA lets a macOS machine run the same Windows shell checks the
 * Windows CI job runs (it uses the real runner user agent by default).
 */
const VIEWPORT = { width: 1280, height: 800 };
const pageOptions = () => {
  const userAgent = process.env.LUME_E2E_UA;
  return userAgent ? { ...VIEWPORT, userAgent } : { ...VIEWPORT };
};

function createStep(results) {
  return async function step(name, fn) {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log("PASS " + name);
    } catch (error) {
      results.push({ name, ok: false, error: String(error).split("\n")[0] });
      console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
    }
  };
}

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

const controlLog = (page) => page.evaluate(() => window.__LUME_WINDOW_CONTROLS__ ?? null);

const waitForActions = (page, expected) =>
  until(async () => {
    const state = await controlLog(page);
    assert(state && state.actions.join(",") === expected.join(","), "actions " + JSON.stringify(state?.actions ?? null));
  });

await harness.suite("titlebar-controls", async () => {
  const browser = await getBrowser();
  const page = await browser.newPage(pageOptions());
  const results = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push("pageerror: " + error));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push("console: " + message.text());
  });
  const step = createStep(results);

  await gotoApp(page, base + "/?scene=docs&lang=en");
  await quiet(page);

  if (!(await isWindows(page))) {
    console.log("SKIP titlebar-controls: not a Windows user agent");
    await browser.close();
    return;
  }

  await step("the title bar draws minimize, maximize and close in Windows order", async () => {
    const controls = page.locator(".titlebar__window-controls");
    await controls.waitFor({ timeout: 4000 });
    const order = await controls.locator("[data-window-control]").evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-window-control")),
    );
    assert(order.join(",") === "minimize,maximize,close", "button order " + order.join(","));
    assert((await page.locator('.titlebar__window-controls [data-window-control="minimize"]').count()) === 1, "minimize button");
    assert((await page.locator('.titlebar__window-controls [data-window-control="close"]').count()) === 1, "close button");
  });

  await step("the header is a Tauri drag region", async () => {
    const region = await page.locator("header.titlebar").getAttribute("data-tauri-drag-region");
    assert(region === "deep", "data-tauri-drag-region=" + region);
  });

  await step("minimize asks the window to minimize", async () => {
    await page.locator('[data-window-control="minimize"]').click();
    await waitForActions(page, ["minimize"]);
  });

  await step("maximize toggles to restore and back", async () => {
    await page.locator('[data-window-control="maximize"]').click();
    await until(async () => {
      assert((await page.locator('[data-window-control="restore"]').count()) === 1, "restore glyph not shown");
    });
    const label = await page.locator('[data-window-control="restore"]').getAttribute("aria-label");
    assert(label === "Restore down", "restore label " + label);
    await page.locator('[data-window-control="restore"]').click();
    await until(async () => {
      assert((await page.locator('[data-window-control="maximize"]').count()) === 1, "maximize glyph not shown");
    });
    await waitForActions(page, ["minimize", "toggle-maximize", "toggle-maximize"]);
  });

  await step("close asks the window to close (the close guard handles it)", async () => {
    await page.locator('[data-window-control="close"]').click();
    await waitForActions(page, ["minimize", "toggle-maximize", "toggle-maximize", "close"]);
  });

  await step("no page errors", () => {
    assert(errors.length === 0, errors.join(" | "));
  });

  await browser.close();
  const failed = results.filter((result) => !result.ok);
  console.log(results.length - failed.length + "/" + results.length + " passed");
  if (failed.length) harness.markFailed();
});

await harness.suite("menu-commands", async () => {
  const browser = await getBrowser();
  const page = await browser.newPage(pageOptions());
  const results = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push("pageerror: " + error));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push("console: " + message.text());
  });
  const step = createStep(results);

  await gotoApp(page, base + "/?scene=docs&lang=en");
  await quiet(page);

  if (!(await isWindows(page))) {
    console.log("SKIP menu-commands: not a Windows user agent");
    await browser.close();
    return;
  }

  const openPalette = async () => {
    await page.keyboard.press("Control+k");
    await page.locator(".palette__input").waitFor({ timeout: 4000 });
  };
  const findCommand = async (label) => {
    const input = page.locator(".palette__input");
    await input.fill(label);
    await until(async () => {
      const labels = await page.locator(".palette__item-label").evaluateAll((nodes) =>
        nodes.map((node) => (node.textContent ?? "").trim()),
      );
      assert(labels.includes(label), label + " not in " + JSON.stringify(labels.slice(0, 6)));
    }, { timeout: 3000 });
  };

  await step("the title bar shows PC shortcuts, not macOS glyphs", async () => {
    const text = await page.locator("header.titlebar").innerText();
    assert(!text.includes("⌘"), "macOS modifier glyph in the title bar: " + text);
    // The quick-open hint renders Ctrl+P through lib/platform.
    assert(text.includes("Ctrl+P"), "no Ctrl+P hint: " + text);
  });

  await step("commands that only the macOS menu had are in the palette", async () => {
    await openPalette();
    for (const label of ["Reopen Closed Tab", "Find…", "Undo", "Redo", "Zoom In Interface", "Actual Interface Size", "Quit Lume"]) {
      await findCommand(label);
    }
    await page.keyboard.press("Escape");
    await page.locator(".palette").waitFor({ state: "detached" });
  });

  await step("a palette entry runs the same handler as the native menu", async () => {
    await openPalette();
    await findCommand("Zoom In Interface");
    await page.locator(".palette__item", { hasText: "Zoom In Interface" }).first().click();
    await until(async () => {
      const zoom = await page.evaluate(() => Number(document.documentElement.dataset.uiZoom ?? "100"));
      assert(zoom === 110, "ui zoom " + zoom);
    });
    // Back to the default level so nothing later in the run inherits it.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("lume:menu", { detail: "zoom-reset" })));
    await until(async () => {
      const zoom = await page.evaluate(() => Number(document.documentElement.dataset.uiZoom ?? "100"));
      assert(zoom === 100, "ui zoom reset " + zoom);
    });
  });

  await step("no page errors", () => {
    assert(errors.length === 0, errors.join(" | "));
  });

  await browser.close();
  const failed = results.filter((result) => !result.ok);
  console.log(results.length - failed.length + "/" + results.length + " passed");
  if (failed.length) harness.markFailed();
});

harness.finish();
