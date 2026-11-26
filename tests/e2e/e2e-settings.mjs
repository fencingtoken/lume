// Settings dialog: group order, search keywords, keyboard control of the
// segmented controls, hint descriptions, the Follow system thumbnail, reset
// keeping the language, and loading settings saved by older builds.
import { appStore, baseUrl, getBrowser, openApp, quiet, shot, until } from "./harness.mjs";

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
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
