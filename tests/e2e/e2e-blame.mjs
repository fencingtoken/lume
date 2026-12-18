// Git blame annotations (code viewer and plain Markdown editor) against the
// browser mock (src/mock/blame.ts): global toggle and persistence, the date /
// author gutter, the commit card, Open Commit, two steps back through
// "Show Version Before", annotations following edits ("未保存"), non-Git
// files disabled, nothing in Markdown preview. Also measures scrolling a
// 20k-line file and the tab-switch cost with annotations on.
//
// LUME_URL=http://127.0.0.1:5211/ node tests/e2e/e2e-blame.mjs
// LUME_E2E_BROWSER=webkit runs the same suite in WebKit.
// Screenshots (linen / ink, 980 / 1440 wide) go to LUME_BLAME_SHOTS
// (default /tmp/blame-ui).
import { mkdirSync } from "node:fs";
import {
  appStore,
  baseUrl as base,
  browserName,
  createRunner,
  finish,
  frames,
  getBrowser,
  persisted,
  reloadApp,
  resetApp,
  revealCodeToolbar,
  shot,
  suite,
  until,
} from "./harness.mjs";

const SHOTS = process.env.LUME_BLAME_SHOTS ?? "/tmp/blame-ui";
mkdirSync(SHOTS, { recursive: true });

const ATLAS = "/Users/demo/atlas";
const NOTES = "/Users/demo/field-notes";
const BUTTON = ATLAS + "/src/components/Button.tsx";
const MAIN = ATLAS + "/src/main.rs";
const README = ATLAS + "/README.md";
// Blamed to five authors in the mock, "Alexandria Montgomery-Whitfield" and "李明" among them.
const TOKENS = ATLAS + "/src/styles/tokens.css";
const MOD = "Meta";

const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};

/** Classes of the blame cell of every rendered line, in line order. */
const cellsOf = (page, scope = ".code-editor") =>
  page.evaluate((root) => {
    const host = [...document.querySelectorAll(root)].find((el) => el.getClientRects().length > 0);
    const gutter = host?.querySelector(".cm-blame-gutter");
    if (!gutter) return null;
    return [...gutter.querySelectorAll(".cm-gutterElement")]
      .filter((el) => !el.querySelector(".cm-blame-spacer") && el.style.height !== "0px")
      .map((el) => {
        const cell = el.querySelector(".cm-blame-cell");
        return cell ? { cls: cell.className, text: cell.textContent } : null;
      });
  }, scope);

const visible = (page, selector) =>
  page.evaluate((sel) => [...document.querySelectorAll(sel)].some((el) => el.getClientRects().length > 0), selector);

async function openFile(page, path) {
  await appStore(page, "s.openFile(a)", path);
  await until(
    async () => {
      const target = await activeTarget(page);
      assert(target?.path === path, "tab not active: " + path);
    },
    { timeout: 8000 },
  );
  await frames(page, 3);
}

async function waitEditor(page) {
  await page.waitForSelector('[data-pane="primary"] .code-editor .cm-content', { timeout: 8000 });
}

async function waitCells(page, scope = ".code-editor") {
  return until(
    async () => {
      const cells = await cellsOf(page, scope);
      assert(cells && cells.some((cell) => cell && /cm-blame-cell--commit/.test(cell.cls)), "no blame cells yet");
      return cells;
    },
    { timeout: 8000 },
  );
}

async function hoverLine(page, line) {
  // Hover the gutter element of a line (1-based among rendered lines).
  const handle = await page.evaluateHandle((n) => {
    const host = [...document.querySelectorAll(".code-editor")].find((el) => el.getClientRects().length > 0);
    const items = [...host.querySelectorAll(".cm-blame-gutter .cm-gutterElement")].filter(
      (el) => !el.querySelector(".cm-blame-spacer") && el.style.height !== "0px",
    );
    return items[n - 1];
  }, line);
  const box = await handle.asElement().boundingBox();
  await page.mouse.move(box.x + 6, box.y + box.height / 2);
  await page.mouse.move(box.x + 10, box.y + box.height / 2);
  await until(() => visible(page, ".cm-tooltip.blame-card").then((ok) => assert(ok, "card not shown")), { timeout: 3000 });
  return box;
}

