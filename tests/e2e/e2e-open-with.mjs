// Finder "Open With" / `open -a Lume` / the lume command — browser mock coverage.
//
// The mock stands in for RunEvent::Opened: window.__lumeMockOpenQueue seeds a
// cold-launch request (before the renderer is ready) and
// window.__lumeMockSystemOpen(paths) delivers one to the running app. Paths
// resolve like a Finder drop (__lumeMockDropFiles or fixture paths). Covers the
// cold-launch queue and every drop rule: new folder -> workspace, open
// workspace -> switch, folder inside -> reveal, workspace file -> kept tab,
// outside file -> read-only tab, several paths -> last file active, unknown
// path -> error, no workspace -> standalone file.
//
// Run against a dev server: LUME_URL=http://127.0.0.1:5201 node tests/e2e/e2e-open-with.mjs
import { appStore, baseUrl, getBrowser, shot, until } from "./harness.mjs";

const results = [];
const errors = [];
const browser = await getBrowser();

function watch(page) {
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push("pageerror: " + error));
  page.on("console", (message) => {
    if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push("console: " + message.text());
  });
}

let page;
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
    if (page) await shot(page, { path: ".screenshots/open-with-fail.png" }).catch(() => undefined);
  }
}

const ATLAS = "/Users/demo/atlas";
const DESK = "/Users/demo/Desktop";
const FILES = [
  { path: DESK + "/report.md", content: "# Report body" },
  { path: DESK + "/b.md", content: "b" },
  { path: DESK + "/c.md", content: "c" },
  { path: "/Users/demo/inbox", kind: "dir" },
];
const state = (body) => appStore(page, body);
const row = (rel) => page.locator('.explorer-tree [data-rel="' + rel + '"]').first();
const systemOpen = (paths) => page.evaluate((list) => window.__lumeMockSystemOpen(list), paths);

async function freshPage(initQueue) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await context.addInitScript(
    ({ files, queue }) => {
      window.__lumeMockDropFiles = files;
      if (queue) window.__lumeMockOpenQueue = queue;
      // A relaunch with a request: the test stores it before reloading.
      const relaunch = sessionStorage.getItem("e2e-open-with-queue");
      if (relaunch) {
        sessionStorage.removeItem("e2e-open-with-queue");
        window.__lumeMockOpenQueue = JSON.parse(relaunch);
      }
    },
    { files: FILES, queue: initQueue ?? null },
  );
  const next = await context.newPage();
  watch(next);
  return next;
}

async function activeTab() {
  return state("return s.tabs.find((t) => t.id === s.activeTabId) ?? null");
}

// Cold launch: the request is queued before the renderer is ready and handed
// over once the session is restored, after the restored tabs.
page = await freshPage([ATLAS + "/docs/architecture.md", DESK + "/report.md"]);
await page.goto(baseUrl + "/?scene=docs&theme=ink&lang=zh", { waitUntil: "networkidle" });

await step("cold launch: queued paths open once the renderer is ready", async () => {
  await until(async () => {
    const tab = await activeTab();
    if (tab?.target?.path !== DESK + "/report.md") throw new Error("active tab " + JSON.stringify(tab?.id));
    if (!tab.outside || tab.workspaceId !== ATLAS) throw new Error("outside tab " + JSON.stringify(tab));
  }, { timeout: 10000 });
  const kept = await state("return s.tabs.find((t) => t.id === 'file:" + ATLAS + "/docs/architecture.md') ?? null");
  if (!kept || kept.preview) throw new Error("workspace file not opened as a kept tab: " + JSON.stringify(kept));
  const left = await page.evaluate(() => window.__lumeMockOpenQueue);
  if (left?.length) throw new Error("queue not handed over: " + JSON.stringify(left));
  await page.getByText("Report body").first().waitFor();
  await shot(page, { path: ".screenshots/open-with-cold.png" });
});

await step("running app: a new folder becomes the active workspace", async () => {
  const before = await state("return s.workspaces.length");
  if ((await systemOpen(["/Users/demo/inbox"])) !== "delivered") throw new Error("not delivered");
  await until(async () => {
    const active = await state("return s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.path");
    if (active !== "/Users/demo/inbox") throw new Error("active workspace " + active);
  });
  if ((await state("return s.workspaces.length")) !== before + 1) throw new Error("workspace not added once");
});

await step("running app: an open workspace is switched to, not added again", async () => {
  const before = await state("return s.workspaces.length");
  await systemOpen([ATLAS]);
  await until(async () => {
    if ((await state("return s.activeWorkspaceId")) !== ATLAS) throw new Error("not switched to atlas");
  });
  if ((await state("return s.workspaces.length")) !== before) throw new Error("workspace duplicated");
});

await step("running app: a folder inside a workspace is revealed in the tree", async () => {
  await systemOpen([ATLAS + "/docs/guide"]);
  await until(async () => {
    if ((await row("docs/guide").getAttribute("aria-expanded")) !== "true") throw new Error("docs/guide not expanded");
  });
  const nested = await state("return s.workspaces.filter((w) => w.path === '" + ATLAS + "/docs/guide').length");
  if (nested !== 0) throw new Error("a nested workspace was created");
});

