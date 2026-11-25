import { baseUrl, frames, getBrowser, quiet, shot, until } from "./harness.mjs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";

// SheetJS is only used by the test to synthesise workbook fixtures.
const require = createRequire(import.meta.url);
const XLSX = require("xlsx");

const base = baseUrl;
const outDir = process.env.LUME_SHOTS ?? ".screenshots";

const results = [];
const errors = [];
await mkdir(outDir, { recursive: true });

function buildLargeWorkbook() {
  const rows = Array.from({ length: 620 }, (_, row) =>
    Array.from({ length: 75 }, (_, column) =>
      row === 0 ? "Column " + (column + 1) : column === 0 ? "Row " + (row + 1) : row * column,
    ),
  );
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Big");
  XLSX.utils.book_append_sheet(workbook, {}, "Empty");
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

// Formula written without a cached result: the viewer must show the formula text,
// never a computed number, because a reader must not imply recalculation.
function buildFormulaOnlyWorkbook() {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["Label", "Value"],
    ["No cached result", ""],
  ]);
  sheet.B2 = { t: "n", f: "1+1" };
  sheet["!ref"] = "A1:B2";
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Formulas");
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

const corruptWorkbook = Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.from("garbage data, not a zip")]);
const largeWorkbook = buildLargeWorkbook();

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();

let demoRequests = 0;
page.on("request", (request) => {
  if (request.url().includes("/demo/")) demoRequests += 1;
});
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

async function openScene(scene, theme, lang, viewport) {
  await page.goto(base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang, { waitUntil: "networkidle" });
  await quiet(page);
  await page.locator(".xlsx-grid").first().waitFor({ timeout: 20000 });
  await quiet(page, { idleMs: 150 });
}

// Sheet switches render the new grid in the same commit as the active tab.
async function waitSheet(name, target = page) {
  await target.locator(".xlsx-tab.is-active, .xlsx-tab[aria-selected='true']", { hasText: name }).first().waitFor({ timeout: 6000 }).catch(() => {});
  await quiet(target, { idleMs: 120 });
}

