// Cached text viewers (task-47) — browser mock coverage.
//
// Recently used code/Markdown viewers stay mounted: switching tabs must reuse
// the same CodeMirror instance and Markdown DOM, keep scroll/undo/selection,
// never show two visible editors, and still remount on an external reload.
// The suite also covers LRU eviction (cap 4), tab-close eviction, split view
// (both panes are cache hits), outline ownership with several Markdown viewers,
// hidden layers with no layout impact, 980 px and the Linen theme.
//
// Run with the shared dev server: node tests/e2e/e2e-viewer-cache.mjs
import { animationsDone, baseUrl, getBrowser, quiet, shot, until, gotoApp, resetApp, readingSaved } from "./harness.mjs";

const base = baseUrl;
const ATLAS = "/Users/demo/atlas";
const fileId = (rel) => "file:" + ATLAS + "/" + rel;

const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
});
const page = await context.newPage();
page.setDefaultTimeout(20000);
page.on("pageerror", (error) => errors.push("pageerror: " + error));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("console: " + message.text());
});

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
    await shot(page, { path: ".screenshots/viewer-cache-fail.png" }).catch(() => undefined);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function goto(path) {
  await gotoApp(page, base + path);
}

/** Deterministic scene: clear drafts/edits and rehydrate. */
async function reset(scene = "docs", theme = "ink", width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  const url = "/?scene=" + scene + "&theme=" + theme + "&lang=en";
  await resetApp(page, base + url, () => sessionStorage.clear());
  await page.locator("[data-rel]").first().waitFor();
  await quiet(page);
}

const row = (rel) => page.locator('[data-rel="' + rel + '"]').first();
const tab = (rel) => page.locator('.tabbar__tab[data-tab-id="' + fileId(rel) + '"]');
const layer = (rel) => page.locator('[data-viewer-cache-layer][data-cache-tab="' + fileId(rel) + '"]');
const layers = () => page.locator("[data-viewer-cache-layer]");
const primaryBody = () => page.locator(".app-viewer__pane--primary > .app-viewer__pane-body");
const secondaryBody = () => page.locator(".app-viewer__pane--secondary > .app-viewer__pane-body");
const menuItem = (label) => page.getByRole("menuitem", { name: label, exact: true });

/** Open a tree row as a kept (non-preview) tab so the preview slot cannot replace it. */
async function openPinned(rel) {
  const target = row(rel);
  await target.scrollIntoViewIfNeeded();
  await target.dblclick();
  await shown(rel);
}

async function activate(rel) {
  await tab(rel).scrollIntoViewIfNeeded();
  await tab(rel).click();
  await shown(rel);
}

// A tab is on screen once it is selected, its cache layer is visible and the
// viewer inside has finished rendering.
async function shown(rel) {
  await page.locator('.tabbar__tab[aria-selected="true"][data-tab-id="' + fileId(rel) + '"]').first().waitFor({ timeout: 8000 });
  await layer(rel).and(page.locator('[data-visible="true"]')).first().waitFor({ timeout: 8000 });
  await quiet(page, { idleMs: 150 });
  await animationsDone(page);
}

async function visibleEditors() {
  return page.evaluate(
    () => Array.from(document.querySelectorAll(".cm-editor")).filter((el) => el.getClientRects().length > 0).length,
  );
}

async function visibleMarkdown() {
  return page.evaluate(
    () => Array.from(document.querySelectorAll(".md-scroll")).filter((el) => el.getClientRects().length > 0).length,
  );
}

async function layerInfo(rel) {
  return layer(rel).evaluate((el) => ({
    display: getComputedStyle(el).display,
    visible: el.dataset.visible,
    pane: el.closest(".app-viewer__pane")?.dataset.pane ?? null,
    parent: el.parentElement?.className ?? "",
    inert: el.hasAttribute("inert"),
    ariaHidden: el.getAttribute("aria-hidden"),
    token: el.dataset.cacheToken,
  }));
}

async function outlineTexts() {
  return page.locator(".outline__text").allInnerTexts();
}

async function openToSide(rel) {
  await tab(rel).scrollIntoViewIfNeeded();
  await tab(rel).click({ button: "right" });
  await page.locator(".lm-menu").waitFor();
  await menuItem("Open to the Side").click();
  await page.locator(".app-viewer[data-split='true']").waitFor();
  await quiet(page, { idleMs: 150 });
  await animationsDone(page);
}

