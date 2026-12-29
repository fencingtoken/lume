// macOS app habits (audit: /tmp/app-habits/audit.md) — browser mock coverage.
//
// Covers the tab history (⇧⌘T with cursor and scroll, repeatable), ⌘1…⌘9,
// ⌘W confirming unsaved edits, Close Tabs to the Right, the tree following the
// active file and Reveal in File Tree,
// ⌃Tab most-recently-used order, focus after close, quick-open ":line" and
// "@symbol" targets, ⇧⌘F seeding the search field from the selection, F4
// result stepping, the file tree keys (Enter/F2 rename, ⌘↓ open, ⌘⌫ trash,
// ⌥⌘C / ⌥⇧⌘C copy paths), ⌃\` terminal and the path-keyed view state restored
// after a restart, and the in-app update flow (suite app-update).
//
// Run with the shared server: node tests/e2e/run-all.mjs app-habits
import {
  animationsDone,
  appStore,
  baseUrl,
  clipboardPermissions,
  frames,
  getBrowser,
  gotoApp,
  persisted,
  quiet,
  resetApp,
  suite,
  until,
} from "./harness.mjs";
import { readFileSync } from "node:fs";

const base = baseUrl;
const APP_VERSION = JSON.parse(
  readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
).version;
const ATLAS = "/Users/demo/atlas";
const README = "README.md";
const MAIN = "src/main.rs";
const ARCH = "docs/architecture.md";

const tabId = (rel) => "file:" + ATLAS + "/" + rel;
const tab = (page, rel) => page.locator('.tabbar__tab[data-tab-id="' + tabId(rel) + '"]').first();
const row = (page, rel) => page.locator('[data-rel="' + rel + '"]').first();
const dialog = (page) => page.locator(".lm-modal").first();

/** Deterministic scene, fresh storage, motion settled. */
async function reset(page, scene = "docs") {
  await resetApp(page, base + "/?scene=" + scene + "&theme=ink&lang=en");
  await page.locator("[data-rel]").first().waitFor();
  await animationsDone(page);
  await quiet(page, { idleMs: 150 });
}

async function openPermanent(page, rel) {
  await row(page, rel).dblclick();
  await until(async () => {
    if ((await page.locator('.tabbar__tab[data-tab-id="' + tabId(rel) + '"]').count()) === 0) {
      throw new Error("tab not open: " + rel);
    }
  });
}

/** Click a tab and wait until it owns the active state (no fixed sleeps). */
async function activate(page, rel) {
  await tab(page, rel).click();
  await until(async () => {
    const active = await page.locator('.tabbar__tab[aria-selected="true"]').first().getAttribute("data-tab-id").catch(() => null);
    if (active !== tabId(rel)) throw new Error("active=" + active + " expected " + tabId(rel));
  });
}

async function activeTabId(page) {
  return page.locator('.tabbar__tab[aria-selected="true"]').first().getAttribute("data-tab-id").catch(() => null);
}

async function expectActive(page, rel, label) {
  await until(async () => {
    const active = await activeTabId(page);
    if (active !== tabId(rel)) throw new Error((label ? label + ": " : "") + "active=" + active);
  });
}

async function editorOf(page) {
  return page.evaluate(async () => {
    const { EditorView } = await window.__lumeE2e.module("codemirrorView");
    const dom = document.querySelector(".cm-editor");
    const view = dom && EditorView.findFromDOM(dom);
    if (!view) return null;
    const info = view.state.doc.lineAt(view.state.selection.main.head);
    return {
      line: info.number,
      column: view.state.selection.main.head - info.from + 1,
      scrollTop: Math.round(view.scrollDOM.scrollTop),
      maxScroll: Math.max(0, view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight),
    };
  });
}

async function setCursor(page, line, column = 1) {
  await page.evaluate(async ({ line, column }) => {
    const { EditorView } = await window.__lumeE2e.module("codemirrorView");
    const view = EditorView.findFromDOM(document.querySelector(".cm-editor"));
    if (!view) throw new Error("no editor");
    const info = view.state.doc.line(line);
    view.dispatch({ selection: { anchor: info.from + (column - 1) } });
    view.focus();
  }, { line, column });
}

async function scrollEditor(page, top) {
  await page.evaluate(async (top) => {
    const { EditorView } = await window.__lumeE2e.module("codemirrorView");
    const view = EditorView.findFromDOM(document.querySelector(".cm-editor"));
    view.scrollDOM.scrollTop = top;
    view.scrollDOM.dispatchEvent(new Event("scroll"));
  }, top);
}

const viewStateKey = "lume.code.viewState.v1";

/** The saved path-keyed view, or null. */
function savedView(page, path) {
  return page.evaluate(({ key, path }) => {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw)[path] ?? null;
    } catch {
      return null;
    }
  }, { key: viewStateKey, path });
}

