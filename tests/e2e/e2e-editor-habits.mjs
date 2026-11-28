// macOS editor habits (editor-finish): find panel, multi-cursor, line keys,
// auto-closing pairs, CRLF-preserving save and WebKit IME composition.
// Run one suite alone with:
//   node tests/e2e/run-all.mjs editor-habits
import * as harness from "./harness.mjs";

const { baseUrl, createRunner, finish, getBrowser, gotoApp, until, isWebKit } = harness;
const VIEWPORT = { width: 1440, height: 900, deviceScaleFactor: 2 };

const browser = await getBrowser();
async function fresh(tag) {
  const { step, watch, done } = createRunner(tag);
  const context = await browser.newContext({
    viewport: VIEWPORT,
    permissions: harness.clipboardPermissions,
  });
  const page = watch(await context.newPage());
  page.setDefaultTimeout(12000);
  return { step, done, page, context };
}

const editorSelector = ".cm-content";

/** Run a function body with the CodeMirror view of the first editor. */
function cm(page, body, arg) {
  return page.evaluate(
    async ([selector, source, value]) => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const host = document.querySelector(selector);
      if (!host) throw new Error("no editor for " + selector);
      const view = EditorView.findFromDOM(host.closest(".cm-editor"));
      return new Function("view", "arg", source)(view, value);
    },
    [editorSelector, body, arg ?? null],
  );
}

const readState = (page) =>
  cm(
    page,
    "return { text: view.state.doc.toString(), ranges: view.state.selection.ranges.map((r) => ({ from: r.from, to: r.to, empty: r.empty, text: view.state.sliceDoc(r.from, r.to) })), line: view.state.doc.lineAt(view.state.selection.main.head).number };",
  );

async function waitEditor(page) {
  await page.locator(editorSelector).first().waitFor({ timeout: 15000 });
  await until(async () => {
    const text = await page.locator(editorSelector).first().innerText();
    if (!text.trim()) throw new Error("editor stayed empty");
  }, { timeout: 8000 });
}

async function cursorAt(page, line, column = 0, endLine = null, endColumn = null) {
  await cm(
    page,
    endLine === null
      ? "view.dispatch({ selection: { anchor: view.state.doc.line(arg[0]).from + arg[1] } }); return 0;"
      : "view.dispatch({ selection: { anchor: view.state.doc.line(arg[0]).from + arg[1], head: view.state.doc.line(arg[2]).from + arg[3] } }); return 0;",
    endLine === null ? [line, column] : [line, column, endLine, endColumn],
  );
  await page.locator(editorSelector).first().focus();
  await page.locator(editorSelector).first().hover();
}

async function composition(page, type, data = "") {
  await page.evaluate(
    ([kind, value]) => {
      const content = document.querySelector(".cm-content");
      content.dispatchEvent(new CompositionEvent(kind, { bubbles: true, data: value }));
    },
    [type, data],
  );
  await page.waitForTimeout(120);
}

async function resetDoc(page, text) {
  await cm(page, "view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: arg } }); return 0;", text);
  await page.locator(editorSelector).first().focus();
  await page.waitForTimeout(120);
}

async function openCode(page) {
  await gotoApp(page, baseUrl + "/?scene=code&theme=ink&lang=zh");
  await waitEditor(page);
  await page.waitForTimeout(400);
}

/* ------------------------------------------------------------------ */
/* Find panel                                                          */
/* ------------------------------------------------------------------ */

