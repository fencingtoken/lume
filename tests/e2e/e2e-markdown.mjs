// Markdown: sanitizing, code-block line numbers, split edit/preview, insert toolbar.
// Each suite is one former script with its own context; run one alone with
// LUME_E2E_GREP=<suite> node tests/e2e/e2e-markdown.mjs or node tests/e2e/run-all.mjs <suite>.
import * as harness from "./harness.mjs";
import * as mod_node_fs from "node:fs";

// Markdown sanitizer (outline-perf): the viewer now inserts DOMPurify's
// cleaned tree (sanitizeHtmlFragment) instead of a serialized string that is
// parsed again. Both paths must clean identically. This runs a set of
// injection samples through both in the page, checks the cleaned trees carry
// no script, event handler or script URL, then opens a hostile Markdown file
// and inspects what the viewer inserted.
//
// Run with the shared dev server: node tests/e2e/e2e-md-sanitize.mjs
await harness.suite("md-sanitize", async () => {
const { appStore, baseUrl, getBrowser, openApp, until } = harness;
const ATLAS = "/Users/demo/atlas";
const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
page.setDefaultTimeout(20000);
page.on("pageerror", (error) => errors.push("pageerror: " + error));
page.on("dialog", (dialog) => {
  errors.push("dialog: " + dialog.message());
  void dialog.dismiss();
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const SAMPLES = {
  script: [
    "<script>window.__xss=1</script><p>after</p>",
    '<p>x<script src="//evil.example/x.js"></script></p>',
    "<scr<script>ipt>window.__xss=1</script>",
  ],
  onerror: [
    '<img src=x onerror="window.__xss=1">',
    '<p onclick="window.__xss=1" onmouseover=window.__xss=1>p</p>',
    "<body onload=window.__xss=1><p>b</p>",
    '<details open ontoggle="window.__xss=1">d</details>',
  ],
  javascriptLink: [
    '<a href="javascript:window.__xss=1">a</a>',
    '<a href=" JaVaScRiPt:window.__xss=1">b</a>',
    '<a href="java&#x09;script:window.__xss=1">c</a>',
    '<a href="&#106;avascript:window.__xss=1">d</a>',
    '<a href="vbscript:msgbox(1)">e</a><a href="data:text/html,x">f</a>',
    '<a href="https://example.com" target="_blank" rel="noopener">ok</a><a href="lume://open">lume</a><a href="#frag">frag</a>',
  ],
  svg: [
    '<svg><script>window.__xss=1</script><a xlink:href="javascript:window.__xss=1"><text>t</text></a></svg>',
    '<svg><animate onbegin="window.__xss=1" attributeName="href" values="javascript:1"></animate><set attributeName="href" to="javascript:1"></set></svg>',
    '<svg><foreignObject><img src=x onerror="window.__xss=1"></foreignObject></svg>',
    '<svg onload="window.__xss=1"><use href="data:image/svg+xml,x"></use></svg>',
  ],
  mathml: [
    '<math><mtext><table><mglyph><style><img src=x onerror="window.__xss=1">',
    '<math><mi xlink:href="javascript:window.__xss=1">x</mi><annotation-xml encoding="text/html"><img src=x onerror="window.__xss=1"></annotation-xml></math>',
    '<form><math><mtext></form><form><mglyph><svg><mtext><style><path id="</style><img onerror=window.__xss=1 src>">',
  ],
  style: [
    "<style>body{background:url(javascript:window.__xss=1)}</style><p>s</p>",
    '<p style="background:url(javascript:window.__xss=1)">s</p>',
    '<div style="position:fixed;inset:0;z-index:9999">cover</div>',
    '<noscript><p title="</noscript><img src=x onerror=window.__xss=1>"></noscript>',
  ],
  forbidden: [
    '<iframe src="https://example.com"></iframe><object data="x"></object><embed src="x">',
    '<form action="javascript:1"><input name="x"></form><meta http-equiv="refresh" content="0;url=javascript:1"><base href="//evil.example/"><link rel="stylesheet" href="x"><template><img src=x onerror=1></template>',
    '<a id="x" name="cookie">clobber</a><img name="getElementById">',
  ],
};

const FORBIDDEN_TAGS = ["script", "iframe", "object", "embed", "form", "link", "meta", "base", "template", "animate", "set"];

/** Page side: hostile leftovers in a cleaned tree. */
function inspectTree(root, forbiddenTags) {
  const found = [];
  for (const element of root.querySelectorAll("*")) {
    if (forbiddenTags.includes(element.localName.toLowerCase())) found.push("tag " + element.localName);
    for (const attribute of element.attributes) {
      if (/^on/i.test(attribute.name)) found.push("handler " + attribute.name);
      const value = attribute.value.replace(/[\u0000-\u0020]/g, "");
      if (/^(href|src|action|data|to|values|formaction)$/i.test(attribute.localName) && /^(javascript|vbscript|data:text)/i.test(value)) {
        found.push("url " + attribute.name);
      }
    }
  }
  return found;
}

await openApp(page, baseUrl + "/?scene=docs&theme=ink&lang=en");
await page.locator(".explorer-tree [data-rel]").first().waitFor();

const report = await page.evaluate(
  async ({ samples, forbiddenTags, inspectSource }) => {
    const sanitize = await window.__lumeE2e.module("sanitize");
    const inspect = new Function("return (" + inspectSource + ")")();
    const out = {};
    for (const [group, list] of Object.entries(samples)) {
      out[group] = list.map((input) => {
        const text = sanitize.sanitizeHtml(input);
        const fragment = sanitize.sanitizeHtmlFragment(input);
        const viaFragment = sanitize.fragmentHtml(fragment);
        const inserted = document.createElement("div");
        inserted.append(fragment.cloneNode(true));
        const reparsed = document.createElement("div");
        reparsed.innerHTML = text;
        return {
          input,
          text,
          viaFragment,
          equal: text === viaFragment,
          sameTree: inserted.isEqualNode(reparsed),
          leftovers: inspect(inserted, forbiddenTags).concat(inspect(reparsed, forbiddenTags)),
        };
      });
    }
    await new Promise((done) => setTimeout(done, 300));
    return { out, xss: window.__xss ?? null };
  },
  { samples: SAMPLES, forbiddenTags: FORBIDDEN_TAGS, inspectSource: inspectTree.toString() },
);

for (const [group, rows] of Object.entries(report.out)) {
  await step("sanitize " + group + ": fragment and string paths agree, nothing hostile left", () => {
    for (const row of rows) {
      assert(row.equal, "output differs for " + row.input + "\n  string:   " + row.text + "\n  fragment: " + row.viaFragment);
      assert(row.sameTree, "inserted tree differs for " + row.input);
      assert(row.leftovers.length === 0, row.input + " left " + row.leftovers.join(", ") + " in " + row.text);
    }
  });
}

await step("safe markup survives (https and lume links, target, rel)", () => {
  const row = report.out.javascriptLink.at(-1);
  assert(row.text.includes('href="https://example.com"') && row.text.includes('target="_blank"'), row.text);
  assert(row.text.includes('href="lume://open"') && row.text.includes('href="#frag"'), row.text);
});

// The policy keeps inline style and <style> (DOMPurify's defaults; a
// javascript: URL in CSS never runs). The fragment path must keep them the
// same way, no more and no less.
await step("style injection is handled exactly as before", () => {
  const [sheet, inline, cover] = report.out.style;
  assert(sheet.text === sheet.viaFragment && inline.text === inline.viaFragment && cover.text === cover.viaFragment, "style samples differ");
  assert(!report.out.style[3].text.includes("onerror="), "noscript mXSS left a handler: " + report.out.style[3].text);
});

await step("no sample executed while sanitizing", () => {
  assert(report.xss === null, "window.__xss = " + report.xss);
});

// A hostile document through the whole viewer pipeline (markdown-it, the
// fragment sanitizer, MarkdownContent's insertion).
const HOSTILE = [
  "# Hostile",
  "",
  "[js link](javascript:window.__xss=1) and [ok](https://example.com)",
  "",
  '<img src=x onerror="window.__xss=1"> <script>window.__xss=1</script>',
  "",
  "![img](javascript:window.__xss=1)",
  "",
  "$$\\href{javascript:window.__xss=1}{x}$$",
  "",
  "| a |",
  "| --- |",
  '| <svg onload="window.__xss=1"></svg> |',
  "",
].join("\n");

await step("hostile Markdown renders inert in the viewer", async () => {
  await page.evaluate(
    async ([path, content]) => {
      const { mockInvoke } = await window.__lumeE2e.module("mock");
      await mockInvoke("fs_create", { path, kind: "file" });
      await mockInvoke("fs_write", { path, content });
    },
    [ATLAS + "/docs/hostile.md", HOSTILE],
  );
  await appStore(page, "s.openFile(a)", ATLAS + "/docs/hostile.md");
  const content = page.locator('[data-viewer-cache-layer][data-visible="true"] .md-content').first();
  await until(async () => assert((await content.locator("h1").count()) === 1, "heading not rendered"), { timeout: 10000 });
  const leftovers = await content.evaluate(
    (root, [inspectSource, forbiddenTags]) => new Function("return (" + inspectSource + ")")()(root, forbiddenTags),
    [inspectTree.toString(), FORBIDDEN_TAGS],
  );
  assert(leftovers.length === 0, "viewer DOM has " + leftovers.join(", "));
  const links = await content.locator("a[href]").evaluateAll((list) => list.map((a) => a.getAttribute("href")));
  assert(links.includes("https://example.com"), "safe link missing: " + links.join(" "));
  await page.waitForTimeout(300);
  assert((await page.evaluate(() => window.__xss ?? null)) === null, "a payload ran");
});

await step("renderMarkdown html getter matches the inserted tree", async () => {
  const same = await page.evaluate(async () => {
    const { renderMarkdown } = await window.__lumeE2e.module("markdown");
    const { sanitizeHtml } = await window.__lumeE2e.module("sanitize");
    const result = renderMarkdown("# T\n\n- [x] done\n\nText[^1] $x^2$\n\n[^1]: note\n\n> [!NOTE]\n> alert\n", {
      lang: "en",
      basePath: "/Users/demo/atlas/docs/t.md",
      workspacePath: "/Users/demo/atlas",
    });
    const box = document.createElement("div");
    box.append(result.dom.cloneNode(true));
    // The template stays intact after a clone, and html is the same markup
    // the string sanitizer would have produced.
    return box.innerHTML === result.html && result.dom.childNodes.length > 0 && sanitizeHtml(result.html) === result.html;
  });
  assert(same, "html getter, fragment and string sanitizer disagree");
});

await step("no page errors", () => {
  assert(errors.length === 0, errors.join(" | "));
});

await browser.close();
const failed = results.filter((result) => !result.ok);
console.log(results.length - failed.length + "/" + results.length + " passed");
if (failed.length) harness.markFailed();
});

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
await harness.suite("md-codelines", async () => {
const { appStore, baseUrl: base, frames, getBrowser, quiet, shot, until, gotoApp } = harness;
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
    await gotoApp(page, base + "/?lang=en&theme=" + theme);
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
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

// Markdown Preview / Split / Edit (team md) — browser mock coverage.
//
// Covers: the three modes, Split's two-way scroll sync, click-to-locate,
// mode switches keeping the source line, the outline following the cursor
// and jumping in the editor, the narrow single-pane fallback, the divider
// ratio, the edit-style setting and the read-only editor.
//
// Run with a dev server: LUME_URL=http://127.0.0.1:5173 node tests/e2e/e2e-md-split.mjs
await harness.suite("md-split", async () => {
const { appStore, baseUrl: base, frames, getBrowser, shot, until, gotoApp } = harness;
const SHOTS = (process.env.LUME_SHOTS_DIR ?? ".screenshots") + "/";
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(12000);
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const mode = (label) => page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: label });

// Reads the Markdown editor through CodeMirror's own module instance (the
// rendered DOM hides markup in live preview, so text assertions use state).
function editorState(target = page) {
  return target.evaluate(async () => {
    const { EditorView } = await window.__lumeE2e.module("codemirrorView");
    const dom = [...document.querySelectorAll(".md-source-editor .cm-editor")].find((item) => item.getClientRects().length > 0);
    const view = EditorView.findFromDOM(dom);
    const head = view.state.selection.main.head;
    const scroller = view.scrollDOM;
    const y = scroller.getBoundingClientRect().top - view.documentTop;
    // A live-preview widget (diagram, table) can span several source lines.
    const block = view.lineBlockAtHeight(Math.max(0, y));
    const topLine = view.state.doc.lineAt(block.from).number;
    const topLineEnd = view.state.doc.lineAt(block.to).number;
    return {
      text: view.state.doc.toString(),
      line: view.state.doc.lineAt(head).number,
      topLine,
      topLineEnd,
      readOnly: view.state.readOnly,
      live: view.dom.classList.contains("cm-md-live"),
    };
  });
}

// Source line of the first preview block whose bottom is below the top edge.
function previewTopLine(target = page, selector = ".md-split__preview") {
  return target.evaluate((sel) => {
    const scroll = [...document.querySelectorAll(sel)].find((item) => item.getClientRects().length > 0);
    const top = scroll.getBoundingClientRect().top;
    const blocks = [...scroll.querySelectorAll(".md-content [data-source-line]")];
    const block = blocks.find((item) => item.getBoundingClientRect().bottom > top + 4);
    return block ? Number(block.dataset.sourceLine) : null;
  }, selector);
}

await gotoApp(page, base + "/?scene=docs&theme=linen&lang=en");
await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });

await step("Markdown offers Preview, Split and Edit", async () => {
  for (const label of ["Preview", "Split", "Edit"]) assert((await mode(label).count()) === 1, "missing mode " + label);
  await mode("Split").click();
  await page.locator(".md-split[data-layout='split'] .md-split__preview .md-content h1").waitFor({ timeout: 8000 });
  await page.locator(".md-split__editor .md-source-editor .cm-content").waitFor();
  // At the start both panes keep their own top padding (no heading flush to the edge).
  await until(async () => {
    const gap = await page.evaluate(() => {
      const scroll = document.querySelector(".md-split__preview");
      return scroll.querySelector(".md-content h1").getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    });
    assert(gap >= 24, "preview title is flush with the top: " + gap);
  });
  const state = await editorState();
  assert(state.text.startsWith("# "), "editor text does not start with the title: " + state.text.slice(0, 20));
  // Live preview: the image line shows a real thumbnail (mock file URL resolves).
  await until(async () => {
    const widths = await page.evaluate(() =>
      [...document.querySelectorAll(".md-source-editor img")].filter((img) => img.getAttribute("src")).map((img) => img.naturalWidth),
    );
    assert(widths.length > 0 && widths.every((width) => width > 0), "live thumbnail did not load: " + widths);
  }, { timeout: 6000 });
  await frames(page, 3);
  await shot(page, { path: SHOTS + "md-split-linen.png" });
});

await step("Split: scrolling the editor scrolls the preview to the same source line", async () => {
  await page.mouse.move(560, 520);
  await page.mouse.wheel(0, 900);
  await until(async () => {
    const editor = (await editorState()).topLine;
    const preview = await previewTopLine();
    assert(editor > 5, "editor did not scroll: " + editor);
    assert(preview !== null && Math.abs(preview - editor) <= 6, "preview line " + preview + " vs editor " + editor);
  });
});

await step("Split: scrolling the preview scrolls the editor, without feedback", async () => {
  const box = await page.locator(".md-split__preview").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 300);
  const before = (await editorState()).topLine;
  await page.mouse.wheel(0, 400);
  await until(async () => {
    const editor = (await editorState()).topLine;
    const preview = await previewTopLine();
    assert(editor > before, "editor did not follow the preview: " + before + " -> " + editor);
    assert(Math.abs(preview - editor) <= 6, "preview line " + preview + " vs editor " + editor);
  });
  // No ping-pong: positions settle.
  const a = await page.evaluate(() => document.querySelector(".md-split__preview").scrollTop);
  await page.waitForTimeout(300);
  const b = await page.evaluate(() => document.querySelector(".md-split__preview").scrollTop);
  assert(Math.abs(a - b) < 2, "preview kept moving after the wheel: " + a + " -> " + b);
});
await step("Split: clicking a preview block moves the editor cursor there", async () => {
  const heading = page.locator(".md-split__preview .md-content h2").nth(2);
  await heading.scrollIntoViewIfNeeded();
  const line = Number(await heading.getAttribute("data-source-line"));
  const box = await heading.boundingBox();
  await page.mouse.click(box.x + Math.min(40, box.width / 2), box.y + box.height / 2);
  await until(async () => {
    const state = await editorState();
    assert(state.line === line, "cursor line " + state.line + ", expected " + line);
  });
  // A link keeps its behaviour instead of locating.
  assert((await page.locator(".md-split__preview .md-content a").count()) > 0, "fixture has no links");
});

await step("the outline follows the cursor's heading and jumps in the editor", async () => {
  const headings = await page.locator(".outline__item").allInnerTexts();
  assert(headings.length >= 3, "outline too short: " + headings.length);
  const state = await editorState();
  const active = await page.locator(".outline__item.is-active").innerText();
  const expected = await page.locator(".md-split__preview .md-content h2").nth(2).innerText();
  assert(expected.includes(active.trim()), "active outline item " + active + " vs " + expected);
  const target = page.locator(".outline__item").nth(1);
  const label = (await target.innerText()).trim();
  await target.click();
  await until(async () => {
    const after = await editorState();
    const lineText = after.text.split("\n")[after.line - 1] ?? "";
    assert(after.line !== state.line && lineText.includes(label), "outline jump landed on: " + lineText);
    assert((await page.locator(".outline__item.is-active").innerText()).trim() === label, "outline did not mark the jump");
  });
});

await step("mode switches keep the reader on the same source line", async () => {
  await mode("Edit").click();
  await page.locator(".md-split[data-layout='single']").waitFor();
  assert((await page.locator(".md-split__preview").count()) === 0, "preview still shown in Edit");
  await page.mouse.move(700, 520);
  await page.mouse.wheel(0, 700);
  await harness.scrollSettled(page, ".md-source-editor .cm-scroller");
  const { topLine: editLine, topLineEnd: editLineEnd } = await editorState();
  assert(editLine > 15, "editor did not scroll: " + editLine);
  const near = (line, from, to) => line !== null && line >= from - 6 && line <= to + 6;
  await mode("Preview").click();
  await page.locator(".md-scroll .md-content").waitFor();
  await until(async () => {
    const line = await previewTopLine(page, ".md-viewer .md-scroll");
    assert(near(line, editLine, editLineEnd), "preview opened at " + line + ", editor was at " + editLine + "-" + editLineEnd);
  });
  const previewLine = await previewTopLine(page, ".md-viewer .md-scroll");
  await mode("Split").click();
  await page.locator(".md-split__preview .md-content").waitFor();
  await until(async () => {
    const editor = await editorState();
    assert(near(previewLine, editor.topLine, editor.topLineEnd), "split editor at " + editor.topLine + ", preview was at " + previewLine);
  });
});

await step("the divider resizes the panes and the ratio persists", async () => {
  const divider = page.locator(".md-split__divider");
  const box = await divider.boundingBox();
  const container = await page.locator(".md-split").boundingBox();
  await page.mouse.move(box.x + 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(container.x + container.width * 0.35, box.y + 200, { steps: 6 });
  await page.mouse.up();
  await until(async () => {
    const width = (await page.locator(".md-split__editor").boundingBox()).width;
    assert(Math.abs(width / container.width - 0.35) < 0.04, "editor share " + (width / container.width).toFixed(3));
  });
  const stored = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("lume.markdown.splitRatio")).map((key) => localStorage.getItem(key)),
  );
  assert(stored.length === 1 && Math.abs(Number(stored[0]) - 0.35) < 0.04, "ratio not stored: " + stored);
  await divider.dblclick();
});

