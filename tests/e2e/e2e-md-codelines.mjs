// Markdown code block line numbers with the wrap toggle on and off.
//
// Covers: a 120-line fence with several long lines keeps one number per row
// (10 and 100 never break into stacked digits), every number lines up with
// the first visual row of its source line, a wrapped line pushes the next
// number down, the off state scrolls horizontally, and neither Copy nor a text
// selection picks up the numbers. Checked in Preview and in Split's preview
// pane, in linen and ink, at 980 and 1440 px.
//
// Run with a dev server: LUME_URL=http://127.0.0.1:5173 node tests/e2e/e2e-md-codelines.mjs
// Screenshots go to LUME_SHOTS_DIR (default .screenshots).
import { appStore, baseUrl as base, frames, getBrowser, quiet, shot, until } from "./harness.mjs";

const SHOTS = (process.env.LUME_SHOTS_DIR ?? ".screenshots").replace(/\/?$/, "/");
const README = "/Users/demo/atlas/README.md";
const LONG = new Set([9, 10, 46, 83, 100, 101]);
const TOKEN = 57; // one long line without spaces (wraps anywhere)
const results = [];
const errors = [];

function sourceLine(n) {
  if (n === TOKEN) return "const token_" + n + " = \"" + "x0".repeat(140) + "\";";
  if (LONG.has(n)) return "const long_" + n + " = \"" + "alpha beta gamma delta epsilon ".repeat(9) + "\";";
  return "  let value" + n + " = compute(" + n + ");";
}
const CODE = Array.from({ length: 120 }, (_, index) => sourceLine(index + 1));
const DOC = "# Code line numbers\n\nA 120-line fence.\n\n```js\n" + CODE.join("\n") + "\n```\n\nAfter the fence.\n";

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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// Geometry of the fence inside the pane matched by scope. Numbers are real
// cells (.md-code__ln) whose digit comes from ::before, so their boxes can be
// measured while their text stays out of the DOM.
function measure(page, scope) {
  return page.evaluate((sel) => {
    const pane = [...document.querySelectorAll(sel)].find((item) => item.getClientRects().length > 0);
    const block = pane?.querySelector(".md-content .md-code--multiline");
    if (!block) return null;
    const pre = block.querySelector(".md-code__pre");
    const code = pre.querySelector("code");
    const lineHeight = parseFloat(getComputedStyle(code).lineHeight);
    const rows = [...code.querySelectorAll(".md-code__line")].map((line) => {
      const ln = line.querySelector(".md-code__ln");
      const src = line.querySelector(".md-code__src");
      const a = ln.getBoundingClientRect();
      const b = src.getBoundingClientRect();
      return {
        n: Number(ln.dataset.n),
        shown: getComputedStyle(ln, "::before").content,
        lnTop: a.top,
        lnHeight: a.height,
        lnLeft: a.left,
        lnRight: a.right,
        lnOverflow: ln.scrollWidth - ln.clientWidth,
        srcTop: b.top,
        srcBottom: b.bottom,
        srcLeft: b.left,
      };
    });
    return {
      lineHeight,
      rows,
      pre: { client: pre.clientWidth, scroll: pre.scrollWidth },
      text: code.textContent,
    };
  }, scope);
}

function checkLayout(m, wrapped) {
  assert(m, "multi-line fence missing");
  assert(m.rows.length === 120, "expected 120 rows, got " + m.rows.length);
  const lh = m.lineHeight;
  const first = m.rows[0];
  for (const [index, row] of m.rows.entries()) {
    const n = index + 1;
    assert(row.n === n, "row " + n + " carries number " + row.n);
    assert(row.shown === '"' + n + '"', "row " + n + " shows " + row.shown);
    // One text row: the digits never break into a second row.
    assert(Math.abs(row.lnHeight - lh) <= 1, "number " + n + " is " + row.lnHeight + "px tall, line height " + lh);
    assert(row.lnOverflow <= 0, "number " + n + " overflows its cell by " + row.lnOverflow + "px");
    // Number top == first visual row of its source line.
    assert(Math.abs(row.lnTop - row.srcTop) <= 1, "number " + n + " top " + row.lnTop + " vs code top " + row.srcTop);
    // One column: every number cell has the same edges and sits left of the code.
    assert(Math.abs(row.lnRight - first.lnRight) <= 0.5 && Math.abs(row.lnLeft - first.lnLeft) <= 0.5, "number column is ragged at " + n);
    assert(row.lnRight < row.srcLeft, "number " + n + " overlaps its code");
    if (index > 0) {
      const prev = m.rows[index - 1];
      // The next number follows the previous line's last visual row.
      assert(Math.abs(row.lnTop - prev.srcBottom) <= 1, "number " + n + " top " + row.lnTop + " vs previous code bottom " + prev.srcBottom);
    }
    const rows = Math.round((row.srcBottom - row.srcTop) / lh);
    if (wrapped && (LONG.has(n) || n === TOKEN)) assert(rows >= 2, "long line " + n + " did not wrap (" + rows + " rows)");
    if (!wrapped) assert(rows === 1, "line " + n + " wrapped with wrapping off (" + rows + " rows)");
  }
  if (wrapped) assert(m.pre.scroll <= m.pre.client + 1, "wrapped fence overflows: " + JSON.stringify(m.pre));
  else assert(m.pre.scroll > m.pre.client + 40, "unwrapped fence does not scroll: " + JSON.stringify(m.pre));
  // Copy uses textContent: exactly the source, no numbers.
  assert(m.text === CODE.join("\n") + "\n", "code textContent is not the source");
}

