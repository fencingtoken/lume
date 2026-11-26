// Go code intelligence UI on the native commands (go_definition, go_hover,
// go_implementations, go_references), steered through the browser mock's
// window.__lumeGoMock stubs: definition jump (native, generic declaration
// search when native is empty), hover card (none when go_hover fails), Go to
// Implementation (shortcut, Cmd+Alt+Click, context menu) and the semantic
// Find All References list (groups, current site, keys, via label).
import { baseUrl as base, getBrowser, openApp, shot, until } from "./harness.mjs";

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
      const mock = await import("/src/mock/index.ts");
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
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