await step("a narrow viewer falls back to a single pane", async () => {
  await page.setViewportSize({ width: 1000, height: 820 });
  await until(async () => {
    assert((await page.locator(".md-split[data-layout='single']").count()) === 1, "split did not collapse");
    assert((await page.locator(".md-split__preview").count()) === 0, "preview still shown");
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".md-split[data-layout='split'] .md-split__preview").waitFor();
});
await step("Split: typing updates the preview and keeps the file text exact", async () => {
  await page.locator(".md-source-editor:visible .cm-content").click();
  await page.keyboard.press("Meta+End");
  await page.keyboard.insertText("\n\n## Split live heading\n");
  await page.locator(".md-split__preview .md-content h2", { hasText: "Split live heading" }).waitFor({ timeout: 4000 });
  const state = await editorState();
  assert(state.text.includes("\n## Split live heading\n"), "document text lost the Markdown markup");
  await page.keyboard.press("Meta+s");
  await until(async () => assert((await page.locator(".tabbar__dirty").count()) === 0, "save did not settle"));
});

await step("the edit style switch is a persisted setting", async () => {
  const style = await appStore(page, "return s.settings.markdownEditStyle;");
  assert(style === "live", "default edit style is " + style);
  await appStore(page, "s.updateSettings({ markdownEditStyle: 'plain' });");
  await until(async () => assert((await editorState()).live === false, "plain style still live"));
  await appStore(page, "s.updateSettings({ markdownEditStyle: 'live' });");
  const text = (await editorState()).text;
  assert(text.includes("## Split live heading"), "style switch changed the text");
});

await step("Split in ink", async () => {
  await gotoApp(page, base + "/?scene=docs&theme=ink&lang=zh");
  await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "分栏" }).click();
  await page.locator(".md-split__preview .md-content h1").waitFor();
  await frames(page, 3);
  await shot(page, { path: SHOTS + "md-split-ink.png" });
});