await suite("tab-history", async () => {
  const { step, watch, done } = (await import("./harness.mjs")).createRunner();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: clipboardPermissions });
  const page = watch(await context.newPage());

  await step("⌘1…⌘9 pick the nth tab and the last tab", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await openPermanent(page, ARCH);
    await activate(page, README);
    await page.keyboard.press("Meta+2");
    await expectActive(page, MAIN, "⌘2");
    await page.keyboard.press("Meta+9");
    await expectActive(page, ARCH, "⌘9 is the last tab");
    await page.keyboard.press("Meta+1");
    await expectActive(page, README, "⌘1");
  });

  await step("⌃Tab walks the most-recently-used order", async () => {
    // Bar order README, main, architecture; activation order README → main →
    // architecture → README leaves MRU = README, architecture, main. The bar
    // neighbour would be main, so this distinguishes the two rules.
    await activate(page, MAIN);
    await activate(page, ARCH);
    await activate(page, README);
    // Hold ⌃ so the list paints, then release: the highlighted row commits.
    await page.keyboard.down("Control");
    await page.keyboard.press("Tab");
    await page.locator(".tab-switcher").waitFor();
    await until(async () => {
      const label = await page.locator('.tab-switcher [aria-selected="true"]').first().innerText();
      if (!label.includes("architecture")) throw new Error("highlighted=" + label);
    });
    await page.keyboard.up("Control");
    await expectActive(page, ARCH, "⌃Tab MRU");
  });

  await step("⇧⌘[ / ⇧⌘] and ⌥⌘← / ⌥⌘→ switch neighbours", async () => {
    await activate(page, MAIN);
    await page.keyboard.press("Meta+Shift+]");
    await expectActive(page, ARCH, "⇧⌘]");
    await page.keyboard.press("Meta+Shift+[");
    await expectActive(page, MAIN, "⇧⌘[");
    await page.keyboard.press("Alt+Meta+ArrowRight");
    await expectActive(page, ARCH, "⌥⌘→");
    await page.keyboard.press("Alt+Meta+ArrowLeft");
    await expectActive(page, MAIN, "⌥⌘←");
  });

  await step("⌘W closes the tab of the focused split pane", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await openPermanent(page, ARCH);
    await activate(page, MAIN);
    await page.keyboard.press("Meta+k");
    const palette = page.locator(".palette__input").first();
    await palette.waitFor();
    await palette.fill("side");
    const sideCommand = page.locator(".palette__item-label", { hasText: "Open Active Tab to Side" });
    await sideCommand.waitFor();
    await sideCommand.click();
    await page.locator(".app-viewer__pane--secondary").waitFor();
    await page.locator(".app-viewer__pane--secondary").click();
    const before = await appStore(page, "return { active: s.activeTabId, secondary: s.secondaryTabId }");
    if (!before.secondary) throw new Error("no split opened: " + JSON.stringify(before));
    await page.keyboard.press("Meta+w");
    await until(async () => {
      const after = await appStore(page, "return { active: s.activeTabId, secondary: s.secondaryTabId, ids: s.tabs.map((t) => t.id) }");
      if (after.ids.includes(before.secondary)) throw new Error("⌘W closed the wrong tab: " + JSON.stringify({ before, after }));
    });
  });

  await step("closing a tab focuses the most recently used survivor", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await openPermanent(page, ARCH);
    await activate(page, README);
    await activate(page, MAIN);
    await activate(page, ARCH);
    await activate(page, README);
    await page.keyboard.press("Meta+w");
    await expectActive(page, ARCH, "focus after close");
  });

  await step("⇧⌘T reopens the closed tab with its cursor and scroll, repeatedly", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await page.locator(".cm-editor").first().waitFor();
    await setCursor(page, 12, 4);
    const geometry = await editorOf(page);
    const scrollTop = Math.min(120, geometry.maxScroll);
    await scrollEditor(page, scrollTop);
    await until(async () => {
      const saved = await savedView(page, ATLAS + "/" + MAIN);
      if (!saved || saved.line !== 12 || Math.abs(saved.scrollTop - scrollTop) > 2) {
        throw new Error("view state not saved yet: " + JSON.stringify(saved));
      }
    });
    const before = await editorOf(page);

    await page.keyboard.press("Meta+w");
    await tab(page, MAIN).waitFor({ state: "detached" });
    await page.keyboard.press("Meta+Shift+t");
    await expectActive(page, MAIN, "reopened");
    await page.locator(".cm-editor").first().waitFor();
    await until(async () => {
      const now = await editorOf(page);
      if (!now) throw new Error("no editor");
      if (now.line !== before.line) throw new Error("cursor " + JSON.stringify(now) + " expected line " + before.line);
      if (Math.abs(now.scrollTop - before.scrollTop) > 2) {
        throw new Error("scroll " + now.scrollTop + " expected " + before.scrollTop);
      }
    });

    // A second close/reopen must keep walking the same history and restore again.
    const again = await editorOf(page);
    await page.keyboard.press("Meta+w");
    await tab(page, MAIN).waitFor({ state: "detached" });
    await page.keyboard.press("Meta+Shift+t");
    await expectActive(page, MAIN, "reopened twice");
    await page.locator(".cm-editor").first().waitFor();
    await until(async () => {
      const now = await editorOf(page);
      if (!now || now.line !== again.line) throw new Error("second reopen cursor " + JSON.stringify(now));
    });
  });

  await step("⌘W on a tab with unsaved edits asks first; cancel keeps it", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await page.locator(".cm-editor").first().waitFor();
    await setCursor(page, 1, 1);
    await page.keyboard.type("// app-habits-dirty ");
    await until(async () => {
      const dirty = await appStore(page, "return Boolean(s.tabs.find((t) => t.id === a)?.dirty)", tabId(MAIN));
      if (!dirty) throw new Error("tab not dirty yet");
    });
    let message = null;
    page.once("dialog", (dialog) => {
      message = dialog.message();
      void dialog.dismiss();
    });
    // The keyboard path (not the close button): the editor holds focus.
    await page.keyboard.press("Meta+w");
    await until(async () => {
      if (message === null) throw new Error("⌘W closed a dirty tab without asking");
    });
    if (!message.includes("main.rs")) throw new Error("confirmation does not name the file: " + message);
    // The cancel is settled once the page has handled the dismissed dialog.
    await frames(page);
    if ((await tab(page, MAIN).count()) !== 1) throw new Error("tab closed despite the cancel");
    page.once("dialog", (dialog) => void dialog.accept());
    await page.keyboard.press("Meta+w");
    await tab(page, MAIN).waitFor({ state: "detached" });
  });

  await step("Close Tabs to the Right keeps the tab and everything left of it", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await openPermanent(page, ARCH);
    await activate(page, ARCH);
    await tab(page, MAIN).click({ button: "right" });
    const item = page.locator(".lm-menu__item", { hasText: "Close tabs to the right" });
    await item.waitFor();
    await item.click();
    await until(async () => {
      const ids = await appStore(page, "return s.tabs.map((t) => t.id)");
      if (ids.join() !== [tabId(README), tabId(MAIN)].join()) throw new Error("tabs=" + ids.join());
    });
    // The active tab was closed: the tab the menu was opened on takes over.
    await expectActive(page, MAIN, "after close right");
    // The last tab has nothing to its right.
    await tab(page, MAIN).click({ button: "right" });
    const last = page.locator(".lm-menu__item", { hasText: "Close tabs to the right" });
    await last.waitFor();
    if (!(await last.isDisabled())) throw new Error("close right is enabled on the last tab");
    await page.keyboard.press("Escape");
  });

  await step("the file tree follows the active file and Reveal in File Tree finds it", async () => {
    const NESTED = "docs/guide/getting-started.md";
    await reset(page);
    await appStore(page, "s.setExpanded(s.activeWorkspaceId, [])");
    await row(page, "docs/guide").waitFor({ state: "detached" });
    // Quick open a file inside collapsed folders: its folders open, its row is
    // selected and on screen, and the editor keeps the focus.
    await page.keyboard.press("Meta+p");
    await page.locator(".quickopen-input").fill("getting-started");
    await page.locator(".quickopen-item", { hasText: "getting-started.md" }).first().click();
    await expectActive(page, NESTED, "quick open");
    const selected = page.locator('.explorer-row[data-rel="' + NESTED + '"][aria-selected="true"]');
    await selected.waitFor();
    await until(async () => {
      const inView = await selected.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const tree = el.closest(".explorer-tree").getBoundingClientRect();
        return box.top >= tree.top - 1 && box.bottom <= tree.bottom + 1;
      });
      if (!inView) throw new Error("revealed row is off screen");
    });
    if ((await page.locator(".explorer-tree.is-keyboard").count()) !== 0) {
      throw new Error("following the active file painted the keyboard focus ring");
    }
    const focusInTree = await page.evaluate(() => Boolean(document.activeElement?.closest(".explorer-tree")));
    if (focusInTree) throw new Error("following the active file stole the focus");

    // Collapse again: nothing re-expands by itself, the explicit command does.
    await appStore(page, "s.setExpanded(s.activeWorkspaceId, [])");
    await row(page, NESTED).waitFor({ state: "detached" });
    await tab(page, NESTED).click({ button: "right" });
    await page.locator(".lm-menu__item", { hasText: "Reveal in file tree" }).click();
    await selected.waitFor();
    await page.locator(".explorer-row.is-focused[data-rel=\"" + NESTED + "\"]").waitFor();
    await page.locator(".explorer-tree.is-keyboard").waitFor();

    // Clicking a file opens it, and the follow request for that row (already
    // listed) is used up at once: toggling a folder next keeps the cursor on
    // the folder instead of pulling it back to the file (Cmd+V target).
    await row(page, README).click();
    await expectActive(page, README, "tree click");
    await row(page, "docs").click();
    await until(async () => {
      const focused = await page.locator(".explorer-row.is-focused").first().getAttribute("data-rel");
      if (focused !== "docs") throw new Error("tree cursor moved to " + focused + " after a folder toggle");
    });
  });

  await step("with Reveal the Active File off, switching files leaves the tree as it was", async () => {
    const NESTED = "docs/guide/getting-started.md";
    await reset(page);
    await appStore(page, "s.updateSettings({ explorerAutoReveal: false })");
    await appStore(page, "s.setExpanded(s.activeWorkspaceId, [])");
    await row(page, "docs/guide").waitFor({ state: "detached" });
    const before = await appStore(page, "return JSON.stringify(s.expanded)");
    await page.keyboard.press("Meta+p");
    await page.locator(".quickopen-input").fill("getting-started");
    await page.locator(".quickopen-item", { hasText: "getting-started.md" }).first().click();
    await expectActive(page, NESTED, "quick open");
    // Switch tabs too: neither path may expand anything.
    await activate(page, README);
    await activate(page, NESTED);
    await page.locator(".md-toolbar").first().waitFor();
    await quiet(page, { idleMs: 150 });
    const after = await appStore(page, "return JSON.stringify(s.expanded)");
    if (after !== before) throw new Error("tree expansion changed with the switch off: " + before + " -> " + after);
    if ((await row(page, NESTED).count()) !== 0) throw new Error("the file row was revealed with the switch off");
    // The explicit command is not affected by the switch.
    await tab(page, NESTED).click({ button: "right" });
    await page.locator(".lm-menu__item", { hasText: "Reveal in file tree" }).click();
    await page.locator('.explorer-row[data-rel="' + NESTED + '"][aria-selected="true"]').waitFor();
    await appStore(page, "s.updateSettings({ explorerAutoReveal: true })");
  });

  done();
  await browser.close();
});