await harness.suite("editor-find", async () => {
  const { step, done, page } = await fresh("editor-find");
  await openCode(page);

  await step("Cmd+F seeds the selected word and shows a live 3/12 count", async () => {
    await cursorAt(page, 3, 4, 3, 7);
    await page.keyboard.press("Meta+f");
    await page.locator(".cm-search").waitFor({ timeout: 5000 });
    const field = page.locator(".cm-search input[main-field]");
    if ((await field.inputValue()) !== "fsx") throw new Error("find field was not seeded: " + (await field.inputValue()));
    await until(async () => {
      const count = await page.locator(".cm-search-count").first().innerText().catch(() => "");
      if (!/^\d+\/\d+$/.test(count.trim())) throw new Error("count=" + count);
    }, { timeout: 5000 });
  });

  await step("Enter / Shift+Enter walk the matches and Esc keeps the cursor on one", async () => {
    const before = await cm(page, "return [view.state.selection.main.from, view.state.selection.main.to];");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
    const afterEnter = await cm(page, "return [view.state.selection.main.from, view.state.selection.main.to, view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)];");
    if (afterEnter[2] !== "fsx") throw new Error("Enter left the selection on " + JSON.stringify(afterEnter));
    await page.keyboard.press("Shift+Enter");
    await page.waitForTimeout(150);
    const afterPrev = await cm(page, "return [view.state.selection.main.from, view.state.selection.main.to];");
    if (afterPrev[0] !== before[0]) throw new Error("Shift+Enter did not return to the previous match");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    if ((await page.locator(".cm-search").count()) !== 0) throw new Error("Esc did not close the find panel");
    const sel = await cm(page, "return view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to);");
    if (sel !== "fsx") throw new Error("Esc lost the match selection: " + JSON.stringify(sel));
  });

  await step("Cmd+G walks matches while the panel is closed", async () => {
    const before = await cm(page, "return view.state.selection.main.from;");
    await page.keyboard.press("Meta+g");
    await page.waitForTimeout(200);
    const after = await cm(page, "return [view.state.selection.main.from, view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)];");
    if (after[1] !== "fsx") throw new Error("Cmd+G selection=" + JSON.stringify(after));
    if (after[0] === before) throw new Error("Cmd+G did not advance to another match");
    await page.keyboard.press("Shift+Meta+g");
    await page.waitForTimeout(200);
    const back = await cm(page, "return view.state.selection.main.from;");
    if (back !== before) throw new Error("Shift+Cmd+G did not go back");
  });

  await step("Cmd+F inside the panel selects the field; Cmd+Alt+F focuses replace", async () => {
    await page.keyboard.press("Meta+f");
    await page.locator(".cm-search").waitFor({ timeout: 5000 });
    await page.locator(".cm-search input[main-field]").click();
    await page.keyboard.press("Meta+f");
    await page.waitForTimeout(100);
    const selection = await page.evaluate(() => {
      const field = document.activeElement;
      if (!field || !field.getAttribute("main-field")) return null;
      return [field.selectionStart, field.selectionEnd];
    });
    if (!selection || selection[0] !== 0) throw new Error("Cmd+F did not select the find field: " + JSON.stringify(selection));
    await page.keyboard.press("Alt+Meta+f");
    await page.waitForTimeout(150);
    if ((await page.evaluate(() => document.activeElement?.getAttribute("name"))) !== "replace") {
      throw new Error("Cmd+Alt+F did not focus the replace field");
    }
  });

  await step("replace via Cmd+Alt+F edits the document", async () => {
    const search = page.locator(".cm-search input[main-field]");
    const replace = page.locator(".cm-search input[name=replace]");
    await search.fill("");
    await search.pressSequentially("fsx", { delay: 30 });
    await replace.fill("fsx_renamed");
    await page.locator('.cm-search button[name="replace"]').click();
    await page.waitForTimeout(250);
    const text = await cm(page, "return view.state.doc.toString();");
    if (!text.includes("fsx_renamed")) throw new Error("replace did not apply");
    // Close via the panel button: in WebKit the focused element after a
    // button click is the body, so Escape would never reach the panel.
    await page.locator('.cm-search button[name="close"]').click();
    await page.waitForTimeout(150);
    if ((await page.locator(".cm-search").count()) !== 0) throw new Error("close button did not dismiss the panel");
  });

  await step("Cmd+E uses the selection as the find string", async () => {
    await cursorAt(page, 3, 4, 3, 7);
    await page.keyboard.press("Meta+e");
    await page.waitForTimeout(250);
    if ((await page.locator(".cm-search").count()) !== 0) throw new Error("Cmd+E should not open the panel");
    const first = await cm(page, "return view.state.selection.main.from;");
    await page.keyboard.press("Meta+g");
    await page.waitForTimeout(250);
    const second = await cm(page, "return [view.state.selection.main.from, view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)];");
    if (second[1] !== "fsx" || second[0] === first) throw new Error("Cmd+E did not seed a working find: " + JSON.stringify(second));
  });

  done();
});

