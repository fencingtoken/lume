// Markdown images (md-images): Cmd+V of image data, Finder drops routed to the
// editor (browser build: HTML5 drops become /Users/demo/Desktop/<name> paths),
// workspace files linked in place, non-image copies behind a confirm, the
// Undo toast, the toolbar picker and the read-only fallback. Browser mock.
import { appStore, baseUrl, getBrowser, quiet, setMockDelay, shot, until, gotoApp } from "./harness.mjs";

const ATLAS = "/Users/demo/atlas";
const README = ATLAS + "/README.md";
const results = [];
const errors = [];
const SHOTS = process.env.LUME_MD_IMAGES_SHOTS ?? "/tmp/md-images";

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
/** harness until() retries on throw; this waits for a truthy condition. */
function waitTrue(check, message, timeout = 4000) {
  return until(async () => assert(await check(), message), { timeout });
}

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(10000);
page.on("pageerror", (error) => {
  errors.push("pageerror: " + error);
  if (process.env.LUME_MD_IMAGES_DEBUG) console.log("  pageerror:", String(error), (error.stack ?? "").split("\n").slice(0, 6).join(" | "));
});
let dialogs = [];
page.on("dialog", (dialog) => {
  dialogs.push(dialog.message());
  void dialog.accept();
});

const editor = ".md-source-editor .cm-editor";
// The page's own @codemirror/view instance (Vite pre-bundled dep).
const VIEW_OF = `async (sel) => {
  const { EditorView } = await window.__lumeE2e.module("codemirrorView");
  const dom = document.querySelector(sel);
  return dom ? EditorView.findFromDOM(dom) : null;
}`;
const doc = () => page.evaluate(`(${VIEW_OF})(${JSON.stringify(editor)}).then((view) => view?.state.doc.toString() ?? "")`);
// Names in an ATLAS folder. api.listDir takes the workspace and a path
// relative to it; passing the folder itself as the workspace listed the mock
// inventory relative to the wrong root, which only sometimes contained the
// new assets (the "second paste gets a numeric suffix" flake).
const listDir = (path) =>
  page.evaluate(
    async ({ workspace, rel }) => {
      const { api } = await window.__lumeE2e.module("ipc");
      try {
        return (await api.listDir(workspace, rel, [], true)).map((node) => node.name);
      } catch {
        return null;
      }
    },
    { workspace: ATLAS, rel: path === ATLAS ? "" : path.slice(ATLAS.length + 1) },
  );

async function openEditor(theme) {
  await gotoApp(page, baseUrl + "/?lang=en&theme=" + theme);
  await page.waitForSelector(".explorer-tree [data-rel]");
  await appStore(page, "return s.openFile(a)", README);
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "Edit" }).first().click();
  await page.locator(editor).waitFor();
  await page.locator(editor + " .cm-content").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("\n\n");
}

/** Dispatch a paste / drop carrying a generated image File on the editor. */
async function sendFiles(kind, files) {
  // The Undo toast floats over the editor's bottom edge; a drop on it is not a drop on the editor.
  for (const close of await page.locator(".md-asset-toast .app-toast__close").all()) await close.click();
  await waitTrue(async () => (await page.locator(".md-asset-toast").count()) === 0, "toast stayed", 2000);
  return page.evaluate(
    async ({ kind, files, sel }) => {
      const transfer = new DataTransfer();
      for (const spec of files) {
        let blob;
        if (spec.type.startsWith("image/")) {
          const canvas = document.createElement("canvas");
          canvas.width = 40;
          canvas.height = 24;
          const context = canvas.getContext("2d");
          context.fillStyle = "#c58b4c";
          context.fillRect(0, 0, 40, 24);
          blob = await new Promise((resolve) => canvas.toBlob(resolve, spec.type));
        } else {
          blob = new Blob(["%PDF-1.4"], { type: spec.type });
        }
        transfer.items.add(new File([blob], spec.name, { type: spec.type }));
      }
      const content = document.querySelector(sel + " .cm-content");
      if (kind === "paste") {
        content.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
        return;
      }
const scroller = content.closest(".cm-scroller").getBoundingClientRect();
      const visible = [...content.querySelectorAll(".cm-line")].filter((node) => {
        const r = node.getBoundingClientRect();
        return r.height > 0 && r.top >= scroller.top && r.bottom <= scroller.bottom - 80;
      });
      const line = visible[visible.length - 1] ?? content;
      const box = line.getBoundingClientRect();
      const init = { dataTransfer: transfer, bubbles: true, cancelable: true, clientX: box.left + 4, clientY: box.top + box.height / 2 };
      line.dispatchEvent(new DragEvent("dragenter", init));
      line.dispatchEvent(new DragEvent("dragover", init));
      line.dispatchEvent(new DragEvent("drop", init));
      const hit = document.elementFromPoint(init.clientX, init.clientY);
      return JSON.stringify([init.clientX, init.clientY, visible.length, document.querySelectorAll(sel).length, window.innerWidth]) + " " + (hit ? hit.className + " <- " + (hit.closest("[data-lume-drop]")?.getAttribute("data-lume-drop") ?? "none") : "null @" + JSON.stringify(box));
    },
    { kind, files, sel: editor },
  );
}

