// Interface zoom (⌘= / ⌘- / ⌘0, View menu, settings) and terminal font size.
// Suite 1 runs on the browser mock, where zoom falls back to CSS zoom on the
// root element. Suite 2 installs a minimal Tauri IPC mock so the native
// set_webview_zoom call and the real xterm terminal can be observed.
import { baseUrl, getBrowser, quiet, until } from "./harness.mjs";

const base = baseUrl;
const results = [];
const errors = [];
const browser = await getBrowser();

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    const line = String(error).split("\n")[0];
    results.push({ name, ok: false, error: line });
    console.log("FAIL " + name + " :: " + line);
  }
}

function watch(page, tag) {
  page.on("pageerror", (error) => errors.push(tag + ": " + String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(tag + ": " + message.text());
  });
}

const uiZoom = (page) =>
  page.evaluate(() => ({
    attr: document.documentElement.getAttribute("data-ui-zoom"),
    css: document.documentElement.style.zoom,
  }));

async function expectZoom(page, level) {
  await until(async () => {
    const state = await uiZoom(page);
    const css = level === 100 ? "" : String(level / 100);
    if (state.attr !== String(level) || state.css !== css) {
      throw new Error("expected " + level + "%, got " + JSON.stringify(state));
    }
  });
}

const press = (page, keys) => page.keyboard.press(keys);
const menu = (page, id) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("lume:menu", { detail })), id);

/* Suite 1: browser mock */
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
watch(page, "mock");
await page.goto(base + "/", { waitUntil: "networkidle" });
await page.waitForSelector(".app");
await quiet(page);

await step("⌘= / ⌘⇧= / ⌘- / ⌘0 step through the levels", async () => {
  await expectZoom(page, 100);
  await press(page, "ControlOrMeta+Equal");
  await expectZoom(page, 110);
  await until(async () => {
    const text = await page.locator(".zoom-indicator").textContent();
    if (text !== "110%") throw new Error("indicator shows " + text);
  });
  await press(page, "ControlOrMeta+Shift+Equal");
  await expectZoom(page, 125);
  await press(page, "ControlOrMeta+Minus");
  await expectZoom(page, 110);
  await press(page, "ControlOrMeta+0");
  await expectZoom(page, 100);
});

await step("zoom clamps at 150% and 80%", async () => {
  for (let index = 0; index < 7; index += 1) await press(page, "ControlOrMeta+Equal");
  await expectZoom(page, 150);
  for (let index = 0; index < 8; index += 1) await press(page, "ControlOrMeta+Minus");
  await expectZoom(page, 80);
});

await step("level persists in settings across reload", async () => {
  await press(page, "ControlOrMeta+0");
  await press(page, "ControlOrMeta+Equal");
  await press(page, "ControlOrMeta+Equal");
  await expectZoom(page, 125);
  // Let the debounced settings write land, then drop the boot cache so the
  // level after reload can only come from the persisted settings.
  await page.waitForTimeout(1200);
  await page.evaluate(() => localStorage.removeItem("lume.uiZoom"));
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".app");
  await expectZoom(page, 125);
  const cached = await page.evaluate(() => localStorage.getItem("lume.uiZoom"));
  if (cached !== "125") throw new Error("boot cache not refreshed: " + cached);
  await press(page, "ControlOrMeta+0");
  await expectZoom(page, 100);
});

await step("View menu items zoom the interface", async () => {
  await menu(page, "zoom-in");
  await expectZoom(page, 110);
  await menu(page, "zoom-out");
  await menu(page, "zoom-out");
  await expectZoom(page, 90);
  await menu(page, "zoom-reset");
  await expectZoom(page, 100);
});

await step("in the image viewer ⌘= zooms the image, not the interface", async () => {
  await menu(page, "zoom-reset");
  await expectZoom(page, 100);
  await press(page, "ControlOrMeta+P");
  // Quick Open focuses its input on a short timer; typing before that lands
  // on the body and is lost, so fill the input itself.
  await page.locator(".quickopen-input").fill("lume-cover");
  await until(async () => {
    const first = await page.locator(".quickopen-item-name").first().textContent();
    if (!first || !first.includes("lume-cover")) throw new Error("quick open shows " + first);
  });
  await page.keyboard.press("Enter");
  const stage = page.locator(".image-stage");
  await stage.waitFor();
  // Zoom only acts once the image has decoded; before that the stage still
  // claims the keys but nothing changes, so wait for the loaded image. In
  // WebKit the image is usually memory-cached by now, which is the case where
  // the viewer once missed its load event and kept the spinner.
  await page.locator(".image-canvas__img.is-loaded").waitFor({ timeout: 10000 });
  const label = page.locator(".image-zoom");
  const before = await label.textContent();
  await stage.focus();
  await until(async () => {
    const focused = await page.evaluate(() => document.activeElement?.classList.contains("image-stage"));
    if (!focused) throw new Error("image stage not focused");
  });
  await press(page, "ControlOrMeta+Equal");
  await until(async () => {
    const after = await label.textContent();
    if (after === before) throw new Error("image zoom unchanged at " + after);
  });
  await expectZoom(page, 100);
  await press(page, "ControlOrMeta+0");
  await expectZoom(page, 100);
  // The menu item still zooms the interface while the image has focus.
  await menu(page, "zoom-in");
  await expectZoom(page, 110);
  await menu(page, "zoom-reset");
  await expectZoom(page, 100);
});