/* ------------------------------------------------------------------ */
/* 1. A text tab mounts a cached layer in the primary slot           */
/* ------------------------------------------------------------------ */
await reset();

await step("the initially open Markdown tab is a visible cached layer", async () => {
  assert((await layers().count()) === 1, "expected exactly one cached layer at boot");
  const info = await layerInfo("README.md");
  assert(info.visible === "true", "README layer is not visible");
  assert(info.pane === "primary", "README layer pane=" + info.pane);
  assert(info.display !== "none", "visible layer is display:none");
  assert(!info.inert, "visible layer is inert");
  assert((await primaryBody().locator("[data-viewer-cache-layer]").count()) === 1, "layer is not in the primary body");
});

await step("a second text tab becomes the visible layer; the old one parks hidden", async () => {
  await openPinned("src/main.rs");
  assert((await layers().count()) === 2, "expected two cached layers");
  const code = await layerInfo("src/main.rs");
  const md = await layerInfo("README.md");
  assert(code.visible === "true" && code.pane === "primary", "code layer should own the primary slot");
  assert(md.visible === "false", "README should be hidden after switching away");
  assert(md.display === "none", "hidden layer display=" + md.display);
  assert(md.pane === null, "hidden layer still inside a pane");
  assert(md.parent === "viewer-cache", "hidden layer parent=" + md.parent);
  assert(md.inert, "hidden layer must be inert");
  assert(md.ariaHidden === "true", "hidden layer must be aria-hidden");
  assert((await layers().count()) === 2, "duplicate layer rendered for one tab");
});

/* ------------------------------------------------------------------ */
/* 2. The same CodeMirror instance survives a tab round trip          */
/* ------------------------------------------------------------------ */
await step("switching tabs reuses the same CodeMirror instance", async () => {
  await page.evaluate(() => {
    window.__cm = document.querySelector(".app-viewer__pane--primary .cm-editor");
    window.__mdContent = document.querySelector('[data-cache-tab="' + "file:" + "/Users/demo/atlas/README.md" + '"] .md-content');
  });
  await activate("README.md");
  assert((await visibleEditors()) === 0, "a hidden code editor is still visible");
  assert((await visibleMarkdown()) === 1, "expected exactly one visible Markdown viewer");
  await activate("src/main.rs");
  const reused = await page.evaluate(() => ({
    same: window.__cm === document.querySelector(".app-viewer__pane--primary .cm-editor"),
    connected: window.__cm.isConnected,
    // The Markdown viewer is parked in the hidden pool while the code tab is
    // active, so compare it inside its own layer rather than the primary pane.
    sameMarkdown:
      window.__mdContent ===
      document.querySelector('[data-cache-tab="file:/Users/demo/atlas/README.md"] .md-content'),
    sameMarkdownConnected: window.__mdContent.isConnected,
  }));
  assert(reused.same, "CodeMirror was remounted on a tab switch");
  assert(reused.connected, "cached CodeMirror left the document");
  assert(reused.sameMarkdown, "Markdown DOM was rebuilt while hidden");
  assert(reused.sameMarkdownConnected, "hidden Markdown DOM left the document");
  assert((await visibleEditors()) === 1, "expected exactly one visible editor, visible=" + (await visibleEditors()));
  assert((await visibleMarkdown()) === 0, "hidden Markdown content is still visible");
});

/* ------------------------------------------------------------------ */
/* 3. Scroll position is preserved for code and Markdown              */
/* ------------------------------------------------------------------ */
await step("code scroll position survives a tab switch", async () => {
  await reset();
  await page.keyboard.press("Meta+p");
  await page.locator(".quickopen-input").waitFor();
  await page.locator(".quickopen-input").fill("inventory");
  await page.locator(".quickopen-item", { hasText: "inventory" }).first().waitFor();
  await page.keyboard.press("Enter");
  await shown("config/inventory.json");
  const scroller = page.locator(".app-viewer__pane--primary .cm-scroller").first();
  const before = await scroller.evaluate((el) => {
    el.scrollTop = 2000;
    el.dispatchEvent(new Event("scroll"));
    window.__scroller = el;
    return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
  });
  assert(before.max > 2000, "JSON file is too short for a scroll test: " + before.max);
  // The viewer saves its position on a 200 ms debounce; switch once it has.
  await readingSaved(page, "/config/inventory.json", before.top);
  await activate("README.md");
  await activate("config/inventory.json");
  const after = await page.evaluate(() => {
    const el = document.querySelector(".app-viewer__pane--primary .cm-scroller");
    return { same: window.__scroller === el, top: el?.scrollTop ?? -1 };
  });
  assert(after.same, "scroller was replaced on a tab switch");
  assert(Math.abs(after.top - before.top) <= 2, "code scroll lost: " + before.top + " -> " + after.top);
});