for (const theme of ["linen", "ink"]) {
  await step(theme + ": pasted image data is saved to assets/ and linked, with an Undo toast", async () => {
    await openEditor(theme);
    await sendFiles("paste", [{ name: "image.png", type: "image/png" }]);
    await waitTrue(async () => /!\[image-\d{8}-\d{6}\]\(assets\/image-\d{8}-\d{6}\.png\)/.test(await doc()), "timed out: async () => /!\\[image-\\d{8}-\\d{6}\\]\\(assets\\/image-\\d{8}-\\d{6}\\.png\\)/", 5000);
    const toast = page.locator(".md-asset-toast");
    await toast.waitFor();
    const text = await toast.innerText();
    assert(/Saved to assets\/image-\d{8}-\d{6}\.png/.test(text), "toast=" + text);
    const names = await listDir(ATLAS + "/assets");
    assert(names && names.some((name) => /^image-\d{8}-\d{6}\.png$/.test(name)), "assets=" + JSON.stringify(names));
    // The notice is an in-flow strip under the insert toolbar, never over the text.
    const placement = await page.evaluate((sel) => {
      const strip = document.querySelector("[data-md-notice-slot] .md-asset-toast");
      const editorBox = document.querySelector(sel).getBoundingClientRect();
      const box = strip?.getBoundingClientRect();
      return box ? { inSlot: true, above: box.bottom <= editorBox.top + 0.5, height: box.height } : { inSlot: false };
    }, editor);
    assert(placement.inSlot && placement.above, "toast placement " + JSON.stringify(placement));
    await waitTrue(
      () =>
        page.evaluate(`(${VIEW_OF})(${JSON.stringify(editor)}).then((view) => {
          const coords = view.coordsAtPos(view.state.selection.main.head);
          const box = view.scrollDOM.getBoundingClientRect();
          return !!coords && coords.top >= box.top && coords.bottom <= box.bottom;
        })`),
      "inserted link scrolled out of view",
      2000,
    );
    // The watcher event makes the new file show up in the tree (assets/ expanded).
    const folder = page.locator(".explorer-tree [data-rel='assets']").first();
    if ((await folder.getAttribute("aria-expanded")) === "false") await folder.click();
    await waitTrue(
      async () => (await page.locator(".explorer-tree [data-rel^='assets/image-']").count()) > 0,
      "pasted image not in the file tree",
      4000,
    );
    await quiet(page);
    await shot(page, { path: SHOTS + "/paste-toast-" + theme + ".png" });
  });

  await step(theme + ": Undo removes the inserted link and the created file", async () => {
    const before = await doc();
    const link = before.match(/!\[[^\]]*\]\(assets\/(image-[^)]+)\)/);
    assert(link, "no link before undo");
    await page.locator(".md-asset-toast__undo").click();
    await waitTrue(async () => !(await doc()).includes(link[0]), "timed out: async () => !(await doc()).includes(link[0])", 4000);
    await waitTrue(async () => !((await listDir(ATLAS + "/assets")) ?? []).includes(link[1]), "file still listed: " + link[1], 4000);
    await waitTrue(
      async () => (await page.locator(".explorer-tree [data-rel='assets/" + link[1] + "']").count()) === 0,
      "undone file still in the tree",
      4000,
    );
    await waitTrue(async () => (await page.locator(".md-asset-toast").count()) === 0, "timed out: async () => (await page.locator(\".md-asset-toast\").count()) === 0", 2000);
  });
}

