// External-change highlight and same-file jump scrolling in the code viewer.
//
// The mock backend has no watcher: the suite rewrites a file through the mock
// fs_write and then fires the same lume:fs-change payload the native watcher
// sends, so the viewer takes its real auto-refresh path (reloadToken remount).
import { baseUrl as base, getBrowser, shot } from "./harness.mjs";

const results = [];
const errors = [];
const metrics = {};
const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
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
  }
}
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};
const wait = (ms) => page.waitForTimeout(ms);

const WS = "/Users/demo/atlas";
const FILE = WS + "/src/main.rs";
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1));
const BASE = lines(300, (i) => "fn line_" + i + "() -> u32 { " + i + " }");

async function external(text) {
  await page.evaluate(
    async ({ FILE, WS, text }) => {
      const { api } = await import("/src/lib/ipc.ts");
      await api.writeFile(FILE, text);
      window.dispatchEvent(
        new CustomEvent("lume:fs-change", { detail: { workspace: WS, paths: ["src/main.rs"], kind: "modified" } }),
      );
    },
    { FILE, WS, text },
  );
}
async function waitText(fragment) {
  await page.waitForFunction(
    (value) => document.querySelector(".code-editor .cm-content")?.textContent.includes(value),
    fragment,
    { timeout: 6000 },
  );
}
/** First visible line's text and its offset from the scroller top. */
const topLine = () =>
  page.evaluate(() => {
    const scroller = document.querySelector(".code-editor .cm-scroller");
    const top = scroller.getBoundingClientRect().top;
    const line = [...scroller.querySelectorAll(".cm-line")].find((item) => item.getBoundingClientRect().bottom > top + 1);
    return { text: line?.textContent, offset: line ? line.getBoundingClientRect().top - top : null };
  });
/** Line numbers carrying a gutter change mark (matched by vertical position). */
const markedLines = () =>
  page.evaluate(() => {
    const numbers = [...document.querySelectorAll(".code-editor .cm-lineNumbers .cm-gutterElement")];
    return [...document.querySelectorAll(".code-editor .cm-change-mark")].map((mark) => {
      const top = Math.round(mark.getBoundingClientRect().top);
      const hit = numbers.find((item) => Math.abs(Math.round(item.getBoundingClientRect().top) - top) <= 1);
      return Number(hit?.textContent);
    });
  });
const washState = () =>
  page.evaluate(() => {
    const layer = document.querySelector(".code-editor .cm-change-wash-layer");
    const rects = [...(layer?.children ?? [])].map((item) => item.getBoundingClientRect());
    return {
      count: rects.length,
      opacity: layer ? Number(getComputedStyle(layer).opacity) : null,
      className: layer?.className ?? "",
      rects: rects.map((rect) => ({ top: rect.top, bottom: rect.bottom })),
    };
  });
const lineRect = (text) =>
  page.evaluate((value) => {
    const line = [...document.querySelectorAll(".code-editor .cm-line")].find((item) => item.textContent === value);
    const rect = line?.getBoundingClientRect();
    return rect ? { top: rect.top, bottom: rect.bottom } : null;
  }, text);
const ticks = () => page.evaluate(() => document.querySelectorAll(".code-editor .cm-change-tick").length);
const setScroll = (top) =>
  page.evaluate((value) => {
    document.querySelector(".code-editor .cm-scroller").scrollTop = value;
  }, top);

// The store module as the app imported it (Vite may add ?t= after HMR).
await page.addInitScript(() => {
  window.__lumeStore = () => {
    const url = performance
      .getEntriesByType("resource")
      .map((entry) => new URL(entry.name).pathname + new URL(entry.name).search)
      .find((name) => name.startsWith("/src/store/appStore.ts"));
    return import(url ?? "/src/store/appStore.ts");
  };
});
await page.goto(base + "/?scene=code&theme=paper&lang=en", { waitUntil: "networkidle" });
await page.locator(".code-editor .cm-line").first().waitFor({ timeout: 15000 });
await external(BASE.join("\n") + "\n");
await waitText("fn line_1()");
await wait(300);
const lineHeight = await page.evaluate(() => document.querySelector(".code-editor .cm-line").getBoundingClientRect().height);