await suite("quick-open-targets", async () => {
  const { step, watch, done } = (await import("./harness.mjs")).createRunner();
  const browser = await getBrowser();
  const page = watch(await browser.newPage({ viewport: { width: 1440, height: 900 } }));

  await step("⌘P \":line\" jumps inside the current file", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await page.locator(".cm-editor").first().waitFor();
    await page.locator(".cm-content").click();
    await page.keyboard.press("Meta+p");
    const input = page.locator(".quickopen input").first();
    await input.waitFor();
    await input.fill(":12");
    await until(async () => {
      const text = await page.locator(".quickopen").innerText();
      if (!/Go to line 12/i.test(text)) throw new Error("no line target: " + text.slice(0, 160));
    });
    await page.keyboard.press("Enter");
    await until(async () => {
      const now = await editorOf(page);
      if (!now || now.line !== 12) throw new Error("cursor line " + JSON.stringify(now));
    });
  });

  await step("⌘P \"@\" lists the current file's symbols", async () => {
    await page.keyboard.press("Meta+p");
    const input = page.locator(".quickopen input").first();
    await input.waitFor();
    await input.fill("@");
    await until(async () => {
      const count = await page.locator(".quickopen-item--location").count();
      if (count === 0) throw new Error("no symbols: " + (await page.locator(".quickopen").innerText()).slice(0, 160));
    });
    await page.keyboard.press("Enter");
    await until(async () => {
      const now = await editorOf(page);
      if (!now || now.line === 1) throw new Error("symbol did not move the cursor: " + JSON.stringify(now));
    });
  });

  await step("⌘P recent files follow the most-recently-used order", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await openPermanent(page, ARCH);
    await activate(page, MAIN);
    await activate(page, ARCH);
    await activate(page, README);
    await page.keyboard.press("Meta+p");
    await page.locator(".quickopen input").first().waitFor();
    await until(async () => {
      const labels = await page.locator(".quickopen-section").first().locator(".quickopen-item-name").allInnerTexts();
      const expected = ["README.md", "architecture.md", "main.rs"];
      if (labels.slice(0, 3).join("|") !== expected.join("|")) {
        throw new Error("recent order " + JSON.stringify(labels.slice(0, 3)) + " expected " + JSON.stringify(expected));
      }
    });
    await page.keyboard.press("Escape");
  });

  await step("⌘P \"name:line\" opens a file at that line", async () => {
    await page.keyboard.press("Meta+p");
    const input = page.locator(".quickopen input").first();
    await input.waitFor();
    await input.fill("architecture.md:5");
    await until(async () => {
      const text = await page.locator(".quickopen").innerText();
      if (!/architecture\.md/i.test(text)) throw new Error("file result missing: " + text.slice(0, 160));
    });
    await page.keyboard.press("Enter");
    await until(async () => {
      const active = await activeTabId(page);
      if (active !== tabId(ARCH)) throw new Error("active=" + active);
    });
  });

  done();
  await browser.close();
});

