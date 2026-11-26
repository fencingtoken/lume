// System pasteboard + Finder drag-and-drop (os-clipboard) — browser mock coverage.
//
// The mock pasteboard (window.__lumeMockPasteboard) and mock Finder drops
// (window.__lumeMockDropFiles / __lumeMockDropPaths) stand in for NSPasteboard
// and Tauri's onDragDropEvent. Covers: Finder ⌘C -> tree Paste (files,
// folders, conflict names, image), the Lume-vs-system priority by
// changeCount (copy, cut = move, newer text keeps Lume's clipboard), Lume Copy
// writing file URLs, drops onto tree folders, and drops on the preview area
// (add / switch / reveal folder, open workspace file, outside file tab,
// standalone fallback, several files, overlay titles).
//
// Run against a dev server: LUME_URL=http://127.0.0.1:5174 node tests/e2e/e2e-os-clipboard.mjs
import { appStore, baseUrl, getBrowser, shot, until } from "./harness.mjs";

const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push("pageerror: " + error));
page.on("console", (message) => {
  if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push("console: " + message.text());
});

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
    await shot(page, { path: ".screenshots/os-clipboard-fail.png" }).catch(() => undefined);
  }
}

const ATLAS = "/Users/demo/atlas";
const row = (rel) => page.locator('.explorer-tree [data-rel="' + rel + '"]').first();
const menu = () => page.locator(".lm-menu");
const menuItem = (label) =>
  page.locator(".lm-menu__label").filter({ hasText: new RegExp("^" + label.replace(/[.*+?^$()|[\]\\]/g, "\\$&") + "$") }).first().locator("xpath=..");

async function reset(path = "/?scene=docs&theme=ink&lang=zh") {
  await page.goto(baseUrl + path, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    sessionStorage.clear();
    localStorage.removeItem("lume.mock.state.v1");
  });
  await page.goto(baseUrl + path, { waitUntil: "networkidle" });
  if (!path.includes("welcome")) await page.locator("[data-rel]").first().waitFor();
}

/** Simulate Finder ⌘C: new pasteboard contents with a bumped changeCount. */
async function finderCopy(contents) {
  await page.evaluate((next) => {
    const board = (window.__lumeMockPasteboard ??= { changeCount: 1, files: [] });
    board.changeCount += 1;
    board.files = next.files ?? [];
    board.image = Boolean(next.image);
    board.text = next.text ?? null;
  }, contents);
}

async function pasteViaMenu(rel, label = "粘贴") {
  await row(rel).click({ button: "right" });
  await menu().waitFor();
  const item = menuItem(label);
  await until(async () => {
    if (await item.isDisabled()) throw new Error("Paste is disabled");
  });
  await item.click();
  await menu().waitFor({ state: "detached" });
}

async function treeHas(rel, timeout = 5000) {
  await until(async () => {
    if ((await row(rel).count()) === 0) throw new Error("missing row " + rel);
  }, { timeout });
}

async function state(body) {
  return appStore(page, body);
}
/* A. Finder ⌘C -> Paste in the tree ---------------------------------- */
await reset();

await step("Finder files and folders paste into a tree folder (copy, recursive)", async () => {
  await finderCopy({
    files: [
      { path: "/Users/demo/Desktop/notes.txt", content: "from finder" },
      { path: "/Users/demo/Desktop/assets", kind: "dir", entries: { "logo.svg": "<svg/>", "icons/": "", "icons/a.txt": "a" } },
    ],
  });
  // Paste is enabled although Lume's own clipboard is empty.
  if (await state("return s.clipboard")) throw new Error("Lume clipboard should be empty");
  await pasteViaMenu("docs");
  await treeHas("docs/notes.txt");
  await treeHas("docs/assets");
  const node = await state("return s.fileOpNotice");
  if (node?.kind !== "pasted") throw new Error("expected a pasted notice, got " + JSON.stringify(node));
  await row("docs/assets").click();
  await treeHas("docs/assets/icons");
  await treeHas("docs/assets/logo.svg");
});

await step("pasting the same Finder copy again never overwrites", async () => {
  await pasteViaMenu("docs");
  await treeHas("docs/notes 副本.txt");
  await treeHas("docs/assets 副本");
});