/** First rendered line (1-based) whose annotation names author, or 0. */
const lineByAuthor = (page, author) =>
  page.evaluate((name) => {
    const host = [...document.querySelectorAll(".code-editor")].find((el) => el.getClientRects().length > 0);
    const items = [...host.querySelectorAll(".cm-blame-gutter .cm-gutterElement")].filter(
      (el) => !el.querySelector(".cm-blame-spacer") && el.style.height !== "0px",
    );
    return items.findIndex((el) => el.querySelector(".cm-blame-author")?.textContent === name) + 1;
  }, author);

const activeTarget = (page) =>
  appStore(page, "const t = s.tabs.find((x) => x.id === s.activeTabId); return t ? { ...t.target, title: t.title, id: t.id } : null");
await suite("blame", async () => {
  const { step, watch, done } = createRunner("blame");
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  const page = watch(await context.newPage());
  await resetApp(page, base);
  await appStore(page, "s.updateSettings({ language: 'zh', theme: 'linen' })");

  await step("toolbar button turns annotations on; gutter sits left of the line numbers", async () => {
    await openFile(page, BUTTON);
    await waitEditor(page);
    assert((await appStore(page, "return s.blameOpen")) === false, "blame should start off");
    await revealCodeToolbar(page, '[data-pane="primary"]');
    await page.click('[data-pane="primary"] [data-blame-toggle]');
    assert((await appStore(page, "return s.blameOpen")) === true, "store flag not set");
    const cells = await waitCells(page);
    const order = await page.evaluate(() =>
      [...document.querySelectorAll('[data-pane="primary"] .code-editor .cm-gutter')].map((g) => g.className),
    );
    assert(/cm-blame-gutter/.test(order[0]) && /cm-lineNumbers/.test(order[1]), "gutter order " + order.join(","));
    const firsts = cells.filter((cell) => cell && /is-first/.test(cell.cls) && /--commit/.test(cell.cls));
    assert(firsts.length >= 3, "expected several blocks");
    // Every committed line shows "date author", not only the first of a block.
    const committed = cells.filter((cell) => cell && /--commit/.test(cell.cls));
    for (const cell of committed) assert(/^\d{4}\/\d{2}\/\d{2}\S/.test(cell.text), "date label: " + cell.text);
    assert(committed.some((cell) => !/is-first/.test(cell.cls)), "no continuation lines in this file");
    // Lines of one block repeat the same label; blocks are told apart by the rule.
    for (let i = 1; i < cells.length; i += 1) {
      const [a, b] = [cells[i - 1], cells[i]];
      if (a && b && /--commit/.test(b.cls) && !/is-first/.test(b.cls)) assert(a.text === b.text, "block label differs at line " + (i + 1));
    }
    const uncommitted = cells.filter((cell) => cell && /--uncommitted/.test(cell.cls));
    assert(uncommitted.length > 1 && uncommitted.every((cell) => cell.text === "未提交"), "uncommitted lines: " + JSON.stringify(uncommitted));
    const tiers = new Set(cells.filter(Boolean).map((cell) => (cell.cls.match(/cm-blame-tier-(\d)/) ?? [])[1]).filter(Boolean));
    assert(tiers.size >= 3, "age tiers: " + [...tiers].join(","));
    const width = await page.evaluate(() => document.querySelector('[data-pane="primary"] .cm-blame-gutter').getBoundingClientRect().width);
    await page.mouse.wheel(0, 300);
    await frames(page, 3);
    const after = await page.evaluate(() => document.querySelector('[data-pane="primary"] .cm-blame-gutter').getBoundingClientRect().width);
    assert(Math.abs(width - after) < 0.5, "gutter width changed on scroll " + width + " -> " + after);
    // GoLand density: the author text ends about one space before the line
    // numbers, and "date author" is one gap apart (no reserved author column).
    const density = await page.evaluate(() => {
      const host = [...document.querySelectorAll('[data-pane="primary"] .code-editor')].find((el) => el.getClientRects().length > 0);
      const gutter = host.querySelector(".cm-blame-gutter");
      const cells = [...gutter.querySelectorAll(".cm-blame-cell")];
      // Measure "ch" in the cell's own font: the annotations use the UI font
      // at a smaller size than the code, so a probe on the editor would lie.
      const probe = document.createElement("span");
      probe.className = "cm-blame-author";
      probe.textContent = "0";
      (cells.find((cell) => cell.querySelector(".cm-blame-date")) ?? gutter).append(probe);
      const ch = probe.getBoundingClientRect().width;
      probe.remove();
      const rect = (node) => { const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect(); };
      const numberColumnLeft = host.querySelector(".cm-lineNumbers").getBoundingClientRect().left;
      const gaps = { authorToNumber: [], dateToAuthor: [] };
      for (const cell of cells) {
        const author = cell.querySelector(".cm-blame-author");
        const date = cell.querySelector(".cm-blame-date");
        if (!author || !date) continue;
        const authorRight = author.scrollWidth > author.clientWidth + 1 ? author.getBoundingClientRect().right : rect(author).right;
        gaps.authorToNumber.push(numberColumnLeft - authorRight);
        gaps.dateToAuthor.push(rect(author).left - rect(date).right);
      }
      const blameBg = getComputedStyle(gutter).backgroundColor;
      const numberStyle = getComputedStyle(host.querySelector(".cm-lineNumbers .cm-gutterElement"));
      return {
        ch,
        minAuthorToNumber: Math.min(...gaps.authorToNumber),
        maxDateToAuthor: Math.max(...gaps.dateToAuthor),
        numberAlign: numberStyle.textAlign,
        blameBg,
        gutterBgSurvives:
          getComputedStyle(host.querySelector(".cm-gutters")).backgroundColor === blameBg
            ? false
            : blameBg !== "rgba(0, 0, 0, 0)",
        seam: getComputedStyle(gutter).boxShadow.includes("inset"),
      };
    });
    // One column of tail (CELL_RIGHT_COLS) plus the number column's own 4px:
    // the annotations keep their distance from the numbers instead of touching
    // them, and still do not reserve a block of empty gutter.
    assert(
      density.minAuthorToNumber >= density.ch * 0.9,
      "author text touches the line numbers: " + density.minAuthorToNumber.toFixed(2) + "px (" + density.ch.toFixed(2) + "px/ch)",
    );
    assert(
      density.minAuthorToNumber <= density.ch * 2.2,
      "author-to-line gap " + density.minAuthorToNumber.toFixed(2) + "px (" + density.ch.toFixed(2) + "px/ch)",
    );
    assert(density.maxDateToAuthor <= density.ch * 1.5, "date-to-author gap " + density.maxDateToAuthor.toFixed(2) + "px");
    assert(density.numberAlign === "right", "line numbers are not right-aligned: " + density.numberAlign);
    // The annotation column reads as its own column, not an invisible extension.
    assert(density.gutterBgSurvives && density.seam, "blame column has no background separation " + JSON.stringify(density));
  });

  await step("long and Chinese names stay on one line, cut with an ellipsis", async () => {
    await openFile(page, TOKENS);
    await waitEditor(page);
    await waitCells(page);
    for (const [wrap, width] of [[false, 1280], [true, 980]]) {
      await appStore(page, "s.updateSettings({ wordWrap: a })", wrap);
      await page.setViewportSize({ width, height: 820 });
      await frames(page, 4);
      const info = await page.evaluate(() => {
        const host = document.querySelector('[data-pane="primary"] .code-editor');
        const lineHeight = parseFloat(getComputedStyle(host.querySelector(".cm-editor")).getPropertyValue("--blame-line-h"));
        const authors = [...host.querySelectorAll(".cm-blame-author")];
        const long = authors.find((el) => el.textContent === "Alexandria Montgomery-Whitfield");
        const chinese = authors.find((el) => el.textContent === "李明");
        const element = (el) => el.closest(".cm-gutterElement").getBoundingClientRect();
        return {
          lineHeight,
          tallest: Math.max(...authors.map((el) => el.getBoundingClientRect().height)),
          offTop: Math.max(...authors.map((el) => Math.abs(el.getBoundingClientRect().top - element(el).top))),
          long: long && { cut: long.scrollWidth > long.clientWidth + 1, overflow: getComputedStyle(long).textOverflow },
          chinese: chinese && { cut: chinese.scrollWidth > chinese.clientWidth + 1 },
        };
      });
      assert(info.lineHeight > 10, "no --blame-line-h");
      assert(info.tallest <= info.lineHeight + 1, "a name wrapped: " + JSON.stringify(info));
      assert(info.offTop <= 1, "label not on the first visual line: " + info.offTop);
      assert(info.long?.cut && info.long.overflow === "ellipsis", "long name not cut with an ellipsis: " + JSON.stringify(info.long));
      assert(info.chinese && !info.chinese.cut, "Chinese name cut: " + JSON.stringify(info.chinese));
    }
    await appStore(page, "s.updateSettings({ wordWrap: false })");
    await page.setViewportSize({ width: 1280, height: 820 });
    // The card names the author in full.
    const line = await lineByAuthor(page, "Alexandria Montgomery-Whitfield");
    assert(line > 0, "no line by the long-named author");
    await page.mouse.move(0, 0);
    await hoverLine(page, line);
    const author = await page.evaluate(() => document.querySelector(".cm-tooltip.blame-card .blame-card__author")?.textContent);
    assert(author === "Alexandria Montgomery-Whitfield", "card author " + author);
    await page.mouse.move(0, 0);
    await openFile(page, BUTTON);
  });

  await step("switch is global and survives a restart", async () => {
    await openFile(page, MAIN);
    await waitEditor(page);
    await waitCells(page);
    await openFile(page, BUTTON);
    await waitCells(page);
    await persisted(page);
    await reloadApp(page);
    assert((await appStore(page, "return s.blameOpen")) === true, "blameOpen not restored");
    await openFile(page, BUTTON);
    await waitCells(page);
  });

  await step("⌘⌥A and the command palette toggle the annotations", async () => {
    await page.click('[data-pane="primary"] .code-editor .cm-content');
    await page.keyboard.press(MOD + "+Alt+KeyA");
    await until(async () => assert((await appStore(page, "return s.blameOpen")) === false, "shortcut did not turn off"));
    await until(async () => assert((await cellsOf(page)) === null, "gutter still shown"));
    await page.keyboard.press(MOD + "+KeyK");
    await page.waitForSelector(".palette__input", { timeout: 3000 });
    await page.keyboard.type("Git 标注");
    await until(async () =>
      assert(
        await page.evaluate(() => /切换 Git 标注/.test(document.querySelector(".palette__list")?.textContent ?? "")),
        "palette has no blame command",
      ),
    );
    await page.keyboard.press("Enter");
    await until(async () => assert((await appStore(page, "return s.blameOpen")) === true, "palette did not turn on"));
    await waitCells(page);
  });

  await step("editor context menu offers hide and the line's commit", async () => {
    await page.mouse.move(0, 0);
    const line = page.locator('[data-pane="primary"] .code-editor .cm-line').first();
    await line.click({ button: "right" });
    await until(async () => {
      const text = await page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent).join("|"));
      assert(/隐藏 Git 标注/.test(text) && /打开此行的提交/.test(text) && /查看此行改动前的版本/.test(text), "menu: " + text);
    });
    await page.keyboard.press("Escape");
  });

  await step("hover card shows hash, author, time, message and actions", async () => {
    await page.mouse.move(0, 0);
    await hoverLine(page, 1);
    const card = await page.evaluate(() => {
      const el = document.querySelector(".cm-tooltip.blame-card");
      return {
        hash: el.querySelector(".blame-card__hash")?.textContent,
        author: el.querySelector(".blame-card__author")?.textContent,
        time: el.querySelector(".blame-card__time")?.textContent,
        message: el.querySelector(".blame-card__message")?.textContent,
        actions: [...el.querySelectorAll("[data-blame-action]")].map((b) => b.textContent),
      };
    });
    assert(card.hash === "c9d8e7f" && card.author === "Ilya Novak", "card " + JSON.stringify(card));
    assert(/\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}/.test(card.time), "time " + card.time);
    assert(/tab order/.test(card.message), "message " + card.message);
    assert(card.actions.join("|") === "打开提交|查看改动前的版本", "actions " + card.actions);
    // Moving into the card keeps it open.
    const box = await page.locator(".cm-tooltip.blame-card").boundingBox();
    await page.mouse.move(box.x + 20, box.y + 10, { steps: 4 });
    // Longer than the 220 ms hide grace: a card the pointer left would be gone.
    await frames(page, 24);
    assert(await visible(page, ".cm-tooltip.blame-card"), "card closed on the way in");
    await shot(page, { path: SHOTS + "/blame-card-" + browserName + ".png" });
  });

  await step("Open Commit opens Lume's commit view", async () => {
    await page.click(".cm-tooltip.blame-card [data-blame-action=open-commit]");
    await until(async () => {
      const target = await activeTarget(page);
      assert(target?.kind === "commit" && target.commitId.startsWith("c9d8e7f"), "active " + JSON.stringify(target));
    });
    await appStore(page, "s.closeTab(s.activeTabId)");
    await openFile(page, BUTTON);
    await waitCells(page);
  });

  await step("clicking a block opens its commit", async () => {
    const box = await hoverLine(page, 1);
    await page.mouse.click(box.x + 10, box.y + box.height / 2);
    await until(async () => {
      const target = await activeTarget(page);
      assert(target?.kind === "commit" && target.commitId.startsWith("c9d8e7f"), "active " + JSON.stringify(target));
    });
    await appStore(page, "s.closeTab(s.activeTabId)");
    await openFile(page, BUTTON);
    await waitCells(page);
  });
  await step("Show Version Before goes back two commits in read-only tabs", async () => {
    await page.mouse.move(0, 0);
    await hoverLine(page, 1);
    await page.click(".cm-tooltip.blame-card [data-blame-action=show-before]");
    await until(async () => {
      const target = await activeTarget(page);
      assert(target?.kind === "file-rev" && target.shortRev === "a1b2c3d", "first step " + JSON.stringify(target));
      assert(target.title === "Button.tsx @ a1b2c3d", "title " + target.title);
    });
    await waitCells(page);
    const readOnly = await page.evaluate(
      () => document.querySelector('[data-pane="primary"] .code-editor .cm-content')?.getAttribute("contenteditable"),
    );
    assert(readOnly === "false", "revision editor is editable");
    assert(await visible(page, ".tabbar__tab .tabbar__revision"), "no revision badge on the tab");
    const tip = await page.evaluate(() => document.querySelector(".tabbar__revision")?.closest("[data-tab-id]")?.getAttribute("title"));
    assert(/Button\.tsx\n@ a1b2c3d/.test(tip ?? ""), "tooltip " + tip);
    await page.mouse.move(0, 0);
    await hoverLine(page, 1);
    const hash = await page.evaluate(() => document.querySelector(".cm-tooltip.blame-card .blame-card__hash")?.textContent);
    assert(hash === "e4a1f08", "revision blame hash " + hash);
    await page.click(".cm-tooltip.blame-card [data-blame-action=show-before]");
    await until(async () => {
      const target = await activeTarget(page);
      assert(target?.kind === "file-rev" && target.shortRev === "2d9e4c7", "second step " + JSON.stringify(target));
    });
    await waitCells(page);
    await page.mouse.move(0, 0);
    await hoverLine(page, 1);
    const older = await page.evaluate(() => document.querySelector(".cm-tooltip.blame-card .blame-card__hash")?.textContent);
    assert(older === "8c41d2e", "second revision hash " + older);
    await page.mouse.move(0, 0);
    // Revision tabs are not part of the saved session.
    await persisted(page).catch(() => {});
    const saved = await appStore(page, "return s.tabs.filter((t) => t.target.kind === 'file-rev').length");
    assert(saved === 2, "two revision tabs open");
  });

  await step("edits move the annotations and mark changed lines 未保存; saving re-annotates", async () => {
    await openFile(page, BUTTON);
    await waitCells(page);
    const kind = (cell) => cell.cls.replace(/ ?(is-first|is-hover)/g, "").trim();
    const before = await cellsOf(page);
    await page.locator('[data-pane="primary"] .code-editor .cm-line').nth(1).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("const extra = 1;");
    await until(async () => {
      const after = await cellsOf(page);
      assert(/--unsaved/.test(after[2].cls) && after[2].text === "未保存", "line 3 " + JSON.stringify(after[2]));
      assert(kind(after[3]) === kind(before[2]), "old line 3 lost its owner: " + after[3].cls + " vs " + before[2].cls);
      assert(kind(after[1]) === kind(before[1]), "line 2 changed owner");
      assert(after.length === before.length + 1, "line count");
    });
    await page.keyboard.press(MOD + "+KeyS");
    await until(
      async () => {
        const after = await cellsOf(page);
        assert(/--uncommitted/.test(after[2].cls), "saved line 3 " + JSON.stringify(after[2]));
      },
      { timeout: 6000 },
    );
  });

  await step("files outside Git: button disabled with the reason", async () => {
    await page.evaluate(async (path) => {
      const { api } = await window.__lumeE2e.module("ipc");
      await api.createPath(path, "file");
      await api.writeFile(path, "export const notes = 1;\nexport const more = 2;\n");
    }, NOTES + "/scratch.ts");
    await appStore(page, "s.openFile(a, { workspaceId: '/Users/demo/field-notes' })", NOTES + "/scratch.ts");
    await until(async () => assert((await activeTarget(page))?.path === NOTES + "/scratch.ts", "scratch not open"));
    await waitEditor(page);
    const button = page.locator('[data-pane="primary"] [data-blame-toggle]');
    await revealCodeToolbar(page, '[data-pane="primary"]');
    await until(async () => assert((await button.getAttribute("aria-disabled")) === "true", "toggle not disabled"));
    await button.hover();
    await until(async () =>
      assert(
        await page.evaluate(() => /不在 Git 仓库中/.test(document.querySelector(".lm-portal-tip")?.textContent ?? "")),
        "no reason tooltip",
      ),
    );
    assert((await cellsOf(page)) === null || (await page.evaluate(() => document.querySelectorAll('[data-pane="primary"] .cm-blame-cell').length)) === 0, "cells on a non-git file");
    await shot(page, { path: SHOTS + "/blame-nongit-" + browserName + ".png" });
    await appStore(page, "s.selectWorkspace('/Users/demo/atlas')");
  });

  await step("Markdown: none in preview or live preview, shown in plain editing", async () => {
    await appStore(page, "s.updateSettings({ markdownDefaultMode: 'preview', markdownEditStyle: 'plain' })");
    await openFile(page, README);
    await page.waitForSelector('[data-pane="primary"] .md-toolbar__mode', { timeout: 8000 });
    await frames(page, 4);
    assert(!(await visible(page, ".cm-blame-gutter")), "blame shown in preview");
    await page.locator('[data-pane="primary"] .md-toolbar__mode button', { hasText: "编辑" }).click();
    await waitCells(page, ".md-source-editor");
    await shot(page, { path: SHOTS + "/blame-markdown-plain-" + browserName + ".png" });
    await appStore(page, "s.updateSettings({ markdownEditStyle: 'live' })");
    await until(async () => assert(!(await visible(page, ".cm-blame-cell")), "blame shown in live preview"));
    await appStore(page, "s.updateSettings({ markdownEditStyle: 'plain' })");
  });

  await step("screenshots: linen and ink at 980 and 1440", async () => {
    // tokens.css: long ("Alexandria Montgomery-Whitfield") and Chinese ("李明")
    // authors, the card open on the long name.
    await openFile(page, TOKENS);
    for (const theme of ["linen", "ink"]) {
      for (const width of [980, 1440]) {
        await page.setViewportSize({ width, height: 820 });
        await appStore(page, "s.updateSettings({ theme: a })", theme);
        await waitCells(page);
        await page.mouse.move(0, 0);
        await frames(page, 3);
        await hoverLine(page, await lineByAuthor(page, "Alexandria Montgomery-Whitfield"));
        await shot(page, { path: SHOTS + "/blame-" + theme + "-" + width + "-" + browserName + ".png" });
      }
    }
    await page.mouse.move(0, 0);
    await page.setViewportSize({ width: 1280, height: 820 });
  });

  await step("annotations for a hidden cached tab are measured when it is shown again", async () => {
    // Regression: a cached viewer layer that is display:none still loads its
    // blame fetch. Measuring the cell font in a hidden layer returned 0, so the
    // column layout was written as zeros and the gutter collapsed to a sliver
    // (6ch spacer, 0ch date/author) the first time the reader switched to it.
    await appStore(page, "s.setBlameOpen(false)");
    await until(async () => assert((await cellsOf(page)) === null, "gutter still shown"));
    await openFile(page, BUTTON);
    await waitEditor(page);
    await openFile(page, TOKENS);
    await waitEditor(page);
    await frames(page, 3);
    // BUTTON is now the hidden cached layer; turn annotations on while it is
    // hidden so its answer arrives with no layout to measure.
    await appStore(page, "s.setBlameOpen(true)");
    await waitCells(page);
    await openFile(page, BUTTON);
    await waitCells(page);
    const widths = await page.evaluate(() => {
      const layer = [...document.querySelectorAll(".viewer-cache__layer")].find(
        (el) => el.dataset.visible === "true",
      );
      const editor = layer.querySelector(".cm-editor");
      const gutter = layer.querySelector(".cm-blame-gutter");
      const cell = layer.querySelector(".cm-blame-cell");
      const date = layer.querySelector(".cm-blame-date");
      return {
        gutter: Math.round(gutter.getBoundingClientRect().width),
        cell: Math.round(cell.getBoundingClientRect().width),
        date: Math.round(date.getBoundingClientRect().width),
        spacer: layer.querySelector(".cm-blame-spacer")?.style.width,
        dateVar: editor.style.getPropertyValue("--blame-date-w"),
        authorVar: editor.style.getPropertyValue("--blame-author-w"),
        text: cell.textContent,
      };
    });
    assert(widths.gutter > 100, "blame gutter collapsed after being shown again: " + JSON.stringify(widths));
    assert(widths.gutter >= widths.cell - 1, "gutter narrower than its cell: " + JSON.stringify(widths));
    assert(widths.date > 10, "date column collapsed: " + JSON.stringify(widths));
    assert(widths.dateVar !== "0ch" && widths.authorVar !== "0ch", "column variables were written as zero: " + JSON.stringify(widths));
    // The tab going the other way (TOKENS was visible while BUTTON loaded) is
    // the same path, and its columns come from its own content.
    await openFile(page, TOKENS);
    await waitCells(page);
    const other = await page.evaluate(() => {
      const layer = [...document.querySelectorAll(".viewer-cache__layer")].find(
        (el) => el.dataset.visible === "true",
      );
      const gutter = layer.querySelector(".cm-blame-gutter");
      const date = layer.querySelector(".cm-blame-date");
      return {
        gutter: Math.round(gutter.getBoundingClientRect().width),
        date: Math.round(date.getBoundingClientRect().width),
      };
    });
    assert(other.gutter > 100 && other.date > 10, "second tab's annotations collapsed: " + JSON.stringify(other));
  });

  await step("20k-line file: scrolling with annotations keeps the frame rate", async () => {
    const lines = Array.from({ length: 20000 }, (_, i) => "fn line_" + (i + 1) + "() -> u32 { " + (i + 1) + " }");
    const text = lines.join("\n");
    await page.evaluate(async ({ path, text }) => {
      const { api } = await window.__lumeE2e.module("ipc");
      await api.writeFile(path, text);
      window.__lumeMockBlameCommit(path, text);
    }, { path: MAIN, text });
    await appStore(page, "const t = s.tabs.find((x) => x.target.kind === 'file' && x.target.path === a); if (t) return s.closeTab(t.id)", MAIN);
    await openFile(page, MAIN);
    await waitEditor(page);
    await waitCells(page);
    const scrollRun = () => page.evaluate(async () => {
      const scroller = [...document.querySelectorAll('[data-pane="primary"] .code-editor .cm-scroller')][0];
      scroller.scrollTop = 0;
      await new Promise((done) => requestAnimationFrame(done));
      const gutter = scroller.querySelector(".cm-blame-gutter") ?? scroller;
      const deltas = [];
      let last = performance.now();
      let maxElements = 0;
      for (let i = 0; i < 240; i += 1) {
        scroller.scrollTop += i < 120 ? 160 : 2400;
        await new Promise((done) => requestAnimationFrame(done));
        const now = performance.now();
        deltas.push(now - last);
        last = now;
        maxElements = Math.max(maxElements, gutter.querySelectorAll(".cm-gutterElement").length);
      }
      const sorted = [...deltas].sort((a, b) => a - b);
      const pick = (q, list = sorted) => list[Math.min(list.length - 1, Math.floor(q * list.length))];
      // 160 px steps (wheel-like) and 2400 px jumps (scrollbar drags) separately.
      const smooth = deltas.slice(1, 120).sort((a, b) => a - b);
      const jumps = deltas.slice(120).sort((a, b) => a - b);
      return {
        p50: pick(0.5),
        p95: pick(0.95),
        smoothP95: pick(0.95, smooth),
        jumpP95: pick(0.95, jumps),
        max: sorted[sorted.length - 1],
        over50: deltas.filter((d) => d > 50).length,
        maxElements,
      };
    });
    // One warm-up pass (JIT, first cells), then the better of two passes:
    // headless frame timing is noisy, WebKit's in particular.
    const best = async () => {
      await scrollRun();
      const runs = [await scrollRun(), await scrollRun()];
      return runs.sort((a, b) => a.p95 - b.p95)[0];
    };
    const stats = await best();
    // Same scroll with annotations off: headless WebKit paints slower than a
    // real WKWebView, so the budget is "no slower than without blame".
    await appStore(page, "s.setBlameOpen(false)");
    await until(async () => assert((await cellsOf(page)) === null, "gutter still shown"));
    const baseline = await best();
    await appStore(page, "s.setBlameOpen(true)");
    await waitCells(page);
    console.log("METRIC blame-scroll-20k " + JSON.stringify({ browser: browserName, on: stats, off: baseline }));
    assert(stats.maxElements < 400, "gutter renders too many elements: " + stats.maxElements);
    // Headless WebKit frame times swing ±20 ms between identical passes, so the
    // relative budget is loose; Chromium also has an absolute one.
    assert(
      stats.p95 <= baseline.p95 * 1.5 + 4,
      "p95 frame " + stats.p95.toFixed(1) + " ms vs " + baseline.p95.toFixed(1) + " ms without blame",
    );
    if (browserName === "chromium") assert(stats.p95 < 34, "p95 frame " + stats.p95.toFixed(1) + " ms");
  });

  await step("tab switch cost with annotations on (< 10 ms over off)", async () => {
    const other = ATLAS + "/src/styles/tokens.css";
    await openFile(page, other);
    await openFile(page, BUTTON);
    const ids = await appStore(
      page,
      "return a.map((p) => s.tabs.find((t) => t.target.kind === 'file' && t.target.path === p).id)",
      [BUTTON, other],
    );
    // Two clocks per switch: "dom" stops when the new editor's lines are in
    // the DOM (MutationObserver, not frame-quantized); "frame" stops at the
    // next animation frame after that, so it includes style and layout.
    const measure = (rounds) =>
      page.evaluate(
        async ({ ids, rounds }) => {
          const { useAppStore } = await window.__lumeE2e.module("appStore");
          const titles = ids.map((id) => useAppStore.getState().tabs.find((tab) => tab.id === id).title);
          // The switched-to editor (aria-label is the tab title) shows lines.
          const ready = (title) => {
            const pane = document.querySelector('[data-pane="primary"]');
            return [...pane.querySelectorAll(".cm-content")].some(
              (el) => el.getAttribute("aria-label") === title && el.getClientRects().length > 0 && el.querySelector(".cm-line"),
            );
          };
          const dom = [];
          const frame = [];
          for (let i = 0; i < rounds; i += 1) {
            const id = ids[i % 2];
            const t0 = performance.now();
            await new Promise((done) => {
              let finished = false;
              const finish = () => {
                if (finished || !ready(titles[i % 2])) return finished;
                finished = true;
                observer.disconnect();
                done();
                return true;
              };
              const observer = new MutationObserver(finish);
              observer.observe(document.querySelector('[data-pane="primary"]'), { subtree: true, childList: true, attributes: true });
              useAppStore.getState().activateTab(id);
              // Fallback for a switch that changes no attribute inside the pane.
              const poll = () => {
                if (!finish()) requestAnimationFrame(poll);
              };
              requestAnimationFrame(poll);
            });
            dom.push(performance.now() - t0);
            await new Promise((done) => requestAnimationFrame(done));
            frame.push(performance.now() - t0);
            // A few frames between switches for the tab's follow-up work.
            for (let f = 0; f < 4; f += 1) await new Promise((done) => requestAnimationFrame(done));
          }
          const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
          return { dom: median(dom), frame: median(frame) };
        },
        { ids, rounds },
      );
    await appStore(page, "s.setBlameOpen(false)");
    await measure(6);
    const off = await measure(20);
    await appStore(page, "s.setBlameOpen(true)");
    await measure(6);
    const on = await measure(20);
    const round = (value) => +value.toFixed(2);
    console.log(
      "METRIC blame-tab-switch " +
        JSON.stringify({
          browser: browserName,
          off: { dom: round(off.dom), frame: round(off.frame) },
          on: { dom: round(on.dom), frame: round(on.frame) },
          deltaDomMs: round(on.dom - off.dom),
          deltaFrameMs: round(on.frame - off.frame),
        }),
    );
    assert(on.dom - off.dom < 10, "switch got slower by " + (on.dom - off.dom).toFixed(1) + " ms");
  });

  await browser.close();
  done();
});

finish();