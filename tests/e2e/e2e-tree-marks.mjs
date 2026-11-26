// Git status marks in the file tree (--git-*-mark tokens): folder dots and
// file badges take the mark colours, dots sit on whole pixels at all three
// interface text sizes, untracked is a ring and conflicted a diamond, and
// every mark keeps >= 3:1 (badge letters >= 4.5:1) against the row behind it
// in its normal, hover, focused and active states, in all four themes.
// Runs on the browser mock; the git status is set through the store so all
// six states show. Screenshots go to LUME_SHOT_DIR (default /tmp/tree-marks).
import fs from "node:fs";
import { animationsDone, baseUrl, createRunner, finish, frames, getBrowser, gotoApp, quiet, shot, storeImport } from "./harness.mjs";

const shotDir = process.env.LUME_SHOT_DIR ?? "/tmp/tree-marks";
fs.mkdirSync(shotDir, { recursive: true });
const { step, watch, done } = createRunner("tree-marks");
const browser = await getBrowser();
const page = watch(await browser.newPage({ viewport: { width: 1200, height: 900 } }));
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};

const WS = "/Users/demo/atlas";
const ENTRIES = [
  ["archives/bundle.zip", "deleted"],
  ["assets/lume-cover.png", "untracked"],
  ["docs/architecture.md", "modified"],
  ["docs/guide/getting-started.md", "added"],
  ["documents/budget.xlsx", "renamed"],
  ["media/ambient.mp3", "conflicted"],
];
const DIRS = { archives: "deleted", assets: "untracked", docs: "modified", "docs/guide": "added", documents: "renamed", media: "conflicted" };
const row = (rel) => page.locator('.explorer-tree .explorer-row[data-rel="' + rel + '"]');

async function store(body, arg) {
  await page.evaluate(
    async ([imp, source, value]) => {
      const { useAppStore } = await import(eval(imp));
      useAppStore.setState(new Function("s", "a", source)(useAppStore.getState(), value));
    },
    [storeImport, body, arg ?? null],
  );
  await frames(page, 3);
}
const setStatus = () =>
  store("return { gitStatus: { ...s.gitStatus, [a.ws]: a.entries.map(([rel, status]) => ({ path: a.ws + '/' + rel, relPath: rel, status, staged: false })) } };", { ws: WS, entries: ENTRIES });
const setTextSize = (size) => store("return { settings: { ...s.settings, uiTextSize: a } };", size);

// Every status mark in the tree with its effective colours: fill (or ring
// colour), letter, and the row behind it composited from its ancestors.
const readMarks = () =>
  page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const paint = (colors) => {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, 1, 1);
      for (const color of colors) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    };
    const root = getComputedStyle(document.documentElement);
    return [...document.querySelectorAll(".explorer-tree .explorer-dot, .explorer-tree .explorer-badge")].map((mark) => {
      const rowEl = mark.closest(".explorer-row");
      const chain = [];
      for (let node = rowEl; node; node = node.parentElement) chain.unshift(getComputedStyle(node).backgroundColor);
      const style = getComputedStyle(mark);
      const status = [...mark.classList].find((name) => name.startsWith("is-")).slice(3);
      const box = mark.getBoundingClientRect();
      const rowBox = rowEl.getBoundingClientRect();
      return {
        rel: rowEl.getAttribute("data-rel"),
        kind: mark.classList.contains("explorer-dot") ? "dot" : "badge",
        status,
        fill: paint([style.backgroundColor]),
        ring: parseFloat(style.borderTopWidth) > 0 ? paint([style.borderTopColor]) : null,
        clip: style.clipPath,
        letter: mark.textContent ? paint([style.color]) : null,
        token: paint([root.getPropertyValue("--git-" + status + "-mark")]),
        ink: paint([root.getPropertyValue("--git-mark-ink")]),
        behind: paint(chain),
        width: box.width,
        height: box.height,
        top: box.top - rowBox.top,
        rowHeight: rowBox.height,
      };
    });
  });

const lum = (rgb) => {
  const [r, g, b] = rgb.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1);

function checkContrast(marks, label) {
  assert(marks.length > 0, label + ": no marks");
  for (const mark of marks) {
    const color = mark.ring ?? mark.fill;
    const ratio = contrast(color, mark.behind);
    assert(ratio >= 3, label + " " + mark.rel + " " + mark.kind + " " + mark.status + " " + ratio.toFixed(2) + ":1 on its row");
    if (mark.letter) {
      const letter = contrast(mark.letter, mark.fill);
      assert(letter >= 4.5, label + " " + mark.rel + " letter " + letter.toFixed(2) + ":1");
    }
  }
}