await suite("search-seed", async () => {
  const { step, watch, done } = (await import("./harness.mjs")).createRunner();
  const browser = await getBrowser();
  const page = watch(await browser.newPage({ viewport: { width: 1440, height: 900 } }));

  await step("⇧⌘F seeds the search field from a single-line selection", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await page.locator(".cm-editor").first().waitFor();
    const selected = await page.evaluate(async () => {
      const { EditorView } = await window.__lumeE2e.module("codemirrorView");
      const view = EditorView.findFromDOM(document.querySelector(".cm-editor"));
      const info = view.state.doc.line(3);
      view.dispatch({ selection: { anchor: info.from, head: info.to } });
      view.focus();
      return view.state.sliceDoc(info.from, info.to);
    });
    if (!selected.trim()) throw new Error("empty fixture line");
    await page.keyboard.press("Meta+Shift+f");
    const input = page.locator(".search-input input");
    await input.waitFor();
    await until(async () => {
      const value = await input.inputValue();
      if (value !== selected) throw new Error("seed=" + JSON.stringify(value) + " expected " + JSON.stringify(selected));
    });
  });

  await step("F4 / ⇧F4 step through the results", async () => {
    const input = page.locator(".search-input input");
    await input.fill("Lume");
    await page.locator(".search-results").waitFor();
    await until(async () => {
      if ((await page.locator(".search-hit").count()) === 0) throw new Error("no hits");
    });
    const first = await page.locator(".search-hit.is-active").getAttribute("data-hit-index").catch(() => null);
    await page.keyboard.press("F4");
    await until(async () => {
      const after = await page.locator(".search-hit.is-active").getAttribute("data-hit-index").catch(() => null);
      if (after === first) throw new Error("F4 did not move: " + first);
    });
    await page.keyboard.press("Shift+F4");
    await until(async () => {
      const after = await page.locator(".search-hit.is-active").getAttribute("data-hit-index").catch(() => null);
      if (after !== first) throw new Error("⇧F4 did not go back: " + after);
    });
  });

  done();
  await browser.close();
});