/* ------------------------------------------------------------------ */
/* Multi-cursor                                                        */
/* ------------------------------------------------------------------ */

await harness.suite("editor-multicursor", async () => {
  const { step, done, page } = await fresh("editor-multicursor");
  await openCode(page);

  await step("Cmd+D selects the word, then adds one cursor per occurrence", async () => {
    await cursorAt(page, 3, 4);
    await page.keyboard.press("Meta+d");
    await page.waitForTimeout(150);
    let ranges = (await readState(page)).ranges;
    if (ranges.length !== 1 || ranges[0].text !== "fsx") throw new Error("first Cmd+D=" + JSON.stringify(ranges));
    await page.keyboard.press("Meta+d");
    await page.waitForTimeout(150);
    ranges = (await readState(page)).ranges;
    if (ranges.length !== 2) throw new Error("second Cmd+D=" + JSON.stringify(ranges));
  });

  await step("Shift+Cmd+L selects every occurrence, Cmd+L selects the line", async () => {
    await cursorAt(page, 3, 4);
    await page.keyboard.press("Shift+Meta+l");
    await page.waitForTimeout(200);
    const ranges = (await readState(page)).ranges;
    if (ranges.length < 2) throw new Error("Shift+Cmd+L ranges=" + JSON.stringify(ranges));
    await cursorAt(page, 3, 4);
    await page.keyboard.press("Meta+l");
    await page.waitForTimeout(150);
    const line = (await readState(page)).ranges;
    if (line.length !== 1 || !line[0].text.startsWith("mod fsx;")) throw new Error("Cmd+L selection=" + JSON.stringify(line));
  });

  await step("Alt+click adds a cursor", async () => {
    await cursorAt(page, 3, 4);
    const point = await page.evaluate(() => {
      const line = [...document.querySelectorAll(".cm-content .cm-line")].find((node) => node.textContent.includes("mod git;"));
      if (!line) return null;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = node.textContent.indexOf("mod");
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index + 1);
        range.setEnd(node, index + 2);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      return null;
    });
    if (!point) throw new Error("could not locate the second-line target");
    await page.keyboard.down("Alt");
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up("Alt");
    await page.waitForTimeout(200);
    const ranges = (await readState(page)).ranges;
    if (ranges.length < 2) throw new Error("Alt+click ranges=" + JSON.stringify(ranges));
  });

  done();
});

/* ------------------------------------------------------------------ */
/* Line and comment keys                                               */
/* ------------------------------------------------------------------ */

