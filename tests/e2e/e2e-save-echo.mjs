// Saving must not look like an external change (save-echo).
//
// The browser mock answers fs_write with the same lume:fs-change batch the
// native watcher reports after a save. These suites check that the batch of
// Lume's own write neither shows the "File updated" notice nor remounts the
// editor, that a real outside edit still does (and keeps the cursor), and the
// tricky orders: two quick saves, and a comparison of the saved file in split.
import { appStore, baseUrl as base, createRunner, finish, getBrowser, quiet, resetApp, suite, until } from "./harness.mjs";

const ATLAS = "/Users/demo/atlas";
const CODE_FILE = ATLAS + "/src/main.rs";
const OTHER_FILE = ATLAS + "/package.json";
const URL = base + "/?scene=code&theme=ink&lang=en";

const browser = await getBrowser();

async function openPage(watch) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = watch(await context.newPage());
  page.setDefaultTimeout(12000);
  await resetApp(page, URL);
  await waitEditor(page);
  // Count every watcher batch the page receives (mock saves included).
  await page.evaluate(() => {
    window.__echoBatches = [];
    window.addEventListener("lume:fs-change", (event) => window.__echoBatches.push(event.detail));
  });
  return { page, context };
}

const PRIMARY = ".app-viewer__pane--primary .cm-editor";

async function waitEditor(page, selector = PRIMARY) {
  await page.locator(selector).first().waitFor({ timeout: 15000 });
  await until(async () => {
    const text = await page.locator(selector + " .cm-content").first().innerText();
    if (!text.trim()) throw new Error("editor stayed empty");
  }, { timeout: 8000 });
}

/** Tag the current EditorView; viewMarked() is true only for the same instance. */
async function markView(page, mark) {
  await page.evaluate(
    async ([selector, value]) => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const dom = document.querySelector(selector);
      const view = EditorView.findFromDOM(dom);
      if (!view) throw new Error("no EditorView");
      view.__echoMark = value;
      dom.dataset.echoMark = value;
    },
    [PRIMARY, mark],
  );
}

async function viewInfo(page) {
  return page.evaluate(async (selector) => {
    const { EditorView } = await window.__lumeE2e.module("codemirrorView");
    const dom = document.querySelector(selector);
    const view = dom ? EditorView.findFromDOM(dom) : null;
    if (!view) return null;
    const ranges = view.state.selection.ranges.map((range) => [range.anchor, range.head]);
    return { mark: view.__echoMark ?? null, domMark: dom.dataset.echoMark ?? null, ranges, doc: view.state.doc.toString() };
  }, PRIMARY);
}

async function setCursor(page, anchor, head = anchor) {
  await page.evaluate(
    async ([selector, a, h]) => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const view = EditorView.findFromDOM(document.querySelector(selector));
      view.focus();
      view.dispatch({ selection: { anchor: a, head: h } });
    },
    [PRIMARY, anchor, head],
  );
}

async function typeAtEnd(page, text) {
  await page.evaluate(
    async ([selector, value]) => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const view = EditorView.findFromDOM(document.querySelector(selector));
      view.focus();
      const end = view.state.doc.length;
      view.dispatch({ changes: { from: end, insert: value }, selection: { anchor: end + value.length }, userEvent: "input.type" });
    },
    [PRIMARY, text],
  );
  await page.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 });
}

async function save(page) {
  await page.keyboard.press("Meta+s");
  await until(async () => {
    if ((await page.locator(".tabbar__dirty").count()) !== 0) throw new Error("tab still dirty");
  });
}

/** Wait until n watcher batches arrived and the app has settled after them. */
async function batchesSettled(page, count) {
  await until(async () => {
    const seen = await page.evaluate(() => window.__echoBatches.length);
    if (seen < count) throw new Error("watcher batches: " + seen + " < " + count);
  });
  await quiet(page, { idleMs: 200 });
}

async function batchCount(page) {
  return page.evaluate(() => window.__echoBatches.length);
}

async function toastCount(page) {
  return page.locator('[data-toast="fs"]').count();
}

async function tabState(page, id) {
  return appStore(page, "const t = s.tabs.find((x) => x.id === a); return t ? { reloadToken: t.reloadToken ?? 0, dirty: Boolean(t.dirty), externalChange: Boolean(t.externalChange), savedMtime: t.savedMtime } : null;", id);
}

/** Another program edits the file: mock disk write without Lume's bookkeeping, then the watcher batch. */
async function externalEdit(page, path, transform) {
  await page.evaluate(
    async ([file, body]) => {
      const { mockInvoke } = await window.__lumeE2e.module("mock");
      const current = await mockInvoke("fs_read_file", { path: file, maxBytes: null });
      const next = new Function("text", body)(current.content);
      window.__lumeMockWriteEvents = false;
      try {
        await mockInvoke("fs_write", { path: file, content: next, expectedMtime: null });
      } finally {
        window.__lumeMockWriteEvents = true;
      }
      const root = "/Users/demo/atlas";
      window.dispatchEvent(
        new CustomEvent("lume:fs-change", { detail: { workspace: root, paths: [file.slice(root.length + 1)], kind: "modified" } }),
      );
    },
    [path, transform],
  );
}

const TAB = "file:" + CODE_FILE;

