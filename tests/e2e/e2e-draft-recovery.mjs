// Crash-safe unsaved drafts (task-43) — browser mock coverage.
//
// Proves that typed-but-unsaved text is written to the persisted state blob
// (localStorage in the browser mock, state.json in Tauri), survives a full page
// reload, comes back as a dirty tab with the exact editor text and the original
// mtime, clears immediately on save, follows a rename, is dropped when its tab
// is gone, and reports drafts that hit the 512 KiB / 2 MiB caps.
//
// Run with the shared dev server: node tests/e2e/e2e-draft-recovery.mjs
import { baseUrl, clipboardPermissions, frames, getBrowser, quiet, shot, until } from "./harness.mjs";

const base = baseUrl;
const ATLAS = "/Users/demo/atlas";
const CODE_FILE = ATLAS + "/src/main.rs";
const RENAMED_FILE = ATLAS + "/src/main-renamed.rs";
const README = ATLAS + "/README.md";
const STATE_KEY = "lume.mock.state.v1";
const CODE_URL = "/?scene=code&theme=ink&lang=zh";
const DOCS_URL = "/?scene=docs&theme=linen&lang=zh";
// A plain URL loads the persisted session instead of a fixed scene fixture:
// that is how the rename/remap reload is verified end to end.
const SESSION_URL = "/?theme=ink&lang=zh";

const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
  permissions: clipboardPermissions,
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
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
    await shot(page, { path: ".screenshots/draft-recovery-fail.png" }).catch(() => undefined);
  }
}

async function goto(path, wait = "networkidle") {
  await page.goto(base + path, { waitUntil: wait });
}

async function waitCodeEditor() {
  await page.locator(".cm-content").first().waitFor({ timeout: 15000 });
  // The editor mounts before the file text (and a restored draft) arrives.
  await until(async () => {
    if (!(await page.locator(".cm-content").first().innerText()).trim()) throw new Error("code editor stayed empty");
  }, { timeout: 8000 });
  await quiet(page, { idleMs: 150 });
}

const dirtyDots = () => page.locator(".tabbar__dirty").count();
const tabLabels = () => page.locator(".tabbar__label").allInnerTexts();

async function savedState() {
  return page.evaluate((key) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }, STATE_KEY);
}

async function savedDrafts() {
  const state = await savedState();
  return Array.isArray(state?.session?.drafts) ? state.session.drafts : [];
}

async function waitForDraft(path, needle, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const drafts = await savedDrafts();
    const record = drafts.find((item) => item && item.path === path);
    if (record && (needle === undefined || String(record.text ?? "").includes(needle))) return record;
    await page.waitForTimeout(120);
  }
  throw new Error("draft for " + path + " was not persisted within " + timeout + "ms");
}

async function waitForNoDraft(path, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const drafts = await savedDrafts();
    if (!drafts.some((item) => item && item.path === path)) return;
    await page.waitForTimeout(120);
  }
  throw new Error("draft for " + path + " is still persisted");
}

async function codeText() {
  return page.locator(".cm-content").first().innerText();
}

async function typeInCode(text) {
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(text);
  await page.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 }).catch(() => {});
}

async function saveWithShortcut() {
  const tab = page.locator(".tabbar__tab").filter({ has: page.locator(".tabbar__dirty") }).first();
  if ((await tab.count()) > 0) await tab.click();
  await page.keyboard.press("Meta+s");
  // A save either clears the dirty dot or raises a conflict banner.
  await until(async () => {
    const dirty = await page.locator(".tabbar__dirty").count();
    const conflict = await page.locator(".is-conflict").count();
    if (dirty !== 0 && conflict === 0) throw new Error("save did not settle");
  }).catch(() => {});
}

const row = (rel) => page.locator('[data-rel="' + rel + '"]').first();
const dialog = () => page.locator(".lm-modal.explorer-dialog");

async function renameOpenFile(oldRel, newName) {
  await row(oldRel).waitFor({ timeout: 10000 });
  await row(oldRel).click({ button: "right" });
  await page.locator(".lm-menu").waitFor({ timeout: 5000 });
  await page.getByRole("menuitem", { name: "重命名…", exact: true }).click();
  await dialog().waitFor({ timeout: 5000 });
  await dialog().locator("input").first().fill(newName);
  await page.keyboard.press("Enter");
  await dialog().waitFor({ state: "detached", timeout: 5000 });
  await quiet(page, { idleMs: 150 });
}