await step("Markdown reading position survives a tab switch", async () => {
  await activate("README.md");
  const before = await page.evaluate(() => {
    const el = document.querySelector(".app-viewer__pane--primary .md-scroll");
    el.scrollTop = 420;
    el.dispatchEvent(new Event("scroll"));
    window.__mdScroll = el;
    return el.scrollTop;
  });
  assert(before > 0, "Markdown document is not scrollable");
  // The viewer saves its position on a 280 ms debounce; switch once it has.
  await readingSaved(page, "/README.md", before);
  await activate("config/inventory.json");
  await activate("README.md");
  const after = await page.evaluate(() => {
    const el = document.querySelector(".app-viewer__pane--primary .md-scroll");
    return { same: window.__mdScroll === el, top: el?.scrollTop ?? -1 };
  });
  assert(after.same, "Markdown scroll surface was rebuilt");
  assert(Math.abs(after.top - before) <= 2, "Markdown scroll lost: " + before + " -> " + after.top);
});

/* ------------------------------------------------------------------ */
/* 4. Undo history and unsaved text survive a switch                  */
/* ------------------------------------------------------------------ */
await step("undo history and unsaved text survive a tab switch", async () => {
  await reset();
  await openPinned("src/main.rs");
  const editor = page.locator(".app-viewer__pane--primary .cm-content").first();
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("// cache-undo-marker");
  await page.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 });
  await activate("README.md");
  await activate("src/main.rs");
  const text = await page.locator(".app-viewer__pane--primary .cm-content").innerText();
  assert(text.includes("cache-undo-marker"), "unsaved edit was lost on a tab switch");
  assert((await page.locator(".tabbar__dirty").count()) === 1, "dirty state was lost on a tab switch");
  await page.locator(".app-viewer__pane--primary .cm-content").click();
  await page.keyboard.press("Meta+z");
  await until(async () => {
    const undone = await page.locator(".app-viewer__pane--primary .cm-content").innerText();
    assert(!undone.includes("cache-undo-marker"), "undo history was lost on a tab switch");
  });
  if (await page.locator(".tabbar__dirty").count()) {
    await page.evaluate(() => {
      const button = document.querySelector('.tabbar__tab[aria-selected="true"] .tabbar__close');
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    page.once("dialog", (dialog) => void dialog.accept());
    await quiet(page, { idleMs: 150 });
  }
});

/* ------------------------------------------------------------------ */
/* 5. External reload still remounts (reloadToken key)                */
/* ------------------------------------------------------------------ */
await step("an external file change remounts the cached viewer", async () => {
  await reset();
  await openPinned("src/main.rs");
  const before = await page.evaluate(() => {
    window.__cmBefore = document.querySelector(".app-viewer__pane--primary .cm-editor");
    window.__layerBefore = document.querySelector('[data-viewer-cache-layer][data-visible="true"]');
    return window.__layerBefore.dataset.cacheToken;
  });
  await page.evaluate(() => {
    // Another program saved the file (a batch for the version the tab read is ignored).
    window.__lumeMockTouch?.("/Users/demo/atlas/src/main.rs");
    window.dispatchEvent(
      new CustomEvent("lume:fs-change", {
        detail: { workspace: "/Users/demo/atlas", paths: ["src/main.rs"], kind: "modified" },
      }),
    );
  });
  // The watcher debounces before it remounts; wait for the token to advance.
  await page.waitForFunction(
    (token) => Number(document.querySelector('[data-viewer-cache-layer][data-visible="true"]')?.dataset.cacheToken ?? 0) > Number(token),
    before,
    { timeout: 8000 },
  ).catch(() => {});
  await quiet(page, { idleMs: 150 });
  const after = await page.evaluate(() => {
    const el = document.querySelector(".app-viewer__pane--primary .cm-editor");
    const layerEl = document.querySelector('[data-viewer-cache-layer][data-visible="true"]');
    return {
      changed: window.__cmBefore !== el,
      oldGone: !window.__cmBefore.isConnected,
      sameLayer: window.__layerBefore === layerEl,
      token: layerEl?.dataset.cacheToken ?? "",
    };
  });
  assert(after.changed, "external reload did not remount the viewer");
  assert(after.oldGone, "stale editor stayed in the document");
  assert(after.sameLayer, "the layer container was recreated instead of remounted");
  assert(Number(after.token) > Number(before), "reloadToken did not advance: " + before + " -> " + after.token);
});

