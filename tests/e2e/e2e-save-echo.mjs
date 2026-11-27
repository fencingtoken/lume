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
  await clean(page);
}

async function clean(page) {
  await until(async () => {
    if ((await page.locator(".tabbar__dirty").count()) !== 0) throw new Error("tab still dirty");
  });
}

/** Cmd+S on a stale mtime: the conflict banner appears; Overwrite saves anyway. */
async function overwriteSave(page) {
  await page.keyboard.press("Meta+s");
  const banner = page.locator(".code-banner.is-conflict");
  await banner.waitFor({ timeout: 8000 });
  await banner.getByRole("button", { name: "Overwrite", exact: true }).click();
  await clean(page);
  await until(async () => {
    if ((await page.locator(".code-banner.is-conflict").count()) !== 0) throw new Error("conflict banner stayed");
  });
}

/** Offset of the first line containing the text, or -1. */
async function lineStart(page, needle) {
  return page.evaluate(
    async ([selector, text]) => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const view = EditorView.findFromDOM(document.querySelector(selector));
      for (let line = 1; line <= view.state.doc.lines; line += 1) {
        const info = view.state.doc.line(line);
        if (info.text.includes(text)) return info.from;
      }
      return -1;
    },
    [PRIMARY, needle],
  );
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

/** Close the notice an earlier step left up, so "no notice" is about this step. */
async function dismissToast(page) {
  const close = page.locator('[data-toast="fs"] .app-toast__close');
  if ((await close.count()) > 0) await close.first().click();
  await until(async () => {
    if ((await toastCount(page)) !== 0) throw new Error("a previous notice is still visible");
  });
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

  await step("two Cmd+S presses in a row stay silent and keep the editor", async () => {
    await dismissToast(page);
    await markView(page, "double");
    const before = await batchCount(page);
    const token = (await tabState(page, TAB)).reloadToken;
    await typeAtEnd(page, "\n// double-save");
    await save(page);
    // The same text again, before the first watcher batch is judged: a second
    // record for the path must not turn the first echo into a change.
    await page.keyboard.press("Meta+s");
    await clean(page);
    await batchesSettled(page, before + 2);
    if ((await toastCount(page)) !== 0) throw new Error("notice after two saves of the same text");
    const tab = await tabState(page, TAB);
    if (tab.reloadToken !== token) throw new Error("tab reloaded: " + tab.reloadToken + " vs " + token);
    if (tab.externalChange) throw new Error("'changed on disk' raised by two own saves");
    if ((await viewInfo(page))?.mark !== "double") throw new Error("editor was remounted");
  });

  await step("an outside edit right before Cmd+S: Overwrite stays silent", async () => {
    await dismissToast(page);
    const before = await batchCount(page);
    await markView(page, "race");
    await typeAtEnd(page, "\n// echo-race");
    // The outside tool lands first; the editor is dirty, so this only flags it.
    await externalEdit(page, CODE_FILE, "return text + '\\n// outside-race';");
    // Cmd+S sees the stale mtime: conflict, then the reader overwrites.
    await overwriteSave(page);
    await batchesSettled(page, before + 2);
    if ((await toastCount(page)) !== 0) throw new Error("notice after an overwrite save following an outside edit");
    const tab = await tabState(page, TAB);
    if (tab.dirty || tab.externalChange) throw new Error("tab state after overwrite: " + JSON.stringify(tab));
    if ((await viewInfo(page))?.mark !== "race") throw new Error("editor was remounted by the save echo");
    await until(async () => {
      const info = await viewInfo(page);
      if (!info?.doc.includes("// echo-race")) throw new Error("own text missing after overwrite");
      if (info.doc.includes("// outside-race")) throw new Error("the overwritten outside text came back");
    });
  });

  await step("an outside edit that deletes the cursor's line drops the cursor at its start", async () => {
    await markView(page, "deleted");
    const start = await lineStart(page, "// echo-1");
    if (start < 0) throw new Error("the target line is gone");
    await setCursor(page, start + 4);
    const before = await batchCount(page);
    await externalEdit(page, CODE_FILE, "return text.split('\\n').filter((line) => !line.includes('// echo-1')).join('\\n');");
    await batchesSettled(page, before + 1);
    await page.locator('[data-toast="fs"]').waitFor({ timeout: 5000 });
    await until(async () => {
      const info = await viewInfo(page);
      if (!info || info.mark === "deleted") throw new Error("editor did not reload");
      if (info.doc.includes("// echo-1")) throw new Error("the deleted line is still there");
      const [anchor, head] = info.ranges[0];
      if (anchor !== start || head !== start) throw new Error("cursor not at the change start: " + JSON.stringify(info.ranges));
    });
  });

  done();
  await context.close();
});

await suite("save-echo-own-paths", async () => {
  const { step, watch, done } = createRunner("save-echo-own-paths");
  const { page, context } = await openPage(watch);
  const DOC = ATLAS + "/src/app/state.ts";
  const DOC_TAB = "file:" + DOC;
  const RENAMED = ATLAS + "/src/app/state-renamed.ts";
  const RENAMED_TAB = "file:" + RENAMED;

  await step("a Git discard of a folder reloads its open file silently", async () => {
    await dismissToast(page);
    await appStore(page, "return s.openFile(a.path);", { path: DOC });
    await until(async () => {
      const text = await page.locator(PRIMARY + " .cm-content").first().innerText();
      if (!text.includes("useAppStore")) throw new Error("the code editor is not loaded yet");
    });
    await markView(page, "discard");
    const before = await batchCount(page);
    // The native watcher reports the restored files a moment after the discard;
    // the browser mock has no watcher, so this step sends its batch itself.
    await appStore(page, "return s.discardGit(['src'], false);");
    await page.evaluate(
      ([root, rel]) => {
        window.dispatchEvent(
          new CustomEvent("lume:fs-change", { detail: { workspace: root, paths: [rel], kind: "modified" } }),
        );
      },
      [ATLAS, "src/app/state.ts"],
    );
    await batchesSettled(page, before + 1);
    if ((await toastCount(page)) !== 0) throw new Error("notice after a folder discard");
    if ((await viewInfo(page))?.mark !== "discard") throw new Error("editor was remounted by a folder discard");
    const tab = await tabState(page, DOC_TAB);
    if (!tab || tab.externalChange) throw new Error("folder discard raised a change: " + JSON.stringify(tab));
  });

  await step("a rename of an open file reloads nothing", async () => {
    await dismissToast(page);
    const before = await batchCount(page);
    await appStore(page, "return s.renamePath(a.from, a.to);", { from: DOC, to: RENAMED });
    await page.evaluate(
      ([root, rel]) => {
        window.dispatchEvent(
          new CustomEvent("lume:fs-change", { detail: { workspace: root, paths: [rel], kind: "modified" } }),
        );
      },
      [ATLAS, "src/app/state-renamed.ts"],
    );
    await batchesSettled(page, before + 1);
    if ((await toastCount(page)) !== 0) throw new Error("notice after a rename");
    const tab = await tabState(page, RENAMED_TAB);
    if (!tab || tab.externalChange) throw new Error("rename raised a change: " + JSON.stringify(tab));
    if (await tabState(page, DOC_TAB)) throw new Error("the old tab id survived the rename");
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
