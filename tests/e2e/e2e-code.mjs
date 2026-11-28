// Code viewer: word highlight, Go and Java navigation UI, virtualised outline.
// Each suite is one former script with its own context; run one alone with
// LUME_E2E_GREP=<suite> node tests/e2e/e2e-code.mjs or node tests/e2e/run-all.mjs <suite>.
import * as harness from "./harness.mjs";

// Word highlight: opening a file leaves the caret on its first word, which must
// not paint every other occurrence (highlightWordAroundCursor stays off), while
// an explicit selection still marks its whole-word matches.
await harness.suite("word-highlight", async () => {
const { baseUrl: base, getBrowser, shot, gotoApp, until } = harness;
const results = [];
const errors = [];

const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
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

await gotoApp(page, base + "/?scene=code&theme=paper&lang=zh");

await step("caret on the first word does not highlight its other occurrences", async () => {
  await page.keyboard.press("Meta+p");
  const input = page.locator(".quickopen input").first();
  await input.waitFor({ timeout: 4000 });
  await input.fill("Button.tsx");
  await page.locator(".quickopen", { hasText: "Button.tsx" }).first().waitFor({ timeout: 4000 });
  await page.keyboard.press("Enter");
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "Button.tsx" }).first().waitFor({ timeout: 6000 });
  await page.locator(".cm-content .cm-line").first().waitFor({ timeout: 6000 });
  const matches = await page.locator(".cm-selectionMatch").count();
  if (matches !== 0) throw new Error("unexpected selection matches: " + matches);
});
await shot(page, { path: ".screenshots/word-highlight-fixed.png" });