function selectedText(page, scope) {
  return page.evaluate((sel) => {
    const pane = [...document.querySelectorAll(sel)].find((item) => item.getClientRects().length > 0);
    const code = pane.querySelector(".md-content .md-code--multiline code");
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const text = selection.toString();
    selection.removeAllRanges();
    return text;
  }, scope);
}

// Scrolls source line n of the fence to just below the top of the pane.
async function reveal(page, scope, n) {
  await page.evaluate(
    ([sel, line]) => {
      const pane = [...document.querySelectorAll(sel)].find((item) => item.getClientRects().length > 0);
      const row = pane.querySelectorAll(".md-content .md-code--multiline .md-code__line")[line - 1];
      row.scrollIntoView({ block: "start" });
      const scroller = row.closest(".md-scroll, .md-split__preview") ?? document.scrollingElement;
      scroller.scrollTop -= 48;
    },
    [scope, n],
  );
  await frames(page, 3);
}

const mode = (page, label) => page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: label });

const browser = await getBrowser();

for (const theme of ["linen", "ink"]) {
  for (const width of [980, 1440]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", (error) => errors.push("pageerror: " + error));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push("console: " + message.text());
    });
    // Seed the mock filesystem's saved text (sessionStorage) before the app boots.
    await page.addInitScript(
      ([path, content]) => {
        if (sessionStorage.getItem("lume.e2e.codelines")) return;
        sessionStorage.setItem("lume.e2e.codelines", "1");
        sessionStorage.setItem("lume.mock.edits.v1", JSON.stringify({ [path]: { content, mtime: Date.now() } }));
      },
      [README, DOC],
    );
    await page.goto(base + "/?lang=en&theme=" + theme, { waitUntil: "networkidle" });
    await quiet(page);
    await appStore(page, "s.updateSettings({ lineNumbers: true, docTableWrap: true }); return s.openFile(a)", README);
    await mode(page, "Preview").click();
    await page.locator(".md-scroll .md-content .md-code--multiline").first().waitFor({ timeout: 15000 });
    const tag = theme + "-" + width;

    for (const wrapped of [true, false]) {
      const state = wrapped ? "wrap" : "nowrap";
      await step(tag + " Preview, wrapping " + (wrapped ? "on" : "off") + ": one number per line, aligned", async () => {
        await appStore(page, "s.updateSettings({ docTableWrap: a })", wrapped);
        await until(async () => checkLayout(await measure(page, ".md-scroll"), wrapped), { timeout: 6000 });
        await reveal(page, ".md-scroll", 7);
        await shot(page, { path: SHOTS + tag + "-" + state + ".png" });
        await reveal(page, ".md-scroll", 95);
        await shot(page, { path: SHOTS + tag + "-" + state + "-100.png" });
      });
    }

    if (theme === "linen" && width === 980) {
      await step(tag + " selecting the code never picks up line numbers", async () => {
        for (const wrapped of [true, false]) {
          await appStore(page, "s.updateSettings({ docTableWrap: a })", wrapped);
          await frames(page, 2);
          const lines = (await selectedText(page, ".md-scroll")).split("\n").filter((line) => line.length > 0);
          assert(JSON.stringify(lines) === JSON.stringify(CODE), "selection text differs from the source: " + JSON.stringify(lines.slice(0, 3)));
        }
      });

      await step(tag + " line numbers off: the code starts at the block edge", async () => {
        await appStore(page, "s.updateSettings({ lineNumbers: false, docTableWrap: true })");
        await until(async () => {
          const box = await page.evaluate(() => {
            const block = document.querySelector(".md-scroll .md-content .md-code--multiline");
            const code = block.querySelector("code").getBoundingClientRect();
            const ln = block.querySelector(".md-code__ln").getBoundingClientRect();
            const src = block.querySelector(".md-code__src").getBoundingClientRect();
            return { codeLeft: code.left, srcLeft: src.left, lnWidth: ln.width };
          });
          assert(box.lnWidth === 0 && Math.abs(box.srcLeft - box.codeLeft) <= 0.5, "numbers still take space: " + JSON.stringify(box));
        });
        await appStore(page, "s.updateSettings({ lineNumbers: true })");
      });
    }

    if (width === 1440) {
      for (const wrapped of [true, false]) {
        const state = wrapped ? "wrap" : "nowrap";
        await step(tag + " Split preview, wrapping " + (wrapped ? "on" : "off") + ": one number per line, aligned", async () => {
          await appStore(page, "s.updateSettings({ docTableWrap: a })", wrapped);
          await mode(page, "Split").click();
          await page.locator(".md-split__preview .md-content .md-code--multiline").first().waitFor({ timeout: 8000 });
          await until(async () => checkLayout(await measure(page, ".md-split__preview"), wrapped), { timeout: 6000 });
          await reveal(page, ".md-split__preview", 7);
          await shot(page, { path: SHOTS + tag + "-split-" + state + ".png" });
          await mode(page, "Preview").click();
        });
      }
    }
    await context.close();
  }
}

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
