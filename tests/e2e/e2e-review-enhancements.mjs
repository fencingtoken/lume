import * as harness from "./harness.mjs";

await harness.suite("review-enhancements", async () => {
  const { appStore, baseUrl, getBrowser, gotoApp, quiet, revealCodeToolbar, until } = harness;
  const ATLAS = "/Users/demo/atlas";
  const results = [];
  const errors = [];

  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push("pageerror: " + error));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push("console: " + msg.text());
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

  await step("rendered Markdown supports Cmd+F floating find card", async () => {
    await gotoApp(page, baseUrl + "/?theme=ink&lang=en");
    await page.locator(".md-content").first().waitFor({ timeout: 10000 });
    await quiet(page, { idleMs: 120 });
    await page.keyboard.press("Meta+f");
    const findCard = page.locator(".md-viewer [data-floating-find]");
    await findCard.waitFor({ state: "visible", timeout: 5000 });
    await findCard.locator('input[name="search"]').fill("Lume");
    await until(async () => {
      const countText = (await findCard.locator(".cm-search-count").innerText()).trim();
      assert(/^1\/\d+/.test(countText), "expected match count, got: " + countText);
    });
    await page.keyboard.press("Escape");
    await findCard.waitFor({ state: "hidden", timeout: 4000 });
  });

  await step("Markdown image opens in-place lightbox and Mermaid expands to lightbox", async () => {
    const img = page.locator(".md-content .md-figure__img").first();
    await img.waitFor({ state: "visible", timeout: 6000 });
    const tabsBefore = await page.locator(".tabbar__tab").count();
    await img.click();
    const lightbox = page.locator('[data-media-lightbox="image"]');
    await lightbox.waitFor({ state: "visible", timeout: 5000 });
    assert((await page.locator(".tabbar__tab").count()) === tabsBefore, "image click should not open a new tab");
    await page.keyboard.press("Escape");
    await lightbox.waitFor({ state: "hidden", timeout: 4000 });

    const mermaid = page.locator(".md-content .md-mermaid").first();
    await mermaid.scrollIntoViewIfNeeded();
    await until(async () => assert((await mermaid.getAttribute("data-state")) === "done", "mermaid ready"));
    await mermaid.hover();
    await mermaid.locator("[data-mermaid-expand]").click();
    const diagramBox = page.locator('[data-media-lightbox="mermaid"]');
    await diagramBox.waitFor({ state: "visible", timeout: 5000 });
    await page.keyboard.press("Escape");
    await diagramBox.waitFor({ state: "hidden", timeout: 4000 });
  });

  await step("QuickOpen #symbol finds workspace declarations and headings", async () => {
    await page.keyboard.press("Meta+p");
    const input = page.locator(".quickopen-input");
    await input.waitFor({ state: "visible", timeout: 5000 });
    await input.fill("#Architecture");
    const hit = page.locator("[data-quick-ws-symbol]").first();
    await hit.waitFor({ state: "visible", timeout: 6000 });
    await page.keyboard.press("Escape");
  });

  await step("CSV file toggles between source and sortable DataTableView", async () => {
    await appStore(page, "s.openFile(a, { preview: false })", ATLAS + "/data/eval-metrics.csv");
    await page.locator(".code-root").first().waitFor({ state: "visible", timeout: 6000 });
    await revealCodeToolbar(page);
    const toggle = page.locator("[data-tabular-toggle]").first();
    await toggle.waitFor({ state: "visible", timeout: 5000 });
    await toggle.click();
    const table = page.locator('[data-tabular-view="csv"]');
    await table.waitFor({ state: "visible", timeout: 5000 });
    assert((await table.locator("tbody tr").count()) === 3, "expected 3 CSV data rows");
  });

  await step("CodeViewer shows live Git gutter marks vs HEAD and opens hunk popover", async () => {
    await appStore(page, "s.openFile(a, { preview: false })", ATLAS + "/src/app/state.ts");
    const mark = page.locator(".cm-git-gutter .cm-git-mark").first();
    await mark.waitFor({ state: "visible", timeout: 8000 });
    await mark.click();
    const pop = page.locator("[data-git-popover]");
    await pop.waitFor({ state: "visible", timeout: 5000 });
    await page.keyboard.press("Escape");
    await pop.waitFor({ state: "hidden", timeout: 4000 });
  });

  await step("Diff view supports Cmd+F, Image Diff modes, Story Diff stream, and ReviewBar has no meter", async () => {
    await appStore(page, 's.setSidebarView("git")');
    const reviewBar = page.locator("[data-review-bar]").first();
    await reviewBar.waitFor({ state: "visible", timeout: 6000 });
    assert((await reviewBar.locator('[role="progressbar"]').count()) === 0, "progress meter must be gone");

    // Open text diff and press Cmd+F
    await page.locator('.git-tree__file[data-rel-path="README.md"]').first().click();
    const diffEditor = page.locator(".diff-surface .cm-editor").first();
    await diffEditor.waitFor({ state: "visible", timeout: 8000 });
    await page.bringToFront();
    await diffEditor.click();
    await page.keyboard.press("Meta+f");
    const diffFind = page.locator(".diff-surface .lm-find.cm-search").first();
    await diffFind.waitFor({ state: "visible", timeout: 5000 });
    await page.keyboard.press("Escape");

    // Open binary image diff and verify modes
    await appStore(page, 's.openDiff(a, "modified")', ATLAS + "/assets/lume-cover.png");
    const imgDiff = page.locator("[data-image-diff]").first();
    await imgDiff.waitFor({ state: "visible", timeout: 6000 });
    await imgDiff.getByRole("tab", { name: "Swipe" }).click();
    await until(async () => assert((await imgDiff.getAttribute("data-image-diff")) === "swipe", "swipe mode"));

    // Open continuous story diff stream from Changes toolbar
    await page.locator('[data-action="open-story-diff"]').click();
    const storyList = page.locator("[data-story-list]");
    await storyList.waitFor({ state: "visible", timeout: 8000 });
    assert((await storyList.locator("[data-story-file]").count()) >= 2, "expected multiple story cards");
  });

  await step("Notebook publishes headings to OutlinePanel", async () => {
    await appStore(page, "if (!s.outlineOpen) s.toggleOutline(); s.openFile(a, { preview: false });", ATLAS + "/examples/demo.ipynb");
    await page.locator(".nb-viewer").waitFor({ state: "visible", timeout: 8000 });
    await until(async () => {
      const items = await page.locator(".outline__item").count();
      assert(items >= 1, "expected notebook headings in outline");
    }, { timeout: 6000 });
  });

  await context.close();
  if (!harness.reusePages) await browser.close();
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0 || errors.length > 0) {
    console.error("Errors:", errors);
    process.exitCode = 1;
  }
});