await step("text editing off: Edit and Split show a read-only editor", async () => {
  await appStore(page, "s.updateSettings({ editableText: false });");
  await until(async () => {
    const state = await editorState();
    assert(state.readOnly, "editor is not read-only");
    const editable = await page.locator(".md-source-editor:visible .cm-content").getAttribute("contenteditable");
    assert(editable === "false", "content is still editable: " + editable);
  });
  assert((await page.locator(".md-toolbar__readonly:visible").count()) === 1, "no read-only badge");
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-split[data-layout='single'] .md-source-editor").waitFor();
  await appStore(page, "s.updateSettings({ editableText: true });");
});

await step("live preview: clicking a rendered table reveals its source in place", async () => {
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor:visible .cm-content").waitFor();
  await page.mouse.move(800, 500);
  for (let i = 0; i < 12 && !(await page.locator(".md-source-editor .cm-md-block--table").count()); i += 1) {
    await page.mouse.wheel(0, 300);
    await harness.scrollSettled(page, ".md-source-editor .cm-scroller");
  }
  const cell = page.locator(".md-source-editor .cm-md-block--table td").nth(4);
  await cell.scrollIntoViewIfNeeded();
  const box = await cell.boundingBox();
  const text = (await cell.innerText()).trim();
  await page.mouse.click(box.x + 5, box.y + box.height / 2);
  await until(async () => {
    const top = await page.evaluate((needle) => {
      const line = [...document.querySelectorAll(".md-source-editor .cm-line")].find((item) => item.textContent.includes(needle));
      return line ? line.getBoundingClientRect().top : null;
    }, text);
    assert(top !== null, "table source not revealed");
    assert(Math.abs(top - box.y) <= 12, "the clicked row jumped " + Math.round(top - box.y) + "px");
  });
});