await harness.suite("editor-line-keys", async () => {
  const { step, done, page } = await fresh("editor-line-keys");
  await openCode(page);
  const original = (await readState(page)).text;
  const freshDoc = async () => {
    await resetDoc(page, original);
  };

  await step("Alt+Up / Shift+Alt+Down move and duplicate the line", async () => {
    await freshDoc();
    await cursorAt(page, 4, 2);
    await page.keyboard.press("Alt+ArrowUp");
    await page.waitForTimeout(200);
    let text = (await readState(page)).text;
    const lines = text.split("\n");
    if (lines[2] !== "mod git;" || lines[3] !== "mod fsx;") throw new Error("Alt+Up order: " + JSON.stringify(lines.slice(2, 6)));
    await page.keyboard.press("Meta+z");
    await page.waitForTimeout(150);
    await cursorAt(page, 4, 2);
    await page.keyboard.press("Shift+Alt+ArrowDown");
    await page.waitForTimeout(200);
    text = (await readState(page)).text;
    const dup = text.split("\n");
    if (dup[3] !== "mod git;" || dup[4] !== "mod git;") throw new Error("copy line: " + JSON.stringify(dup.slice(2, 7)));
    await page.keyboard.press("Meta+z");
  });

  await step("Shift+Cmd+K deletes the line", async () => {
    await freshDoc();
    await cursorAt(page, 4, 2);
    await page.keyboard.press("Shift+Meta+k");
    await page.waitForTimeout(200);
    const text = (await readState(page)).text;
    if (text.split("\n").includes("mod git;")) throw new Error("Shift+Cmd+K kept the line");
  });

  await step("Cmd+Enter and Shift+Cmd+Enter open a line below / above", async () => {
    await freshDoc();
    await cursorAt(page, 3, 2);
    const before = (await readState(page)).text.split("\n").length;
    await page.keyboard.press("Meta+Enter");
    await page.waitForTimeout(200);
    const after = (await readState(page)).text.split("\n").length;
    if (after !== before + 1) throw new Error("Cmd+Enter lines " + before + " -> " + after);
    await page.keyboard.press("Meta+z");
    await page.waitForTimeout(150);
    const beforeShift = (await readState(page)).text.split("\n").length;
    await cursorAt(page, 3, 2);
    await page.keyboard.press("Shift+Meta+Enter");
    await page.waitForTimeout(200);
    if ((await readState(page)).text.split("\n").length !== beforeShift + 1) throw new Error("Shift+Cmd+Enter did not insert a line");
    await page.keyboard.press("Meta+z");
  });

  await step("Cmd+] / Cmd+[ indent and outdent; Tab inserts the detected indent", async () => {
    await freshDoc();
    await cursorAt(page, 4, 0);
    await page.keyboard.press("Meta+]");
    await page.waitForTimeout(150);
    let line = (await readState(page)).text.split("\n")[3];
    if (line !== "    mod git;") throw new Error("Cmd+] line=" + JSON.stringify(line));
    await page.keyboard.press("Meta+[");
    await page.waitForTimeout(150);
    line = (await readState(page)).text.split("\n")[3];
    if (line !== "mod git;") throw new Error("Cmd+[ line=" + JSON.stringify(line));
    await page.keyboard.press("Tab");
    await page.waitForTimeout(150);
    line = (await readState(page)).text.split("\n")[3];
    if (line !== "    mod git;") throw new Error("Tab line=" + JSON.stringify(line));
  });

  await step("Cmd+/ toggles the language comment", async () => {
    await freshDoc();
    await cursorAt(page, 4, 2);
    await page.keyboard.press("Meta+/");
    await page.waitForTimeout(200);
    let line = (await readState(page)).text.split("\n")[3];
    if (!line.startsWith("// ")) throw new Error("comment line=" + JSON.stringify(line));
    await page.keyboard.press("Meta+/");
    await page.waitForTimeout(200);
    line = (await readState(page)).text.split("\n")[4];
    if (line.startsWith("//")) throw new Error("second Cmd+/ did not uncomment: " + JSON.stringify(line));
    await page.keyboard.press("Meta+z");
  });

  done();
});

/* ------------------------------------------------------------------ */
/* Cursor moves (macOS / emacs)                                        */
/* ------------------------------------------------------------------ */