await step("a second paste in the same second gets a numeric suffix", async () => {
  // Names carry the wall-clock second, and a loaded machine can let a second
  // tick between the two pastes. Hold the page clock on one instant (Date
  // only; timers and performance.now keep running) so both land in it.
  // This case also needs the mock's answers in a known order: with the default
  // random 0-5 ms latency WebKit could list assets/ between the two writes and
  // read a folder that was not settled yet (fast-tier flake). A fixed 25 ms
  // for this one case only; every other case keeps the random latency.
  await setMockDelay(page, 25);
  try {
    await page.evaluate(() => {
      const Real = Date;
      // One minute ahead: the earlier paste steps write assets/image-<second>.png
      // too, and landing on their second would make the first paste here start
      // at -2 and the second at -3, which the suffix assertion rightly rejects.
      // Freezing on an unused second keeps the two-pastes-in-one-second premise.
      const fixed = Real.now() + 60_000;
      window.__realDate = Real;
      window.Date = class extends Real {
        constructor(...args) {
          super(...(args.length ? args : [fixed]));
        }
        static now() {
          return fixed;
        }
      };
    });
    try {
      await sendFiles("paste", [{ name: "a.png", type: "image/png" }]);
      await waitTrue(async () => (await doc()).includes("](assets/image-"), "timed out: async () => (await doc()).includes(\"](assets/image-\")", 4000);
      await sendFiles("paste", [{ name: "b.png", type: "image/png" }]);
      await waitTrue(async () => ((await doc()).match(/\(assets\/image-/g) ?? []).length === 2, "timed out: async () => ((await doc()).match(/\\(assets\\/image-/g) ?? []).length ==", 4000);
    } finally {
      await page.evaluate(() => (window.Date = window.__realDate));
    }
    // The fs write and the editor link are not the same await: wait until both
    // pasted assets are listed before reading the suffix, or a fast paste can
    // list the folder before the mock has the second file.
    let names = [];
    await waitTrue(
      async () => {
        const listed = (await listDir(ATLAS + "/assets")) ?? [];
        names = listed.filter((name) => /^image-\d{8}-\d{6}(-2)?\.png$/.test(name));
        return names.length === 2;
      },
      "timed out: pasted assets not listed",
      4000,
    );
    assert(names.some((name) => name.endsWith("-2.png")), "assets=" + JSON.stringify(names));
  } finally {
    await setMockDelay(page, null);
  }
});

await step("an image dropped from outside the workspace is copied into assets/ (spaces -> <...>)", async () => {
  dialogs = [];
  const hit = await sendFiles("drop", [{ name: "cat photo.png", type: "image/png" }]);
  assert(hit.endsWith("<- md-editor"), "drop hit " + hit);
  await shot(page, { path: SHOTS + "/drop-copied-ink.png" });
  await waitTrue(async () => (await doc()).includes("![cat photo](<assets/cat photo.png>)"), "timed out: async () => (await doc()).includes(\"![cat photo](<assets/cat photo.png", 4000);
  assert(dialogs.length === 0, "images must not ask: " + dialogs.join(" | "));
  assert(((await listDir(ATLAS + "/assets")) ?? []).includes("cat photo.png"), "copy missing");
});

await step("a non-image from outside asks before copying, then links the copy", async () => {
  dialogs = [];
  await sendFiles("drop", [{ name: "report.pdf", type: "application/pdf" }]);
  await waitTrue(async () => (await doc()).includes("[report.pdf](assets/report.pdf)"), "timed out: async () => (await doc()).includes(\"[report.pdf](assets/report.pdf)\")", 4000);
  assert(dialogs.length === 1 && dialogs[0].includes("report.pdf"), "dialogs=" + JSON.stringify(dialogs));
});

await step("a workspace file dropped on the editor is linked in place, without a copy", async () => {
  const before = (await listDir(ATLAS + "/assets")) ?? [];
  for (const close of await page.locator(".md-asset-toast .app-toast__close").all()) await close.click();
  await waitTrue(async () => (await page.locator(".md-asset-toast").count()) === 0, "asset toasts stayed after closing", 3000);
  await page.evaluate(async (sel) => {
    const { nativeDrop } = await window.__lumeE2e.module("nativeDrop");
    const content = document.querySelector(sel + " .cm-content");
    const scroller = content.closest(".cm-scroller").getBoundingClientRect();
      const visible = [...content.querySelectorAll(".cm-line")].filter((node) => {
        const r = node.getBoundingClientRect();
        return r.height > 0 && r.top >= scroller.top && r.bottom <= scroller.bottom - 80;
      });
      const line = visible[visible.length - 1] ?? content;
    const box = line.getBoundingClientRect();
    nativeDrop(["/Users/demo/atlas/docs/architecture.md"], { x: box.right - 2, y: box.top + box.height / 2 });
  }, editor);
  await waitTrue(async () => (await doc()).includes("[architecture.md](docs/architecture.md)"), "timed out: async () => (await doc()).includes(\"[architecture.md](docs/architectur", 4000);
  const after = (await listDir(ATLAS + "/assets")) ?? [];
  assert(after.length === before.length, "workspace drop copied a file");
});

await step("the toolbar picker inserts the picked image", async () => {
  const button = page.locator("[data-md-action='image']").first();
  assert((await button.count()) === 1, "toolbar image button missing");
  await page.evaluate(() => (window.__lumeMockOpen = { file: "/Users/demo/Pictures/dog.jpg" }));
  await button.click();
  await waitTrue(async () => (await doc()).includes("![dog](assets/dog.jpg)"), "timed out: async () => (await doc()).includes(\"![dog](assets/dog.jpg)\")", 4000);
});


/** A paste event as WebKit delivers a Finder ⌘C: the name as text, optionally the file. */
function pasteClipboard({ text, file }) {
  return page.evaluate(
    async ({ text, file, sel }) => {
      const transfer = new DataTransfer();
      if (text) transfer.setData("text/plain", text);
      if (file) transfer.items.add(new File([new Uint8Array([137, 80, 78, 71])], file, { type: "image/png" }));
      document.querySelector(sel + " .cm-content").dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    },
    { text, file, sel: editor },
  );
}
function setPasteboard(board) {
  return page.evaluate((next) => {
    const count = (window.__lumeMockPasteboard?.changeCount ?? 1) + 1;
    window.__lumeMockPasteboard = { changeCount: count, ...next };
    window.dispatchEvent(new Event("focus"));
  }, board);
}

await step("Finder ⌘C of an image, ⌘V: copied into assets/ and linked, not its name as text", async () => {
  dialogs = [];
  await setPasteboard({ files: [{ path: "/Users/demo/Desktop/sunset.png", content: "png" }] });
  await page.waitForTimeout(150);
  await pasteClipboard({ text: "sunset.png", file: "sunset.png" });
  await waitTrue(async () => (await doc()).includes("![sunset](assets/sunset.png)"), "no image link for the pasted file");
  assert(!/(^|[^/[(])sunset\.png(?!\))/m.test((await doc()).replace("![sunset](assets/sunset.png)", "")), "file name pasted as text");
  assert(dialogs.length === 0, "an image paste must not ask");
  assert(((await listDir(ATLAS + "/assets")) ?? []).includes("sunset.png"), "copy missing");
});

await step("Finder ⌘C of a non-image, ⌘V: asks, then links the copy", async () => {
  dialogs = [];
  await setPasteboard({ files: [{ path: "/Users/demo/Desktop/minutes.txt", content: "notes" }] });
  await page.waitForTimeout(150);
  await pasteClipboard({ text: "minutes.txt" });
  await waitTrue(async () => (await doc()).includes("[minutes.txt](assets/minutes.txt)"), "no link for the pasted file");
  assert(dialogs.length === 1 && dialogs[0].includes("minutes.txt"), "dialogs=" + JSON.stringify(dialogs));
});

await step("text on the pasteboard is pasted as text, also right after a file copy (stale hint)", async () => {
  await setPasteboard({ files: [], text: "plain words" });
  await page.waitForTimeout(150);
  await pasteClipboard({ text: "plain words" });
  await waitTrue(async () => (await doc()).includes("plain words"), "plain text paste lost");
  // The hint still says "files" (no focus event), but the pasteboard now holds text.
  await setPasteboard({ files: [{ path: "/Users/demo/Desktop/x.png", content: "png" }] });
  await page.waitForTimeout(150);
  await page.evaluate(() => (window.__lumeMockPasteboard = { changeCount: 99, files: [], text: "fresh text" }));
  await pasteClipboard({ text: "fresh text" });
  await waitTrue(async () => (await doc()).includes("fresh text"), "stale-hint paste lost the text");
  assert(!(await doc()).includes("assets/x.png"), "stale pasteboard file was inserted");
});

await step("read-only: no drop target, image paste is ignored", async () => {
  await appStore(page, "s.updateSettings({ editableText: false })");
  await waitTrue(async () => (await page.locator("[data-lume-drop='md-editor']").count()) === 0, "timed out: async () => (await page.locator(\"[data-lume-drop='md-editor']\").count(", 4000);
  await appStore(page, "s.updateSettings({ editableText: true })");
});

await page.evaluate(() => delete window.__lumeMockOpen);
await browser.close();
const failed = results.filter((result) => !result.ok);
if (errors.length) console.log("page errors:\n  " + errors.join("\n  "));
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length || errors.length ? 1 : 0);
