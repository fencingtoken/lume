// Settings: the settings dialog, interface text size and interface zoom.
// Each suite is one former script with its own context; run one alone with
// LUME_E2E_GREP=<suite> node tests/e2e/e2e-settings.mjs or node tests/e2e/run-all.mjs <suite>.
import * as harness from "./harness.mjs";

// Settings dialog: group order, search keywords, keyboard control of the
// segmented controls, hint descriptions, the Follow system thumbnail, reset
// keeping the language, and loading settings saved by older builds.
await harness.suite("settings", async () => {
const { appStore, baseUrl, getBrowser, openApp, quiet, shot, until } = harness;
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
const page = await context.newPage();
page.on("pageerror", (error) => errors.push("pageerror: " + error));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("console: " + message.text());
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}

const modal = page.locator(".settings-modal");
const search = page.locator(".settings-search__field input");

async function openSettings() {
  await appStore(page, "s.setSettingsOpen(true)");
  await modal.waitFor({ timeout: 4000 });
  await quiet(page, { idleMs: 120 });
}

async function closeSettings() {
  await appStore(page, "s.setSettingsOpen(false)");
  await modal.waitFor({ state: "detached", timeout: 4000 }).catch(() => {});
}

async function rowLabels() {
  return page.locator(".settings-section__body .settings-row__label").allInnerTexts();
}

await openApp(page, baseUrl + "/?scene=docs&theme=linen&lang=zh");

await step("groups follow the agreed order and the read-only slogan is gone", async () => {
  await openSettings();
  const nav = await page.locator(".settings-nav__item").allInnerTexts();
  assert(nav.join("|") === "外观|代码|阅读|编辑|终端|文件与搜索|关于", "nav=" + nav.join("|"));
  const labels = await page.locator('[data-settings-section="appearance"] .settings-row__label').allInnerTexts();
  assert(
    labels.join("|") === "主题|界面文字大小|界面缩放|语言|多行标签页|面板不透明度|减少动效",
    "appearance=" + labels.join("|"),
  );
  const code = await page.locator('[data-settings-section="code"] .settings-row__label').allInnerTexts();
  assert(code.join("|") === "代码字号|代码字体|长行自动换行|显示行号", "code=" + code.join("|"));
  const editing = await page.locator('[data-settings-section="editing"] .settings-row__label').allInnerTexts();
  assert(editing.join("|") === "启用文本编辑|Markdown 默认视图|Markdown 编辑样式", "editing=" + editing.join("|"));
  const text = await modal.innerText();
  assert(!text.includes("阅览室"), "slogan still shown");
  assert(!/版本 [\d.]+ · 只读/.test(text), "about card still says read-only");
  assert((await page.locator(".settings-note").count()) === 0, "settings-note still rendered");
});
await shot(page.locator(".lm-modal"), { path: ".screenshots/e2e-settings-groups.png" });

await step("common words find the matching setting", async () => {
  const cases = [
    ["高度", "默认高度"],
    ["暗色", "主题"],
    ["表格", "长内容自动换行"],
    ["目录", "显示文档大纲"],
    ["动画", "减少动效"],
    ["源码", "Markdown 编辑样式"],
    ["gitignore", "忽略的文件和文件夹"],
    ["监听", "外部修改自动刷新"],
    ["animation", "减少动效"],
    ["toc", "显示文档大纲"],
  ];
  for (const [query, expected] of cases) {
    await search.fill(query);
    await until(async () => {
      const labels = await rowLabels();
      assert(labels.includes(expected), query + " -> " + labels.join(" / "));
    });
  }
  await search.fill("只读 阅览室");
  await until(async () => assert((await page.locator(".settings-empty").count()) === 1, "slogan still searchable"));
  await search.fill("");
});

await step("segmented controls: one tab stop, arrows and Home/End move the selection", async () => {
  const group = page.locator("[data-ui-zoom-control] [role=tablist]");
  assert((await group.getAttribute("aria-label")) === "界面缩放", "zoom tablist has no aria-label");
  const stops = await group.locator('[role=tab][tabindex="0"]').count();
  assert(stops === 1, "tab stops=" + stops);
  await group.locator('[role=tab][aria-selected="true"]').focus();
  await page.keyboard.press("ArrowRight");
  await until(async () => assert((await appStore(page, "return s.settings.uiZoom")) === 110, "ArrowRight did not select 110"));
  const focused = await page.evaluate(() => document.activeElement?.textContent);
  assert(focused === "110%", "focus did not follow selection: " + focused);
  await page.keyboard.press("End");
  await until(async () => assert((await appStore(page, "return s.settings.uiZoom")) === 150, "End did not select 150"));
  await page.keyboard.press("ArrowRight");
  await until(async () => assert((await appStore(page, "return s.settings.uiZoom")) === 80, "ArrowRight did not wrap to 80"));
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowLeft");
  await until(async () => assert((await appStore(page, "return s.settings.uiZoom")) === 150, "ArrowLeft did not wrap to 150"));
  await appStore(page, "s.updateSettings({ uiZoom: 100 })");
});

await step("hints describe their controls", async () => {
  const toggle = page.locator(".settings-row", { hasText: "启用文本编辑" }).locator("button[role=switch]");
  const id = await toggle.getAttribute("aria-describedby");
  assert(id, "switch has no aria-describedby");
  const hint = await page.locator("#" + id).innerText();
  assert(hint.includes("⌘S"), "hint=" + hint);
  const slider = page.locator(".settings-slider__input");
  const sliderHint = await page.locator("#" + (await slider.getAttribute("aria-describedby"))).innerText();
  assert(sliderHint.includes("透明"), "slider hint=" + sliderHint);
});

await step("Follow system thumbnail shows the paired themes", async () => {
  await appStore(page, 's.updateSettings({ theme: "system", systemLightTheme: "paper", systemDarkTheme: "ink" })');
  const halves = page.locator('.theme-card[data-theme="system"] .theme-card__half');
  await until(async () => {
    const themes = await halves.evaluateAll((nodes) => nodes.map((node) => node.dataset.previewTheme));
    assert(themes.join(",") === "paper,ink", "halves=" + themes.join(","));
  });
  const colors = await halves.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor));
  assert(colors[0] === "rgb(244, 239, 230)" && colors[1] === "rgb(14, 16, 21)", "colors=" + colors.join(","));
  await appStore(page, 's.updateSettings({ systemLightTheme: "linen", systemDarkTheme: "slate" })');
  await until(async () => {
    const themes = await halves.evaluateAll((nodes) => nodes.map((node) => node.dataset.previewTheme));
    assert(themes.join(",") === "linen,slate", "halves after change=" + themes.join(","));
  });
  const desc = page.locator('.theme-card[data-theme="system"] .theme-card__desc');
  const clipped = await desc.evaluate((node) => node.scrollHeight > node.clientHeight + 1);
  assert(!clipped, "Follow system description is clipped");
  await appStore(page, 's.updateSettings({ theme: "linen" })');
});