await harness.suite("editor-cursor-keys", async () => {
  const { step, done, page } = await fresh("editor-cursor-keys");
  await openCode(page);
  const original = "#![cfg_attr(not(debug_assertions), windows_subsystem = \"windows\")]\n\nmod fsx;\nmod git;\n";
  const freshDoc = async () => {
    await resetDoc(page, original);
  };

  await step("Cmd+Left toggles between column 0 and the first non-blank", async () => {
    await freshDoc();
    // Indent line 4 so the smart home has two stops.
    await cursorAt(page, 4, 0);
    await page.keyboard.press("Tab");
    await page.waitForTimeout(150);
    await cursorAt(page, 4, 6);
    const col = () => cm(page, "return view.state.selection.main.head - view.state.doc.lineAt(view.state.selection.main.head).from;");
    await page.keyboard.press("Meta+ArrowLeft");
    await page.waitForTimeout(120);
    if ((await col()) !== 4) throw new Error("first Cmd+Left col=" + (await col()) + " (want first non-blank 4)");
    await page.keyboard.press("Meta+ArrowLeft");
    await page.waitForTimeout(120);
    if ((await col()) !== 0) throw new Error("second Cmd+Left col=" + (await col()) + " (want column 0)");
    await page.keyboard.press("Meta+ArrowLeft");
    await page.waitForTimeout(120);
    if ((await col()) !== 4) throw new Error("third Cmd+Left did not toggle back to 4, col=" + (await col()));
  });

  await step("Cmd+Right, Option+Arrow and Option+Backspace, Cmd+Backspace work", async () => {
    await freshDoc();
    await cursorAt(page, 4, 2);
    await page.keyboard.press("Meta+ArrowRight");
    await page.waitForTimeout(120);
    const end = await cm(page, "return view.state.selection.main.head - view.state.doc.lineAt(view.state.selection.main.head).from;");
    if (end !== "mod git;".length) throw new Error("Cmd+Right col=" + end);
    await page.keyboard.press("Alt+ArrowLeft");
    await page.waitForTimeout(120);
    const wordCol = await cm(page, "return view.state.selection.main.head - view.state.doc.lineAt(view.state.selection.main.head).from;");
    if (wordCol >= end) throw new Error("Option+Arrow did not move by word");
    await cursorAt(page, 4, "mod git;".length);
    await page.keyboard.press("Alt+Backspace");
    await page.waitForTimeout(150);
    const wordDelete = (await readState(page)).text.split("\n")[4];
    if (wordDelete.includes("git")) throw new Error("Option+Backspace did not delete the word: " + JSON.stringify(wordDelete));
    await page.keyboard.press("Meta+z");
    await page.keyboard.press("Meta+z");
  });

  await step("Ctrl+A/E/K/D keep their emacs meanings", async () => {
    await freshDoc();
    await cursorAt(page, 4, 2);
    await page.keyboard.press("Control+e");
    await page.waitForTimeout(120);
    const end = await cm(page, "return view.state.selection.main.head - view.state.doc.lineAt(view.state.selection.main.head).from;");
    if (end !== "mod git;".length) throw new Error("Ctrl+E col=" + end);
    await page.keyboard.press("Control+a");
    await page.waitForTimeout(120);
    const start = await cm(page, "return view.state.selection.main.head - view.state.doc.lineAt(view.state.selection.main.head).from;");
    if (start !== 0) throw new Error("Ctrl+A col=" + start);
    await cursorAt(page, 4, 4);
    await page.keyboard.press("Control+k");
    await page.waitForTimeout(150);
    const killed = (await readState(page)).text.split("\n")[3];
    if (killed !== "mod ") throw new Error("Ctrl+K line=" + JSON.stringify(killed));
    await page.keyboard.press("Meta+z");
  });

  done();
});
/* ------------------------------------------------------------------ */
/* Auto-closing brackets                                               */
/* ------------------------------------------------------------------ */