await step("running app: a workspace file opens as a kept tab", async () => {
  await systemOpen([ATLAS + "/README.md"]);
  await until(async () => {
    const tab = await activeTab();
    if (tab?.id !== "file:" + ATLAS + "/README.md") throw new Error("active tab " + tab?.id);
    if (tab.preview || tab.outside) throw new Error("tab " + JSON.stringify(tab));
  });
});

await step("running app: several paths open in turn, the last file is active", async () => {
  await systemOpen([DESK + "/b.md", ATLAS + "/docs/architecture.md", DESK + "/c.md"]);
  await until(async () => {
    const tab = await activeTab();
    if (tab?.id !== "file:" + DESK + "/c.md") throw new Error("active " + tab?.id);
    if (!tab.outside) throw new Error("c.md should be an outside tab");
    const ids = await state("return s.tabs.map((t) => t.id)");
    if (!ids.includes("file:" + DESK + "/b.md")) throw new Error("missing b.md tab");
  });
  const outside = page.locator('.tabbar__tab.is-active [data-outside="true"]');
  await outside.waitFor();
});

await step("running app: an unknown path reports an error", async () => {
  await systemOpen([DESK + "/ghost.bin"]);
  await page.getByText("无法打开「ghost.bin」").first().waitFor();
});

await step("cold launch with a saved session: the request wins over the restored active tab", async () => {
  // Leave a session whose active tab is a workspace file, then relaunch
  // (no ?scene: the mock restores the saved session) with a request queued.
  await systemOpen([ATLAS + "/README.md"]);
  await until(async () => {
    if ((await activeTab())?.id !== "file:" + ATLAS + "/README.md") throw new Error("README not active");
  });
  await state("return s.persistNow(true)");
  await page.evaluate((paths) => sessionStorage.setItem("e2e-open-with-queue", JSON.stringify(paths)), [DESK + "/report.md", ATLAS + "/docs/architecture.md"]);
  await page.goto(baseUrl + "/?theme=ink&lang=zh", { waitUntil: "networkidle" });
  await until(async () => {
    const tab = await activeTab();
    if (tab?.id !== "file:" + ATLAS + "/docs/architecture.md") throw new Error("active tab " + tab?.id);
    const ids = await state("return s.tabs.map((t) => t.id)");
    for (const id of ["file:" + ATLAS + "/README.md", "file:" + DESK + "/report.md"]) {
      if (!ids.includes(id)) throw new Error("missing tab " + id + " in " + JSON.stringify(ids));
    }
  }, { timeout: 10000 });
  const left = await page.evaluate(() => window.__lumeMockOpenQueue);
  if (left?.length) throw new Error("queue not handed over: " + JSON.stringify(left));
});

await page.context().close();

// No workspace at all: an outside file opens as a standalone file, both on a
// cold launch and when the app is already running.
page = await freshPage([DESK + "/b.md"]);
await page.goto(baseUrl + "/?scene=welcome&theme=ink&lang=zh", { waitUntil: "networkidle" });

await step("welcome, cold launch: an outside file opens as a standalone file", async () => {
  await until(async () => {
    const ws = await state("return s.workspaces.find((w) => w.id === s.activeWorkspaceId) ?? null");
    if (ws?.kind !== "file" || ws.entryFile !== DESK + "/b.md") throw new Error("workspace " + JSON.stringify(ws));
  }, { timeout: 10000 });
});

await step("standalone file current: another outside file opens as an outside tab there", async () => {
  await systemOpen([DESK + "/report.md"]);
  await until(async () => {
    const tab = await activeTab();
    if (tab?.target?.path !== DESK + "/report.md") throw new Error("active " + tab?.id);
  });
});

await page.context().close();

page = await freshPage(null);
await page.goto(baseUrl + "/?scene=welcome&theme=ink&lang=zh", { waitUntil: "networkidle" });

await step("welcome, running app: a folder becomes a workspace and leaves the welcome page", async () => {
  await until(async () => {
    if ((await page.evaluate(() => typeof window.__lumeMockSystemOpen)) !== "function") throw new Error("mock not loaded");
    if (!(await state("return s.hydrated"))) throw new Error("not hydrated");
  });
  await until(async () => {
    if ((await systemOpen([])) !== "delivered") throw new Error("renderer not ready yet");
  });
  await systemOpen(["/Users/demo/inbox"]);
  await until(async () => {
    const snapshot = await state("return { welcome: s.welcomeOpen, active: s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.path }");
    if (snapshot.welcome || snapshot.active !== "/Users/demo/inbox") throw new Error(JSON.stringify(snapshot));
  });
});

await page.context().close();

const failed = results.filter((item) => !item.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
if (errors.length) console.log("page errors:\n  " + errors.slice(0, 8).join("\n  "));
await browser.close();
process.exit(failed.length || errors.length ? 1 : 0);