await step("restore defaults keeps the language and resets everything else", async () => {
  await appStore(
    page,
    's.updateSettings({ language: "en", editableText: false, ignorePatterns: ["only-this"], codeFontSize: 18, docTableWrap: false, terminalHeight: 400 })',
  );
  page.once("dialog", (dialog) => {
    if (!dialog.message().includes("except language")) errors.push("confirm text=" + dialog.message());
    void dialog.accept();
  });
  await page.locator(".settings-about__footer button", { hasText: "Restore default settings" }).click();
  await until(async () => {
    const state = await appStore(page, "return s.settings");
    assert(state.language === "en", "language=" + state.language);
    assert(state.editableText === true, "editableText=" + state.editableText);
    assert(state.codeFontSize === 13 && state.docTableWrap === true && state.terminalHeight === 260, "not reset");
    assert(!state.ignorePatterns.includes("only-this"), "ignore list not reset");
  });
  await appStore(page, 's.updateSettings({ language: "zh" })');
});

await step("settings saved by older builds load unchanged", async () => {
  const out = await page.evaluate(async () => {
    const entry = performance.getEntriesByType("resource").map((e) => e.name).find((n) => n.includes("/src/store/persistence.ts"));
    const defaultsEntry = performance.getEntriesByType("resource").map((e) => e.name).find((n) => n.includes("/src/lib/defaults.ts"));
    const { sanitizeSettings } = await import(entry ?? "/src/store/persistence.ts");
    const { DEFAULT_SETTINGS } = await import(defaultsEntry ?? "/src/lib/defaults.ts");
    // A pre-editing settings object: no editableText, Markdown or zoom fields.
    const legacy = {
      theme: "ink", language: "en", codeFontSize: 15, codeFontFamily: "menlo", docFontSize: 18, wordWrap: true,
      lineNumbers: false, docWidth: "wide", showOutline: false, sidebarWidth: 320, outlineWidth: 250,
      ignorePatterns: ["vendor"], showIgnored: true, reduceMotion: true, terminalHeight: 300, materialOpacity: 0.6,
      tabBarMode: "wrap", autoRefresh: false,
    };
    const loaded = sanitizeSettings({ ...DEFAULT_SETTINGS, ...legacy });
    const damaged = sanitizeSettings({ ...DEFAULT_SETTINGS, wordWrap: "yes", terminalHeight: 9999, autoRefresh: null });
    return { loaded, damaged, defaults: DEFAULT_SETTINGS };
  });
  for (const [key, value] of Object.entries({
    theme: "ink", language: "en", codeFontSize: 15, codeFontFamily: "menlo", docFontSize: 18, wordWrap: true,
    lineNumbers: false, docWidth: "wide", showOutline: false, showIgnored: true, reduceMotion: true,
    terminalHeight: 300, materialOpacity: 0.6, tabBarMode: "wrap", autoRefresh: false,
  })) {
    assert(JSON.stringify(out.loaded[key]) === JSON.stringify(value), key + "=" + JSON.stringify(out.loaded[key]));
  }
  assert(out.loaded.editableText === out.defaults.editableText, "editableText default not applied");
  assert(out.loaded.markdownDefaultMode === "preview" && out.loaded.uiZoom === 100, "new fields not defaulted");
  assert(out.damaged.wordWrap === out.defaults.wordWrap, "bad boolean kept");
  assert(out.damaged.autoRefresh === out.defaults.autoRefresh, "null boolean kept");
  assert(out.damaged.terminalHeight === 620, "terminalHeight not clamped: " + out.damaged.terminalHeight);
});