/* ------------------------------------------------------------------ */
/* 6. Closing a tab evicts its layer                                  */
/* ------------------------------------------------------------------ */
await step("closing a tab evicts its cached viewer", async () => {
  await reset();
  await openPinned("src/main.rs");
  assert((await layers().count()) === 2, "setup: expected two cached layers");
  await tab("README.md").locator(".tabbar__close").click();
  await until(async () => assert((await layers().count()) === 1, "layer survived its tab close"));
  assert((await layer("README.md").count()) === 0, "closed tab still has a cached layer");
  assert((await page.locator(".md-scroll").count()) === 0, "closed Markdown DOM survived the eviction");
});

/* ------------------------------------------------------------------ */
/* 7. LRU cap: four viewers, oldest hidden evicted                    */
/* ------------------------------------------------------------------ */
await step("the cache keeps four viewers and evicts the oldest hidden one", async () => {
  await reset();
  for (const rel of ["src/main.rs", "package.json", ".gitignore", "CHANGELOG.md"]) await openPinned(rel);
  assert((await layers().count()) === 4, "cache cap not enforced: " + (await layers().count()));
  assert((await layer("README.md").count()) === 0, "oldest hidden viewer was not evicted");
  assert((await layer("CHANGELOG.md").count()) === 1, "active viewer missing from the cache");
  assert((await layerInfo("CHANGELOG.md")).visible === "true", "active viewer is not the visible layer");
});

/* ------------------------------------------------------------------ */
/* 8. Hidden layers do not affect layout or scrollbars                */
/* ------------------------------------------------------------------ */
await step("hidden layers do not affect the pane layout or page scrollbars", async () => {
  const read = () =>
    page.evaluate(() => {
      const body = document.querySelector(".app-viewer__pane--primary > .app-viewer__pane-body");
      const viewer = document.querySelector(".app-viewer");
      return {
        height: Math.round(body.getBoundingClientRect().height),
        width: Math.round(body.getBoundingClientRect().width),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        pageScrollHeight: document.documentElement.scrollHeight,
        paneScrollerOverflow: viewer.scrollWidth - viewer.clientWidth,
        hiddenLayers: document.querySelectorAll('[data-viewer-cache-layer][data-visible="false"]').length,
      };
    });
  // Add a fifth text tab: the cap evicts one viewer, so the count itself stays
  // put — what matters is that hidden layers never move the pane or the page.
  const before = await read();
  await openPinned("package.json").catch(() => undefined);
  await openPinned("docs/architecture.md").catch(() => undefined);
  const after = await read();
  assert(after.hiddenLayers >= 1, "setup: no hidden layer to measure");
  assert(after.height === before.height, "pane height changed with hidden layers: " + before.height + " -> " + after.height);
  assert(after.width === before.width, "pane width changed with hidden layers: " + before.width + " -> " + after.width);
  assert(after.scrollWidth <= after.innerWidth, "hidden layers caused horizontal page overflow");
  assert(
    after.pageScrollHeight <= before.pageScrollHeight,
    "hidden layers grew the page scroll height: " + before.pageScrollHeight + " -> " + after.pageScrollHeight,
  );
  assert(!(after.paneScrollerOverflow > 0), "hidden layers caused viewer overflow");
});