/* ------------------------------------------------------------------ */
/* 0. Clean slate: fresh mock state + mock filesystem                 */
/* ------------------------------------------------------------------ */
await goto(CODE_URL);
await page.evaluate(() => {
  localStorage.clear();
  sessionStorage.clear();
});
await goto(CODE_URL);
await waitCodeEditor();

/* ------------------------------------------------------------------ */
/* 1. Typing writes a durable draft keyed by file identity            */
/* ------------------------------------------------------------------ */
await step("an unsaved code edit is written to the persisted state blob", async () => {
  await typeInCode("// e2e-draft-crash");
  const record = await waitForDraft(CODE_FILE, "e2e-draft-crash");
  const expectedKey = ATLAS + "\u0000file\u0000" + CODE_FILE;
  if (record.key !== expectedKey) throw new Error("draft key is not the stable identity: " + record.key);
  if (record.workspaceId !== ATLAS) throw new Error("workspaceId=" + record.workspaceId);
  if (record.tabId !== "file:" + CODE_FILE) throw new Error("tabId=" + record.tabId);
  if (typeof record.savedMtime !== "number") throw new Error("savedMtime was not persisted");
  if (typeof record.updatedAt !== "number") throw new Error("updatedAt was not persisted");
  const state = await savedState();
  const restoredTab = (state?.session?.tabs ?? []).find(
    (item) => item?.target?.kind === "file" && item.target.path === CODE_FILE,
  );
  if (!restoredTab) throw new Error("the edited tab was not persisted with the draft");
  if ((await dirtyDots()) !== 1) throw new Error("tab is not dirty while the draft exists");
});

