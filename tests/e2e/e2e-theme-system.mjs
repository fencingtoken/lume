// Follow-system theme pairing and macOS "Increase contrast" (Settings > Appearance).
// page.emulateMedia stands in for the system: colorScheme drives which theme of
// the pairing "Follow system" shows, contrast: "more" sets :root[data-contrast].
// Runs on the browser mock. Screenshots go to /tmp/theme-system/ (LUME_SHOT_DIR).
import fs from "node:fs";
import { appStore, baseUrl, getBrowser, quiet, shot, until, gotoApp, frames } from "./harness.mjs";

const shotDir = process.env.LUME_SHOT_DIR ?? "/tmp/theme-system";
fs.mkdirSync(shotDir, { recursive: true });

const results = [];
const errors = [];
const browser = await getBrowser();

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    const line = String(error).split("\n")[0];
    results.push({ name, ok: false, error: line });
    console.log("FAIL " + name + " :: " + line);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", contrast: "no-preference" });
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});

const rootTheme = () => page.evaluate(() => document.documentElement.dataset.theme);
const expectTheme = (want) =>
  until(async () => {
    const got = await rootTheme();
    assert(got === want, "data-theme expected " + want + ", got " + got);
  });
const settingsOf = () => appStore(page, "return { theme: s.settings.theme, light: s.settings.systemLightTheme, dark: s.settings.systemDarkTheme };");

async function load(query) {
  await gotoApp(page, baseUrl + "/?" + query);
  await page.waitForSelector(".explorer-tree [data-rel]");
  await quiet(page);
}

async function openSettings() {
  await page.keyboard.press("ControlOrMeta+Comma");
  await page.locator(".lm-modal").waitFor();
}

async function closeSettings() {
  await page.keyboard.press("Escape");
  await page.locator(".lm-modal").waitFor({ state: "detached" });
}

// Records every data-theme change and whether the crossfade class was on <html> for it.
async function watchCrossfade() {
  await page.evaluate(() => {
    const root = document.documentElement;
    window.__themeLog = [];
    window.__themeLogObserver?.disconnect();
    window.__themeLogObserver = new MutationObserver(() => {
      queueMicrotask(() =>
        window.__themeLog.push({ theme: root.dataset.theme, fading: root.classList.contains("lm-theme-transition") }),
      );
    });
    window.__themeLogObserver.observe(root, { attributes: true, attributeFilter: ["data-theme", "class"] });
  });
}
const crossfadeSeen = (theme) =>
  page.evaluate((want) => window.__themeLog.some((entry) => entry.theme === want && entry.fading), theme);

await load("scene=code&lang=en");

await step("Follow system defaults to Linen (light) and Slate (dark)", async () => {
  await appStore(page, "s.updateSettings({ theme: 'system' });");
  const settings = await settingsOf();
  assert(settings.light === "linen" && settings.dark === "slate", "defaults " + JSON.stringify(settings));
  await expectTheme("linen");
  await page.emulateMedia({ colorScheme: "dark" });
  await expectTheme("slate");
  await page.emulateMedia({ colorScheme: "light" });
  await expectTheme("linen");
});

await step("pairing options appear only under Follow system", async () => {
  await appStore(page, "s.updateSettings({ theme: 'linen' });");
  await openSettings();
  assert((await page.locator("[data-theme-pairing]").count()) === 0, "pairing shown for an explicit theme");
  await page.locator('.theme-card[data-theme="system"]').click();
  const pairing = page.locator("[data-theme-pairing]");
  await pairing.waitFor();
  const light = pairing.locator('[data-pairing="light"]');
  const dark = pairing.locator('[data-pairing="dark"]');
  assert((await light.innerText()).includes("Light uses"), "light label: " + (await light.innerText()));
  assert((await dark.innerText()).includes("Dark uses"), "dark label: " + (await dark.innerText()));
  assert((await light.getByRole("tab", { name: "Linen" }).getAttribute("aria-selected")) === "true", "Linen not selected");
  assert((await dark.getByRole("tab", { name: "Slate" }).getAttribute("aria-selected")) === "true", "Slate not selected");
  await expectTheme("linen");
  await shot(page.locator(".lm-modal"), { path: shotDir + "/settings-follow-system-linen.png" });
});