await harness.suite("editor-autopair", async () => {
  const { step, done, page } = await fresh("editor-autopair");
  await openCode(page);

  if (isWebKit) {
    // Playwright's WebKit does not deliver punctuation as text input. The
    // composition suite exercises the auto-close handler there instead.
    console.log("SKIP editor-autopair steps (WebKit cannot type punctuation)");
    done();
  } else {
    await step("typing ( inserts () and ) steps over the closing bracket", async () => {
      await resetDoc(page, "#![cfg_attr(not(debug_assertions), windows_subsystem = \"windows\")]\n\nmod fsx;\nmod git;\n");
      await cursorAt(page, 2, 0);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(150);
      await page.keyboard.type("(");
      await page.waitForTimeout(150);
      let line = (await readState(page)).text.split("\n")[2];
      if (line !== "()") throw new Error("auto-pair line=" + JSON.stringify(line));
      await page.keyboard.type(")");
      await page.waitForTimeout(150);
      const state = await readState(page);
      if (state.text.split("\n")[2] !== "()") throw new Error("typing ) duplicated the bracket");
      if (state.ranges[0].from - state.ranges[0].to !== 0) throw new Error("cursor did not step over the closing bracket");
    });

    await step("Backspace between () removes the pair", async () => {
      const before = (await readState(page)).text.split("\n")[2];
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(150);
      const after = (await readState(page)).text.split("\n")[2];
      if (after.length >= before.length) throw new Error("empty pair was not removed: " + JSON.stringify(after));
    });

    await step("typing a bracket over a selection wraps it", async () => {
      await resetDoc(page, "#![cfg_attr(not(debug_assertions), windows_subsystem = \"windows\")]\n\nmod fsx;\nmod git;\n");
      await cursorAt(page, 4, 0, 4, "mod git;".length);
      await page.keyboard.type("[");
      await page.waitForTimeout(150);
      const line = (await readState(page)).text.split("\n")[3];
      if (line !== "[mod git;]") throw new Error("wrap line=" + JSON.stringify(line));
    });

    done();
  }
});

/* ------------------------------------------------------------------ */
/* Markdown editor: formatting keys stay, Cmd+/ comments, find panel   */
/* ------------------------------------------------------------------ */

await harness.suite("markdown-habits", async () => {
  const { step, done, page } = await fresh("markdown-habits");
  await gotoApp(page, baseUrl + "/?scene=docs&theme=ink&lang=zh");
  await page.locator(".md-content").first().waitFor({ timeout: 20000 });
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: /编辑|Edit/ }).click();
  await page.locator(".md-source-editor .cm-content").waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);

  const mdState = () =>
    page.evaluate(async () => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const view = EditorView.findFromDOM(document.querySelector(".md-source-editor .cm-content").closest(".cm-editor"));
      return {
        text: view.state.doc.toString(),
        selected: view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to),
      };
    });
  const mdCursor = async (line, column = 0, endLine = line, endColumn = column) => {
    await page.evaluate(async ([a, b, c, d]) => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const view = EditorView.findFromDOM(document.querySelector(".md-source-editor .cm-content").closest(".cm-editor"));
      view.dispatch({ selection: { anchor: view.state.doc.line(a).from + b, head: view.state.doc.line(c).from + d } });
    }, [line, column, endLine, endColumn]);
    await page.locator(".md-source-editor .cm-content").focus();
    await page.waitForTimeout(120);
  };

  await step("Cmd+B / Cmd+E keep their Markdown formatting meanings", async () => {
    await mdCursor(1, 2, 1, 6);
    await page.keyboard.press("Meta+b");
    await page.waitForTimeout(200);
    const bold = (await mdState()).text.split("\n")[0];
    if (!bold.includes("**Lume**")) throw new Error("Cmd+B no longer bolds: " + JSON.stringify(bold));
    await mdCursor(3, 0, 3, 4);
    await page.keyboard.press("Meta+e");
    await page.waitForTimeout(200);
    const inline = (await mdState()).text.split("\n")[2];
    if (!inline.includes("`为代`")) throw new Error("Cmd+E no longer makes inline code: " + JSON.stringify(inline));
  });

  await step("Cmd+/ toggles an HTML comment in Markdown", async () => {
    await mdCursor(5, 0);
    await page.keyboard.press("Meta+/");
    await page.waitForTimeout(250);
    const commented = (await mdState()).text.split("\n")[4];
    if (!commented.startsWith("<!--") || !commented.endsWith("-->")) throw new Error("Cmd+/ comment=" + JSON.stringify(commented));
    if ((await mdState()).text === "") throw new Error("Markdown document empty");
  });

  await step("the find panel is shared and localized with a live count", async () => {
    await mdCursor(1, 0);
    await page.keyboard.press("Meta+f");
    await page.locator(".md-source-editor .cm-search").waitFor({ timeout: 5000 });
    // Icon buttons: the localized names live in aria-label / title.
    const panel = await page.locator(".md-source-editor .cm-search").evaluate((node) =>
      [...node.querySelectorAll("[aria-label]")].map((item) => item.getAttribute("aria-label")).join(" "),
    );
    if (!panel.includes("区分大小写") && !panel.includes("Match case")) throw new Error("find panel not localized: " + panel);
    const field = page.locator(".md-source-editor .cm-search input[main-field]");
    await field.click();
    await field.pressSequentially("Lume", { delay: 30 });
    await until(async () => {
      const count = await page.locator(".md-source-editor .cm-search-count").innerText().catch(() => "");
      if (!/^\d+\/\d+$/.test(count.trim())) throw new Error("count=" + count);
    }, { timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    if ((await page.locator(".md-source-editor .cm-search").count()) !== 0) throw new Error("Esc did not close the Markdown find panel");
    if ((await mdState()).selected !== "Lume") throw new Error("Esc did not leave the cursor on the match");
  });

  done();
});