/* ------------------------------------------------------------------ */
/* 2. A full reload restores the draft as a dirty tab                */
/* ------------------------------------------------------------------ */
await step("reloading restores the draft as a dirty tab with the exact text", async () => {
  await page.reload({ waitUntil: "networkidle" });
  await waitCodeEditor();
  if ((await dirtyDots()) !== 1) throw new Error("restored tab is not dirty");
  const text = await codeText();
  if (!text.includes("e2e-draft-crash")) throw new Error("restored editor lost the draft text");
  const restored = await page.locator(".app-toast--draft").innerText({ timeout: 4000 }).catch(() => "");
  if (!restored.includes("已恢复")) throw new Error("no localized restored-draft notice: " + restored);
  await shot(page, { path: ".screenshots/draft-recovery-code-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 3. Saving clears the persisted draft immediately                  */
/* ------------------------------------------------------------------ */
await step("saving clears the persisted draft and reload shows clean disk text", async () => {
  await saveWithShortcut();
  if ((await dirtyDots()) !== 0) throw new Error("tab stayed dirty after save");
  await waitForNoDraft(CODE_FILE);
  await page.reload({ waitUntil: "networkidle" });
  await waitCodeEditor();
  if ((await dirtyDots()) !== 0) throw new Error("saved tab came back dirty");
  const text = await codeText();
  if (!text.includes("e2e-draft-crash")) throw new Error("saved text did not reach the mock disk");
  if ((await savedDrafts()).some((item) => item?.path === CODE_FILE)) {
    throw new Error("a saved draft was resurrected by the reload");
  }
});

/* ------------------------------------------------------------------ */
/* 4. The stored mtime still detects an external change              */
/* ------------------------------------------------------------------ */
await step("a restored draft keeps the mtime so Save reports a conflict", async () => {
  await typeInCode("// e2e-draft-conflict");
  const record = await waitForDraft(CODE_FILE, "e2e-draft-conflict");
  if (typeof record.savedMtime !== "number") throw new Error("draft has no saved mtime");
  // Simulate another program writing the file while Lume is closed. The mock
  // filesystem survives the reload in sessionStorage (the file was saved above).
  // The mock touch is synchronous and bumps the mtime by at least 1 s.
  await page.evaluate((path) => window.__lumeMockTouch?.(path), CODE_FILE);
  await page.reload({ waitUntil: "networkidle" });
  await waitCodeEditor();
  if ((await dirtyDots()) !== 1) throw new Error("draft was not restored after the external change");
  if (!(await codeText()).includes("e2e-draft-conflict")) throw new Error("restored text is missing");
  await page.keyboard.press("Meta+s");
  await page.locator(".code-banner.is-conflict").waitFor({ timeout: 6000 });
  if (!(await codeText()).includes("e2e-draft-conflict")) throw new Error("conflict discarded the local text");
  await shot(page, { path: ".screenshots/draft-recovery-conflict-linen.png" });
  await page.locator(".code-banner.is-conflict button", { hasText: "从磁盘重新加载" }).click();
  await until(async () => {
    if ((await dirtyDots()) !== 0) throw new Error("reload-from-disk did not clear dirty");
  });
  await waitForNoDraft(CODE_FILE);
});

/* ------------------------------------------------------------------ */
/* 5. Markdown keeps the same draft lifecycle                        */
/* ------------------------------------------------------------------ */
await step("Markdown drafts restore into edit mode after a reload", async () => {
  await goto(DOCS_URL);
  await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor .cm-content").waitFor({ timeout: 8000 });
  await frames(page);
  await page.locator(".md-source-editor .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n\n## Draft survives a restart");
  await page.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 }).catch(() => {});
  await waitForDraft(README, "Draft survives a restart");
  if ((await dirtyDots()) !== 1) throw new Error("Markdown tab is not dirty");
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".md-source-editor .cm-content").waitFor({ timeout: 15000 });
  await until(async () => {
    if ((await dirtyDots()) !== 1) throw new Error("restored Markdown tab is not dirty");
  });
  const text = await page.locator(".md-source-editor .cm-content").innerText();
  if (!text.includes("Draft survives a restart")) throw new Error("Markdown editor lost the draft text");
  await shot(page, { path: ".screenshots/draft-recovery-markdown-linen.png" });
  await page.keyboard.press("Meta+s");
  await page.locator(".tabbar__dirty").first().waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  await waitForNoDraft(README);
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });
  await until(async () => {
    if ((await dirtyDots()) !== 0) throw new Error("saved Markdown tab is still dirty");
  });
  if ((await page.locator(".md-content h2", { hasText: "Draft survives a restart" }).count()) !== 1) {
    throw new Error("saved Markdown heading is missing from the preview");
  }
});