await suite("tree-keys", async () => {
  const { step, watch, done } = (await import("./harness.mjs")).createRunner();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: clipboardPermissions });
  const page = watch(await context.newPage());

  await step("Enter and F2 rename; ⌘↓ opens permanently", async () => {
    await reset(page);
    await row(page, README).click();
    await row(page, README).focus();
    await page.keyboard.press("Enter");
    await dialog(page).waitFor();
    if (!/rename/i.test(await dialog(page).innerText())) throw new Error("Enter did not open the rename dialog");
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "detached" });
    await row(page, README).focus();
    await page.keyboard.press("F2");
    await dialog(page).waitFor();
    if (!/rename/i.test(await dialog(page).innerText())) throw new Error("F2 did not open the rename dialog");
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "detached" });

    await row(page, MAIN).click();
    await row(page, MAIN).focus();
    await page.keyboard.press("Meta+ArrowDown");
    await until(async () => {
      const preview = await appStore(page, "return s.tabs.find((t) => t.id === a)?.preview ?? null", tabId(MAIN));
      if (preview !== false) throw new Error("preview=" + String(preview));
    });
  });

  await step("⌘⌫ moves the focused file to the trash after confirmation", async () => {
    await reset(page);
    await row(page, "docs/product-notes.md").click();
    await row(page, "docs/product-notes.md").focus();
    await page.keyboard.press("Meta+Backspace");
    await dialog(page).waitFor();
    const text = await dialog(page).innerText();
    if (!/trash/i.test(text)) throw new Error("not a trash confirmation: " + text.slice(0, 120));
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "detached" });
  });

  await step("⌥⌘C / ⌥⇧⌘C copy the absolute and relative path", async () => {
    await reset(page);
    await row(page, README).click();
    await row(page, README).focus();
    await page.keyboard.press("Alt+Meta+c");
    await until(async () => {
      const text = await page.evaluate(() => navigator.clipboard.readText());
      if (text !== ATLAS + "/" + README) throw new Error("absolute clipboard=" + JSON.stringify(text));
    });
    await row(page, README).click();
    await row(page, README).focus();
    await page.keyboard.press("Alt+Shift+Meta+c");
    await until(async () => {
      const text = await page.evaluate(() => navigator.clipboard.readText());
      if (text !== README) throw new Error("relative clipboard=" + JSON.stringify(text));
    });
  });

  await step("⌃\` toggles the bottom terminal panel", async () => {
    await reset(page);
    await page.keyboard.press("Control+\u0060");
    await until(async () => {
      const hidden = await page.locator(".app-terminal").first().getAttribute("data-hidden");
      if (hidden !== "false") throw new Error("terminal not shown: " + hidden);
    });
    await page.keyboard.press("Control+\u0060");
    await until(async () => {
      const hidden = await page.locator(".app-terminal").first().getAttribute("data-hidden");
      if (hidden !== "true") throw new Error("terminal not hidden: " + hidden);
    });
  });

  done();
  await browser.close();
});

await suite("session-view", async () => {
  const { step, watch, done } = (await import("./harness.mjs")).createRunner();
  const browser = await getBrowser();
  const page = watch(await browser.newPage({ viewport: { width: 1000, height: 620 } }));

  await step("a restart restores the cursor", async () => {
    await reset(page);
    await openPermanent(page, MAIN);
    await page.locator(".cm-editor").first().waitFor();
    await setCursor(page, 20, 4);
    await until(async () => {
      const saved = await savedView(page, ATLAS + "/" + MAIN);
      if (!saved || saved.line !== 20) throw new Error("view state not saved: " + JSON.stringify(saved));
    });
    await persisted(page);
    // Reload without ?scene: the mock restores the session written above.
    await gotoApp(page, base + "/?theme=ink&lang=en");
    await page.locator(".cm-editor").first().waitFor();
    await until(async () => {
      const now = await editorOf(page);
      if (!now || now.line !== 20) throw new Error("restored cursor " + JSON.stringify(now));
    });
  });

  await step("a restart restores scroll and folded blocks", async () => {
    await page.evaluate(({ key, path }) => {
      const map = JSON.parse(localStorage.getItem(key) ?? "{}");
      map[path] = { line: 20, column: 4, scrollTop: 90, folds: [{ from: 8, to: 12 }], updatedAt: Date.now() };
      localStorage.setItem(key, JSON.stringify(map));
    }, { key: viewStateKey, path: ATLAS + "/" + MAIN });
    await gotoApp(page, base + "/?theme=ink&lang=en");
    await page.locator(".cm-editor").first().waitFor();
    await until(async () => {
      if ((await page.locator(".cm-foldPlaceholder").count()) === 0) throw new Error("folds not restored");
      const now = await editorOf(page);
      if (!now || Math.abs(now.scrollTop - 90) > 2) throw new Error("scroll " + JSON.stringify(now));
    });
  });

  done();
  await browser.close();
});

