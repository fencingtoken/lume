#!/usr/bin/env node
// Test build for the e2e suites: a static bundle that keeps the browser mock
// (see vite.config.e2e.ts), so pages load in ~0.2 s instead of the dev
// server's ~0.4-1.4 s of module transforms. Usage:
//   node scripts/build-e2e.mjs [--force]
// Output: dist-e2e/ plus dist-e2e/build-stamp.json (newest input mtime), which
// tests/e2e/run-all.mjs compares before reusing the build.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
export const root = resolve(here, "..");
export const E2E_DIST = join(root, "dist-e2e");
const STAMP = join(E2E_DIST, "build-stamp.json");

/** Newest mtime across the build inputs, so a stale build is rebuilt. */
export function newestInputMtime() {
  let newest = 0;
  const visit = (path) => {
    const info = statSync(path);
    if (info.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry));
      return;
    }
    if (info.mtimeMs > newest) newest = info.mtimeMs;
  };
  for (const input of ["src", "public", "index.html", "vite.config.e2e.ts", "scripts/vite-plugin-lean-build.ts", "scripts/vite-plugin-texmath.ts"]) {
    const full = join(root, input);
    if (existsSync(full)) visit(full);
  }
  return newest;
}

export function buildIsCurrent() {
  if (!existsSync(STAMP) || !existsSync(join(E2E_DIST, "index.html"))) return false;
  try {
    const stamp = JSON.parse(readFileSync(STAMP, "utf8"));
    return Math.floor(newestInputMtime()) <= stamp.inputMtime;
  } catch {
    return false;
  }
}

export async function buildE2E({ force = false, log = console.log } = {}) {
  if (!force && buildIsCurrent()) {
    log("e2e build: dist-e2e is current, reusing it");
    return { built: false, seconds: 0 };
  }
  const inputMtime = Math.floor(newestInputMtime());
  const started = Date.now();
  await build({ root, configFile: join(root, "vite.config.e2e.ts"), logLevel: "warn", clearScreen: false });
  const seconds = (Date.now() - started) / 1000;
  mkdirSync(E2E_DIST, { recursive: true });
  writeFileSync(STAMP, JSON.stringify({ inputMtime, builtAt: new Date().toISOString() }, null, 2));
  log("e2e build: rebuilt dist-e2e in " + seconds.toFixed(1) + " s");
  return { built: true, seconds };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildE2E({ force: process.argv.includes("--force") });
}