await step("an external (read-only) Markdown tab: Edit is read-only, no insert toolbar", async () => {
  await appStore(page, "s.openFile('/Users/demo/atlas/docs/architecture.md', { preview: false, external: true });");
  await page.locator(".md-content h1").filter({ hasText: "Architecture" }).first().waitFor({ timeout: 8000 });
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor:visible .cm-content").waitFor();
  const before = (await editorState()).text;
  await page.locator(".md-source-editor:visible .cm-content").click();
  await page.keyboard.insertText("typed into a read-only tab");
  await page.keyboard.press("Enter");
  await frames(page, 2);
  assert((await editorState()).text === before, "typing changed a read-only document");
  assert((await page.locator(".md-tb:visible").count()) === 0, "insert toolbar shown for a read-only tab");
  assert((await page.locator(".md-toolbar__readonly:visible").count()) === 1, "no read-only badge");
  assert((await page.locator(".md-toolbar__style:visible").count()) === 1, "edit style switch missing");
  assert((await page.locator(".tabbar__dirty").count()) === 0, "read-only tab became dirty");
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "分栏" }).click();
  await page.locator(".md-split__preview .md-content").waitFor();
  assert((await page.locator(".md-tb:visible").count()) === 0, "insert toolbar shown in Split for a read-only tab");
  await shot(page, { path: SHOTS + "md-split-readonly-ink.png" });
  await appStore(page, "s.openFile('/Users/demo/atlas/README.md', { preview: false });");
  await page.locator(".md-toolbar:visible .md-toolbar__path", { hasText: "README.md" }).waitFor();
});