async function sheetState() {
  return page.evaluate(() => {
    const stage = document.querySelector('.xlsx-stage');
    const firstDataRow = document.querySelectorAll('.xlsx-grid tbody tr')[0];
    const numeric = document.querySelector('.xlsx-cell.is-number');
    const text = [...document.querySelectorAll('.xlsx-cell.is-text')].find((cell) => cell.textContent.trim().length > 0);
    return {
      tabs: [...document.querySelectorAll('.xlsx-tab')].map((tab) => ({ name: tab.textContent.trim(), selected: tab.getAttribute('aria-selected') })),
      activeTab: document.querySelector('.xlsx-tab.is-active')?.textContent?.trim() ?? null,
      cols: [...document.querySelectorAll('.xlsx-colhead')].map((cell) => cell.textContent.trim()),
      rows: document.querySelectorAll('.xlsx-rowhead').length,
      cells: document.querySelectorAll('.xlsx-cell').length,
      firstRow: firstDataRow ? firstDataRow.innerText.replace(/\n/g, ' | ') : null,
      meta: document.querySelector('.xlsx-sheetbar__meta')?.textContent?.trim() ?? null,
      readOnly: document.querySelector('.xlsx-sheetbar__readonly')?.textContent?.trim() ?? null,
      toolbar: document.querySelector('.xlsx-toolbar')?.innerText?.trim() ?? null,
      notice: document.querySelector('.xlsx-notice')?.textContent?.trim() ?? null,
      empty: document.querySelector('.office-state')?.innerText?.trim() ?? null,
      formulas: [...document.querySelectorAll('.xlsx-cell.is-unresolved')].map((cell) => cell.textContent),
      formulaTitle: document.querySelector('.xlsx-cell.is-unresolved')?.title ?? null,
      numericAlign: numeric ? getComputedStyle(numeric).textAlign : null,
      textAlign: text ? getComputedStyle(text).textAlign : null,
      scrollTop: stage ? stage.scrollTop : 0,
      scrollLeft: stage ? stage.scrollLeft : 0,
      documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

async function openWithWorkbook(body) {
  const custom = await context.newPage();
  custom.on("pageerror", (error) => errors.push("pageerror(fixture): " + error));
  custom.on("console", (message) => {
    if (message.type() === "error") errors.push("console(fixture): " + message.text());
  });
  await custom.route("**/demo/budget.xlsx", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      body,
    }),
  );
  await custom.goto(base + "/?scene=xlsx&theme=ink&lang=zh", { waitUntil: "networkidle" });
  await quiet(custom);
  return custom;
}

await openScene("xlsx", "ink", "zh");

await step("xlsx renders sheet tabs, sticky headers and workbook meta", async () => {
  const state = await sheetState();
  if (state.tabs.length !== 3) throw new Error("tabs=" + JSON.stringify(state.tabs));
  if (state.tabs.map((tab) => tab.name).join("|") !== "Overview|Budget detail|Notes") {
    throw new Error("tab names=" + JSON.stringify(state.tabs));
  }
  if (state.activeTab !== "Overview") throw new Error("active tab=" + state.activeTab);
  if (state.cols.join("") !== "ABCDEF") throw new Error("columns=" + state.cols.join(""));
  if (state.rows !== 11) throw new Error("rows=" + state.rows);
  if (!state.toolbar || !state.toolbar.includes("3 个工作表")) throw new Error("toolbar=" + state.toolbar);
  if (!state.meta || !state.meta.includes("11 行 × 6 列")) throw new Error("meta=" + state.meta);
  if (!state.readOnly || !state.readOnly.includes("只读")) throw new Error("readonly=" + state.readOnly);
});

await step("xlsx shows cached formula values, aligned numbers and formulas", async () => {
  const state = await sheetState();
  if (!state.firstRow || !state.firstRow.includes("Lume — review budget")) throw new Error("first row=" + state.firstRow);
  if (state.numericAlign !== "right") throw new Error("numeric align=" + state.numericAlign);
  if (state.textAlign !== "left") throw new Error("text align=" + state.textAlign);
  const gridText = await page.locator(".xlsx-grid").innerText();
  if (!gridText.includes("78,120")) throw new Error("cached total tokens missing");
  if (!gridText.includes("$0.25")) throw new Error("cached cost missing");
  if (!gridText.includes("240,510")) throw new Error("cached grand total missing");
  // Values are preferred: no formula text should be rendered for resolved cells.
  if (state.formulas.length !== 0) throw new Error("unresolved formula cells=" + JSON.stringify(state.formulas.slice(0, 3)));
  const formulaTitles = await page.evaluate(
    () => [...document.querySelectorAll(".xlsx-cell[title]")].filter((cell) => cell.title.includes("公式")).length,
  );
  if (formulaTitles < 4) throw new Error("formula tooltips=" + formulaTitles);
});

await step("xlsx sheet switching updates grid and reads currency formats", async () => {
  const fetchesBefore = demoRequests;
  await page.locator('.xlsx-tab', { hasText: "Budget detail" }).click();
  await waitSheet("Budget detail");
  let state = await sheetState();
  if (state.activeTab !== "Budget detail") throw new Error("active tab=" + state.activeTab);
  if (state.cols.join("") !== "ABCDE") throw new Error("columns=" + state.cols.join(""));
  if (state.rows !== 8) throw new Error("rows=" + state.rows);
  if (!state.meta || !state.meta.includes("8 行 × 5 列")) throw new Error("meta=" + state.meta);
  const currency = await page.locator('.xlsx-cell', { hasText: "$2,035" }).count();
  if (currency === 0) throw new Error("formatted currency missing");
  await page.locator('.xlsx-tab', { hasText: "Notes" }).click();
  await waitSheet("Notes");
  state = await sheetState();
  if (state.activeTab !== "Notes") throw new Error("active tab=" + state.activeTab);
  if (state.cols.join("") !== "A") throw new Error("columns=" + state.cols.join(""));
  if (state.rows !== 5) throw new Error("rows=" + state.rows);
  const notesText = await page.locator('.xlsx-grid').innerText();
  if (!notesText.includes("read-only")) throw new Error("notes text missing");
  if (demoRequests !== fetchesBefore) throw new Error("workbook reloaded while switching sheets");
});

await step("xlsx sheet tabs support arrow-key navigation", async () => {
  await page.locator('.xlsx-tab', { hasText: "Notes" }).focus();
  await page.keyboard.press("ArrowLeft");
  await until(async () => {
    const state = await sheetState();
    if (state.activeTab !== "Budget detail") throw new Error("active tab after ArrowLeft=" + state.activeTab);
  });
  await page.keyboard.press("Home");
  await until(async () => {
    const home = await sheetState();
    if (home.activeTab !== "Overview") throw new Error("active tab after Home=" + home.activeTab);
  });
});

await step("xlsx captures the ink screenshot on the first sheet", async () => {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await quiet(page, { idleMs: 120 });
  await shot(page, { path: outDir + "/xlsx-ink-2x.png" });
});

await step("xlsx survives the 980px minimum window", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await until(async () => {
    const state = await sheetState();
    if (state.documentOverflow > 2) throw new Error("horizontal overflow " + state.documentOverflow);
  });
  await page.locator('.xlsx-tab', { hasText: "Overview" }).waitFor({ timeout: 3000 });
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("xlsx paper theme and english copy", async () => {
  await openScene("xlsx", "paper", "en");
  await page.locator('.xlsx-tab', { hasText: "Budget detail" }).click();
  await waitSheet("Budget detail");
  const state = await sheetState();
  if (!state.meta || !state.meta.includes("rows")) throw new Error("meta=" + state.meta);
  if (!state.readOnly || !state.readOnly.toLowerCase().includes("read-only")) throw new Error("readonly=" + state.readOnly);
  await shot(page, { path: outDir + "/xlsx-paper-en-2x.png" });
});

// Large sheet: rows/columns are capped with a notice and headers stay sticky.
const largePage = await openWithWorkbook(largeWorkbook);

await step("xlsx caps rows and columns and explains the truncation", async () => {
  await largePage.locator('.xlsx-grid').first().waitFor({ timeout: 20000 });
  await quiet(largePage, { idleMs: 150 });
  const state = await largePage.evaluate(() => ({
    rows: document.querySelectorAll('.xlsx-rowhead').length,
    cols: document.querySelectorAll('.xlsx-colhead').length,
    lastCol: [...document.querySelectorAll('.xlsx-colhead')].at(-1)?.textContent,
    notice: document.querySelector('.xlsx-notice')?.textContent?.trim(),
    meta: document.querySelector('.xlsx-sheetbar__meta')?.textContent?.trim(),
  }));
  if (state.rows !== 400) throw new Error("rows=" + state.rows);
  if (state.cols !== 60) throw new Error("cols=" + state.cols);
  if (state.lastCol !== "BH") throw new Error("last col=" + state.lastCol);
  if (!state.notice || !state.notice.includes("仅显示前 400 行")) throw new Error("notice=" + state.notice);
  if (!state.meta || !state.meta.includes("620 行 × 75 列")) throw new Error("meta=" + state.meta);
});

await step("xlsx headers stay sticky while scrolling both axes", async () => {
  await largePage.evaluate(() => {
    const stage = document.querySelector('.xlsx-stage');
    stage.scrollTop = 420;
    stage.scrollLeft = 520;
  });
  await frames(largePage);
  const sticky = await largePage.evaluate(() => {
    const stage = document.querySelector('.xlsx-stage');
    const stageBox = stage.getBoundingClientRect();
    const head = document.querySelector('.xlsx-colhead').getBoundingClientRect();
    const rowHead = document.querySelector('.xlsx-rowhead').getBoundingClientRect();
    return {
      scrollTop: stage.scrollTop,
      scrollLeft: stage.scrollLeft,
      headOffset: Math.round(head.top - stageBox.top),
      rowHeadOffset: Math.round(rowHead.left - stageBox.left),
    };
  });
  if (sticky.scrollTop < 100 || sticky.scrollLeft < 100) throw new Error("did not scroll: " + JSON.stringify(sticky));
  if (Math.abs(sticky.headOffset) > 1) throw new Error("column header not sticky: " + sticky.headOffset);
  if (Math.abs(sticky.rowHeadOffset) > 1) throw new Error("row header not sticky: " + sticky.rowHeadOffset);
  await shot(largePage, { path: outDir + "/xlsx-truncated-ink-2x.png" });
});

await step("xlsx falls back to formula text only when no cached value exists", async () => {
  const workbook = buildFormulaOnlyWorkbook();
  const fallback = await openWithWorkbook(workbook);
  await fallback.locator(".xlsx-grid").first().waitFor({ timeout: 20000 });
  await quiet(fallback, { idleMs: 150 });
  const state = await fallback.evaluate(() => ({
    unresolved: [...document.querySelectorAll(".xlsx-cell.is-unresolved")].map((cell) => cell.textContent),
    text: document.querySelector(".xlsx-grid")?.innerText ?? "",
  }));
  if (!state.unresolved.includes("=1+1")) throw new Error("fallback formula=" + JSON.stringify(state.unresolved));
  if (state.text.includes("\n2\n") || /(^|\n)2(\n|$)/.test(state.text)) throw new Error("viewer implied a recalculated value");
  await shot(fallback, { path: outDir + "/xlsx-formula-fallback-ink-2x.png" });
  await fallback.close();
});

await step("xlsx empty sheet shows the empty state", async () => {
  await largePage.locator('.xlsx-tab', { hasText: "Empty" }).click();
  await largePage.locator(".office-state").first().waitFor({ timeout: 6000 }).catch(() => {});
  await quiet(largePage, { idleMs: 120 });
  const state = await largePage.evaluate(() => ({
    empty: document.querySelector('.office-state')?.innerText?.trim() ?? null,
    grid: Boolean(document.querySelector('.xlsx-grid')),
  }));
  if (state.grid) throw new Error("empty sheet still renders a grid");
  if (!state.empty || !state.empty.includes("这个工作表是空的")) throw new Error("empty state=" + state.empty);
  await largePage.close();
});

await step("xlsx corrupt file shows the parse error state", async () => {
  const broken = await openWithWorkbook(corruptWorkbook);
  await broken.locator('[role=alert]').waitFor({ timeout: 15000 });
  const state = await broken.evaluate(() => ({
    title: document.querySelector('.office-state__title')?.textContent?.trim() ?? null,
    detail: document.querySelector('.office-state__detail')?.textContent?.trim() ?? null,
    actions: [...document.querySelectorAll('.office-state__actions button')].map((button) => button.textContent.trim()),
  }));
  if (!state.title || !state.title.includes("无法解析这个工作簿")) throw new Error("title=" + state.title);
  if (!state.detail) throw new Error("missing error detail");
  if (state.actions.length < 2) throw new Error("actions=" + JSON.stringify(state.actions));
  await shot(broken, { path: outDir + "/xlsx-error-ink-2x.png" });
  await broken.close();
});

await browser.close();

const failed = results.filter((item) => !item.ok);
if (errors.length) {
  console.log("\nconsole output:");
  for (const error of errors.slice(0, 12)) console.log("  " + error);
}
console.log("\n" + results.length + " checks, " + failed.length + " failed, " + errors.length + " console errors");
if (failed.length || errors.length) process.exit(1);