/* ------------------------------------------------------------------ */
/* 9. Split view: both panes are cache hits                           */
/* ------------------------------------------------------------------ */
await step("split view caches both panes and keeps them across switches", async () => {
  await reset();
  await openPinned("src/main.rs");
  await openToSide("README.md");
  assert((await page.locator(".app-viewer").getAttribute("data-split")) === "true", "split did not open");
  assert((await page.locator(".app-viewer__pane").count()) === 2, "expected two panes");
  assert((await primaryBody().locator("[data-visible='true']").count()) === 1, "primary pane has no visible layer");
  assert((await secondaryBody().locator("[data-visible='true']").count()) === 1, "secondary pane has no visible layer");
  assert((await page.locator(".app-viewer__pane--secondary .md-scroll").count()) === 1, "secondary Markdown viewer missing");
  assert((await page.locator(".app-viewer__pane--primary .cm-editor").count()) === 1, "primary code editor missing");
  const ids = await page.evaluate(() => ({
    primary: document.querySelector(".app-viewer__pane--primary")?.dataset.tabId,
    secondary: document.querySelector(".app-viewer__pane--secondary")?.dataset.tabId,
  }));
  assert(ids.primary !== ids.secondary, "the same tab occupies both panes");
  await page.evaluate(() => {
    window.__cmSplit = document.querySelector(".app-viewer__pane--primary .cm-editor");
    window.__mdSplit = document.querySelector(".app-viewer__pane--secondary .md-scroll");
  });

  // Switch the primary tab while the secondary stays put.
  await openPinned("package.json");
  assert((await page.locator(".app-viewer").getAttribute("data-split")) === "true", "opening a file closed the split");
  const kept = await page.evaluate(() => window.__mdSplit === document.querySelector(".app-viewer__pane--secondary .md-scroll"));
  assert(kept, "the secondary viewer was remounted by a primary tab switch");

  await activate("src/main.rs");
  const restored = await page.evaluate(() => ({
    cm: window.__cmSplit === document.querySelector(".app-viewer__pane--primary .cm-editor"),
    md: window.__mdSplit === document.querySelector(".app-viewer__pane--secondary .md-scroll"),
  }));
  assert(restored.cm, "primary viewer was remounted after coming back");
  assert(restored.md, "secondary viewer was remounted by primary switches");

  // Swap: both viewers move panes without remounting.
  await page.locator('.split-pane__actions button[aria-label="Swap with main pane"]').click();
  await until(async () => {
    const swapped = await page.evaluate(() => ({
      cm: window.__cmSplit === document.querySelector(".app-viewer__pane--secondary .cm-editor"),
      md: window.__mdSplit === document.querySelector(".app-viewer__pane--primary .md-scroll"),
    }));
    assert(swapped.cm, "swap remounted the code viewer");
    assert(swapped.md, "swap remounted the Markdown viewer");
  });
  await shot(page, { path: ".screenshots/viewer-cache-split-ink.png" });
});

await step("switching primary tabs keeps exactly two visible cached layers", async () => {
  assert((await page.locator("[data-viewer-cache-layer][data-visible='true']").count()) === 2, "visible layer count is not two");
  await activate("README.md");
  const visible = await page.evaluate(() => ({
    layers: Array.from(document.querySelectorAll("[data-viewer-cache-layer][data-visible='true']")).map((el) => el.closest(".app-viewer__pane")?.dataset.pane),
    visibleEditors: Array.from(document.querySelectorAll(".cm-editor")).filter((el) => el.getClientRects().length > 0).length,
    visibleMarkdown: Array.from(document.querySelectorAll(".md-scroll")).filter((el) => el.getClientRects().length > 0).length,
  }));
  assert(visible.layers.length === 2, "expected two visible layers, got " + JSON.stringify(visible.layers));
  assert(visible.visibleEditors <= 1, "more than one visible editor: " + visible.visibleEditors);
  assert(visible.visibleMarkdown <= 2, "too many visible Markdown viewers: " + visible.visibleMarkdown);
});

await step("closing the split parks the secondary viewer in the hidden pool", async () => {
  await page.locator('.split-pane__actions button[aria-label="Close split view"]').click();
  await until(async () =>
    assert((await page.locator(".app-viewer").getAttribute("data-split")) === "false", "split did not close"),
  );
  await quiet(page, { idleMs: 150 });
  assert((await page.locator(".app-viewer__pane").count()) === 1, "pane survived closing the split");
  // README stayed active in the primary pane; the old secondary (main.rs) is
  // now a hidden cache entry rather than an unmounted viewer.
  const info = await layerInfo("src/main.rs");
  assert(info.visible === "false", "secondary layer did not return to the pool: " + JSON.stringify(info));
  assert(info.display === "none", "parked layer is visible");
  assert(info.inert, "parked layer is not inert");
});