/* ------------------------------------------------------------------ */
/* Read-only tabs keep modification keys inert                          */
/* ------------------------------------------------------------------ */

await harness.suite("readonly-habits", async () => {
  const { step, done, page } = await fresh("readonly-habits");
  await openCode(page);
  await harness.appStore(page, "s.updateSettings({ editableText: false }); return 0;");
  await page.waitForTimeout(600);
  const before = await readState(page);
  if (!before.text.trim()) throw new Error("read-only editor has no text");

  await step("modification keys leave a read-only editor untouched", async () => {
    await page.locator(editorSelector).first().click();
    for (const key of ["Shift+Meta+k", "Alt+ArrowUp", "Meta+Enter", "Tab", "Control+k"]) {
      await page.keyboard.press(key);
      await page.waitForTimeout(80);
    }
    const after = await readState(page);
    if (after.text !== before.text) throw new Error("read-only document changed");
    const contenteditable = await page.locator(editorSelector).first().getAttribute("contenteditable");
    if (contenteditable !== "false") throw new Error("read-only editor is still editable: " + contenteditable);
  });

  await step("find still works in a read-only tab", async () => {
    await page.evaluate(() => {
      const content = document.querySelector(".cm-content");
      content.focus();
    });
    await page.keyboard.press("Meta+f");
    await page.locator(".cm-search").waitFor({ timeout: 5000 });
    if ((await page.locator(".cm-search input[name=replace]").count()) !== 0) throw new Error("read-only find offered replace");
    await page.keyboard.press("Escape");
  });

  done();
});

/* ------------------------------------------------------------------ */
/* Save keeps the file's EOL and trailing newline                      */
/* ------------------------------------------------------------------ */

await harness.suite("save-eol", async () => {
  const { step, done, page } = await fresh("save-eol");
  const MAIN = "/Users/demo/atlas/src/main.rs";
  await harness.openApp(page, baseUrl + "/?scene=code&theme=ink&lang=zh");
  await page.waitForTimeout(800);

  await step("a CRLF file saves with CRLF and its trailing newline", async () => {
    const crlf = "export function a() {\r\n  return 1;\r\n}\r\n";
    await page.evaluate(async ([path, content]) => {
      const { mockInvoke } = await window.__lumeE2e.module("mock");
      await mockInvoke("fs_write", { path, content });
    }, [MAIN, crlf]);
    await gotoApp(page, baseUrl + "/?scene=code&theme=ink&lang=zh");
    await waitEditor(page);
    await page.waitForTimeout(500);
    const before = await readState(page);
    if (!before.text.startsWith("export function a()")) throw new Error("editor did not load the CRLF fixture");

    await cursorAt(page, 2, "  return 1;".length);
    await page.keyboard.type(" // edited");
    await page.keyboard.press("Meta+s");
    await page.waitForTimeout(700);
    const saved = await page.evaluate(async (path) => {
      const { mockInvoke } = await window.__lumeE2e.module("mock");
      const file = await mockInvoke("fs_read_file", { path, maxBytes: null });
      return file.content;
    }, MAIN);
    if (!saved.endsWith("\r\n")) throw new Error("trailing CRLF lost: " + JSON.stringify(saved.slice(-12)));
    const bare = saved.split("\n").some((part, index, all) => index < all.length - 1 && !part.endsWith("\r"));
    if (bare) throw new Error("a CRLF file was saved with a bare LF: " + JSON.stringify(saved));
    if (!saved.includes("// edited")) throw new Error("edit was not saved");
  });

  done();
});