await step("choosing Paper / Ink changes the theme for that appearance only", async () => {
  const pairing = page.locator("[data-theme-pairing]");
  await pairing.locator('[data-pairing="light"]').getByRole("tab", { name: "Paper" }).click();
  await expectTheme("paper");
  await page.emulateMedia({ colorScheme: "dark" });
  await expectTheme("slate");
  await pairing.locator('[data-pairing="dark"]').getByRole("tab", { name: "Ink" }).click();
  await expectTheme("ink");
  const settings = await settingsOf();
  assert(settings.theme === "system" && settings.light === "paper" && settings.dark === "ink", JSON.stringify(settings));
  await shot(page.locator(".lm-modal"), { path: shotDir + "/settings-follow-system-ink.png" });
});

await step("switching the system appearance switches the theme with the crossfade", async () => {
  await closeSettings();
  await watchCrossfade();
  await page.emulateMedia({ colorScheme: "light" });
  await expectTheme("paper");
  await until(async () => assert(await crossfadeSeen("paper"), "no crossfade into paper"));
  await page.emulateMedia({ colorScheme: "dark" });
  await expectTheme("ink");
  await until(async () => assert(await crossfadeSeen("ink"), "no crossfade into ink"));
  // The class goes once the colour transitions finish.
  await until(
    async () => {
      const fading = await page.evaluate(() => document.documentElement.classList.contains("lm-theme-transition"));
      assert(!fading, "lm-theme-transition still on <html>");
    },
    { timeout: 3000 },
  );
});

await step("an explicit theme ignores the system appearance and hides the pairing", async () => {
  await openSettings();
  await page.locator('.theme-card[data-theme="linen"]').click();
  await page.locator("[data-theme-pairing]").waitFor({ state: "detached" });
  await page.emulateMedia({ colorScheme: "light" });
  await expectTheme("linen");
  await page.emulateMedia({ colorScheme: "dark" });
  // Absence check: the change event would have applied within a few frames.
  await frames(page, 4);
  await expectTheme("linen");
  await closeSettings();
});

await step("rapid theme switches keep the last theme and settle", async () => {
  await openSettings();
  await page.locator('.theme-card[data-theme="paper"]').click();
  await expectTheme("paper");
  await page.locator('.theme-card[data-theme="slate"]').click();
  await expectTheme("slate");
  await page.locator('.theme-card[data-theme="linen"]').click();
  await expectTheme("linen");
  await until(
    async () => {
      const state = await page.evaluate(() => ({
        transition: document.documentElement.classList.contains("lm-theme-transition"),
      }));
      assert(!state.transition, "theme transition class stuck");
    },
    { timeout: 3000 },
  );
  await closeSettings();
});

await step("the pairing persists; invalid saved values fall back to Linen / Slate", async () => {
  // Without ?scene the mock restores the saved state, through sanitizeSettings.
  await load("lang=en");
  await appStore(page, "s.updateSettings({ theme: 'system', systemLightTheme: 'paper', systemDarkTheme: 'ink' });");
  // The save is debounced (~700 ms): wait for the state the reload must restore,
  // not for a pairing value an earlier save already wrote, or the reload races
  // the pending write and restores the previous theme.
  await until(
    () =>
      page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem("lume.mock.state.v1") ?? "null");
        const settings = saved?.settings;
        if (settings?.theme !== "system" || settings.systemLightTheme !== "paper" || settings.systemDarkTheme !== "ink") {
          throw new Error("the system pairing is not saved yet");
        }
      }),
    { timeout: 4000 },
  );
  await load("lang=en");
  let settings = await settingsOf();
  assert(settings.theme === "system" && settings.light === "paper" && settings.dark === "ink", "after reload " + JSON.stringify(settings));
  await expectTheme("ink");

  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("lume.mock.state.v1"));
    saved.settings.systemLightTheme = "ink";
    saved.settings.systemDarkTheme = "solarized";
    localStorage.setItem("lume.mock.state.v1", JSON.stringify(saved));
  });
  await load("lang=en");
  settings = await settingsOf();
  assert(settings.light === "linen" && settings.dark === "slate", "invalid values kept: " + JSON.stringify(settings));
  await expectTheme("slate");
  await page.emulateMedia({ colorScheme: "light" });
  await expectTheme("linen");

  // Settings written before the fields existed: same defaults (old behaviour).
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("lume.mock.state.v1"));
    delete saved.settings.systemLightTheme;
    delete saved.settings.systemDarkTheme;
    localStorage.setItem("lume.mock.state.v1", JSON.stringify(saved));
  });
  await load("lang=en");
  settings = await settingsOf();
  assert(settings.light === "linen" && settings.dark === "slate", "missing fields: " + JSON.stringify(settings));
  await page.evaluate(() => localStorage.removeItem("lume.mock.state.v1"));
});