let edited;
await step("external change marks the changed lines and keeps the reading anchor", async () => {
  await setScroll(Math.round(90 * lineHeight + 7));
  await wait(200);
  const before = await topLine();
  edited = BASE.slice();
  edited.splice(19, 0, "// added A", "// added B", "// added C");
  edited[109 + 3] = "fn line_110() -> u32 { 110 * 2 }";
  edited[249 + 3] = "fn line_250() -> u32 { 0 }";
  await page.evaluate(() => {
    window.__lt = [];
    new PerformanceObserver((list) => window.__lt.push(...list.getEntries().map((e) => e.duration))).observe({ type: "longtask" });
  });
  await external(edited.join("\n") + "\n");
  await waitText("110 * 2");
  const after = await topLine();
  assert(after.text === before.text, "anchor moved: " + before.text + " -> " + after.text);
  assert(Math.abs(after.offset - before.offset) <= 2, "anchor offset drifted " + before.offset + " -> " + after.offset);
  const marked = await markedLines();
  assert(marked.includes(113), "line 113 (changed) not marked: " + marked);
  const wash = await washState();
  const target = await lineRect("fn line_110() -> u32 { 110 * 2 }");
  assert(wash.count >= 1 && wash.rects.some((r) => r.top <= target.top + 1 && r.bottom >= target.bottom - 1), "wash not on line 113");
  assert(/is-fading-/.test(wash.className), "wash is not fading: " + wash.className);
  assert((await ticks()) === 3, "expected 3 ticks (added, changed 113, changed 253), got " + (await ticks()));
  metrics.anchor = { before, after };
  metrics.reloadLongTasks = await page.evaluate(() => window.__lt);
  await page.locator(".code-editor").screenshot({ path: "/tmp/motion/motion-code/e2e-wash-start.png" });
});

await step("the wash fades within ~2.5 s on cheap frames; gutter marks and ticks stay", async () => {
  const frames = await page.evaluate(
    () =>
      new Promise((done) => {
        const gaps = [];
        let last = performance.now();
        const tick = (now) => {
          gaps.push(now - last);
          last = now;
          if (gaps.length < 90) requestAnimationFrame(tick);
          else done(gaps);
        };
        requestAnimationFrame(tick);
      }),
  );
  metrics.fadeFrames = { count: frames.length, maxMs: Math.max(...frames.slice(1)).toFixed(1), over20: frames.filter((g) => g > 20).length };
  const mid = await washState();
  assert(mid.opacity !== null && mid.opacity < 1, "wash not fading at ~1.5 s, opacity " + mid.opacity);
  await page.waitForFunction(() => document.querySelectorAll(".code-editor .cm-change-wash").length === 0, null, { timeout: 2500 });
  assert((await markedLines()).includes(113), "gutter mark lost after the fade");
  assert((await ticks()) === 3, "ticks lost after the fade");
});

await step("identical rewrite (own save echo) adds no wash", async () => {
  await external(edited.join("\n") + "\n");
  await wait(500);
  assert((await washState()).count === 0, "wash appeared for unchanged text");
});

await step("leaving the tab clears the marks", async () => {
  await page.evaluate(async () => {
    const { useAppStore } = await window.__lumeStore();
    useAppStore.getState().openFile("/Users/demo/atlas/Cargo.toml");
  });
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "Cargo.toml" }).waitFor({ timeout: 5000 });
  await wait(300);
  await page.evaluate(async () => {
    const { useAppStore } = await window.__lumeStore();
    useAppStore.getState().openFile("/Users/demo/atlas/src/main.rs");
  });
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "main.rs" }).waitFor({ timeout: 5000 });
  await wait(300);
  assert((await markedLines()).length === 0, "marks survived leaving the tab");
  assert((await ticks()) === 0, "ticks survived leaving the tab");
});

await step("capped watcher batch: the recheck reload still marks the change", async () => {
  // A full batch (WATCH_PATH_CAP = 200 paths) that does not list src/main.rs:
  // only the capped recheck finds the new mtime, and it records that mtime
  // before the viewer remounts. The change must still read as external.
  await setScroll(Math.round(140 * lineHeight));
  await wait(200);
  const capped = edited.slice();
  capped[149] = "fn line_147() -> u32 { 147 + 1 }";
  await page.evaluate(
    async ({ FILE, WS, text }) => {
      const { api } = await import("/src/lib/ipc.ts");
      await api.writeFile(FILE, text);
      const paths = Array.from({ length: 200 }, (_, i) => "target/debug/build/out-" + i + ".o");
      window.dispatchEvent(new CustomEvent("lume:fs-change", { detail: { workspace: WS, paths, kind: "modified" } }));
    },
    { FILE, WS, text: capped.join("\n") + "\n" },
  );
  await waitText("147 + 1");
  await wait(150);
  const marked = await markedLines();
  assert(marked.includes(150), "recheck reload marked nothing (looked like an own write): " + marked);
  assert((await washState()).count >= 1, "recheck reload drew no wash");
  edited = capped;
});