for (const theme of ["paper", "linen", "ink", "slate"]) {
  await step(theme + ": dots and badges use the mark tokens and shapes", async () => {
    await gotoApp(page, baseUrl + "/?theme=" + theme + "&lang=en");
    await page.waitForSelector(".explorer-tree [data-rel]");
    await quiet(page);
    await setTextSize("standard");
    await setStatus();
    if (!(await row("media/ambient.mp3").count())) await row("media").locator(".explorer-name").click();
    await row("media/ambient.mp3").waitFor();
    await page.mouse.move(2, 2);
    await animationsDone(page);
    await setStatus();
    const marks = await readMarks();
    for (const [rel, status] of Object.entries(DIRS)) {
      const dot = marks.find((mark) => mark.rel === rel && mark.kind === "dot");
      assert(dot && dot.status === status, rel + " should carry a " + status + " dot, got " + JSON.stringify(dot?.status));
      const color = status === "untracked" ? dot.ring : dot.fill;
      assert(color && same(color, dot.token), rel + " dot colour " + color + " != --git-" + status + "-mark " + dot.token);
      if (status === "untracked") assert(dot.ring && same(dot.fill, [255, 255, 255]), "untracked dot should be a hollow ring");
      if (status === "conflicted") assert(/polygon/.test(dot.clip), "conflicted dot should be a diamond, clip-path " + dot.clip);
    }
    for (const badge of marks.filter((mark) => mark.kind === "badge")) {
      assert(same(badge.fill, badge.token), badge.rel + " badge fill " + badge.fill + " != mark " + badge.token);
      assert(same(badge.letter, badge.ink), badge.rel + " badge letter " + badge.letter + " != --git-mark-ink " + badge.ink);
    }
    checkContrast(marks, theme + " normal");
    await shot(page.locator(".explorer-tree"), { path: shotDir + "/" + theme + "-normal.png" });
  });

  await step(theme + ": marks keep 3:1 on hover, focused and active rows", async () => {
    await row("docs/guide").hover();
    await animationsDone(page, 400);
    const hovered = (await readMarks()).filter((mark) => mark.rel === "docs/guide");
    assert(hovered.length === 1, "hovered dot missing");
    checkContrast(hovered, theme + " hover");
    await row("docs/guide/getting-started.md").click();
    await page.mouse.move(2, 2);
    await animationsDone(page, 600);
    await setStatus();
    const active = (await readMarks()).filter((mark) => mark.rel === "docs/guide/getting-started.md");
    assert(active.length === 1, "active badge missing");
    checkContrast(active, theme + " active");
    // Focused folder rows (keyboard roving): every folder dot on --surface-3.
    await page.evaluate(() => document.querySelectorAll(".explorer-tree .explorer-row.is-dir").forEach((el) => el.classList.add("is-focused")));
    await frames(page, 2);
    await animationsDone(page, 400);
    checkContrast((await readMarks()).filter((mark) => mark.kind === "dot"), theme + " focused");
    await shot(page.locator(".explorer-tree"), { path: shotDir + "/" + theme + "-states.png" });
  });
}

await step("dots sit on whole pixels, centred, at every interface text size", async () => {
  for (const size of ["small", "standard", "large"]) {
    await setTextSize(size);
    await animationsDone(page, 300);
    await setStatus();
    for (const dot of (await readMarks()).filter((mark) => mark.kind === "dot")) {
      const expected = dot.status === "conflicted" ? 10 : 8;
      assert(dot.width === expected && dot.height === expected, size + " " + dot.rel + " dot " + dot.width + "x" + dot.height);
      assert(Number.isInteger(dot.top), size + " " + dot.rel + " dot top " + dot.top + " is fractional");
      assert(Math.abs(dot.top * 2 + dot.height - dot.rowHeight) < 0.01, size + " " + dot.rel + " dot off-centre");
    }
  }
  await setTextSize("standard");
});

await step("Git panel badges and group dots use the mark tokens", async () => {
  await gotoApp(page, baseUrl + "/?scene=diff&theme=linen&lang=en");
  await page.locator(".git-status-badge").first().waitFor({ timeout: 9000 });
  const bad = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const probe = document.createElement("i");
    document.body.append(probe);
    const resolve = (value) => {
      probe.style.color = value;
      return getComputedStyle(probe).color;
    };
    const wrong = [];
    for (const el of document.querySelectorAll(".git-status-badge, .git-group__dot")) {
      const status = [...el.classList].find((name) => /--/.test(name))?.split("--")[1];
      if (!status) continue;
      const want = resolve(root.getPropertyValue("--git-" + status + "-mark"));
      const got = getComputedStyle(el).backgroundColor;
      if (want !== got) wrong.push(el.className + " " + got + " != " + want);
      if (el.textContent && getComputedStyle(el).color !== resolve(root.getPropertyValue("--git-mark-ink"))) wrong.push(el.className + " letter");
    }
    probe.remove();
    return wrong;
  });
  assert(bad.length === 0, bad.join("; "));
});

await browser.close();
done();
finish();
