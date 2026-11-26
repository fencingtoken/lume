#!/usr/bin/env node
/**
 * Motion token guard (docs/MOTION.md, "Tokens").
 *
 * Fails when a CSS transition/animation declaration outside
 * src/styles/tokens.css carries a literal duration (120ms, 1.2s) or a
 * cubic-bezier() curve. Durations and curves come from the --motion-* tokens
 * so CSS and MOTION (src/hooks/useMotion.ts) never disagree. Zero durations
 * (0s, 0ms) and "none" are allowed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN_FILE = "src/styles/tokens.css";
/**
 * Known literals awaiting their owner (TODO(owner) in each entry): matched by
 * file + exact declaration, so a new literal in the same file still fails.
 * Delete an entry once the owner replaces it with tokens.
 */
const ALLOWLIST_FILE = "scripts/check-motion.allow.json";

export function declKey(file, decl) {
  return file + " | " + decl.property + ": " + decl.value;
}

function loadAllowlist(root) {
  const full = path.join(root, ALLOWLIST_FILE);
  if (!fs.existsSync(full)) return [];
  return JSON.parse(fs.readFileSync(full, "utf8")).entries ?? [];
}
const PROPERTY = /(?:^|[;{\s])((?:-webkit-)?(?:transition|animation)(?:-[a-z-]+)?)\s*:\s*([^;{}]*)/g;
const DURATION = /(?<![\w.-])(\d*\.?\d+)(ms|s)\b/g;

/** Blank out comments while keeping offsets and line numbers. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
}

/** Every transition/animation declaration in a CSS source, with its line. */
export function motionDeclarations(text) {
  const clean = stripComments(text);
  const out = [];
  for (const match of clean.matchAll(PROPERTY)) {
    const start = match.index + match[0].indexOf(match[1]);
    const line = clean.slice(0, start).split("\n").length;
    out.push({ line, property: match[1], value: match[2].replace(/\s+/g, " ").trim() });
  }
  return out;
}

/** Literal durations and curves that should be tokens. */
export function literalsIn(value) {
  const found = [];
  for (const match of value.matchAll(DURATION)) {
    if (Number(match[1]) !== 0) found.push(match[0]);
  }
  if (/cubic-bezier\s*\(/.test(value)) found.push("cubic-bezier()");
  return found;
}

export function checkMotion(root) {
  const violations = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".css")) {
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (rel === TOKEN_FILE) continue;
        for (const decl of motionDeclarations(fs.readFileSync(full, "utf8"))) {
          const literals = literalsIn(decl.value);
          if (literals.length > 0) violations.push({ file: rel, ...decl, literals });
        }
      }
    }
  };
  walk(path.join(root, "src"));
  return violations;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const found = checkMotion(root);
  const allowed = new Map(loadAllowlist(root).map((entry) => [entry.file + " | " + entry.decl, entry]));
  const used = new Set();
  const violations = found.filter((v) => {
    const key = declKey(v.file, v);
    if (!allowed.has(key)) return true;
    used.add(key);
    return false;
  });
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(found, null, 2));
    process.exit(0);
  }
  const owners = {};
  for (const key of used) owners[allowed.get(key).owner] = (owners[allowed.get(key).owner] ?? 0) + 1;
  if (used.size > 0) {
    console.log(`motion: ${used.size} allowlisted literal(s) left — TODO ${Object.entries(owners).map(([o, n]) => o + " " + n).join(", ")} (${ALLOWLIST_FILE})`);
  }
  const stale = [...allowed.keys()].filter((key) => !used.has(key));
  if (stale.length > 0) console.log(`motion: ${stale.length} stale allowlist entr(y/ies) can be deleted from ${ALLOWLIST_FILE}`);
  if (violations.length > 0) {
    console.error("Motion literals outside tokens.css (use --motion-* tokens):");
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}  ${v.property}: ${v.value}  [${v.literals.join(", ")}]`);
    }
  }
  if (violations.length > 0) process.exit(1);
  else console.log("motion OK — no literal durations or curves outside tokens.css");
}