/* ------------------------------------------------------------------ */
/* 10. Outline ownership with three cached Markdown viewers           */
/* ------------------------------------------------------------------ */
await step("only the focused cached Markdown viewer publishes the outline", async () => {
  await reset();
  await openPinned("docs/architecture.md");
  await openPinned("CHANGELOG.md");
  await openToSide("README.md");
  assert((await layers().count()) === 3, "expected three cached Markdown viewers");
  // Focus the secondary README pane: the outline shows README's headings.
  await page.locator(".app-viewer__pane--secondary .split-pane__header").click();
  let texts = [];
  await until(async () => {
    assert((await page.locator(".app-viewer").getAttribute("data-focused-pane")) === "secondary", "focus did not move");
    texts = await outlineTexts();
    assert(texts[0] === "Lume", "secondary README did not own the outline: " + texts.slice(0, 3).join(" | "));
  });
  // Focus the primary CHANGELOG viewer: its headings replace README's.
  await page.locator(".app-viewer__pane--primary .md-meta").click();
  await until(async () => {
    assert((await page.locator(".app-viewer").getAttribute("data-focused-pane")) === "primary", "focus did not return");
    texts = await outlineTexts();
    assert(texts[0] === "Changelog", "primary CHANGELOG did not own the outline: " + texts.slice(0, 3).join(" | "));
  });
  // A hidden Markdown tab (architecture.md) must not publish its headings.
  await activate("docs/architecture.md");
  await until(async () => {
    texts = await outlineTexts();
    assert(texts[0] === "Architecture", "hidden/focused outline mismatch: " + texts.slice(0, 3).join(" | "));
  });
  assert(!texts.includes("Changelog"), "a hidden CHANGELOG viewer kept its outline: " + texts.slice(0, 4).join(" | "));
});

/* ------------------------------------------------------------------ */
/* 11. 980 px layout with the cache                                   */
/* ------------------------------------------------------------------ */
await step("the cached viewers stay inside a 980 px split without overflow", async () => {
  await reset();
  await openPinned("src/main.rs");
  await openToSide("README.md");
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => checkLayout980());
  await shot(page, { path: ".screenshots/viewer-cache-980-ink.png" });
});

async function checkLayout980() {
  const layout = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    primary: Math.round(document.querySelector(".app-viewer__pane--primary").getBoundingClientRect().width),
    secondary: Math.round(document.querySelector(".app-viewer__pane--secondary").getBoundingClientRect().width),
    visibleLayers: document.querySelectorAll("[data-viewer-cache-layer][data-visible='true']").length,
    hiddenLayers: document.querySelectorAll("[data-viewer-cache-layer][data-visible='false']").length,
  }));
  assert(layout.scrollWidth <= layout.innerWidth, "horizontal overflow at 980: " + JSON.stringify(layout));
  assert(layout.primary > 250 && layout.secondary > 250, "panes too narrow: " + JSON.stringify(layout));
  assert(layout.visibleLayers === 2, "expected two visible layers at 980");
}

/* ------------------------------------------------------------------ */
/* 12. Linen theme screenshot                                         */
/* ------------------------------------------------------------------ */
await step("cached readers render in the Linen theme", async () => {
  await reset("docs", "linen", 1440, 900);
  await openPinned("src/main.rs");
  await activate("README.md");
  assert((await page.locator(".app-viewer__pane--primary .md-scroll").count()) === 1, "Linen Markdown viewer missing");
  await shot(page, { path: ".screenshots/viewer-cache-linen.png" });
});

/* ------------------------------------------------------------------ */
/* Report                                                             */
/* ------------------------------------------------------------------ */
const failed = results.filter((result) => !result.ok);
console.log("");
console.log("passed " + (results.length - failed.length) + "/" + results.length);
if (failed.length > 0) for (const failure of failed) console.log("FAILED: " + failure.name + " :: " + failure.error);
if (errors.length > 0) {
  console.log("console/page errors:");
  for (const error of errors) console.log("  " + error);
}
await browser.close();
process.exit(failed.length === 0 && errors.length === 0 ? 0 : 1);
