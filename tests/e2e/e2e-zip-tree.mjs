import { animationsDone, baseUrl, frames, getBrowser, quiet, shot, until } from "./harness.mjs";
import JSZip from "jszip";
import process from "node:process";

const base = baseUrl;
const outDir = process.env.LUME_SHOTS ?? ".screenshots";
const results = [];
const errors = [];
let activeStep = "boot";

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") {
    const location = message.location();
    errors.push("[" + activeStep + "] " + message.text() + (location.url ? " @ " + location.url : ""));
  }
});
page.on("requestfailed", (request) => {
  // Leaving a scene cancels its lazy modules that are still loading (vite
  // serves each source file as its own script); that abort is not an app error.
  if (request.resourceType() === "script" && request.failure()?.errorText === "net::ERR_ABORTED") return;
  errors.push("[" + activeStep + "] requestfailed: " + request.url() + " " + (request.failure()?.errorText ?? "unknown"));
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function step(name, fn) {
  activeStep = name;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}

// Waits for the scene's viewer to report content (or a state card), then
// for rendering and entrance transitions to settle.
async function go(scene, theme, lang) {
  await page.goto(base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang, { waitUntil: "networkidle" });
  const ready = scene === "pptx" ? ".pptx-counter" : ".zip-row, .office-state__title";
  await page.locator(ready).first().waitFor({ timeout: 20000 }).catch(() => {});
  await quiet(page, { idleMs: 200 });
  await animationsDone(page);
}

const row = (path) => page.locator('.zip-row[data-path="' + path + '"]');
const root = () => page.locator(".zip-list__scroll");

async function rows() {
  return page.evaluate(() =>
    [...document.querySelectorAll(".zip-row")].map((node) => ({
      path: node.getAttribute("data-path"),
      dir: node.getAttribute("data-dir") === "true",
      expanded: node.getAttribute("aria-expanded"),
      selected: node.getAttribute("aria-selected") === "true",
      level: node.getAttribute("aria-level"),
      depth: node.getAttribute("data-depth"),
      chevronOpen: !!node.querySelector(".zip-chevron.is-open"),
      name: node.querySelector(".zip-row__name")?.textContent ?? "",
      count: node.querySelector(".zip-row__count")?.textContent ?? null,
      size: node.querySelector(".zip-row__size")?.textContent ?? null,
      date: node.querySelector(".zip-row__date")?.textContent ?? null,
      paddingLeft: getComputedStyle(node).paddingLeft,
    })),
  );
}

async function footerText() {
  return (await page.locator(".zip-list__foot").textContent()) ?? "";
}

async function toolbarMeta() {
  return (await page.locator(".office-toolbar__meta").textContent()) ?? "";
}

async function expand(path) {
  const target = row(path);
  await target.waitFor({ state: "visible" });
  if ((await target.getAttribute("aria-expanded")) === "true") return;
  await target.click();
  await until(async () => assert((await target.getAttribute("aria-expanded")) === "true", path + " did not expand")).catch(() => {});
  await frames(page);
}

async function collapse(path) {
  const target = row(path);
  await target.waitFor({ state: "visible" });
  if ((await target.getAttribute("aria-expanded")) !== "true") return;
  await target.click();
  await until(async () => assert((await target.getAttribute("aria-expanded")) !== "true", path + " did not collapse")).catch(() => {});
  await frames(page);
}

await step("ink 1440: root-level entries only, folders collapsed, archive header and summary", async () => {
  await go("zip", "ink", "zh");
  const list = await rows();
  assert(list.length === 5, "root rows=" + list.length + " :: " + list.map((entry) => entry.path).join(","));
  assert(
    list.map((entry) => entry.path).join(",") === "assets,data,docs,src,README.md",
    "root order=" + list.map((entry) => entry.path).join(","),
  );
  for (const folder of list.filter((entry) => entry.dir)) {
    assert(folder.expanded === "false", folder.path + " aria-expanded=" + folder.expanded);
    assert(folder.chevronOpen === false, folder.path + " chevron open");
    assert(folder.count && /^\d+$/.test(folder.count), folder.path + " count=" + folder.count);
    assert(folder.level === "1", folder.path + " level=" + folder.level);
  }
  const docs = list.find((entry) => entry.path === "docs");
  assert(docs && docs.count === "6", "docs count=" + docs?.count);
  const scroller = await page.locator(".zip-list__scroll").getAttribute("role");
  assert(scroller === "tree", "tree role=" + scroller);
  assert((await page.locator('.zip-list__scroll [role="treeitem"]').count()) === 5, "treeitem count");
  const meta = await toolbarMeta();
  assert(meta.includes("9") && meta.includes("10"), "toolbar meta=" + meta);
  assert(/KB|B/.test(meta), "toolbar size missing=" + meta);
  const footer = await footerText();
  assert(footer.includes("9") && footer.includes("10"), "footer=" + footer);
  assert(footer.includes("180"), "footer total size=" + footer);
  assert(footer.includes("0 个"), "footer expanded count=" + footer);
  assert((await row("docs/notes.md").count()) === 0, "nested file rendered while collapsed");
  const selected = await page.locator(".zip-row.is-selected").getAttribute("data-path");
  assert(selected === "README.md", "default selection=" + selected);
  await page.locator(".zip-text").waitFor({ timeout: 4000 });
  assert((await page.locator(".zip-text").textContent()).includes("Lume review bundle"), "default preview");
  const readme = list.find((entry) => entry.path === "README.md");
  assert(readme?.size && /B/.test(readme.size), "file size=" + readme?.size);
  assert(readme?.date && readme.date.length > 0, "file modified time missing");
  await shot(page, { path: outDir + "/zip-tree-ink-1440.png" });
});

await step("ink 1440: expand nested folders, counts, indentation and chevron rotation", async () => {
  await expand("docs");
  let list = await rows();
  const docs = list.find((entry) => entry.path === "docs");
  assert(docs?.expanded === "true", "docs not expanded");
  assert(docs?.chevronOpen === true, "docs chevron did not rotate");
  const chevronTransform = await page
    .locator('.zip-row[data-path="docs"] .zip-chevron')
    .evaluate((node) => getComputedStyle(node).transform);
  assert(chevronTransform !== "none", "chevron transform=" + chevronTransform);
  assert(list.some((entry) => entry.path === "docs/notes.md"), "notes row missing");
  assert(list.some((entry) => entry.path === "docs/empty-folder"), "explicit empty folder missing");
  assert(list.some((entry) => entry.path === "docs/guide"), "guide row missing");
  assert((await page.locator('.zip-row[data-path="docs"]').count()) === 1, "duplicate docs folder row");
  const guide = list.find((entry) => entry.path === "docs/guide");
  assert(guide?.count === "3", "guide count=" + guide?.count);

  await expand("docs/guide");
  await expand("docs/guide/shortcuts");
  list = await rows();
  const keyboard = list.find((entry) => entry.path === "docs/guide/keyboard.md");
  const cheatsheet = list.find((entry) => entry.path === "docs/guide/shortcuts/cheatsheet.md");
  assert(keyboard?.level === "3", "keyboard level=" + keyboard?.level);
  assert(cheatsheet?.level === "4", "cheatsheet level=" + cheatsheet?.level);
  assert(
    Number.parseFloat(cheatsheet.paddingLeft) > Number.parseFloat(keyboard.paddingLeft),
    "nested indentation " + keyboard.paddingLeft + " vs " + cheatsheet.paddingLeft,
  );
  assert((await footerText()).includes("3 个"), "expanded summary after 3 folders");

  await expand("src");
  await expand("src/components");
  await expand("src/components/icons");
  list = await rows();
  assert(list.some((entry) => entry.path === "src/components/icons/moon.tsx"), "deep src file missing");
  const folderCount = list.filter((entry) => entry.dir && entry.expanded === "true").length;
  assert(folderCount === 6, "expanded folders=" + folderCount);
  await shot(page, { path: outDir + "/zip-tree-ink-1440-expanded.png" });
});

await step("ink 1440: collapse hides descendants and keeps chevron state in sync", async () => {
  await collapse("docs/guide");
  assert((await row("docs/guide/keyboard.md").count()) === 0, "keyboard row still visible after collapse");
  assert((await row("docs/guide/shortcuts").count()) === 0, "shortcuts row still visible after collapse");
  assert((await row("docs/guide").getAttribute("aria-expanded")) === "false", "guide still expanded");
  assert((await page.locator('.zip-row[data-path="docs/guide"] .zip-chevron.is-open').count()) === 0, "guide chevron still open");
  await collapse("docs");
  const list = await rows();
  assert(!list.some((entry) => entry.path === "docs/notes.md"), "docs child row remains after collapse");
  assert(!list.some((entry) => entry.path === "docs/empty-folder"), "empty folder remains after collapse");
  assert((await footerText()).includes("3 个"), "expanded summary should drop to 3");
});

await step("ink 1440: keyboard expand/collapse and roving focus", async () => {
  await root().focus();
  await page.keyboard.press("Home");
  await until(async () => {
    assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets", "Home focus");
  });
  await page.keyboard.press("ArrowRight");
  await until(async () => {
    assert((await row("assets").getAttribute("aria-expanded")) === "true", "ArrowRight did not expand assets");
    assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets", "focus jumped on expand");
  });
  await page.keyboard.press("ArrowRight");
  await until(async () => assert(
    (await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets/raw",
    "ArrowRight did not move into first child",
  ));
  assert(
    (await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets/raw",
    "ArrowRight did not move into first child",
  );
  await page.keyboard.press("ArrowLeft");
  await until(async () => {
    assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets", "ArrowLeft did not focus the parent");
  });
  await page.keyboard.press("ArrowLeft");
  await until(async () => {
    assert((await row("assets").getAttribute("aria-expanded")) === "false", "ArrowLeft did not collapse assets");
  });
  await page.keyboard.press("ArrowDown");
  await until(async () => {
    assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "data", "ArrowDown focus");
  });
  await page.keyboard.press("Enter");
  await until(async () => {
    assert((await row("data").getAttribute("aria-expanded")) === "true", "Enter did not expand data");
    assert((await row("data/checklist.csv").count()) === 1, "data child missing");
  });
  await page.keyboard.press(" ");
  await until(async () => {
    assert((await row("data").getAttribute("aria-expanded")) === "false", "Space did not collapse data");
  });
  await page.keyboard.press("End");
  await until(async () => assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "README.md", "End focus"));
  assert(
    (await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "README.md",
    "End focus",
  );
});

await step("ink 1440: expansion is remembered while previewing files and filtering", async () => {
  await expand("docs");
  await page.locator('.zip-row[data-path="README.md"]').click();
  await page.locator(".zip-text").waitFor({ timeout: 4000 });
  assert((await row("docs").getAttribute("aria-expanded")) === "true", "expansion reset after selecting a file");
  const filter = page.locator(".zip-list input");
  await filter.fill("notes");
  await until(async () => assert((await rows()).length === 1, "filter not applied"));
  let list = await rows();
  assert(list.length === 1, "filtered rows=" + list.length);
  assert(list[0].path === "docs/notes.md", "filtered path=" + list[0].path);
  assert(list[0].depth === "0", "filtered depth=" + list[0].depth);
  await page.locator('.zip-row[data-path="docs/notes.md"]').click();
  await page.waitForFunction(
    () => (document.querySelector(".zip-text")?.textContent ?? "").includes("Review notes"),
    null,
    { timeout: 5000 },
  );
  await filter.fill("");
  await until(async () => {
    assert((await row("docs").getAttribute("aria-expanded")) === "true", "expansion reset after clearing filter");
    assert((await row("docs/notes.md").count()) === 1, "notes row missing after filter clear");
  });
});

await step("ink 1440: file preview still works for text and image entries", async () => {
  await expand("assets");
  await page.locator('.zip-row[data-path="assets/cover.png"]').click();
  await page.locator(".zip-image").waitFor({ state: "visible", timeout: 5000 });
  const blobUrl = await page.locator(".zip-image").getAttribute("src");
  assert(blobUrl && blobUrl.startsWith("blob:"), "image src=" + blobUrl);
  const selected = await page.locator(".zip-row.is-selected").getAttribute("data-path");
  assert(selected === "assets/cover.png", "image selection=" + selected);
  await shot(page, { path: outDir + "/zip-tree-ink-1440-image.png" });
});

await step("ink 1440: junk entries and duplicate folder entries are hidden", async () => {
  const allPaths = (await rows()).map((entry) => entry.path);
  assert(!allPaths.some((path) => path?.includes("__MACOSX")), "__MACOSX leaked: " + allPaths.join(","));
  assert(!allPaths.some((path) => path?.includes(".DS_Store")), ".DS_Store leaked");
  assert(!allPaths.some((path) => path?.includes("._")), "AppleDouble leaked");
  const meta = await toolbarMeta();
  assert(meta.includes("9") && meta.includes("10"), "junk entries inflated counts: " + meta);
});

await step("paper 1440: folder tree renders on the light theme", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await go("zip", "paper", "en");
  await expand("docs");
  await expand("docs/guide");
  await expand("src");
  const background = await page.evaluate(() => getComputedStyle(document.querySelector(".zip-root")).backgroundColor);
  const match = background.match(/\d+/g);
  const luminance = match
    ? 0.2126 * Number(match[0]) + 0.7152 * Number(match[1]) + 0.0722 * Number(match[2])
    : 0;
  assert(luminance > 200, "paper background=" + background);
  const meta = await toolbarMeta();
  assert(meta.includes("9") && meta.includes("10"), "paper meta=" + meta);
  assert((await row("docs/guide/keyboard.md").count()) === 1, "paper nested file missing");
  assert((await page.locator('.zip-list__scroll[role="tree"]').count()) === 1, "paper tree role missing");
  await shot(page, { path: outDir + "/zip-tree-paper-1440.png" });
});

await step("ink 980: tree keeps indentation, counts and no horizontal overflow", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await go("zip", "ink", "en");
  await expand("docs");
  await expand("docs/guide");
  await expand("docs/guide/shortcuts");
  await expand("src");
  const list = await rows();
  assert(list.some((entry) => entry.path === "docs/guide/shortcuts/cheatsheet.md"), "980 nested file missing");
  assert((await row("docs").getAttribute("aria-expanded")) === "true", "980 docs collapsed");
  const overflow = await page.evaluate(() => {
    const scroller = document.querySelector(".zip-list__scroll");
    const body = document.querySelector(".zip-body");
    return {
      scrollWidth: scroller?.scrollWidth ?? 0,
      clientWidth: scroller?.clientWidth ?? 0,
      bodyWidth: body?.scrollWidth ?? 0,
      viewport: window.innerWidth,
    };
  });
  assert(overflow.scrollWidth <= overflow.clientWidth + 2, "list horizontal overflow " + JSON.stringify(overflow));
  assert(overflow.bodyWidth <= overflow.viewport + 2, "body overflow " + JSON.stringify(overflow));
  const docs = (await rows()).find((entry) => entry.path === "docs");
  assert(docs?.count === "6", "980 docs count=" + docs?.count);
  await shot(page, { path: outDir + "/zip-tree-ink-980.png" });
});

await step("paper 980: light theme at the narrow breakpoint", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await go("zip", "paper", "en");
  await expand("docs");
  await expand("docs/guide");
  const background = await page.evaluate(() => getComputedStyle(document.querySelector(".zip-root")).backgroundColor);
  const match = background.match(/\d+/g);
  const luminance = match
    ? 0.2126 * Number(match[0]) + 0.7152 * Number(match[1]) + 0.0722 * Number(match[2])
    : 0;
  assert(luminance > 200, "paper 980 background=" + background);
  assert((await row("docs/guide/keyboard.md").count()) === 1, "paper 980 nested file missing");
  await shot(page, { path: outDir + "/zip-tree-paper-980.png" });
});

