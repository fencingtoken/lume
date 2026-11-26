#!/usr/bin/env node
// Real-world file-tree benchmarks (expand/collapse, Expand All, scroll, git
// refresh, fs-change, memory, first paint) against a running vite dev server
// with the ?bench=<name> fixtures from gen-fixtures.mjs.
//   LUME_URL=http://127.0.0.1:5186 node src/mock/bench/run-bench.mjs <label> [scenario,...]
// Writes /tmp/motion/vtree-bench/<label>/results.json plus screenshots.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { expandAllSuite, openTimes, toggleFolder } from "./scenarios.mjs";

const label = process.argv[2] ?? "run";
const only = process.argv[3]?.split(",");
const base = process.env.LUME_URL ?? "http://127.0.0.1:5186";
const out = "/tmp/motion/vtree-bench/" + label;
mkdirSync(out, { recursive: true });
const log = (line) => console.log("[" + label + "] " + line);
const browser = await chromium.launch({ args: ["--enable-precise-memory-info"] });
const ctx = { browser, base, out, log };

const scenarios = {
  open: async () => ({
    lume: await openTimes(ctx, "lume"),
    goroot: await openTimes(ctx, "goroot"),
    nodemodules: await openTimes(ctx, "nodemodules"),
  }),
  // Real folders: es-toolkit/compat (1188 entries), lucide-react/dist/esm/icons
  // (4820). "dist" is a default ignore pattern, so the 5k run shows ignored files.
  folder1k: () => toggleFolder(ctx, "nodemodules", ["es-toolkit"], "es-toolkit/compat"),
  folder5k: () =>
    toggleFolder(ctx, "nodemodules", ["lucide-react", "lucide-react/dist", "lucide-react/dist/esm"], "lucide-react/dist/esm/icons", {
      settings: { showIgnored: true },
    }),
  goroot: () => expandAllSuite(ctx, "goroot"),
};

// Re-running a subset keeps the other scenarios of the same label.
const previous = existsSync(out + "/results.json") ? JSON.parse(readFileSync(out + "/results.json", "utf8")) : {};
const results = { ...previous, label, base, at: new Date().toISOString() };
for (const [name, run] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  const started = Date.now();
  try {
    results[name] = await run();
    log(name + " done in " + Math.round((Date.now() - started) / 1000) + "s");
  } catch (error) {
    results[name] = { error: String(error).split("\n")[0] };
    log(name + " FAILED " + results[name].error);
  }
  writeFileSync(out + "/results.json", JSON.stringify(results, null, 1));
}
await browser.close();
log("wrote " + out + "/results.json");