await step("Preview stays read-only: task checkboxes do not edit the file", async () => {
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "预览" }).click();
  const box = page.locator(".md-scroll .md-content input[type='checkbox']").first();
  await box.scrollIntoViewIfNeeded();
  const before = await box.isChecked();
  await box.click({ force: true }).catch(() => {});
  await page.waitForTimeout(150);
  assert((await box.isChecked()) === before, "checkbox toggled in Preview");
  assert((await page.locator(".tabbar__dirty").count()) === 0, "Preview click made the tab dirty");
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

// Markdown insert toolbar (md-toolbar): formatting buttons, heading menu,
// table grid + table actions, code language picker, math/mermaid/hr,
// keyboard roving, tooltips with shortcuts, Enter list continuation and the
// collapse into an Insert menu in narrow panes. Screenshots go to
// /tmp/md-toolbar/ in linen and ink.
//
// Run: LUME_URL=http://127.0.0.1:5171 node tests/e2e/e2e-md-toolbar.mjs
await harness.suite("md-toolbar", async () => {
const fs = mod_node_fs.default;
const { baseUrl: base, frames, getBrowser, shot, until, gotoApp } = harness;
const OUT = process.env.LUME_SHOTS_DIR ?? "/tmp/md-toolbar";
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(10000);
page.on("pageerror", (error) => errors.push("pageerror: " + error));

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

const EDITOR = ".md-source-editor .cm-editor";
const VIEW_OF = `async () => {
  const { EditorView } = await window.__lumeE2e.module("codemirrorView");
  const dom = document.querySelector(${JSON.stringify(EDITOR)});
  return dom ? EditorView.findFromDOM(dom) : null;
}`;
const doc = () => page.evaluate(`(${VIEW_OF})().then((v) => v?.state.doc.toString() ?? "")`);
/** Replace the document; "‸" marks the cursor, «» a selection. */
async function setDoc(spec) {
  await page.evaluate(
    `(${VIEW_OF})().then((v) => {
      let text = ${JSON.stringify(spec)};
      let a = text.indexOf("«"), b;
      if (a >= 0) { text = text.replace("«", ""); b = text.indexOf("»"); text = text.replace("»", ""); }
      else { a = b = text.indexOf("‸"); if (a < 0) a = b = text.length; text = text.replace("‸", ""); }
      v.focus();
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, selection: { anchor: a, head: b } });
      v.focus();
    })`,
  );
  await frames(page);
}
const btn = (id) => page.locator('.md-tb [data-md-action="' + id + '"]');
async function expectDoc(check, label) {
  await until(async () => {
    const text = await doc();
    if (!check(text)) throw new Error(label + " — doc: " + JSON.stringify(text.slice(0, 200)));
  });
}

async function openEdit(theme) {
  await gotoApp(page, base + "/?scene=docs&theme=" + theme + "&lang=en");
  // The mode is remembered per file, so the page may already open in Edit.
  await page.locator(".md-content h1, " + EDITOR).first().waitFor({ timeout: 15000 });
  if ((await page.locator(EDITOR).count()) === 0) {
    await page.locator(".md-toolbar .lm-segmented__item", { hasText: /^Edit$/ }).first().click();
  }
  await page.locator(EDITOR).waitFor();
  await page.locator(".md-tb").waitFor();
}

await openEdit("linen");

await step("bold wraps the selection, shows pressed and unwraps", async () => {
  await setDoc("say «hello» now");
  await btn("bold").click();
  await expectDoc((t) => t === "say **hello** now", "bold");
  await until(async () => {
    if ((await btn("bold").getAttribute("aria-pressed")) !== "true") throw new Error("bold not pressed");
  });
  await btn("bold").click();
  await expectDoc((t) => t === "say hello now", "unbold");
});

await step("Cmd+B / Cmd+I / Cmd+E / Cmd+K insert selected placeholders", async () => {
  await setDoc("‸");
  await page.keyboard.press("Meta+b");
  await expectDoc((t) => t === "**bold text**", "mod-b");
  await page.keyboard.type("x");
  await expectDoc((t) => t === "**x**", "placeholder was selected");
  await setDoc("a ‸");
  await page.keyboard.press("Meta+k");
  await expectDoc((t) => t === "a [link text](https://)", "mod-k");
  await setDoc("«v»");
  await page.keyboard.press("Meta+e");
  await expectDoc((t) => t === "`v`", "mod-e");
});

await step("heading menu sets and clears a level", async () => {
  await setDoc("Title‸");
  await btn("heading").click();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Heading 2" }).click();
  await expectDoc((t) => t === "## Title", "h2");
  await btn("heading").click();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Paragraph" }).click();
  await expectDoc((t) => t === "Title", "paragraph");
});

await step("list, task and quote buttons work over several lines", async () => {
  await setDoc("«a\nb»");
  await btn("orderedList").click();
  await expectDoc((t) => t === "1. a\n2. b", "ordered");
  await btn("taskList").click();
  await expectDoc((t) => t === "- [ ] a\n- [ ] b", "task");
  await btn("quote").click();
  await expectDoc((t) => t === "> - [ ] a\n> - [ ] b", "quote");
});

await step("Enter continues a list and exits on an empty item", async () => {
  await setDoc("- one‸");
  await page.keyboard.press("Enter");
  await page.keyboard.type("two");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expectDoc((t) => t === "- one\n- two\n", "continue/exit");
});
await step("code block picker filters languages and puts the cursor inside", async () => {
  await setDoc("‸");
  await btn("codeBlock").click();
  const input = page.locator(".md-tb-lang input");
  await input.waitFor();
  await shot(page, { path: OUT + "/lang-linen.png" });
  await input.fill("py");
  await page.keyboard.press("Enter");
  await expectDoc((t) => t === "```python\n\n```\n", "python block");
  await page.keyboard.type("x = 1");
  await expectDoc((t) => t.includes("python\nx = 1\n"), "cursor inside");
  await btn("codeBlock").click();
  await page.locator(".md-tb-lang input").fill("rust");
  await page.keyboard.press("Enter");
  await expectDoc((t) => t.startsWith("```rust\nx = 1"), "language changed in place");
});

await step("table grid is keyboard navigable and table actions edit the table", async () => {
  await setDoc("‸");
  await btn("table").click();
  const grid = page.locator('[data-testid="md-table-grid"]');
  await grid.waitFor();
  await until(async () => {
    if (!(await grid.evaluate((el) => el === document.activeElement))) throw new Error("grid not focused");
  });
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  if ((await grid.getAttribute("aria-valuetext")) !== "4 × 4 table") throw new Error("size " + (await grid.getAttribute("aria-valuetext")));
  await shot(page, { path: OUT + "/grid-linen.png" });
  await page.keyboard.press("Enter");
  await expectDoc((t) => t.split("\n").filter((l) => l.startsWith("|")).length === 5 && t.includes("Column 4"), "4x4 table");
  await page.keyboard.type("Name");
  await btn("table").click();
  await page.locator(".lm-menu").waitFor();
  await shot(page, { path: OUT + "/table-menu-linen.png" });
  // Fresh menu: no row highlighted, disabled ones included (cursor is in the header).
  const activeOnOpen = await page.locator(".lm-menu .lm-menu__item.is-active").count();
  if (activeOnOpen !== 0) throw new Error(activeOnOpen + " rows active on open");
  // Arrow keys skip disabled rows: header row disables "Add row above", move row up/down, move column left.
  const activeLabel = () => page.locator(".lm-menu .lm-menu__item.is-active").innerText();
  await page.keyboard.press("ArrowDown");
  if ((await activeLabel()) !== "Add row below") throw new Error("first active: " + (await activeLabel()));
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  if ((await activeLabel()) !== "Move column right") throw new Error("skip disabled: " + (await activeLabel()));
  await page.keyboard.press("Escape");
  await btn("table").click();
  await page.locator(".lm-menu").waitFor();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Add column right" }).click();
  await expectDoc((t) => /^\| Name +\| +\| Column 2/.test(t), "column added right of Name");
  await btn("table").click();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Align center" }).click();
  // The cursor follows the new column, so that column gets centred.
  await expectDoc((t) => /^\| Name +\| +\|[^\n]*\n\| -+ \| :-+: \|/.test(t), "new column centred");
});

await step("hr, mermaid and math insert templates", async () => {
  await setDoc("text‸");
  await btn("hr").click();
  await expectDoc((t) => t === "text\n\n---\n", "hr padded");
  await setDoc("‸");
  await btn("mermaid").click();
  await expectDoc((t) => t.startsWith("```mermaid\nflowchart TD"), "mermaid");
  await setDoc("‸");
  await btn("math").click();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Inline math" }).click();
  await expectDoc((t) => t === "$E = mc^2$", "inline math");
});

await step("arrow keys move between toolbar buttons; tooltips show shortcuts", async () => {
  await btn("bold").focus();
  await page.keyboard.press("ArrowRight");
  const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-md-action"));
  if (focused !== "italic") throw new Error("focus went to " + focused);
  await btn("bold").hover();
  const tip = await page.locator(".lm-portal-tip").last().innerText();
  if (!/^Bold \((⌘|Ctrl\+)B\)$/.test(tip)) throw new Error("tip " + tip);
});

await shot(page.locator(".md-tb"), { path: OUT + "/toolbar-linen.png" });

await step("narrow panes collapse rare items into an Insert menu", async () => {
  await page.setViewportSize({ width: 760, height: 900 });
  await until(async () => {
    if ((await btn("insert").count()) !== 1) throw new Error("no Insert button");
  });
  if ((await btn("hr").count()) !== 0) throw new Error("hr still inline");
  await setDoc("x‸");
  await btn("insert").click();
  await page.locator(".lm-menu").waitFor();
  await shot(page, { path: OUT + "/insert-menu-linen.png" });
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Divider" }).click();
  await expectDoc((t) => t === "x\n\n---\n", "hr via Insert");
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("ink theme: table menu, size grid and language picker still edit the document", async () => {
  await openEdit("ink");
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== "ink") throw new Error("theme=" + theme);
  await setDoc("| A | B |\n| - | - |\n| ‸ |   |\n");
  await shot(page.locator(".md-tb"), { path: OUT + "/toolbar-ink.png" });
  await btn("table").click();
  await page.locator(".lm-menu").waitFor();
  await shot(page, { path: OUT + "/table-menu-ink.png" });
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Add row below" }).click();
  await expectDoc((t) => t.split("\n").filter((l) => l.startsWith("|")).length === 4, "row added below in ink");
  await setDoc("‸");
  await btn("table").click();
  const grid = page.locator('[data-testid="md-table-grid"]');
  await grid.waitFor();
  await shot(page, { path: OUT + "/grid-ink.png" });
  await page.keyboard.press("Enter");
  await expectDoc((t) => t.split("\n").filter((l) => l.startsWith("|")).length >= 3, "table inserted from the grid in ink");
  await setDoc("‸");
  await btn("codeBlock").click();
  await page.locator(".md-tb-lang input").waitFor();
  await shot(page, { path: OUT + "/lang-ink.png" });
  await page.locator(".md-tb-lang input").fill("rust");
  await page.keyboard.press("Enter");
  await expectDoc((t) => t.startsWith("```rust\n"), "rust block in ink");
});

await browser.close();
const failed = results.filter((r) => !r.ok);
if (errors.length) console.log("page errors:\n  " + errors.join("\n  "));
console.log(results.length - failed.length + "/" + results.length + " passed");
if (failed.length || errors.length) harness.markFailed();
});

// ---------------------------------------------------------------------------
// Table layout: a wrapping table is re-laid out for its shortest height
// (src/features/viewer/markdown/tableFitDom.ts) instead of the browser heuristic,
// and the fit is repeated when the pane changes width.
// ---------------------------------------------------------------------------
await harness.suite("md-table-fit", async () => {
const { appStore, baseUrl: base, getBrowser, gotoApp, quiet, until } = harness;
const TABLE_DOC = "/Users/demo/atlas/README.md";
const TABLE = [
  "# 记忆分层",
  "",
  "| 层 | 内容 | 可变性 | 谁能重建 |",
  "| --- | --- | --- | --- |",
  "| 内容层 | Episode 原文、工具原始输出、时间与上下文快照 | 只追加，不可变 | 不能重建，只能备份 |",
  "| 索引层 | 每条记忆的槽位集（Engram）、向量、全文倒排 | 可覆盖，可换代 | 能从内容层完整重建 |",
  "| 关联层 | 链接权重 W（原子粒度）、Link 与 Distinction（对象粒度） | 持续更新、可衰减 | W 可重建；Link 带学习结果，只能部分重建 |",
  "| 知识层 | Claim、Concept、Procedure、Page | 追加版本、关闭有效期，不覆盖 | 可从内容层重算，但用户确认过的不可重建 |",
  "",
].join("\n");
const results = [];
const errors = [];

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

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));

// The mock filesystem only serves what it ships; saved edits replace the text.
await page.addInitScript(
  ([path, content]) => {
    sessionStorage.setItem("lume.mock.edits.v1", JSON.stringify({ [path]: { content, mtime: Date.now() } }));
  },
  [TABLE_DOC, TABLE],
);
await gotoApp(page, base + "/?scene=docs&theme=paper&lang=zh");
await quiet(page);
await appStore(page, "s.updateSettings({ docTableWrap: true }); return s.openFile(a)", TABLE_DOC);
await page.locator(".md-content .md-table").first().waitFor({ timeout: 15000 });

const measure = () =>
  page.evaluate(() => {
    const table = document.querySelector(".md-content .md-table");
    const wrap = table.parentElement;
    return {
      layout: table.style.tableLayout,
      cols: [...table.querySelectorAll("colgroup col")].map((col) => Math.round(parseFloat(col.style.width))),
      width: Math.round(table.getBoundingClientRect().width),
      available: Math.round(wrap.clientWidth),
      height: Math.round(table.getBoundingClientRect().height),
      overflow: [...table.querySelectorAll("th, td")].filter((cell) => cell.scrollWidth > cell.clientWidth + 1).length,
    };
  });

/** Height the browser picks on its own: drop the fit, measure, fit again. */
const autoHeight = () =>
  page.evaluate(async () => {
    const content = document.querySelector(".md-content");
    const table = content.querySelector(".md-table");
    table.querySelector("colgroup")?.remove();
    table.style.tableLayout = "";
    table.style.width = "";
    const height = Math.round(table.getBoundingClientRect().height);
    const { fitTables } = await window.__lumeE2e.module("tableFit");
    fitTables(content);
    return height;
  });

await step("a wrapping table is re-laid out shorter than the browser heuristic", async () => {
  // The planned columns may sum to a little less than the table: a shorter
  // document can drop the page scrollbar and widen the pane, and the table
  // (width: 100%) spreads the extra. They must never sum to more.
  const fitted = await until(async () => {
    const now = await measure();
    assert(now.layout === "fixed", "table was not fixed-layout: " + JSON.stringify(now));
    assert(now.cols.length === 4, "expected four column widths: " + JSON.stringify(now.cols));
    const sum = now.cols.reduce((a, b) => a + b, 0);
    assert(sum <= now.width + 1 && sum >= now.width - 16, "columns do not fit the table: " + JSON.stringify(now));
    assert(now.width <= now.available + 1, "table wider than its wrap: " + JSON.stringify(now));
    return now;
  }, { timeout: 6000 });
  assert(fitted.overflow === 0, "a cell overflows its column: " + JSON.stringify(fitted));
  const auto = await autoHeight();
  assert(fitted.height < auto, "fitted " + fitted.height + " is not shorter than auto " + auto);
});

await step("the table follows the pane when it changes width", async () => {
  const before = await measure();
  await page.setViewportSize({ width: 980, height: 800 });
  const after = await until(async () => {
    const now = await measure();
    assert(now.width !== before.width, "table width did not follow the pane");
    assert(now.width <= now.available + 1, "table still wider than its pane: " + JSON.stringify(now));
    return now;
  }, { timeout: 8000 });
  assert(after.overflow === 0, "a cell overflows after the resize: " + JSON.stringify(after));
  // Either a fresh fit for the new width, or the browser layout when the pane
  // is too narrow for the fit to be any better.
  if (after.cols.length > 0) {
    const sum = after.cols.reduce((a, b) => a + b, 0);
    assert(sum <= after.width + 1 && sum >= after.width - 16, "re-fitted columns do not fit the table: " + JSON.stringify(after));
  }
});

await step("turning wrapping off restores the browser layout", async () => {
  await appStore(page, "s.updateSettings({ docTableWrap: false })");
  await until(async () => {
    const state = await page.evaluate(() => {
      const table = document.querySelector(".md-content .md-table");
      return { layout: table.style.tableLayout, group: table.querySelector("colgroup") !== null };
    });
    assert(state.layout === "" && !state.group, "fit survived the wrap toggle: " + JSON.stringify(state));
  }, { timeout: 6000 });
});

await browser.close();
const failedHere = results.filter((result) => !result.ok);
if (errors.length) console.log("page errors:\n  " + errors.join("\n  "));
console.log(results.length - failedHere.length + "/" + results.length + " passed");
if (failedHere.length || errors.length) harness.markFailed();
});

harness.finish();