// Contrast ratio of two CSS colours resolved in the page (WCAG 2.x).
const tokenReport = () =>
  page.evaluate(() => {
    const probe = document.createElement("span");
    document.body.appendChild(probe);
    const rgb = (token) => {
      probe.style.color = "var(" + token + ")";
      const [r, g, b] = getComputedStyle(probe).color.match(/[\d.]+/g).map(Number);
      return [r, g, b];
    };
    const lum = ([r, g, b]) => {
      const c = [r, g, b].map((v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a, b) => {
      const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    };
    const css = getComputedStyle(document.documentElement);
    const raw = (token) => css.getPropertyValue(token).trim();
    const surfaces = ["--bg", "--bg-elev", "--surface", "--surface-2", "--surface-3"];
    const report = {
      contrast: document.documentElement.dataset.contrast ?? null,
      text3: Math.min(...surfaces.map((s) => ratio("--text-3", s))),
      text3OnBg: ratio("--text-3", "--bg"),
      text2: Math.min(...surfaces.map((s) => ratio("--text-2", s))),
      border: Math.min(...["--bg", "--bg-elev", "--surface", "--surface-2"].map((s) => ratio("--border", s))),
      borderStrong: Math.min(...["--bg", "--bg-elev", "--surface", "--surface-2"].map((s) => ratio("--border-strong", s))),
      hairline: raw("--hairline"),
      focusRing: rgb("--focus-ring").join(","),
      accentRgb: rgb("--accent").join(","),
      fixed: ["--accent", "--accent-soft", "--git-added", "--git-modified", "--syn-keyword", "--syn-string", "--syn-comment", "--text"].map(raw).join(" "),
    };
    probe.remove();
    return report;
  });

for (const theme of ["paper", "linen", "ink", "slate"]) {
  await step(theme + ": Increase contrast raises the subdued tokens only", async () => {
    await page.emulateMedia({ colorScheme: theme === "paper" || theme === "linen" ? "light" : "dark", contrast: "no-preference" });
    await load("scene=code&lang=en&theme=" + theme);
    await expectTheme(theme);
    const before = await tokenReport();
    assert(before.contrast === null, "data-contrast set without the media query");
    await page.emulateMedia({ contrast: "more" });
    const after = await until(async () => {
      const value = await tokenReport();
      assert(value.contrast === "more", "data-contrast=" + value.contrast);
      return value;
    });
    assert(after.text3OnBg >= 7, "--text-3 on --bg " + after.text3OnBg.toFixed(2) + ":1");
    assert(after.text3 >= 7, "--text-3 min over surfaces " + after.text3.toFixed(2) + ":1");
    assert(after.text2 >= after.text3, "--text-2 weaker than --text-3");
    assert(after.border >= 3 && after.borderStrong >= 3, "borders " + after.border.toFixed(2) + " / " + after.borderStrong.toFixed(2));
    assert(after.hairline !== before.hairline, "--hairline unchanged");
    assert(after.focusRing === after.accentRgb, "focus ring " + after.focusRing + " vs accent " + after.accentRgb);
    assert(after.fixed === before.fixed, "accent / status / syntax tokens moved:\n" + before.fixed + "\n" + after.fixed);
    // Keyboard focus ring in the tree is 2px.
    await page.locator(".explorer-tree [data-rel]").first().click();
    await page.keyboard.press("ArrowDown");
    await until(async () => {
      const value = await page.evaluate(() => {
        const row = document.querySelector(".explorer-tree.is-keyboard .explorer-row.is-focused");
        return row ? getComputedStyle(row).boxShadow : "no focused row";
      });
      assert(/0px 0px 0px 2px/.test(value), "tree ring " + value);
    });
    await page.mouse.move(1, 1);
    await quiet(page, { idleMs: 150 });
    await shot(page, { path: shotDir + "/contrast-more-" + theme + ".png" });
    await page.emulateMedia({ contrast: "no-preference" });
    await until(async () => assert((await tokenReport()).contrast === null, "data-contrast not cleared"));
  });
}

await context.close();
await browser.close();

const failed = results.filter((result) => !result.ok);
if (errors.length) console.log("page errors:\n  " + errors.slice(0, 8).join("\n  "));
console.log(results.length - failed.length + "/" + results.length + " passed");
process.exit(failed.length || errors.length ? 1 : 0);