// Shell chrome (UX walkthrough): each panel toggle on its own side, back /
// forward in the title bar, mouse side buttons handled once per press, and a
// status bar that describes what is on screen.
await suite("shell-chrome", async () => {
  const { step, watch, done } = (await import("./harness.mjs")).createRunner();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: clipboardPermissions });
  const page = watch(await context.newPage());
  const navState = () =>
    page.evaluate(() => [...document.querySelectorAll(".titlebar [data-nav]")].map((b) => b.getAttribute("aria-disabled")));
  const backStack = () =>
    page.evaluate(async (atlas) => {
      const { navigationHistory } = await window.__lumeE2e.module("navigationHistory");
      const stacks = navigationHistory.getState().stacks[atlas];
      return stacks ? { back: stacks.back.length, forward: stacks.forward.length } : { back: 0, forward: 0 };
    }, ATLAS);

  await step("the outline toggle sits on its side; the sidebar keeps only mod+b", async () => {
    await reset(page);
    if ((await page.locator('.titlebar [data-panel-toggle="sidebar"]').count()) !== 0) {
      throw new Error("title bar still has a sidebar toggle");
    }
    const outline = await page.locator('.titlebar [data-panel-toggle="outline"]').boundingBox();
    if (!outline || outline.x < 1000) throw new Error("outline toggle not at the right: " + JSON.stringify(outline));
    const labels = await page.evaluate(() => [...document.querySelectorAll(".titlebar button")].map((b) => b.getAttribute("aria-label")));
    for (const gone of ["Settings", "Switch theme"]) {
      if (labels.includes(gone)) throw new Error("title bar still has " + gone + ": " + labels.join(", "));
    }
    if ((await page.locator('.activity-rail button[aria-label="Toggle outline"]').count()) !== 0) {
      throw new Error("outline toggle still in the rail");
    }
    // The shortcut still toggles the sidebar.
    const before = await appStore(page, "return s.sidebarOpen");
    await page.keyboard.press("ControlOrMeta+b");
    await until(async () => {
      if ((await appStore(page, "return s.sidebarOpen")) === before) throw new Error("mod+b did not toggle the sidebar");
    });
  });

  await step("back / forward buttons follow the history; a mouse side button steps once", async () => {
    await reset(page);
    // The history is runtime-only and outlives an in-page reset: start empty.
    await page.evaluate(async () => {
      const { navigationHistory } = await window.__lumeE2e.module("navigationHistory");
      navigationHistory.setState({ stacks: {} });
    });
    if (JSON.stringify(await navState()) !== '["true","true"]') throw new Error("history buttons enabled with no history: " + (await navState()));
    await openPermanent(page, MAIN);
    await page.locator(".cm-editor").first().waitFor();
    await page.evaluate(async (atlas) => {
      const { navigationHistory } = await window.__lumeE2e.module("navigationHistory");
      navigationHistory.getState().record({ workspaceId: atlas, path: atlas + "/README.md" });
      navigationHistory.getState().record({ workspaceId: atlas, path: atlas + "/docs/architecture.md" });
    }, ATLAS);
    await until(async () => {
      if (JSON.stringify(await navState()) !== '["false","true"]') throw new Error("back not enabled: " + (await navState()));
    });
    // Over the code viewer, which used to handle the button itself too.
    const prevented = await page.evaluate(() => {
      const target = document.querySelector(".cm-content");
      const up = new MouseEvent("mouseup", { button: 3, bubbles: true, cancelable: true });
      target.dispatchEvent(up);
      const aux = new MouseEvent("auxclick", { button: 3, bubbles: true, cancelable: true });
      target.dispatchEvent(aux);
      return up.defaultPrevented && aux.defaultPrevented;
    });
    if (!prevented) throw new Error("side button not cancelled");
    await expectActive(page, ARCH, "mouse back");
    const stacks = await backStack();
    if (stacks.back !== 1 || stacks.forward !== 1) throw new Error("one press stepped more than once: " + JSON.stringify(stacks));
    await page.locator('.titlebar [data-nav="forward"]').click();
    await expectActive(page, MAIN, "forward button");
  });

  await step("status bar: no read-only chip on the welcome page; the path copies on click", async () => {
    await reset(page);
    await openPermanent(page, README);
    await page.locator(".statusbar__readonly").waitFor();
    await page.locator(".statusbar__path").click();
    await until(async () => {
      const text = await page.evaluate(() => navigator.clipboard.readText());
      if (text !== ATLAS + "/" + README) throw new Error("clipboard=" + JSON.stringify(text));
      if ((await page.locator('.statusbar__path[data-copied="true"]').count()) !== 1) throw new Error("no copy feedback");
    });
    // The bar is 18px tall, so its items are full height.
    const hit = await page.locator(".statusbar__path").boundingBox();
    if (!hit || hit.height < 16) throw new Error("status bar hit area " + JSON.stringify(hit));
    await appStore(page, "s.setWelcomeOpen(true)");
    await page.locator(".welcome-screen").waitFor();
    await until(async () => {
      if ((await page.locator(".statusbar__readonly").count()) !== 0) throw new Error("read-only chip on the welcome page");
      if ((await page.locator(".statusbar__path").count()) !== 0) throw new Error("file path on the welcome page");
    });
  });

  done();
  await browser.close();
});