await step("a raw image on the pasteboard is saved as a PNG", async () => {
  await finderCopy({ image: true });
  await pasteViaMenu("docs");
  await until(async () => {
    const names = await page.locator('.explorer-tree [data-rel^="docs/粘贴的图片 "]').count();
    if (names !== 1) throw new Error("expected one pasted image row, got " + names);
  });
});

await step("plain text only (e.g. ⌥⌘C paths) does not paste files", async () => {
  await finderCopy({ text: ATLAS + "/README.md" });
  await row("docs").click({ button: "right" });
  await menu().waitFor();
  await page.waitForTimeout(200);
  if (!(await menuItem("粘贴").isDisabled())) throw new Error("Paste should stay disabled for text");
  await page.keyboard.press("Escape");
});

/* B. Lume vs system priority ------------------------------------------ */
await step("Lume Copy writes file URLs to the system pasteboard", async () => {
  await row("README.md").click({ button: "right" });
  await menu().waitFor();
  await menuItem("复制").click();
  await until(async () => {
    const board = await page.evaluate(() => window.__lumeMockPasteboard);
    if (board?.files?.[0]?.path !== ATLAS + "/README.md") throw new Error("pasteboard: " + JSON.stringify(board));
    const change = await state("return s.clipboard && s.clipboard.pasteboardChange");
    if (change !== board.changeCount) throw new Error("changeCount not recorded: " + change);
  });
});

await step("Lume's clipboard wins while the pasteboard is unchanged", async () => {
  await pasteViaMenu("docs");
  await treeHas("docs/README.md");
});

await step("a newer Finder copy wins over Lume's clipboard (⌘V on the tree)", async () => {
  await finderCopy({ files: [{ path: "/Users/demo/Desktop/finder-only.md", content: "# finder" }] });
  await row("docs").click();
  await row("docs").focus();
  await page.keyboard.press("Meta+v");
  await treeHas("docs/finder-only.md");
});

await step("newer plain text keeps Lume's cut, which moves on paste", async () => {
  await row("docs/finder-only.md").click({ button: "right" });
  await menu().waitFor();
  await menuItem("剪切").click();
  await until(async () => {
    const change = await state("return s.clipboard && s.clipboard.pasteboardChange");
    if (typeof change !== "number") throw new Error("cut changeCount not recorded");
  });
  await finderCopy({ text: "some snippet" });
  await pasteViaMenu("src");
  await treeHas("src/finder-only.md");
  await until(async () => {
    if ((await row("docs/finder-only.md").count()) !== 0) throw new Error("cut source still listed");
  });
});
/* C. Finder drops ------------------------------------------------------ */
async function drag(selector, paths, { drop = true, leave = false } = {}) {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error("no box for " + selector);
  const x = box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, 240);
  await page.evaluate(
    ({ x, y, paths, drop, leave }) => {
      window.__lumeMockDropPaths = paths;
      const transfer = new DataTransfer();
      for (const path of paths) transfer.items.add(new File(["x"], path.split("/").pop()));
      const target = document.elementFromPoint(x, y);
      const fire = (type) =>
        target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer }));
      if (leave) {
        fire("dragleave");
        return;
      }
      fire("dragenter");
      fire("dragover");
      if (drop) fire("drop");
    },
    { x, y, paths, drop, leave },
  );
}

async function setDropFiles(files) {
  await page.evaluate((list) => {
    window.__lumeMockDropFiles = list;
  }, files);
}

const overlayTitle = () => page.locator(".explorer-drop__title");

async function expectOverlay(paths, expected) {
  await drag(".app-main", paths, { drop: false });
  await until(async () => {
    const text = (await overlayTitle().innerText()).trim();
    if (text !== expected) throw new Error("overlay title " + JSON.stringify(text) + " != " + expected);
  });
  const scope = await page.locator(".explorer-drop").getAttribute("data-drop-scope");
  if (scope !== "preview") throw new Error("overlay should cover the preview area only, got " + scope);
  await drag(".app-main", paths, { drop: false, leave: true });
  await page.locator(".explorer-drop").waitFor({ state: "detached" });
}