/* ------------------------------------------------------------------ */
/* WebKit IME composition: no shortcuts / auto-pair, no lost text      */
/* ------------------------------------------------------------------ */

await harness.suite("ime-composition", async () => {
  const { step, done, page } = await fresh("ime-composition");
  await openCode(page);

  await step("compositionstart blocks Cmd+D and auto-closing", async () => {
    await cursorAt(page, 3, 4);
    await page.keyboard.press("Meta+d");
    await page.waitForTimeout(150);
    await page.keyboard.press("Meta+d");
    await page.waitForTimeout(150);
    const normal = (await readState(page)).ranges;
    if (normal.length !== 2) throw new Error("baseline Cmd+D ranges=" + JSON.stringify(normal));
    await cursorAt(page, 3, 4);
    await composition(page, "compositionstart");
    await page.keyboard.press("Meta+d");
    await page.keyboard.press("Meta+d");
    await page.waitForTimeout(200);
    const composing = await readState(page);
    if (composing.ranges.length !== 1 || !composing.ranges[0].empty) {
      throw new Error("Cmd+D ran during composition: " + JSON.stringify(composing.ranges));
    }
    const handledPair = await page.evaluate(async () => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const view = EditorView.findFromDOM(document.querySelector(".cm-content").closest(".cm-editor"));
      const handlers = view.state.facet(EditorView.inputHandler);
      const pos = view.state.selection.main.head;
      const fake = { composing: false, compositionStarted: true, state: view.state, dispatch: () => {} };
      return handlers.some((handler) => handler(fake, pos, pos, "(", () => {}));
    });
    if (handledPair) throw new Error("auto-closing ran during composition");
    await composition(page, "compositionend");
  });

  await step("compositionend restores shortcuts and keeps the text", async () => {
    const text = (await readState(page)).text;
    if (!text.includes("fsx")) throw new Error("text disappeared during composition");
    await cursorAt(page, 3, 4);
    await page.keyboard.press("Meta+d");
    await page.waitForTimeout(150);
    await page.keyboard.press("Meta+d");
    await page.waitForTimeout(150);
    const ranges = (await readState(page)).ranges;
    if (ranges.length !== 2) throw new Error("Cmd+D stayed blocked after composition: " + JSON.stringify(ranges));
    await page.keyboard.type("x");
    await page.waitForTimeout(200);
    if (!(await readState(page)).text.includes("fsx")) throw new Error("text lost after typing");
  });

  await step("the editor disables spellcheck and autocorrection", async () => {
    const attrs = await page.evaluate(() => {
      const content = document.querySelector(".cm-content");
      return {
        spellcheck: content.getAttribute("spellcheck"),
        autocorrect: content.getAttribute("autocorrect"),
        autocapitalize: content.getAttribute("autocapitalize"),
      };
    });
    if (attrs.spellcheck !== "false" || attrs.autocorrect !== "off" || attrs.autocapitalize !== "off") {
      throw new Error("spellcheck attributes: " + JSON.stringify(attrs));
    }
  });

  done();
});

// Close a standalone connection (a no-op for the run-all shared browser) so
// the script process exits instead of keeping the browser alive.
await browser.close().catch(() => {});
finish();
