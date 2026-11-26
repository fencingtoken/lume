// Java navigation UI on the native commands (java_definition, java_hover),
// steered through the browser mock's window.__lumeJavaMock stubs over a
// small multi-package project: cross-package and member jumps, the
// Cmd-hover card, and the generic declaration search (restricted to *.java)
// when java_definition answers nothing.
import { baseUrl as base, getBrowser, openApp, shot, until } from "./harness.mjs";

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
      const mock = await import("/src/mock/index.ts");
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
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: name }).first().waitFor({ timeout: 6000 });
  await page.locator(".cm-content .cm-line", { hasText: firstLine }).first().waitFor({ timeout: 6000 });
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
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