const DROP_FILES = [
  { path: "/Users/demo/Desktop/dropped.md", content: "# dropped" },
  { path: "/Users/demo/Desktop/report.md", content: "# Report body" },
  { path: "/Users/demo/Desktop/b.md", content: "b" },
  { path: "/Users/demo/Desktop/c.md", content: "c" },
  { path: "/Users/demo/inbox", kind: "dir" },
];
await reset();
await setDropFiles(DROP_FILES);

await step("a drop onto a tree folder highlights it and copies there", async () => {
  await drag('.explorer-tree [data-rel="docs"]', ["/Users/demo/Desktop/dropped.md"], { drop: false });
  await until(async () => {
    const cls = await row("docs").getAttribute("class");
    if (!cls?.includes("is-drop-target")) throw new Error("folder row not highlighted: " + cls);
  });
  if ((await page.locator(".explorer-drop").count()) !== 0) throw new Error("preview overlay shown over the tree");
  await drag('.explorer-tree [data-rel="docs"]', ["/Users/demo/Desktop/dropped.md"]);
  await treeHas("docs/dropped.md");
  if ((await page.locator(".is-drop-target").count()) !== 0) throw new Error("highlight left behind");
});

await step("overlay titles name what the drop will do", async () => {
  await expectOverlay(["/Users/demo/Desktop/report.md"], "松开以打开 report.md");
  await expectOverlay(["/Users/demo/inbox"], "松开以添加工作区 inbox");
  await expectOverlay([ATLAS], "atlas 已打开，松开切换过去");
  await expectOverlay(["/Users/demo/Desktop/b.md", "/Users/demo/Desktop/c.md", ATLAS + "/README.md"], "松开以打开 3 个文件");
  await drag(".app-main", ["/Users/demo/Desktop/report.md"], { drop: false });
  await overlayTitle().waitFor();
  await shot(page, { path: ".screenshots/os-clipboard-drop-overlay.png" });
  await drag(".app-main", ["/Users/demo/Desktop/report.md"], { drop: false, leave: true });
});

await step("preview drop: new folder becomes the active workspace", async () => {
  const before = await state("return s.workspaces.length");
  await drag(".app-main", ["/Users/demo/inbox"]);
  await until(async () => {
    const active = await state("return s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.path");
    if (active !== "/Users/demo/inbox") throw new Error("active workspace " + active);
  });
  if ((await state("return s.workspaces.length")) !== before + 1) throw new Error("workspace not added once");
});

await step("preview drop: an open workspace is switched to, not added again", async () => {
  const before = await state("return s.workspaces.length");
  await drag(".app-main", [ATLAS]);
  await until(async () => {
    if ((await state("return s.activeWorkspaceId")) !== ATLAS) throw new Error("not switched to atlas");
  });
  if ((await state("return s.workspaces.length")) !== before) throw new Error("workspace duplicated");
});
await step("preview drop: a folder inside a workspace is revealed in the tree", async () => {
  await drag(".app-main", [ATLAS + "/docs/guide"]);
  await treeHas("docs/guide");
  await until(async () => {
    if ((await row("docs/guide").getAttribute("aria-expanded")) !== "true") throw new Error("docs/guide not expanded");
  });
  const nested = await state("return s.workspaces.filter((w) => w.path === '" + ATLAS + "/docs/guide').length");
  if (nested !== 0) throw new Error("a nested workspace was created");
});

await step("preview drop: a workspace file opens as a kept tab", async () => {
  await drag(".app-main", [ATLAS + "/docs/architecture.md"]);
  await until(async () => {
    const tab = await state("return s.tabs.find((t) => t.id === s.activeTabId)");
    if (tab?.id !== "file:" + ATLAS + "/docs/architecture.md") throw new Error("active tab " + tab?.id);
    if (tab.preview) throw new Error("tab should be kept, not preview");
  });
});