await step("settings control sets and resets the level", async () => {
  await page.locator("body").click({ position: { x: 640, y: 780 } }).catch(() => undefined);
  await press(page, "ControlOrMeta+Comma");
  const control = page.locator("[data-ui-zoom-control]");
  await control.waitFor();
  await control.getByRole("tab", { name: "125%" }).click();
  await expectZoom(page, 125);
  const reset = control.locator("button").last();
  await reset.click();
  await expectZoom(page, 100);
  if (!(await reset.isDisabled())) throw new Error("reset stays enabled at 100%");
  await press(page, "Escape");
});

await context.close();

/* Suite 2: minimal Tauri IPC mock: native webview zoom + real xterm */
function installTauriMock() {
  const callbacks = new Map();
  const listeners = new Map();
  const invokes = [];
  let nextId = 1;
  const workspace = {
    id: "/mock/workspace", name: "workspace", path: "/mock/workspace", isGit: false,
    gitBranch: null, gitRoot: null, addedAt: Date.now(), lastOpenedAt: Date.now(), ignore: [], available: true,
  };
  const persisted = {
    settings: { theme: "ink", language: "en", terminalHeight: 260, terminalFontSize: 13, uiZoom: 100 },
    workspaces: [workspace],
    session: {
      activeWorkspaceId: workspace.id, tabs: [], activeTabByWorkspace: {}, expanded: {}, reading: {},
      sidebarView: "files", sidebarOpen: true, outlineOpen: false, terminalOpen: true,
    },
  };
  async function invoke(cmd, args) {
    const a = args || {};
    invokes.push({ cmd, args: a });
    switch (cmd) {
      case "state_load": return persisted;
      case "workspace_open": return workspace;
      case "fs_list_dir": case "fs_file_index": case "git_status": return [];
      case "terminal_create":
        return { id: "pty-" + nextId++, shell: "/bin/zsh", cwd: workspace.path, cols: a.cols, rows: a.rows };
      case "plugin:event|listen":
        if (!listeners.has(a.event)) listeners.set(a.event, []);
        listeners.get(a.event).push(a.handler);
        return a.handler;
      default: return undefined;
    }
  }
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    plugins: {},
    invoke,
    transformCallback(callback, once) {
      const id = nextId++;
      callbacks.set(id, (data) => { if (once) callbacks.delete(id); if (typeof callback === "function") callback(data); });
      return id;
    },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc(path) { return "lume://localhost" + path; },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener(_event, id) { callbacks.delete(id); } };
  window.__lumeZoomMock = { calls: (cmd) => invokes.filter((call) => call.cmd === cmd).map((call) => call.args) };
}

const tauriContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await tauriContext.addInitScript(installTauriMock);
const tauriPage = await tauriContext.newPage();
watch(tauriPage, "tauri");
await tauriPage.goto(base + "/", { waitUntil: "networkidle" });

const zoomCalls = () => tauriPage.evaluate(() => window.__lumeZoomMock.calls("plugin:webview|set_webview_zoom"));
const xtermFont = () =>
  tauriPage.evaluate(() => {
    const rows = document.querySelector(".terminal-session .xterm-rows");
    return rows ? getComputedStyle(rows).fontSize : null;
  });

await step("desktop build zooms through the native webview, not CSS", async () => {
  await tauriPage.waitForSelector(".app");
  await press(tauriPage, "ControlOrMeta+Equal");
  await until(async () => {
    const calls = await zoomCalls();
    const last = calls[calls.length - 1];
    if (!last || last.value !== 1.1 || last.label !== "main") throw new Error("calls " + JSON.stringify(calls));
  });
  const state = await uiZoom(tauriPage);
  if (state.attr !== "110" || state.css !== "") throw new Error("unexpected root state " + JSON.stringify(state));
  await press(tauriPage, "ControlOrMeta+0");
  await until(async () => {
    const calls = await zoomCalls();
    if (calls[calls.length - 1]?.value !== 1) throw new Error("not reset");
  });
});

await step("terminal font size setting changes the xterm font live", async () => {
  await tauriPage.waitForSelector(".terminal-session .xterm-rows", { timeout: 8000 });
  await until(async () => {
    const size = await xtermFont();
    if (size !== "13px") throw new Error("initial xterm font " + size);
  });
  await press(tauriPage, "ControlOrMeta+Comma");
  const stepper = tauriPage.getByRole("group", { name: "Terminal font size" });
  await stepper.waitFor();
  await stepper.getByRole("button", { name: "Increase" }).click();
  await stepper.getByRole("button", { name: "Increase" }).click();
  await until(async () => {
    const size = await xtermFont();
    if (size !== "15px") throw new Error("xterm font after +2: " + size);
  });
  await stepper.getByRole("button", { name: "Decrease" }).click();
  await until(async () => {
    const size = await xtermFont();
    if (size !== "14px") throw new Error("xterm font after -1: " + size);
  });
});

await tauriContext.close();
await browser.close();

const failures = results.filter((item) => !item.ok);
if (errors.length) console.log("page errors:\n  " + errors.join("\n  "));
console.log(results.length - failures.length + "/" + results.length + " zoom checks passed");
process.exitCode = failures.length || errors.length ? 1 : 0;