await suite("save-echo", async () => {
  const { step, watch, done } = createRunner("save-echo");
  const { page, context } = await openPage(watch);

  await step("Cmd+S: the save's own watcher batch shows no notice and keeps the editor", async () => {
    await markView(page, "first");
    await typeAtEnd(page, "\n// echo-1");
    const before = await batchCount(page);
    await setCursor(page, 12);
    await save(page);
    await batchesSettled(page, before + 1);
    if ((await toastCount(page)) !== 0) throw new Error("'File updated' notice after an own save");
    const info = await viewInfo(page);
    if (info?.mark !== "first" || info?.domMark !== "first") throw new Error("editor was remounted: " + JSON.stringify(info?.mark));
    if (info.ranges[0][1] !== 12) throw new Error("cursor moved: " + JSON.stringify(info.ranges));
    const tab = await tabState(page, TAB);
    if (tab.dirty || tab.externalChange) throw new Error("tab state after save: " + JSON.stringify(tab));
  });

  await step("two quick saves in a row stay silent", async () => {
    const before = await batchCount(page);
    const token = (await tabState(page, TAB)).reloadToken;
    await typeAtEnd(page, "\n// echo-2");
    await save(page);
    await typeAtEnd(page, "\n// echo-3");
    await save(page);
    await batchesSettled(page, before + 2);
    if ((await toastCount(page)) !== 0) throw new Error("notice after two quick saves");
    const tab = await tabState(page, TAB);
    if (tab.reloadToken !== token) throw new Error("tab reloaded: " + tab.reloadToken + " vs " + token);
    if (tab.externalChange) throw new Error("'changed on disk' raised by an own save");
    if ((await viewInfo(page))?.mark !== "first") throw new Error("editor was remounted");
  });

  await step("an outside edit right after a save still notifies and reloads", async () => {
    const before = await batchCount(page);
    await typeAtEnd(page, "\n// echo-4");
    await save(page);
    // The external tool lands before the save's own batch is even judged.
    await externalEdit(page, CODE_FILE, "return text + '\\n// outside-1';");
    await batchesSettled(page, before + 2);
    await page.locator('[data-toast="fs"]').waitFor({ timeout: 5000 });
    await until(async () => {
      const info = await viewInfo(page);
      if (!info || info.mark === "first") throw new Error("editor did not reload");
      if (!info.doc.includes("// outside-1")) throw new Error("outside text missing");
    });
  });

  await step("the reload keeps cursors and selections, mapped past the outside insert", async () => {
    await page.locator('[data-toast="fs"] .app-toast__close').click();
    await markView(page, "second");
    await setCursor(page, 20, 30);
    const before = await batchCount(page);
    const inserted = "// header from another tool\n";
    await externalEdit(page, CODE_FILE, "return " + JSON.stringify(inserted) + " + text;");
    await batchesSettled(page, before + 1);
    await page.locator('[data-toast="fs"]').waitFor({ timeout: 5000 });
    await until(async () => {
      const info = await viewInfo(page);
      if (!info || info.mark === "second") throw new Error("editor did not reload");
      if (!info.doc.startsWith(inserted)) throw new Error("outside insert missing");
      const [anchor, head] = info.ranges[0];
      if (anchor !== 20 + inserted.length || head !== 30 + inserted.length) {
        throw new Error("selection not mapped: " + JSON.stringify(info.ranges));
      }
    });
  });

  done();
  await context.close();
});

await suite("save-echo-split", async () => {
  const { step, watch, done } = createRunner("save-echo-split");
  const { page, context } = await openPage(watch);
  let compareId = "";

  await step("split: the saved file in the primary pane, a comparison of it in the secondary", async () => {
    compareId = "file-diff:" + CODE_FILE + "\u0000" + OTHER_FILE;
    await appStore(page, "s.openFileCompare({ path: a.left }, { path: a.right });", { left: CODE_FILE, right: OTHER_FILE });
    if (!(await tabState(page, compareId))) throw new Error("comparison did not open");
    await appStore(page, "s.activateTab(a.file); s.openInSplit(a.compare);", { file: TAB, compare: compareId });
    await page.locator(".app-viewer__pane").nth(1).waitFor();
    await waitEditor(page);
    await markView(page, "split");
  });

  await step("saving in one pane refreshes the comparison silently and keeps the editor", async () => {
    const compareToken = (await tabState(page, compareId)).reloadToken;
    const before = await batchCount(page);
    await typeAtEnd(page, "\n// split-echo");
    await save(page);
    await batchesSettled(page, before + 1);
    if ((await toastCount(page)) !== 0) throw new Error("notice after an own save in split view");
    if ((await viewInfo(page))?.mark !== "split") throw new Error("saved editor was remounted");
    await until(async () => {
      const token = (await tabState(page, compareId)).reloadToken;
      if (token !== compareToken + 1) throw new Error("comparison not refreshed: " + token);
    });
  });

  await step("an outside edit still notifies in split view", async () => {
    const before = await batchCount(page);
    await externalEdit(page, CODE_FILE, "return text + '\\n// outside-split';");
    await batchesSettled(page, before + 1);
    await page.locator('[data-toast="fs"]').waitFor({ timeout: 5000 });
  });

  done();
  await context.close();
});

await browser.close();
finish();