/* ------------------------------------------------------------------ */
/* 6. Rename remaps the draft identity (survives a restart)          */
/* ------------------------------------------------------------------ */
await step("renaming a file moves its draft to the new identity", async () => {
  await goto(CODE_URL);
  await waitCodeEditor();
  await typeInCode("// e2e-draft-rename");
  await waitForDraft(CODE_FILE, "e2e-draft-rename");
  await renameOpenFile("src/main.rs", "main-renamed.rs");
  await waitForDraft(RENAMED_FILE, "e2e-draft-rename");
  if ((await savedDrafts()).some((item) => item?.path === CODE_FILE)) {
    throw new Error("the old draft identity survived the rename");
  }
  await goto(SESSION_URL);
  await waitCodeEditor();
  const labels = await tabLabels();
  if (!labels.some((label) => label.includes("main-renamed.rs"))) {
    throw new Error("renamed tab was not restored: " + labels.join(", "));
  }
  if ((await dirtyDots()) !== 1) throw new Error("remapped draft did not mark the tab dirty");
  if (!(await codeText()).includes("e2e-draft-rename")) throw new Error("remapped draft text was lost");
  await shot(page, { path: ".screenshots/draft-recovery-rename-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 7. Stale records are dropped on hydrate                           */
/* ------------------------------------------------------------------ */
await step("drafts for a closed tab are dropped and pruned on launch", async () => {
  // Add a ghost record next to the live one, then reload: the live draft must
  // come back and the ghost must be removed from the state file.
  // The session state is written on a debounce timer; let any pending write
  // land first so it cannot overwrite the record injected below.
  await page.waitForTimeout(1200);
  await page.evaluate((key) => {
    const state = JSON.parse(localStorage.getItem(key));
    const drafts = Array.isArray(state.session.drafts) ? state.session.drafts : [];
    drafts.push({
      key: "/Users/demo/atlas\u0000file\u0000/Users/demo/atlas/src/ghost.rs",
      workspaceId: "/Users/demo/atlas",
      kind: "file",
      path: "/Users/demo/atlas/src/ghost.rs",
      tabId: "file:/Users/demo/atlas/src/ghost.rs",
      text: "ghost draft",
      savedMtime: 1,
      updatedAt: Date.now(),
    });
    state.session.drafts = drafts;
    localStorage.setItem(key, JSON.stringify(state));
  }, STATE_KEY);
  await page.reload({ waitUntil: "networkidle" });
  await waitCodeEditor();
  if ((await dirtyDots()) !== 1) throw new Error("live draft was not restored next to the ghost");
  const deadline = Date.now() + 6000;
  let remaining = await savedDrafts();
  while (Date.now() < deadline && remaining.some((item) => item?.path?.endsWith("ghost.rs"))) {
    await page.waitForTimeout(150);
    remaining = await savedDrafts();
  }
  if (remaining.some((item) => item?.path?.endsWith("ghost.rs"))) {
    throw new Error("stale draft record was not pruned from the state file");
  }
});

await step("dropping the tab removes its draft from the persisted state", async () => {
  // Same debounce as above: let the pending session write land first.
  await page.waitForTimeout(1000);
  // Simulate "the tab was closed before the crash": keep the draft record but
  // remove the tab from the persisted session, then reload.
  await page.evaluate(({ key, path }) => {
    const state = JSON.parse(localStorage.getItem(key));
    state.session.tabs = (state.session.tabs ?? []).filter(
      (item) => !(item?.target?.kind === "file" && item.target.path === path),
    );
    localStorage.setItem(key, JSON.stringify(state));
  }, { key: STATE_KEY, path: RENAMED_FILE });
  await page.reload({ waitUntil: "networkidle" });
  await quiet(page);
  if ((await dirtyDots()) !== 0) throw new Error("a draft without a tab was restored as dirty");
  const deadline = Date.now() + 6000;
  let remaining = await savedDrafts();
  while (Date.now() < deadline && remaining.length > 0) {
    await page.waitForTimeout(150);
    remaining = await savedDrafts();
  }
  if (remaining.length > 0) throw new Error("orphan draft was not pruned: " + JSON.stringify(remaining));
});

/* ------------------------------------------------------------------ */
/* 8. Oversize drafts are skipped with a visible note                */
/* ------------------------------------------------------------------ */
await step("a 512 KiB+ draft is skipped and reported instead of persisted", async () => {
  await goto(DOCS_URL);
  await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor .cm-content").waitFor({ timeout: 8000 });
  await frames(page);
  await page.locator(".md-source-editor .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n" + "x".repeat(540 * 1024));
  await page.locator(".app-toast--draft").waitFor({ timeout: 8000 });
  const notice = await page.locator(".app-toast--draft").innerText();
  if (!notice.includes("过大")) throw new Error("oversize draft notice is missing/not localized: " + notice);
  await shot(page, { path: ".screenshots/draft-recovery-oversize-linen.png" });
  const drafts = await savedDrafts();
  if (drafts.some((item) => item?.path === README)) throw new Error("oversize draft was persisted anyway");
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });
  await until(async () => {
    if ((await dirtyDots()) !== 0) throw new Error("skipped oversize draft came back dirty");
  });
  if ((await page.locator(".md-content").innerText()).includes("xxxxxxxxxx")) {
    throw new Error("oversize draft text leaked into the restored document");
  }
});

/* ------------------------------------------------------------------ */
/* 9. Nothing binary/preview is persisted (sanity)                   */
/* ------------------------------------------------------------------ */
await step("only text-file drafts exist in the persisted payload", async () => {
  const drafts = await savedDrafts();
  for (const record of drafts) {
    if (record?.kind !== "file") throw new Error("non-file draft kind persisted: " + record?.kind);
    if (!String(record.path ?? "").startsWith("/")) throw new Error("relative draft path: " + record?.path);
  }
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