await step("empty archive keeps its empty state", async () => {
  const empty = new JSZip();
  const bytes = await empty.generateAsync({ type: "nodebuffer" });
  await page.route("**/demo/bundle.zip", (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", body: bytes }),
  );
  await go("zip", "ink", "zh");
  const title = (await page.locator(".office-state__title").textContent()) ?? "";
  assert(title.includes("空的"), "empty title=" + title);
  assert((await page.locator(".zip-row").count()) === 0, "rows on empty archive");
  await page.unroute("**/demo/bundle.zip");
});

await step("large archive: only expanded branches render and the row cap warns", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const large = new JSZip();
  large.file("README.md", "# Large archive\n");
  const deep = large.folder("deep");
  for (let index = 0; index < 2200; index += 1) {
    deep.file("file-" + String(index).padStart(4, "0") + ".txt", "row " + index + "\n");
  }
  const bytes = await large.generateAsync({ type: "nodebuffer" });
  await page.route("**/demo/bundle.zip", (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", body: bytes }),
  );
  await go("zip", "ink", "en");
  assert((await page.locator(".zip-row").count()) === 2, "large root rows=" + (await page.locator(".zip-row").count()));
  await expand("deep");
  const count = await page.locator(".zip-row").count();
  assert(count === 1200, "visible row cap=" + count);
  const notice = (await page.locator(".zip-list__foot-notice").textContent()) ?? "";
  assert(notice.includes("1200") && notice.includes("2202"), "cap notice=" + notice);
  await shot(page, { path: outDir + "/zip-tree-large-ink-1440.png" });
  await collapse("deep");
  assert((await page.locator(".zip-row").count()) === 2, "large archive did not collapse back");
  await page.unroute("**/demo/bundle.zip");
});

await step("no console errors during the ZIP tree suite", async () => {
  assert(errors.length === 0, "console errors: " + errors.slice(0, 4).join(" | "));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 8) }, null, 2));
await browser.close();
if (results.some((entry) => !entry.ok) || errors.length > 0) process.exitCode = 1;
