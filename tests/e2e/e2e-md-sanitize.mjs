// Markdown sanitizer (outline-perf): the viewer now inserts DOMPurify's
// cleaned tree (sanitizeHtmlFragment) instead of a serialized string that is
// parsed again. Both paths must clean identically. This runs a set of
// injection samples through both in the page, checks the cleaned trees carry
// no script, event handler or script URL, then opens a hostile Markdown file
// and inspects what the viewer inserted.
//
// Run with the shared dev server: node tests/e2e/e2e-md-sanitize.mjs
import { appStore, baseUrl, getBrowser, openApp, until } from "./harness.mjs";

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
    const url = (path) =>
      performance
        .getEntriesByType("resource")
        .map((entry) => new URL(entry.name).pathname + new URL(entry.name).search)
        .find((name) => name.startsWith(path)) ?? path;
    const sanitize = await import(url("/src/features/viewer/markdown/sanitize.ts"));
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
      const url =
        performance
          .getEntriesByType("resource")
          .map((entry) => new URL(entry.name).pathname + new URL(entry.name).search)
          .find((name) => name.startsWith("/src/mock/index.ts")) ?? "/src/mock/index.ts";
      const { mockInvoke } = await import(url);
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
    const url = (path) =>
      performance
        .getEntriesByType("resource")
        .map((entry) => new URL(entry.name).pathname + new URL(entry.name).search)
        .find((name) => name.startsWith(path)) ?? path;
    const { renderMarkdown } = await import(url("/src/features/viewer/markdown/markdown.ts"));
    const { sanitizeHtml } = await import(url("/src/features/viewer/markdown/sanitize.ts"));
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
process.exit(failed.length ? 1 : 0);