await step("an explicit word selection marks its other whole-word occurrences", async () => {
  // Line 7 of the fixture is "  variant?: Variant;"; "variant" recurs in the
  // destructuring and the template literal, "Variant" must not count.
  const box = await page.evaluate(() => {
    const line = [...document.querySelectorAll(".cm-content .cm-line")].find((node) => node.textContent.trim().startsWith("variant?:"));
    if (!line) return null;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.textContent.indexOf("variant");
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + "variant".length);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  });
  if (!box) throw new Error("fixture line with variant?: not rendered");
  await page.mouse.dblclick(box.x, box.y);
  await until(async () => {
    const marks = await page.locator(".cm-selectionMatch").allInnerTexts();
    if (marks.length < 2) throw new Error("selection matches: " + JSON.stringify(marks));
    if (marks.some((text) => text !== "variant")) throw new Error("non whole-word or wrong-case match: " + JSON.stringify(marks));
  });
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

// Go code intelligence UI on the native commands (go_definition, go_hover,
// go_implementations, go_references), steered through the browser mock's
// window.__lumeGoMock stubs: definition jump (native, generic declaration
// search when native is empty), hover card (none when go_hover fails), Go to
// Implementation (shortcut, Cmd+Alt+Click, context menu) and the semantic
// Find All References list (groups, current site, keys, via label).
await harness.suite("go-ui", async () => {
const { baseUrl: base, getBrowser, openApp, shot, until } = harness;
const results = [];
const errors = [];
const ROOT = "/Users/demo/atlas";
const SERVER = ROOT + "/server.go";
const UTIL = ROOT + "/util.go";
const SERVER_GO = [
  "package main",
  "",
  "type Handler interface {",
  "\tServe(name string) error",
  "}",
  "",
  "type server struct{}",
  "",
  "func (s *server) Serve(name string) error { return nil }",
  "",
  "func run(h Handler) error {",
  "\tlocal := \"x\"",
  "\treturn h.Serve(local)",
  "}",
  "",
].join("\n");
const UTIL_GO = ["package main", "", "func again(h Handler) error {", "\treturn h.Serve(\"y\")", "}", ""].join("\n");

const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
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

// Stubs: answers are computed from the fixture texts, so positions stay exact.
await page.addInitScript(
  ({ files }) => {
    const position = (text, offset) => {
      const before = text.slice(0, offset);
      const line = before.split("\n").length - 1;
      const lineStart = before.lastIndexOf("\n") + 1;
      const col = offset - lineStart;
      return { line, column: col, columnUtf16: col, offsetUtf16: offset };
    };
    const at = (path, needle, name, extra = {}) => {
      const text = files[path];
      const offset = text.indexOf(needle) + needle.indexOf(name);
      const start = position(text, offset);
      const lineText = text.split("\n")[start.line];
      return {
        path,
        external: false,
        start,
        end: position(text, offset + name.length),
        preview: lineText.trim(),
        name,
        kind: "method",
        ...extra,
      };
    };
    const wordAt = (text, offset) => {
      let from = offset;
      let to = offset;
      while (from > 0 && /\w/.test(text[from - 1])) from -= 1;
      while (to < text.length && /\w/.test(text[to])) to += 1;
      return text.slice(from, to);
    };
    const S = "/Users/demo/atlas/server.go";
    const U = "/Users/demo/atlas/util.go";
    window.__goCalls = [];
    window.__goState = { hoverFails: false, singleImpl: false };
    window.__lumeGoMock = {
      go_definition: (args) => {
        window.__goCalls.push(["go_definition", args.filePath, args.offset]);
        const word = wordAt(args.text ?? files[args.filePath], args.offset);
        return word === "Serve" ? [at(S, "func (s *server) Serve", "Serve")] : [];
      },
      go_hover: (args) => {
        window.__goCalls.push(["go_hover", args.filePath, args.offset]);
        if (window.__goState.hoverFails) throw new Error("go_hover unavailable");
        const word = wordAt(args.text ?? files[args.filePath], args.offset);
        if (word !== "Serve") return null;
        return {
          signature: "func (s *server) Serve(name string) error",
          typeString: "func(name string) error",
          doc: "Serve answers one request.",
          start: null,
          end: null,
          definition: at(S, "func (s *server) Serve", "Serve"),
        };
      },
      go_implementations: (args) => {
        window.__goCalls.push(["go_implementations", args.filePath, args.offset]);
        const word = wordAt(args.text ?? files[args.filePath], args.offset);
        if (word !== "Handler") return [];
        const concrete = { ...at(S, "type server struct", "server", { kind: "type" }), isInterface: false };
        if (window.__goState.singleImpl) return [concrete];
        return [concrete, { ...at(U, "func again", "again", { kind: "func" }), isInterface: false }];
      },
      go_references: (args) => {
        window.__goCalls.push(["go_references", args.filePath, args.offset]);
        const word = wordAt(args.text ?? files[args.filePath], args.offset);
        if (word !== "Serve") return [];
        const ref = (path, needle, extra) => ({ ...at(path, needle, "Serve"), isDefinition: false, via: null, viaName: null, ...extra });
        return [
          ref(S, "\tServe(name", { via: "interface", viaName: "main.Handler" }),
          ref(S, "func (s *server) Serve", { isDefinition: true }),
          ref(S, "h.Serve(local)", {}),
          ref(U, "h.Serve(\"y\")", {}),
        ];
      },
    };
  },
  { files: { [SERVER]: SERVER_GO, [UTIL]: UTIL_GO } },
);

async function writeMockFile(path, content) {
  await page.evaluate(
    async ({ path, content }) => {
      const mock = await window.__lumeE2e.module("mock");
      try {
        await mock.mockInvoke("fs_create", { path, kind: "file" });
      } catch {
        // Already created earlier in this session.
      }
      await mock.mockInvoke("fs_write", { path, content, expectedMtime: null });
    },
    { path, content },
  );
}

/** Viewport point at the middle of the first character of name inside the line containing lineText. */
async function pointOf(lineText, name) {
  const point = await page.evaluate(
    ({ lineText, name }) => {
      const lines = [...document.querySelectorAll(".cm-content .cm-line")];
      const line = lines.find((element) => element.textContent.includes(lineText));
      if (!line) return null;
      let index = line.textContent.indexOf(lineText) + lineText.indexOf(name);
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (index < node.length) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          const rect = range.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
        index -= node.length;
      }
      return null;
    },
    { lineText, name },
  );
  if (!point) throw new Error("no text " + JSON.stringify(lineText));
  return point;
}

async function clickAt(lineText, name, modifiers = []) {
  const { x, y } = await pointOf(lineText, name);
  for (const key of modifiers) await page.keyboard.down(key);
  await page.mouse.click(x, y);
  for (const key of [...modifiers].reverse()) await page.keyboard.up(key);
}

const activeLine = () => page.locator(".cm-activeLine").first().textContent();
const calls = (command) => page.evaluate((name) => window.__goCalls.filter((call) => call[0] === name).length, command);

async function openGoFile(name) {
  await page.keyboard.press("Meta+p");
  const input = page.locator(".quickopen input").first();
  await input.waitFor({ timeout: 4000 });
  await input.fill(name);
  await page.locator(".quickopen", { hasText: name }).first().waitFor({ timeout: 4000 });
  await page.keyboard.press("Enter");
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: name }).first().waitFor({ timeout: 6000 });
  await page.locator(".cm-content .cm-line", { hasText: "package main" }).first().waitFor({ timeout: 6000 });
}

await openApp(page, base + "/?scene=code&theme=paper&lang=en");
await writeMockFile(SERVER, SERVER_GO);
await writeMockFile(UTIL, UTIL_GO);
await openApp(page, base + "/?scene=code&theme=paper&lang=en");

await step("Cmd+Click jumps with go_definition", async () => {
  await openGoFile("server.go");
  await clickAt("return h.Serve(local)", "Serve", ["Meta"]);
  await until(async () => {
    const text = await activeLine();
    if (!text?.includes("func (s *server) Serve")) throw new Error("active line: " + text);
  });
  if ((await calls("go_definition")) < 1) throw new Error("go_definition not called");
});