await closeSettings();
console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await context.close();
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

// Interface text size (Settings > Appearance): Small / Standard / Large set
// data-ui-text-size on the root, which rescales the --fs-* tokens and the row
// heights derived from them. Standard sets nothing. Runs on the browser mock.
await harness.suite("ui-text-size", async () => {
const { baseUrl, getBrowser, quiet, until, gotoApp, reloadApp, persisted } = harness;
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
// Records the attribute when the app first renders into #root (boot order check).
await context.addInitScript(() => {
  new MutationObserver((_, observer) => {
    const root = document.getElementById("root");
    if (root && root.childElementCount > 0) {
      window.__lumeFirstRenderTextSize = document.documentElement.getAttribute("data-ui-text-size");
      observer.disconnect();
    }
  }).observe(document, { childList: true, subtree: true });
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
await gotoApp(page, baseUrl + "/?bigtree=1&lang=en&theme=ink");
await page.waitForSelector(".explorer-tree [data-rel]");
await quiet(page);

const metrics = () =>
  page.evaluate(() => {
    const css = getComputedStyle(document.documentElement);
    const height = (selector) => document.querySelector(selector)?.getBoundingClientRect().height ?? null;
    return {
      attr: document.documentElement.getAttribute("data-ui-text-size"),
      fs13: css.getPropertyValue("--fs-13").trim(),
      fs11: css.getPropertyValue("--fs-11").trim(),
      treeRowH: css.getPropertyValue("--tree-row-h").trim(),
      row: height(".explorer-tree [data-rel]"),
      statusbar: height(".statusbar"),
      tab: height(".tabbar__tab"),
      cached: localStorage.getItem("lume.uiTextSize"),
    };
  });

const scroller = ".explorer-tree";
const topRow = () =>
  page.evaluate((selector) => {
    const tree = document.querySelector(selector);
    const top = tree.getBoundingClientRect().top;
    const rows = Array.from(tree.querySelectorAll("[data-rel]")).filter((row) => !row.classList.contains("is-leaving"));
    let best = null;
    for (const row of rows) {
      const box = row.getBoundingClientRect();
      if (box.bottom > top + 1 && (!best || box.top < best.top)) best = { rel: row.getAttribute("data-rel"), top: box.top - top };
    }
    return best;
  }, scroller);

async function choose(size) {
  await page.keyboard.press("ControlOrMeta+Comma");
  const control = page.locator("[data-ui-text-size-control]");
  await control.waitFor();
  await control.getByRole("tab", { name: size }).click();
  await page.keyboard.press("Escape");
  await page.locator("[data-ui-text-size-control]").waitFor({ state: "detached" });
}

async function expectSize(expected) {
  return until(async () => {
    const value = await metrics();
    for (const [key, want] of Object.entries(expected)) {
      assert(value[key] === want, key + " expected " + JSON.stringify(want) + ", got " + JSON.stringify(value));
    }
    return value;
  });
}

await step("Standard is the default and sets no attribute", async () => {
  await expectSize({ attr: null, fs13: "13px", fs11: "11px", treeRowH: "30px", row: 30, statusbar: 26, tab: 28, cached: null });
});

await step("Large rescales tokens and fixed rows; the tree keeps its scroll anchor", async () => {
  await page.locator(scroller).evaluate((tree) => (tree.scrollTop = 30 * 120));
  await until(async () => assert((await topRow())?.top <= 0, "tree did not scroll"));
  const before = await topRow();
  await choose("Large");
  await expectSize({ attr: "large", fs13: "14px", fs11: "12px", treeRowH: "32px", row: 32, statusbar: 28, tab: 30, cached: "large" });
  const after = await until(async () => {
    const value = await topRow();
    assert(value?.rel === before.rel, "top row moved: " + JSON.stringify(before) + " -> " + JSON.stringify(value));
    return value;
  });
  assert(Math.abs(after.top / 32 - before.top / 30) < 0.1, "anchor offset drifted: " + before.top + " -> " + after.top);
});

await step("Small rescales down and single-line rows do not clip", async () => {
  await choose("Small");
  await expectSize({ attr: "small", fs13: "12px", fs11: "10px", treeRowH: "28px", row: 28, statusbar: 24, tab: 26, cached: "small" });
  const clipped = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".explorer-tree [data-rel], .tabbar__tab, .statusbar"))
      .filter((el) => el.scrollHeight > el.clientHeight + 1)
      .map((el) => el.className),
  );
  assert(clipped.length === 0, "clipped rows: " + clipped.slice(0, 5).join(" | "));
});

await step("the size persists and applies before the first render", async () => {
  await persisted(page);
  await reloadApp(page);
  await page.waitForSelector(".explorer-tree [data-rel]");
  await expectSize({ attr: "small", row: 28 });
  const first = await page.evaluate(() => window.__lumeFirstRenderTextSize);
  assert(first === "small", "first render saw " + JSON.stringify(first));
});

await step("back to Standard removes the attribute and the cache", async () => {
  await choose("Standard");
  await expectSize({ attr: null, fs13: "13px", treeRowH: "30px", row: 30, statusbar: 26, tab: 28, cached: null });
});

await context.close();
await browser.close();

const failed = results.filter((result) => !result.ok);
if (errors.length) console.log("page errors:\n  " + errors.slice(0, 8).join("\n  "));
console.log(results.length - failed.length + "/" + results.length + " passed");
if (failed.length || errors.length) harness.markFailed();
});

// Interface zoom (⌘= / ⌘- / ⌘0, View menu, settings) and terminal font size.
// Suite 1 runs on the browser mock, where zoom falls back to CSS zoom on the
// root element. Suite 2 installs a minimal Tauri IPC mock so the native
// set_webview_zoom call and the real xterm terminal can be observed.
await harness.suite("zoom", async () => {
const { baseUrl, getBrowser, quiet, until, gotoApp, reloadApp, persisted } = harness;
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
await gotoApp(page, base + "/");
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
  await persisted(page);
  await page.evaluate(() => localStorage.removeItem("lume.uiZoom"));
  await reloadApp(page);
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
await gotoApp(tauriPage, base + "/");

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
if (failures.length || errors.length) harness.markFailed();
});

harness.finish();