const jumpTo = (line) =>
  page.evaluate(
    async (value) => {
      const { useAppStore } = await window.__lumeStore();
      const state = useAppStore.getState();
      const tabId = state.tabs.find((tab) => tab.target.path === "/Users/demo/atlas/src/main.rs").id;
      const scroller = document.querySelector(".code-editor .cm-scroller");
      const samples = [scroller.scrollTop];
      window.dispatchEvent(new CustomEvent("lume:code-symbol-jump", { detail: { tabId, line: value } }));
      const afterDispatch = scroller.scrollTop;
      await new Promise((done) => {
        let n = 0;
        const tick = () => {
          samples.push(scroller.scrollTop);
          if (++n < 20) requestAnimationFrame(tick);
          else done();
        };
        requestAnimationFrame(tick);
      });
      return { samples, afterDispatch, kind: document.querySelector(".code-editor .cm-editor").dataset.jump };
    },
    line,
  );

await step("near same-file jump glides, then settles centred", async () => {
  await setScroll(0);
  await wait(250);
  const run = await jumpTo(45);
  const distinct = new Set(run.samples.map((v) => Math.round(v))).size;
  assert(run.kind === "smooth", "expected smooth, got " + run.kind);
  assert(Math.round(run.afterDispatch) === Math.round(run.samples[0]), "scroll jumped synchronously");
  assert(distinct >= 5, "too few intermediate positions: " + distinct);
  metrics.nearJump = run.samples.map((v) => Math.round(v));
  const anchor = await page.evaluate(() => {
    const line = document.querySelector(".code-editor .code-line-anchor");
    const scroller = document.querySelector(".code-editor .cm-scroller").getBoundingClientRect();
    const rect = line?.getBoundingClientRect();
    return rect ? Math.abs(rect.top + rect.height / 2 - (scroller.top + scroller.height / 2)) : null;
  });
  assert(anchor !== null && anchor < lineHeight * 1.5, "anchor line not centred: " + anchor);
});

await step("far same-file jump cuts instantly", async () => {
  const run = await jumpTo(280);
  assert(run.kind === "instant", "expected instant, got " + run.kind);
  const moved = run.samples.slice(1).map((v) => Math.round(v));
  assert(new Set(moved).size === 1, "far jump animated: " + moved.join(","));
});

await step("reduced motion: static wash that clears after scrolling away; jumps cut", async () => {
  await page.evaluate(async () => {
    const { useAppStore } = await window.__lumeStore();
    useAppStore.getState().updateSettings({ reduceMotion: true });
  });
  await setScroll(0);
  await wait(250);
  const next = edited.slice();
  next[4] = "fn line_5() -> u32 { 5 + 5 }";
  await external(next.join("\n") + "\n");
  await waitText("5 + 5");
  await wait(2900);
  const wash = await washState();
  assert(wash.count >= 1 && /is-static/.test(wash.className) && wash.opacity === 1, "no static wash: " + JSON.stringify(wash));
  await setScroll(Math.round(80 * lineHeight));
  await page.waitForFunction(() => document.querySelectorAll(".code-editor .cm-change-wash").length === 0, null, { timeout: 2000 });
  await setScroll(0);
  await wait(200);
  const run = await jumpTo(30);
  assert(run.kind === "instant", "reduced-motion jump was " + run.kind);
  await page.evaluate(async () => {
    const { useAppStore } = await window.__lumeStore();
    useAppStore.getState().updateSettings({ reduceMotion: false });
  });
});


const MD = WS + "/README.md";
const SECTIONS = Array.from({ length: 60 }, (_, i) => "## Section " + (i + 1) + "\n\nParagraph " + (i + 1) + " text that is long enough to read.\n");
async function externalMd(text) {
  await page.evaluate(
    async ({ MD, WS, text }) => {
      const { api } = await import("/src/lib/ipc.ts");
      await api.writeFile(MD, text);
      window.dispatchEvent(new CustomEvent("lume:fs-change", { detail: { workspace: WS, paths: ["README.md"], kind: "modified" } }));
    },
    { MD, WS, text },
  );
}
const mdTop = () =>
  page.evaluate(() => {
    const scroller = document.querySelector(".md-scroll");
    const top = scroller.getBoundingClientRect().top;
    const block = [...scroller.querySelectorAll(".md-content [data-source-line]")].find((item) => item.getBoundingClientRect().bottom > top + 1);
    return { text: block?.textContent, offset: block ? block.getBoundingClientRect().top - top : null };
  });