await step("Cmd+hover shows the native card without the approximate badge", async () => {
  const { x, y } = await pointOf("return h.Serve(local)", "Serve");
  await page.mouse.move(x - 30, y);
  await page.keyboard.down("Meta");
  await page.mouse.move(x, y);
  await page.mouse.move(x + 1, y);
  const card = page.locator(".code-hover").first();
  await card.waitFor({ timeout: 4000 });
  const signature = await card.locator(".code-hover__signature").textContent();
  if (signature !== "func (s *server) Serve(name string) error") throw new Error("signature: " + signature);
  if (!(await card.locator(".code-hover__doc").textContent())?.includes("Serve answers one request.")) {
    throw new Error("doc missing");
  }
  if ((await card.locator(".code-hover__badge").count()) !== 0) throw new Error("native card marked approximate");
  await shot(page, { path: ".screenshots/go-ui-hover.png" });
  await page.keyboard.up("Meta");
  await card.waitFor({ state: "detached", timeout: 3000 });
});

await step("a failing go_hover shows no card", async () => {
  await page.evaluate(() => (window.__goState.hoverFails = true));
  const before = await calls("go_hover");
  const { x, y } = await pointOf("return h.Serve(local)", "local");
  await page.mouse.move(x - 30, y + 40);
  await page.keyboard.down("Meta");
  await page.mouse.move(x, y);
  await page.mouse.move(x + 1, y);
  await until(async () => {
    if ((await calls("go_hover")) <= before) throw new Error("go_hover not called");
  });
  await page.waitForTimeout(400);
  const count = await page.locator(".code-hover").count();
  await page.keyboard.up("Meta");
  await page.evaluate(() => (window.__goState.hoverFails = false));
  if (count !== 0) throw new Error("card shown for a failed hover");
});

await step("an empty go_definition falls back to the generic declaration search", async () => {
  await openGoFile("util.go");
  const before = await calls("go_definition");
  await clickAt("func again(h Handler) error", "Handler", ["Meta"]);
  await until(async () => {
    const tab = await page.locator('.tabbar__tab[aria-selected="true"]').first().textContent();
    const text = await activeLine();
    if (!tab?.includes("server.go") || !text?.includes("type Handler interface")) {
      throw new Error("tab " + tab + ", active line: " + text);
    }
  });
  if ((await calls("go_definition")) <= before) throw new Error("go_definition not called");
});

await step("Cmd+Alt+B on an interface opens the implementation picker", async () => {
  await clickAt("func run(h Handler) error", "Handler");
  await page.keyboard.press("Meta+Alt+KeyB");
  const menu = page.locator(".code-definition-menu").first();
  await menu.waitFor({ timeout: 4000 });
  const rows = await menu.locator(".lm-menu__item").count();
  if (rows !== 2) throw new Error("rows: " + rows);
  await shot(page, { path: ".screenshots/go-ui-implementations.png" });
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached", timeout: 3000 });
});

await step("Cmd+Alt+Click with one implementation jumps directly", async () => {
  await page.evaluate(() => (window.__goState.singleImpl = true));
  await clickAt("func run(h Handler) error", "Handler", ["Meta", "Alt"]);
  await until(async () => {
    const text = await activeLine();
    if (!text?.includes("type server struct")) throw new Error("active line: " + text);
  });
  if ((await page.locator(".code-definition-menu").count()) !== 0) throw new Error("picker opened for one result");
  await page.evaluate(() => (window.__goState.singleImpl = false));
});

await step("the context menu offers Go to Implementation", async () => {
  const { x, y } = await pointOf("func run(h Handler) error", "Handler");
  await page.mouse.click(x, y, { button: "right" });
  const item = page.locator(".lm-menu__item", { hasText: "Go to Implementation" }).first();
  await item.waitFor({ timeout: 3000 });
  await item.click();
  await page.locator(".code-definition-menu").first().waitFor({ timeout: 4000 });
  await page.keyboard.press("Escape");
});

await step("Shift+F12 lists semantic references grouped by file", async () => {
  await clickAt("return h.Serve(local)", "Serve");
  await page.keyboard.press("Shift+F12");
  const panel = page.locator(".code-references").first();
  await panel.waitFor({ timeout: 4000 });
  await until(async () => {
    const groups = await panel.locator(".code-references__group").count();
    if (groups !== 2) throw new Error("groups: " + groups);
  });
  const rows = await panel.locator(".code-references__row").count();
  if (rows !== 4) throw new Error("rows: " + rows);
  const current = panel.locator(".code-references__row.is-current");
  if ((await current.count()) !== 1) throw new Error("current site not marked once");
  if (!(await current.textContent()).includes("h.Serve(local)")) throw new Error("wrong current row");
  if ((await panel.locator(".code-references__row.is-active").textContent()) !== (await current.textContent())) {
    throw new Error("the list does not start on the current site");
  }
  const via = await panel.locator(".code-references__row", { hasText: "Serve(name string) error" }).first().textContent();
  if (!via.includes("via interface main.Handler")) throw new Error("via label: " + via);
  if ((await calls("go_references")) !== 1) throw new Error("go_references calls");
  if ((await page.locator(".sidebar-search, .search-panel input").count()) > 0) {
    const value = await page.locator(".search-panel input").first().inputValue().catch(() => "");
    if (value === "Serve") throw new Error("text search ran as well");
  }
  await shot(page, { path: ".screenshots/go-ui-references.png" });
});

