#!/usr/bin/env node
// Builds the ?bench=<name> file-tree fixtures from real directory listings.
// Paths only (files; folders are implied), never file contents. Output goes to
// src/mock/bench/fixtures/<name>.json, which is gitignored.
//   node src/mock/bench/gen-fixtures.mjs
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const out = join(here, "fixtures");
const GOROOT = process.env.BENCH_GOROOT ?? "/usr/local/go/src";
const MODULES = process.env.BENCH_NODE_MODULES ?? join(repo, "node_modules");

function walk(root, { skip = () => false, maxDepth = Infinity } = {}) {
  const files = [];
  const visit = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs);
      if (skip(rel, entry)) continue;
      if (entry.isDirectory()) {
        if (depth < maxDepth) visit(abs, depth + 1);
      } else {
        files.push(rel);
      }
    }
  };
  visit(root, 1);
  return files;
}

function lume() {
  const skipped = new Set(["node_modules", ".git", "src-tauri/target", "src/mock/bench/fixtures"]);
  return walk(repo, { skip: (rel) => skipped.has(rel) });
}

function goroot() {
  return walk(GOROOT);
}

// npm-style hoisted node_modules opened as the workspace root (<pkg>/...),
// built from pnpm's store. A node_modules folder inside a workspace is hidden
// by the default ignore patterns, so the packages sit at the root.
// Each package is walked at most 5 levels deep; symlinks (pnpm dep links) are
// skipped so every package appears once.
function nodeModules() {
  const store = join(MODULES, ".pnpm");
  const seen = new Set();
  const files = [];
  const addPackage = (name, abs) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const rel of walk(abs, { maxDepth: 5, skip: (_rel, entry) => entry.isSymbolicLink() || entry.name === "node_modules" })) {
      files.push(name + "/" + rel);
    }
  };
  for (const slot of readdirSync(store).sort()) {
    const inner = join(store, slot, "node_modules");
    let names;
    try {
      names = readdirSync(inner);
    } catch {
      continue;
    }
    for (const name of names) {
      const abs = join(inner, name);
      if (name.startsWith("@")) {
        for (const sub of readdirSync(abs)) {
          const subAbs = join(abs, sub);
          if (!lstatSync(subAbs).isSymbolicLink()) addPackage(name + "/" + sub, subAbs);
        }
      } else if (!lstatSync(abs).isSymbolicLink()) {
        addPackage(name, abs);
      }
    }
  }
  return files;
}

mkdirSync(out, { recursive: true });
for (const [name, build] of Object.entries({ lume, goroot, nodemodules: nodeModules })) {
  const files = build().sort();
  const dirs = new Set();
  for (const file of files) {
    for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) dirs.add(file.slice(0, i));
  }
  writeFileSync(join(out, name + ".json"), JSON.stringify({ name, files }));
  console.log(name + ": " + files.length + " files, " + dirs.size + " folders, " + (files.length + dirs.size) + " entries");
}
