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

  await step("large CSV mounts only a window of rows and Cmd+F reaches rows off screen", async () => {
    // Back to source, swap in 3000 rows, then into the table again.
    await revealCodeToolbar(page);
    await page.locator("[data-tabular-toggle]").first().click();
    await page.locator('[data-tabular-view="csv"]').waitFor({ state: "detached", timeout: 5000 });
    const original = await page.evaluate(async () => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const view = EditorView.findFromDOM(document.querySelector(".code-root .cm-editor"));
      const before = view.state.doc.toString();
      const lines = ["id,name,note"];
      for (let i = 0; i < 3000; i += 1) lines.push(i + ",name" + i + "," + (i === 2990 ? "deep-marker" : "x"));
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: lines.join("\n") + "\n" } });
      return before;
    });
    try {
      await revealCodeToolbar(page);
      await page.locator("[data-tabular-toggle]").first().click();
      const table = page.locator('[data-tabular-view="csv"]');
      await table.locator("tbody tr[data-row]").first().waitFor({ state: "visible", timeout: 5000 });
      const mounted = await table.locator("tbody tr[data-row]").count();
      assert(mounted > 0 && mounted < 400, "expected a window of rows, got " + mounted);
      assert((await table.locator('tr[data-row="2990"]').count()) === 0, "row 2990 should start unmounted");
      await table.locator("tbody td").first().click();
      await page.keyboard.press("Meta+f");
      const findCard = table.locator("[data-floating-find]");
      await findCard.waitFor({ state: "visible", timeout: 5000 });
      await findCard.locator('input[name="search"]').fill("deep-marker");
      await until(async () => {
        const countText = (await findCard.locator(".cm-search-count").innerText()).trim();
        assert(/^1\/1/.test(countText), "expected 1/1, got: " + countText);
      });
      const row = table.locator('tr[data-row="2990"]');
      await row.waitFor({ state: "visible", timeout: 5000 });
      await until(async () => {
        const inView = await row.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const host = el.closest(".code-table-view__scroller").getBoundingClientRect();
          return box.top >= host.top && box.bottom <= host.bottom + 1;
        });
        assert(inView, "matched row not scrolled into view");
      });
      await page.keyboard.press("Escape");
      await findCard.waitFor({ state: "hidden", timeout: 4000 });
    } finally {
      await page.evaluate(async (text) => {
        const { EditorView } = await window.__lumeE2e.module("codemirrorView");
        const view = EditorView.findFromDOM(document.querySelector(".code-root .cm-editor"));
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
      }, original);
    }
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

  await step("Diff view supports Cmd+F, Image Diff modes, Story Diff stream, and ReviewBar stays compact", async () => {
    await appStore(page, 's.setSidebarView("git")');
    const reviewBar = page.locator("[data-review-bar]").first();
    await reviewBar.waitFor({ state: "visible", timeout: 6000 });
    // The progress track is a 3px line under the one text row, not a second
    // row of chrome: the bar stays one control row tall.
    const layout = await reviewBar.evaluate((element) => {
      const meter = element.querySelector('[role="progressbar"]');
      const row = element.querySelector(".git-review-bar__row");
      return {
        meters: element.querySelectorAll('[role="progressbar"]').length,
        meterHeight: meter ? meter.getBoundingClientRect().height : null,
        extra: element.getBoundingClientRect().height - row.getBoundingClientRect().height,
      };
    });
    assert(layout.meters === 1, "expected one progress track: " + layout.meters);
    assert(layout.meterHeight !== null && layout.meterHeight <= 4, "progress track too tall: " + layout.meterHeight);
    assert(layout.extra <= 18, "review bar grew past one row: " + JSON.stringify(layout));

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
    // Cards must reach a real editor, not stay on their loading placeholder.
    await storyList.locator("[data-story-file] .diff-surface .cm-editor").first().waitFor({ state: "visible", timeout: 8000 });
  });

  await step("Notebook publishes headings to OutlinePanel", async () => {
    await appStore(page, "if (!s.outlineOpen) s.toggleOutline(); s.openFile(a, { preview: false });", ATLAS + "/examples/demo.ipynb");
    await page.locator(".nb-viewer").waitFor({ state: "visible", timeout: 8000 });
    await until(async () => {
      const items = await page.locator(".outline__item").count();
      assert(items >= 1, "expected notebook headings in outline");
    }, { timeout: 6000 });
  });

  await step("Story Diff recycles far cards and remounts them at the same height", async () => {
    await gotoApp(page, baseUrl + "/?scene=commit&benchcommit=60&theme=ink&lang=en");
    await page.locator(".commit-head .lm-segmented__item", { hasText: "Story" }).first().click();
    const storyList = page.locator("[data-story-list]");
    const first = storyList.locator("[data-story-file]").first();
    await first.locator(".cm-mergeView").waitFor({ state: "visible", timeout: 8000 });
    const height = await first.evaluate((node) => node.getBoundingClientRect().height);
    // Cards below grow as they load, so keep following the bottom until the
    // top cards have handed their editors back.
    await until(async () => {
      await storyList.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      assert((await first.locator("[data-story-parked]").count()) === 1, "first card was not recycled");
    }, { timeout: 8000 });
    // The cards now near the bottom mount asynchronously (IntersectionObserver).
    await until(async () => {
      const live = await storyList.locator(".cm-mergeView").count();
      assert(live > 0 && live < 30, "expected a bounded number of live merge views, got " + live);
    });
    const parkedHeight = await first.evaluate((node) => node.getBoundingClientRect().height);
    assert(Math.abs(parkedHeight - height) < 0.5, "placeholder height " + parkedHeight + " != " + height);
    await storyList.evaluate((node) => {
      node.scrollTop = 0;
    });
    await first.locator(".cm-mergeView").waitFor({ state: "visible", timeout: 8000 });
    await until(async () => {
      assert((await first.locator(".story-card__body").evaluate((node) => node.style.minHeight)) === "", "height hold not released");
      const after = await first.evaluate((node) => node.getBoundingClientRect().height);
      assert(Math.abs(after - height) < 0.5, "remounted height " + after + " != " + height);
    });
  });

  await context.close();
  if (!harness.reusePages) await browser.close();
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0 || errors.length > 0) {
    console.error("Errors:", errors);
    process.exitCode = 1;
  }
});