await step("markdown preview: changed blocks wash once, reading anchor holds", async () => {
  await page.evaluate(async (path) => {
    const { useAppStore } = await window.__lumeStore();
    useAppStore.getState().openFile(path);
  }, MD);
  await page.locator(".md-content").first().waitFor({ timeout: 6000 });
  await externalMd(SECTIONS.join("\n"));
  await page.waitForFunction(() => document.querySelector(".md-content")?.textContent.includes("Section 60"), null, { timeout: 6000 });
  await wait(400);
  await page.evaluate(() => {
    const scroller = document.querySelector(".md-scroll");
    const heading = [...document.querySelectorAll(".md-content h2")][20];
    scroller.scrollTop += heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 10;
  });
  await wait(500);
  const before = await mdTop();
  const next = SECTIONS.slice();
  next.splice(2, 0, "## Inserted\n\nNew paragraph above.\n");
  next[23] = "## Section 23\n\nParagraph 23 was rewritten by another program.\n";
  await externalMd(next.join("\n"));
  await page.waitForFunction(() => document.querySelector(".md-content")?.textContent.includes("rewritten"), null, { timeout: 6000 });
  await wait(120);
  const after = await mdTop();
  assert(after.text === before.text && Math.abs(after.offset - before.offset) <= 2, "preview anchor moved: " + JSON.stringify({ before, after }));
  const marked = await page.evaluate(() => [...document.querySelectorAll(".md-changed")].map((item) => item.textContent));
  assert(marked.some((text) => text.includes("rewritten")), "rewritten paragraph not marked: " + marked);
  assert(!marked.some((text) => text.includes("Paragraph 22 ")), "unchanged block marked");
  await page.screenshot({ path: "/tmp/motion/motion-code/e2e-md-preview-wash.png" });
  await page.waitForFunction(() => document.querySelectorAll(".md-changed").length === 0, null, { timeout: 3200 });
});

await step("markdown edit view: reload keeps the editor, marks the line in the gutter", async () => {
  await page.evaluate(async () => {
    const { useAppStore } = await window.__lumeStore();
    useAppStore.getState().updateSettings({ editableText: true });
  });
  await page.locator(".md-toolbar button, .md-toolbar [role=radio]", { hasText: "Edit" }).first().click();
  await page.locator(".md-source-editor .cm-content").waitFor({ timeout: 6000 });
  await wait(300);
  const next = SECTIONS.slice();
  next.splice(2, 0, "## Inserted\n\nNew paragraph above.\n");
  next[23] = "## Section 23\n\nParagraph 23 was rewritten by another program.\n";
  next[22] = "## Section 22\n\nParagraph 22 edited in the editor view.\n";
  await externalMd(next.join("\n"));
  await page
    // Live preview hides markup in the DOM, so read the document from the
    // editor state (CodeMirror's own module instance).
    .waitForFunction(async () => {
      const url = performance.getEntriesByType("resource").map((entry) => entry.name).find((name) => name.includes("/@codemirror_view.js"));
      const { EditorView } = await import(url);
      const dom = document.querySelector(".md-source-editor .cm-editor");
      return Boolean(dom && EditorView.findFromDOM(dom)?.state.doc.toString().includes("edited in the editor"));
    }, null, { timeout: 6000, polling: 100 })
    .catch(async (error) => {
      await page.screenshot({ path: "/tmp/motion/motion-code/e2e-md-edit-fail.png" });
      throw error;
    });
  await wait(150);
  const before = await page.evaluate(() => document.querySelector(".md-source-editor .cm-scroller").scrollTop);
  const marks = await page.evaluate(() => document.querySelectorAll(".md-source-editor .cm-change-mark").length);
  assert(marks >= 1, "no gutter marks in the Markdown editor");
  assert(before > 200, "edit view lost its scroll position: " + before);
  assert((await page.evaluate(() => document.querySelectorAll(".md-source-editor .cm-change-wash").length)) >= 1, "no wash in the Markdown editor");
  await page.screenshot({ path: "/tmp/motion/motion-code/e2e-md-edit-marks.png" });
});

await shot(page, { path: "/tmp/motion/motion-code/e2e-change-highlight-end.png" });
console.log("METRICS " + JSON.stringify(metrics));
console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;