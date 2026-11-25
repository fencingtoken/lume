#!/usr/bin/env node
/**
 * Structural boundary check.
 *
 * app  -> features -> ui / hooks / lib / store / i18n
 * features must never import app; ui is presentation-only; lib is React-free.
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const src = path.join(root, "src");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(tsx?|jsx?)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function importsOf(file) {
  const text = fs.readFileSync(file, "utf8");
  const specs = [];
  const pattern = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(["'])([^"']+)\1/g;
  for (const match of text.matchAll(pattern)) specs.push(match[2]);
  return specs;
}

const rules = [
  {
    name: "ui must stay presentation-only",
    applies: (rel) => rel.startsWith("src/ui/"),
    forbidden: ["@/app/", "@/features/", "@/store/"],
  },
  {
    name: "lib must stay framework-free",
    applies: (rel) => rel.startsWith("src/lib/"),
    forbidden: ["react", "@/app/", "@/features/", "@/ui/", "@/store/"],
  },
  {
    name: "features must not depend on the app shell",
    applies: (rel) => rel.startsWith("src/features/"),
    forbidden: ["@/app/"],
  },
  {
    name: "codeintel stays UI-free",
    applies: (rel) => rel.startsWith("src/features/codeintel/"),
    forbidden: ["react", "react-dom", "lucide-react", "@/ui/", "@/store/", "@/app/", "@/features/"],
    allowed: ["@/features/codeintel/"],
  },
  {
    name: "store must not import features",
    applies: (rel) => rel.startsWith("src/store/"),
    forbidden: ["@/features/", "@/app/"],
  },
];

const violations = [];
for (const file of walk(src)) {
  const rel = path.relative(root, file).split(path.sep).join("/");
  for (const rule of rules) {
    if (!rule.applies(rel)) continue;
    for (const spec of importsOf(file)) {
      if (rule.allowed?.some((prefix) => spec.startsWith(prefix))) continue;
      const bad = rule.forbidden.find((prefix) =>
        prefix.endsWith("/") ? spec.startsWith(prefix) : spec === prefix || spec.startsWith(prefix + "/"),
      );
      if (bad) violations.push({ file: rel, spec, rule: rule.name });
    }
  }
}

if (violations.length > 0) {
  console.error("Structural boundary violations:");
  for (const item of violations) console.error(`  ${item.file}: ${item.spec}  (${item.rule})`);
  process.exit(1);
}
console.log(`structure OK — ${walk(src).length} source files checked`);