await step("arrow keys move, Enter opens the row in another file", async () => {
  const panel = page.locator(".code-references").first();
  await page.keyboard.press("ArrowDown");
  const active = await panel.locator(".code-references__row.is-active").textContent();
  if (!active.includes("h.Serve(\"y\")")) throw new Error("active after ArrowDown: " + active);
  await page.keyboard.press("Enter");
  await panel.waitFor({ state: "detached", timeout: 3000 });
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "util.go" }).first().waitFor({ timeout: 6000 });
  await until(async () => {
    const text = await activeLine();
    if (!text?.includes("h.Serve(\"y\")")) throw new Error("active line: " + text);
  });
});

await step("Escape closes the list and keeps the editor focused", async () => {
  await clickAt("return h.Serve(\"y\")", "Serve");
  await page.keyboard.press("Shift+F12");
  const panel = page.locator(".code-references").first();
  await panel.waitFor({ timeout: 4000 });
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached", timeout: 3000 });
  const focused = await page.evaluate(() => document.activeElement?.classList.contains("cm-content") ?? false);
  if (!focused) throw new Error("editor lost focus");
});

await step("no references shows a toast instead of an empty list", async () => {
  await clickAt("func again(h Handler) error", "again");
  await page.keyboard.press("Shift+F12");
  await page.locator(".code-toast", { hasText: "No references found" }).first().waitFor({ timeout: 4000 });
  if ((await page.locator(".code-references").count()) !== 0) throw new Error("empty list left open");
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

// Java navigation UI on the native commands (java_definition, java_hover),
// steered through the browser mock's window.__lumeJavaMock stubs over a
// small multi-package project: cross-package and member jumps, the
// Cmd-hover card, and the generic declaration search (restricted to *.java)
// when java_definition answers nothing.
await harness.suite("java-nav", async () => {
const { baseUrl: base, getBrowser, openApp, shot, until } = harness;
const results = [];
const errors = [];
const ROOT = "/Users/demo/atlas";
const P = ROOT + "/shop/src/main/java/com/shop";
const APP = P + "/app/App.java";
const CART = P + "/model/Cart.java";
const UTIL = P + "/util/Util.java";
const NOTES = ROOT + "/shop/notes.txt";
const FILES = {
  [APP]: [
    "package com.shop.app;",
    "",
    "import com.shop.model.Cart;",
    "import com.shop.util.Util;",
    "",
    "public class App {",
    "    int run() {",
    "        Cart cart = new Cart();",
    "        cart.add(3);",
    "        String text = Util.describe(cart.total());",
    "        return cart.total();",
    "    }",
    "}",
    "",
  ].join("\n"),
  [CART]: [
    "package com.shop.model;",
    "",
    "/** A shopping cart. */",
    "public class Cart {",
    "    private int sum;",
    "",
    "    public void add(int price) {",
    "        sum += price;",
    "    }",
    "",
    "    /** The current sum. */",
    "    public int total() {",
    "        return sum;",
    "    }",
    "}",
    "",
  ].join("\n"),
  [UTIL]: [
    "package com.shop.util;",
    "",
    "public final class Util {",
    "    public static String describe(int value) {",
    "        return \"#\" + value;",
    "    }",
    "}",
    "",
  ].join("\n"),
  // A decoy outside *.java: the generic search must not offer it.
  [NOTES]: ["Notes", "", "    String describe(int value) {", ""].join("\n"),
};

const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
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

// Stubs: the answers a native java_definition / java_hover would give,
// computed from the fixture texts so positions stay exact.
await page.addInitScript(
  ({ files, cart, app }) => {
    const loc = (path, needle, name, extra) => {
      const text = files[path];
      const offset = text.indexOf(needle) + needle.indexOf(name);
      const before = text.slice(0, offset);
      const line = before.split("\n").length;
      const column = offset - (before.lastIndexOf("\n") + 1) + 1;
      return { path, line, column, columnUtf16: column, external: false, name, detail: "com/shop/model · Cart.java:" + line, ...extra };
    };
    const wordAt = (text, offset) => {
      let from = offset;
      let to = offset;
      while (from > 0 && /\w/.test(text[from - 1])) from -= 1;
      while (to < text.length && /\w/.test(text[to])) to += 1;
      return text.slice(from, to);
    };
    const targets = {
      Cart: () => loc(cart, "public class Cart", "Cart", { kind: "class", signature: "public class Cart", doc: "A shopping cart." }),
      total: () => loc(cart, "public int total()", "total", { kind: "method", signature: "public int total()", doc: "The current sum." }),
      add: () => loc(cart, "public void add", "add", { kind: "method", signature: "public void add(int price)", doc: null }),
    };
    window.__javaCalls = [];
    window.__lumeJavaMock = {
      java_definition: (args) => {
        window.__javaCalls.push(["java_definition", args.path, args.offset]);
        const word = wordAt(args.text ?? files[args.path], args.offset);
        const hit = targets[word];
        return { locations: hit ? [hit()] : [], approximate: false };
      },
      java_hover: (args) => {
        window.__javaCalls.push(["java_hover", args.path, args.offset]);
        const word = wordAt(args.text ?? files[args.path], args.offset);
        const hit = targets[word];
        if (!hit) return null;
        const l = hit();
        return { name: l.name, kind: l.kind, signature: l.signature, doc: l.doc, location: l, approximate: false };
      },
    };
    void app;
  },
  { files: FILES, cart: CART, app: APP },
);

async function writeMockFile(path, content) {
  await page.evaluate(
    async ({ path, content, root }) => {
      const mock = await window.__lumeE2e.module("mock");
      const parts = path.slice(root.length + 1).split("/");
      let dir = root;
      for (const part of parts.slice(0, -1)) {
        dir += "/" + part;
        try {
          await mock.mockInvoke("fs_create", { path: dir, kind: "dir" });
        } catch {
          // Already there.
        }
      }
      try {
        await mock.mockInvoke("fs_create", { path, kind: "file" });
      } catch {
        // Already created earlier in this session.
      }
      await mock.mockInvoke("fs_write", { path, content, expectedMtime: null });
    },
    { path, content, root: ROOT },
  );
}

/** Viewport point at the middle of the first character of name inside the line containing lineText. */
async function pointOf(lineText, name) {
  const point = await page.evaluate(
    ({ lineText, name }) => {
      const lines = [...document.querySelectorAll(".cm-content .cm-line")];
      const line = lines.find((element) => element.textContent.includes(lineText));
      if (!line) return null;
      let index = line.textContent.indexOf(lineText) + lineText.indexOf(name);
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (index < node.length) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          const rect = range.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
        index -= node.length;
      }
      return null;
    },
    { lineText, name },
  );
  if (!point) throw new Error("no text " + JSON.stringify(lineText));
  return point;
}

async function cmdClick(lineText, name) {
  const { x, y } = await pointOf(lineText, name);
  await page.keyboard.down("Meta");
  await page.mouse.click(x, y);
  await page.keyboard.up("Meta");
}

const activeLine = () => page.locator(".cm-activeLine").first().textContent();
const activeTab = () => page.locator('.tabbar__tab[aria-selected="true"]').first().textContent();
const calls = (command) => page.evaluate((name) => window.__javaCalls.filter((call) => call[0] === name).length, command);

async function openFile(name, firstLine) {
  await page.keyboard.press("Meta+p");
  const input = page.locator(".quickopen input").first();
  await input.waitFor({ timeout: 4000 });
  await input.fill(name);
  await page.locator(".quickopen", { hasText: name }).first().waitFor({ timeout: 4000 });
  await page.keyboard.press("Enter");
  // Enter acts once the list has caught up with the typed query, and closing
  // the dialog is what says it did: when the file is already in front, the
  // tab and first-line checks below hold before Enter has been handled, and
  // a Cmd+Click sent then lands while Quick Open is still up.
  await page.locator(".quickopen").first().waitFor({ state: "detached", timeout: 4000 });
  // Opening a tab mounts a CodeMirror language and loads the provider. With
  // six suites sharing the CPU that is not a 6 s operation; use the harness's
  // own navigation allowance instead of a timeout that assumes an idle machine.
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: name }).first().waitFor({ timeout: 15000 });
  await page.locator(".cm-content .cm-line", { hasText: firstLine }).first().waitFor({ timeout: 15000 });
}

async function expectAt(tab, line) {
  await until(async () => {
    const t = await activeTab();
    const text = await activeLine();
    if (!t?.includes(tab) || !text?.includes(line)) throw new Error("tab " + t + ", active line: " + text);
  });
}

await openApp(page, base + "/?scene=code&theme=paper&lang=en");
for (const [path, content] of Object.entries(FILES)) await writeMockFile(path, content);
await openApp(page, base + "/?scene=code&theme=paper&lang=en");

await step("Cmd+Click on an imported class jumps across packages", async () => {
  await openFile("App.java", "package com.shop.app;");
  await cmdClick("Cart cart = new Cart();", "Cart");
  await expectAt("Cart.java", "public class Cart");
  if ((await calls("java_definition")) < 1) throw new Error("java_definition not called");
  await page.keyboard.press("Control+-");
  await expectAt("App.java", "Cart cart = new Cart();");
});

await step("Cmd+Click on a member jumps to the method in the other package", async () => {
  await openFile("App.java", "package com.shop.app;");
  await cmdClick("return cart.total();", "total");
  await expectAt("Cart.java", "public int total()");
});

await step("Cmd+hover shows the signature and Javadoc card", async () => {
  await openFile("App.java", "package com.shop.app;");
  const { x, y } = await pointOf("cart.add(3);", "add");
  await page.mouse.move(x - 40, y);
  await page.keyboard.down("Meta");
  await page.mouse.move(x, y);
  await page.mouse.move(x + 1, y);
  const card = page.locator(".code-hover").first();
  await card.waitFor({ timeout: 4000 });
  const signature = await card.locator(".code-hover__signature").textContent();
  if (signature !== "public void add(int price)") throw new Error("signature: " + signature);
  if ((await card.locator(".code-hover__badge").count()) !== 0) throw new Error("native card marked approximate");
  await page.keyboard.up("Meta");
  await card.waitFor({ state: "detached", timeout: 3000 });
  const point = await pointOf("return cart.total();", "total");
  await page.mouse.move(point.x - 40, point.y);
  await page.keyboard.down("Meta");
  await page.mouse.move(point.x, point.y);
  await page.mouse.move(point.x + 1, point.y);
  await card.waitFor({ timeout: 4000 });
  if (!(await card.locator(".code-hover__doc").textContent())?.includes("The current sum.")) throw new Error("doc missing");
  await shot(page, { path: ".screenshots/java-nav-hover.png" });
  await page.keyboard.up("Meta");
  await card.waitFor({ state: "detached", timeout: 3000 });
});

await step("an empty java_definition falls back to the generic search over *.java", async () => {
  await openFile("App.java", "package com.shop.app;");
  const before = await calls("java_definition");
  await cmdClick("String text = Util.describe(cart.total());", "describe");
  await expectAt("Util.java", "public static String describe(int value)");
  if ((await calls("java_definition")) <= before) throw new Error("java_definition not called");
  // notes.txt also matches the declaration pattern; it must not be offered.
  if ((await page.locator(".code-definition-menu").count()) !== 0) throw new Error("candidate menu opened");
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

// Outline panel virtualization (outline-perf): long outlines render only a
// window of rows, the active heading is followed by setting scrollTop (no
// scrollIntoView), Tab still walks the rows, and rows keep a uniform pitch
// from --outline-row-h at every interface text size. Also checks the Rust
// outline built from the Lezer tree.
//
// Run with the shared dev server: node tests/e2e/e2e-outline-virtual.mjs
await harness.suite("outline-virtual", async () => {
const { appStore, baseUrl, frames, getBrowser, isWebKit, openApp, scrollSettled, until } = harness;
const ATLAS = "/Users/demo/atlas";
const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(20000);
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

const HEADINGS = 300;
let md = "# Long outline\n\n";
for (let i = 1; i < HEADINGS; i++) md += (i % 4 === 0 ? "### " : "## ") + "Section " + i + "\n\nText for section " + i + ".\n\n";
const SYMBOLS = 1500;
let ts = "";
for (let i = 0; i < SYMBOLS; i++) ts += "export function fn" + i + "(value: number): number {\n  return value + " + i + ";\n}\n";
// Rust outline from the Lezer tree: impl blocks hold their methods, a
// signature split over lines is still a method, and a fn inside a body is not
// listed (the line regex got all three wrong).
const RS = [
  "#[derive(Debug)]",
  "pub struct Point<T> {",
  "    x: T,",
  "}",
  "",
  "impl<T: Copy> Point<T> {",
  "    pub const fn new(",
  "        x: T,",
  "    ) -> Self {",
  "        fn helper() {}",
  "        Point { x }",
  "    }",
  "}",
  "",
  "pub mod geometry {",
  "    pub static ORIGIN: u8 = 0;",
  "}",
  "",
  "macro_rules! square {",
  "    ($x:expr) => { $x * $x };",
  "}",
  "",
].join("\n");

await openApp(page, baseUrl + "/?scene=docs&theme=ink&lang=en");
await page.locator(".explorer-tree [data-rel]").first().waitFor();
// Each fs_write reports a "modified" batch 120 ms later, like the native
// watcher, and it can land after a step has already opened (and read) the
// file. The batch then describes the version the tab shows, so the tab must
// not reload: a reload would remount the viewer at the top and lose the
// "scrolls far" step's scroll (it used to fail with "active section-1").
await page.evaluate(
  async (files) => {
    const { mockInvoke } = await window.__lumeE2e.module("mock");
    for (const [path, content] of files) {
      await mockInvoke("fs_create", { path, kind: "file" });
      await mockInvoke("fs_write", { path, content });
    }
  },
  [
    [ATLAS + "/docs/long-outline.md", md],
    [ATLAS + "/src/long-symbols.ts", ts],
    [ATLAS + "/src/shapes.rs", RS],
  ],
);

const nav = page.locator(".outline__nav");
const rows = page.locator(".outline__item");
const outlineState = () =>
  page.evaluate(() => {
    const scroller = document.querySelector(".outline__nav");
    const items = [...document.querySelectorAll(".outline__item")];
    const box = scroller?.getBoundingClientRect();
    const active = document.querySelector(".outline__item.is-active");
    const activeBox = active?.getBoundingClientRect();
    return {
      count: Number(document.querySelector(".outline__count")?.textContent ?? 0),
      rendered: items.length,
      indices: items.map((item) => Number(item.dataset.index)),
      tops: items.slice(0, 6).map((item) => item.getBoundingClientRect().top),
      heights: [...new Set(items.map((item) => Math.round(item.getBoundingClientRect().height)))],
      pitch: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--outline-row-h")),
      activeId: active?.getAttribute("data-outline-id") ?? null,
      activeVisible: !!(box && activeBox && activeBox.top >= box.top - 1 && activeBox.bottom <= box.bottom + 1),
      scrollTop: scroller?.scrollTop ?? 0,
      scrollHeight: scroller?.scrollHeight ?? 0,
      clientHeight: scroller?.clientHeight ?? 0,
    };
  });

// The visible Markdown scroller, once the document has been laid out into it.
// While a tab opens, the visible cache layer can briefly hold a scroller with
// no layout (scrollHeight 0); a scrollTop written into that one is lost.
async function docScroller() {
  const scroller = page.locator('[data-viewer-cache-layer][data-visible="true"] .md-scroll').first();
  await scroller.waitFor({ timeout: 10000 });
  await until(async () => {
    const size = await scroller.evaluate((element) => ({
      connected: element.isConnected,
      height: element.scrollHeight,
      viewport: element.clientHeight,
    }));
    if (!size.connected || size.viewport <= 0 || size.height <= size.viewport) {
      throw new Error("document scroller not laid out: " + JSON.stringify(size));
    }
  }, { timeout: 10000 });
  return scroller;
}

await step("long Markdown outline renders a window of rows at a uniform pitch", async () => {
  await appStore(page, "s.openFile(a)", ATLAS + "/docs/long-outline.md");
  // The count, the window and the measured row box land in separate commits
  // (the heading is published by an effect, the viewport by a ResizeObserver).
  // Wait for the settled list instead of reading once when the count appears.
  await until(async () => {
    const state = await outlineState();
    assert(state.count === HEADINGS, "outline count " + state.count);
    assert(state.rendered > 0 && state.rendered < 160, "rendered " + state.rendered + " of " + state.count);
    assert(state.heights.length === 1 && state.heights[0] === state.pitch - 1, "row heights " + state.heights + " pitch " + state.pitch);
    for (let k = 1; k < state.tops.length; k++) assert(Math.abs(state.tops[k] - state.tops[k - 1] - state.pitch) < 0.5, "pitch " + state.tops);
    assert(state.scrollHeight > state.count * state.pitch, "spacer holds every row: " + state.scrollHeight);
  }, { timeout: 10000 });
});

await step("the active heading is followed when the document scrolls far", async () => {
  const document = await docScroller();
  await document.evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
  });
  await until(async () => {
    const state = await outlineState();
    assert(state.activeId && /section-299/.test(state.activeId), "active " + state.activeId);
    assert(state.activeVisible, "active row off screen at scrollTop " + state.scrollTop);
  }, { timeout: 5000 });
  await document.evaluate((scroller) => {
    scroller.scrollTop = 0;
  });
  await until(async () => {
    const state = await outlineState();
    assert(state.activeVisible && state.scrollTop < 3 * state.pitch, "back at top: " + state.scrollTop + " " + state.activeId);
  }, { timeout: 5000 });
  // Following the active heading scrolls the outline in a frame callback; a
  // late follow would otherwise move the rows the next step clicks.
  await scrollSettled(page, ".outline__nav", { stableFrames: 4, timeout: 3000 });
});

await step("scrolling the outline fills the window and a far row still jumps", async () => {
  // The virtual window follows the scroll event's commit, not the scrollTop
  // assignment; wait for the settled window instead of a fixed frame count.
  await until(async () => {
    await nav.evaluate((scroller) => {
      scroller.scrollTop = scroller.scrollHeight;
    });
    const state = await outlineState();
    assert(state.indices.includes(HEADINGS - 1), "last row not rendered: " + state.indices.slice(-3));
    assert(state.rendered < 160, "rendered " + state.rendered);
  }, { timeout: 8000 });
  // A follow scheduled by the previous step can still land and scroll the
  // outline away; let the nav hold still, then make sure the bottom window is
  // the one on screen before clicking a row in it.
  await scrollSettled(page, ".outline__nav", { stableFrames: 4, timeout: 3000 });
  await until(async () => {
    const state = await outlineState();
    if (!state.indices.includes(HEADINGS - 1)) {
      await nav.evaluate((scroller) => {
        scroller.scrollTop = scroller.scrollHeight;
      });
      throw new Error("outline window moved: " + state.indices.slice(-3));
    }
    assert(state.rendered < 160, "rendered " + state.rendered);
  }, { timeout: 8000 });
  await rows.filter({ hasText: "Section 290" }).first().click();
  // The click activates the row and jumps the document there; a far jump is
  // direct, so the row's active state and a still document are the state to
  // wait for (WebKit takes its own time to dispatch the landing scroll).
  const document = await docScroller();
  let previous = -1;
  let still = 0;
  await until(async () => {
    const state = await outlineState();
    assert(/section-290/.test(state.activeId ?? ""), "active after click " + state.activeId);
    const top = await document.evaluate((scroller) => Math.round(scroller.scrollTop));
    still = top > 0 && top === previous ? still + 1 : 0;
    previous = top;
    assert(still >= 2, "document still scrolling: " + top);
  }, { timeout: 10000, interval: 80 });
});

await step("Tab walks the rows in order and the focused row stays rendered", async () => {
  // Let the jump above settle, then bring document and outline to the top.
  await until(async () => {
    await page.locator('[data-viewer-cache-layer][data-visible="true"] .md-scroll').first().evaluate((scroller) => {
      scroller.scrollTop = 0;
    });
    await frames(page, 3);
    const state = await outlineState();
    assert(state.scrollTop < 3 * 32, "outline back at top: " + state.scrollTop + " " + state.activeId);
  }, { timeout: 5000, interval: 200 });
  await page.locator('.outline__item[data-index="0"]').focus();
  // The rows are buttons. WebKit's Tab skips buttons (macOS "Keyboard
  // navigation" off); Option+Tab is how a keyboard user reaches them there.
  const tab = isWebKit ? "Alt+Tab" : "Tab";
  for (let k = 0; k < 40; k++) await page.keyboard.press(tab);
  const focused = await page.evaluate(() => Number(document.activeElement?.dataset?.index ?? -1));
  assert(focused === 40, "focused index " + focused);
  await nav.evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
  });
  await frames(page, 3);
  const still = await page.evaluate(() => Number(document.activeElement?.dataset?.index ?? -1));
  assert(still === 40, "focus lost after scrolling away: " + still);
  await page.keyboard.press(isWebKit ? "Alt+Shift+Tab" : "Shift+Tab");
  assert((await page.evaluate(() => Number(document.activeElement?.dataset?.index ?? -1))) === 39, "Shift+Tab");
});

await step("1500 code symbols render a window and reach the last symbol", async () => {
  await appStore(page, "s.openFile(a)", ATLAS + "/src/long-symbols.ts");
  await until(async () => assert((await outlineState()).count === SYMBOLS, "symbol count " + (await outlineState()).count), { timeout: 15000 });
  const state = await outlineState();
  assert(state.rendered < 160, "rendered " + state.rendered);
  await until(async () => {
    await nav.evaluate((scroller) => {
      scroller.scrollTop = scroller.scrollHeight;
    });
    const end = await outlineState();
    assert(end.indices.includes(SYMBOLS - 1), "last symbol missing: " + end.indices.slice(-3));
  }, { timeout: 8000 });
  await rows.filter({ hasText: "fn1499" }).first().click();
  await until(async () => {
    const line = await page.evaluate(() => document.querySelector('[data-viewer-cache-layer][data-visible="true"] .cm-activeLine')?.textContent ?? "");
    assert(line.includes("fn1499"), "editor line " + line);
  }, { timeout: 5000 });
});

await step("rust outline comes from the syntax tree", async () => {
  await appStore(page, "s.openFile(a)", ATLAS + "/src/shapes.rs");
  const expected = [
    "struct:Point:2 0",
    "type:Point<T>:6 0",
    "method:new:7 1",
    "module:geometry:15 0",
    "constant:ORIGIN:16 1",
    "function:square:19 0",
  ];
  // The regex outline is published first and replaced once the Rust
  // language chunk has loaded; wait for the tree's list.
  await until(async () => {
    const got = await page.evaluate(() =>
      [...document.querySelectorAll(".outline__item--symbol")].map(
        (row) => row.getAttribute("data-outline-id") + " " + Math.round((parseFloat(row.style.paddingLeft) - 12) / 13),
      ),
    );
    assert(JSON.stringify(got) === JSON.stringify(expected), "rust outline " + JSON.stringify(got));
  }, { timeout: 10000 });
  await rows.filter({ hasText: "new" }).first().click();
  await until(async () => {
    const line = await page.evaluate(() => document.querySelector('[data-viewer-cache-layer][data-visible="true"] .cm-activeLine')?.textContent ?? "");
    assert(line.includes("pub const fn new("), "editor line " + line);
  }, { timeout: 5000 });
});

await step("row pitch follows the interface text size", async () => {
  await appStore(page, "s.openFile(a)", ATLAS + "/docs/long-outline.md");
  await until(async () => assert((await outlineState()).count === HEADINGS, "outline count"), { timeout: 10000 });
  for (const [size, pitch] of [["large", 34], ["small", 30], ["standard", 32]]) {
    await appStore(page, "s.updateSettings({ uiTextSize: a })", size);
    await until(async () => {
      const state = await outlineState();
      assert(state.pitch === pitch, size + " token " + state.pitch);
      assert(state.heights.length === 1 && state.heights[0] === pitch - 1, size + " heights " + state.heights);
      for (let k = 1; k < state.tops.length; k++) assert(Math.abs(state.tops[k] - state.tops[k - 1] - pitch) < 0.5, size + " tops " + state.tops);
    }, { timeout: 3000 });
  }
});

await step("no page errors", () => {
  assert(errors.length === 0, errors.join(" | "));
});

await browser.close();
const failed = results.filter((result) => !result.ok);
console.log(results.length - failed.length + "/" + results.length + " passed");
if (failed.length) harness.markFailed();
});

harness.finish();