await step("preview drop: an outside file opens read-only with a marker and persists", async () => {
  await drag(".app-main", ["/Users/demo/Desktop/report.md"]);
  const marker = page.locator('.tabbar__tab.is-active [data-outside="true"]');
  await marker.waitFor();
  // The badge sits on the type icon, not in the name's trailing slot.
  if ((await page.locator(".tabbar__tab.is-active .tabbar__icon-host [data-outside]").count()) !== 1) {
    throw new Error("outside badge is not on the file icon");
  }
  const title = await page.locator(".tabbar__tab.is-active").getAttribute("title");
  if (title !== "/Users/demo/Desktop/report.md") throw new Error("tab title " + title);
  const tab = await state("return s.tabs.find((t) => t.id === s.activeTabId)");
  if (!tab?.outside || !tab.external || tab.workspaceId !== ATLAS) throw new Error("tab " + JSON.stringify(tab));
  await page.getByText("Report body").first().waitFor();
  await shot(page, { path: ".screenshots/os-clipboard-outside-tab.png" });
  await state("s.updateSettings({ theme: 'linen' })");
  await page.waitForTimeout(400);
  await shot(page, { path: ".screenshots/os-clipboard-outside-tab-linen.png" });
  await state("s.updateSettings({ theme: 'ink' })");
  await state("return s.persistNow(true)");
  // Without ?scene the mock restores the saved session (an interactive relaunch).
  await page.goto(baseUrl + "/?theme=ink&lang=zh", { waitUntil: "networkidle" });
  await setDropFiles(DROP_FILES);
  await until(async () => {
    const restored = await state("return s.tabs.find((t) => t.target.path === '/Users/demo/Desktop/report.md')");
    if (!restored?.outside) throw new Error("outside tab not restored");
  }, { timeout: 8000 });
});

await step("preview drop: several files open in turn, the last one is active", async () => {
  await drag(".app-main", [ATLAS + "/README.md", "/Users/demo/Desktop/b.md", "/Users/demo/Desktop/c.md"]);
  await until(async () => {
    const active = await state("return s.activeTabId");
    if (active !== "file:/Users/demo/Desktop/c.md") throw new Error("active " + active);
    const ids = await state("return s.tabs.map((t) => t.id)");
    for (const id of ["file:" + ATLAS + "/README.md", "file:/Users/demo/Desktop/b.md"]) {
      if (!ids.includes(id)) throw new Error("missing tab " + id);
    }
  });
});

await step("closing an outside tab revokes its grant", async () => {
  await state("return s.persistNow(true)");
  await until(async () => {
    const kept = await page.evaluate(() => window.__lumeMockOutsideRetained ?? []);
    if (!kept.includes("/Users/demo/Desktop/b.md")) throw new Error("b.md not retained: " + JSON.stringify(kept));
  });
  await state("return s.closeTab('file:/Users/demo/Desktop/b.md')");
  await state("return s.persistNow(true)");
  await until(async () => {
    const kept = await page.evaluate(() => window.__lumeMockOutsideRetained ?? []);
    if (kept.includes("/Users/demo/Desktop/b.md")) throw new Error("b.md still retained");
    if (!kept.includes("/Users/demo/Desktop/c.md")) throw new Error("c.md dropped: " + JSON.stringify(kept));
  });
});

await step("an unknown dropped path reports an error instead of 'only folders'", async () => {
  await drag(".app-main", ["/Users/demo/Desktop/ghost.bin"]);
  await page.locator(".explorer-drop-toast").filter({ hasText: "无法打开「ghost.bin」" }).waitFor();
});

await step("without a workspace an outside file opens as a standalone file", async () => {
  await reset("/?scene=welcome&theme=ink&lang=zh");
  await setDropFiles([{ path: "/Users/demo/Desktop/report.md", content: "# Report body" }]);
  const target = (await page.locator(".app-main").count()) ? ".app-main" : "#root";
  await drag(target, ["/Users/demo/Desktop/report.md"]);
  await until(async () => {
    const ws = await state("return s.workspaces.find((w) => w.id === s.activeWorkspaceId)");
    if (ws?.kind !== "file" || ws.entryFile !== "/Users/demo/Desktop/report.md") throw new Error("workspace " + JSON.stringify(ws));
  });
});

const failed = results.filter((item) => !item.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
if (errors.length) console.log("page errors:\n  " + errors.slice(0, 8).join("\n  "));
await browser.close();
process.exit(failed.length || errors.length ? 1 : 0);