// In-app update (browser mock, src/mock/updater.ts): the status bar button,
// the popover, a download that only starts on request, Later, Skip, the
// automatic-check switch and the error explanations.
await suite("app-update", async () => {
  const { step, watch, done } = (await import("./harness.mjs")).createRunner();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Opt the browser preview into automatic checks, launch check at once.
  await context.addInitScript(() => {
    window.__lumeE2eUpdateStartupMs = 0;
  });
  const page = watch(await context.newPage());
  let nonce = 0;
  const open = async (query) => {
    nonce += 1;
    await resetApp(page, base + "/?scene=docs&theme=ink&lang=en&n=" + nonce + (query ? "&" + query : ""));
    await animationsDone(page);
  };
  const button = () => page.locator(".statusbar__update").first();
  const popover = () => page.locator(".update-pop").first();
  const mock = (expr) => page.evaluate("window.__lumeMockUpdate." + expr);
  const label = async () => ((await button().textContent()) ?? "").trim();
  /** Move the scheduler clock past the 6-hour mark and let a focus event check. */
  const nextPeriod = async (hours) => {
    await page.evaluate((ms) => {
      window.__lumeE2eUpdateClockOffset = ms;
      window.dispatchEvent(new Event("focus"));
    }, hours * 3600 * 1000);
  };

  await step("an update shows as an accent button; the popover lists version, date and clean notes", async () => {
    await open("update=0.2.0");
    await until(async () => {
      if ((await label()) !== "Update to 0.2.0") throw new Error("button=" + (await label()));
    });
    const box = await button().boundingBox();
    if (!box || box.height < 24) throw new Error("hit area " + JSON.stringify(box));
    const look = await button().evaluate((node) => {
      const style = getComputedStyle(node);
      return { background: style.backgroundColor, color: style.color, accent: getComputedStyle(document.documentElement).getPropertyValue("--accent") };
    });
    if (look.background !== "rgba(0, 0, 0, 0)") throw new Error("button has a fill: " + JSON.stringify(look));
    if ((await page.locator(".statusbar__right .statusbar__muted").count()) !== 0) throw new Error("grey version still shown");
    if ((await page.locator(".app-toast").count()) !== 0) throw new Error("a toast announced the update");
    await button().click();
    await popover().waitFor();
    const text = await popover().innerText();
    for (const want of ["Version 0.2.0", "Released Dec 1, 2026", "Faster diffs", "View full notes on GitHub", "Update and restart", "Later", "Skip this version"]) {
      if (!text.includes(want)) throw new Error("popover misses " + JSON.stringify(want) + ": " + text);
    }
    await until(async () => {
      if ((await popover().locator(".update-pop__notes li").count()) < 3) throw new Error("notes not rendered");
    });
    const unsafe = await page.evaluate(() => ({
      script: document.querySelectorAll(".update-pop script").length,
      ran: window.__lumeMockUpdateXss === true,
    }));
    if (unsafe.script || unsafe.ran) throw new Error("notes not sanitized: " + JSON.stringify(unsafe));
    const pop = await popover().boundingBox();
    if (!pop || !box || pop.y + pop.height > box.y) throw new Error("popover not above the button: " + JSON.stringify({ pop, box }));
    if ((await mock("installs")) !== 0) throw new Error("installed without a click");
    await page.keyboard.press("Escape");
    await until(async () => {
      if ((await page.locator(".update-pop").count()) !== 0) throw new Error("Escape left the popover open");
    });
  });

  await step("long notes are cut and keep the GitHub link", async () => {
    await open("update=0.2.0&update_notes=long");
    await button().click();
    await until(async () => {
      const items = await popover().locator(".update-pop__notes li").count();
      if (items === 0 || items >= 120) throw new Error("items=" + items);
    });
    if ((await popover().locator(".update-pop__link").count()) !== 1) throw new Error("no GitHub link");
  });

  await step("download progress shows in the popover and the button; cancel; then restart", async () => {
    await open("update=0.2.0&update_hold=42");
    await button().click();
    await popover().getByRole("button", { name: "Update and restart" }).click();
    await until(async () => {
      if ((await label()) !== "Downloading 42%") throw new Error("button=" + (await label()));
      if (!(await popover().innerText()).includes("Downloading… 42%")) throw new Error("popover has no progress");
    });
    if ((await popover().locator('[role="progressbar"][aria-valuenow="42"]').count()) !== 1) throw new Error("progress bar not at 42");
    await popover().getByRole("button", { name: "Cancel" }).click();
    await until(async () => {
      if ((await label()) !== "Update to 0.2.0") throw new Error("after cancel: " + (await label()));
    });
    if ((await mock("installs")) !== 0) throw new Error("cancelled download was installed");
    await popover().getByRole("button", { name: "Update and restart" }).click();
    await until(async () => {
      if ((await label()) !== "Restart to finish update") throw new Error("button=" + (await label()));
    });
    if ((await mock("installs")) !== 1) throw new Error("installs=" + (await mock("installs")));
    if ((await mock("restarts")) !== 0) throw new Error("restarted before the second click");
    await button().click();
    await until(async () => {
      if ((await mock("restarts")) !== 1) throw new Error("restart not requested");
    });
  });

  await step("unsaved tabs: cancelling the prompt keeps 'Restart to finish update'", async () => {
    await open("update=0.2.0");
    await page.locator('[data-rel="README.md"]').first().dblclick();
    await page.locator('.tabbar__tab[data-tab-id="file:/Users/demo/atlas/README.md"]').first().waitFor();
    await page.evaluate(async () => {
      const { useAppStore } = await window.__lumeE2e.module("appStore");
      const id = useAppStore.getState().activeTabId;
      useAppStore.setState({ tabs: useAppStore.getState().tabs.map((tab) => (tab.id === id ? { ...tab, dirty: true } : tab)) });
    });
    await button().click();
    await popover().getByRole("button", { name: "Update and restart" }).click();
    await until(async () => {
      if ((await label()) !== "Restart to finish update") throw new Error("button=" + (await label()));
    });
    let asked = "";
    page.once("dialog", (dialog) => {
      asked = dialog.message();
      void dialog.dismiss();
    });
    await button().click();
    await until(async () => {
      if (!asked.includes("unsaved")) throw new Error("no unsaved prompt");
      if (!(await popover().innerText()).includes("Restart cancelled")) throw new Error("no cancel note");
    });
    if ((await mock("restarts")) !== 0) throw new Error("restarted despite the cancel");
    if ((await label()) !== "Restart to finish update") throw new Error("button=" + (await label()));
  });

  await step("Later hides the button until the next check; Skip keeps that version hidden", async () => {
    await open("update=0.2.0");
    await button().click();
    await popover().getByRole("button", { name: "Later" }).click();
    await until(async () => {
      if ((await page.locator(".statusbar__update").count()) !== 0) throw new Error("button still shown after Later");
      if (((await page.locator(".statusbar__right .statusbar__muted").textContent()) ?? "") !== "v" + APP_VERSION) throw new Error("no grey version");
    });
    const checks = await mock("checks");
    await nextPeriod(7);
    await until(async () => {
      if ((await mock("checks")) !== checks + 1) throw new Error("no check after 6 h");
      if ((await label()) !== "Update to 0.2.0") throw new Error("not offered again");
    });
    await button().click();
    await popover().getByRole("button", { name: "Skip this version" }).click();
    await until(async () => {
      if ((await page.locator(".statusbar__update").count()) !== 0) throw new Error("button still shown after Skip");
      if ((await appStore(page, "return s.settings.skippedUpdateVersion")) !== "0.2.0") throw new Error("skip not stored");
    });
    await persisted(page);
    await nextPeriod(14);
    await until(async () => {
      if ((await mock("checks")) !== checks + 2) throw new Error("no second periodic check");
    });
    if ((await page.locator(".statusbar__update").count()) !== 0) throw new Error("skipped version offered again");
    // A newer release is offered again.
    await page.evaluate(() => {
      window.__lumeMockUpdate.version = "0.3.0";
    });
    await nextPeriod(21);
    await until(async () => {
      if ((await label()) !== "Update to 0.3.0") throw new Error("0.3.0 not offered: " + (await label()));
    });
  });

  await step("automatic checks stop when the switch is off; a manual check says up to date", async () => {
    await open("");
    await until(async () => {
      if ((await mock("checks")) < 1) throw new Error("launch check did not run");
    });
    await appStore(page, "s.setSettingsOpen(true)");
    const dialog = page.locator(".settings-modal").first();
    await dialog.waitFor();
    await dialog.locator('[data-settings-section="privacy"]').scrollIntoViewIfNeeded();
    const toggle = dialog.getByRole("switch", { name: "Check for updates automatically" });
    if ((await toggle.getAttribute("aria-checked")) !== "true") throw new Error("not on by default");
    if (!(await dialog.innerText()).includes("Nothing about you or your files is sent")) throw new Error("privacy text missing");
    await toggle.click();
    await until(async () => {
      if ((await appStore(page, "return s.settings.autoCheckUpdates")) !== false) throw new Error("switch did not turn off");
    });
    const checks = await mock("checks");
    await nextPeriod(7);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    // Absence check: give a due check the time it would need to run.
    await page.waitForTimeout(150);
    if ((await mock("checks")) !== checks) throw new Error("checked although automatic checks are off");
    await dialog.getByRole("button", { name: "Check for updates" }).click();
    await until(async () => {
      const result = dialog.locator('[data-update-result="upToDate"]');
      if ((await result.count()) !== 1) throw new Error("no up-to-date feedback");
      if (!((await result.textContent()) ?? "").includes("Lume is up to date (" + APP_VERSION + ")")) throw new Error(await result.textContent());
      if ((await dialog.locator("[data-update-last-check]").count()) !== 1) throw new Error("no last check time");
    });
    if ((await mock("checks")) !== checks + 1) throw new Error("manual check did not ask");
  });

  await step("errors explain the cause: disk image, signature, network with retry", async () => {
    const reason = async (query, kind, text) => {
      await open("update=0.2.0&update_error=" + query);
      await button().click();
      await popover().getByRole("button", { name: "Update and restart" }).click();
      await until(async () => {
        const error = popover().locator('[data-update-error="' + kind + '"]');
        if ((await error.count()) !== 1) throw new Error(query + ": no " + kind + " error");
        if (!((await error.textContent()) ?? "").includes(text)) throw new Error(query + ": " + (await error.textContent()));
      });
    };
    await reason("dmg", "notWritableDmg", "Drag Lume into the Applications folder");
    if ((await mock("installs")) !== 0) throw new Error("installed from the disk image");
    await reason("signature", "signature", "Installation was stopped");
    await reason("network", "network", "Download failed");
    if ((await popover().getByRole("button", { name: "Try again" }).count()) !== 1) throw new Error("no retry");
  });

  done();
  await browser.close();
});
