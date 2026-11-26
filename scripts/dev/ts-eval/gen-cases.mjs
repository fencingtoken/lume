// Offline ground-truth generator for the TypeScript navigation benchmark.
//
// Samples identifier sites from this repo's own sources, classifies them
// and asks the TypeScript 7 language server (node_modules/.bin/tsc --lsp,
// already installed as a dev dependency) for definition and hover. The
// result is committed as tests/ts-eval/cases.json. Run by hand only:
//
//   node scripts/dev/ts-eval/gen-cases.mjs [--per 30] [--seed 7] [--out tests/ts-eval/cases.json]
//   node scripts/dev/ts-eval/gen-cases.mjs --per 40 --seed 23 --out tests/ts-eval/holdout.json --exclude tests/ts-eval/cases.json
//
// Top-up after sources changed: --fill keeps every case whose identifier
// is still at its offset (truth and hover re-asked from tsc), drops the
// rest and samples replacements until each category has its old count.
// --exclude lists sets whose sites and targets must not be reused, which
// keeps cases.json and holdout.json disjoint:
//
//   node scripts/dev/ts-eval/gen-cases.mjs --fill tests/ts-eval/cases.json --exclude tests/ts-eval/holdout.json
//   node scripts/dev/ts-eval/gen-cases.mjs --fill tests/ts-eval/holdout.json --exclude tests/ts-eval/cases.json
//
// Nothing else invokes tsc: not the app, not unit tests, not cargo test,
// and not the benchmark runner (cargo test ... ts_eval -- --ignored).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { startLsp } from "./lsp.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const PER = Number(opt("--per", 30));
const FILL_SET = opt("--fill", null) ? JSON.parse(fs.readFileSync(path.resolve(repo, opt("--fill", "")), "utf8")) : null;
const SEED = Number(opt("--seed", FILL_SET?.seed ?? 7));
const FILL = opt("--fill", null);
const OUT = path.resolve(repo, FILL ?? opt("--out", "tests/ts-eval/cases.json"));
const EXCLUDE = (opt("--exclude", "") || "").split(",").filter(Boolean).map((p) => path.resolve(repo, p));
const readSet = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null);
const siteKey = (c) => c.file + ":" + c.offset;
const targetKey = (t) => t.file + ":" + t.line;
const CATEGORIES = [
  "local", "param", "import-named", "import-default", "import-namespace", "reexport-chain",
  "path-alias", "package-dts", "this-member", "typed-member", "jsx-component", "type-position",
];
const KEYWORDS = new Set(("break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await as async from of type keyof readonly undefined declare abstract satisfies is infer unique never unknown any string number boolean symbol object bigint").split(" "));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

// Rough tokenizer: identifiers with their neighbours, skipping comments,
// strings and template text. Offsets are UTF-16 (JS string indices).
function tokens(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { i = text.indexOf("\n", i); if (i < 0) break; continue; }
    if (c === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i + 2); if (i < 0) break; i += 2; continue; }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      out.push({ kind: "str", text: text.slice(i, j + 1), start: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[\w$]/.test(text[j])) j++;
      out.push({ kind: "id", text: text.slice(i, j), start: i });
      i = j;
      continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    const p = ["?.", "=>", "</", "...", "=="].find((x) => text.startsWith(x, i)) ?? c;
    out.push({ kind: "p", text: p, start: i });
    i += p.length || 1;
  }
  return out;
}

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lineCol(text, offset) {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const col = offset - (before.lastIndexOf("\n") + 1) + 1;
  return { line, column: col };
}

// localName -> { kind, spec } for the file's import declarations.
function importsOf(text) {
  const map = new Map();
  const re = /import\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (const m of text.matchAll(re)) {
    const clause = m[2];
    const spec = m[3];
    const ns = /\*\s+as\s+([\w$]+)/.exec(clause);
    if (ns) map.set(ns[1], { kind: "namespace", spec });
    const def = /^([\w$]+)\s*(,|$)/.exec(clause.trim());
    if (def && def[1] !== "type") map.set(def[1], { kind: "default", spec });
    const named = /\{([\s\S]*)\}/.exec(clause);
    if (named) {
      for (const part of named[1].split(",")) {
        const t = part.trim().replace(/^type\s+/, "");
        if (!t) continue;
        const [orig, alias] = t.split(/\s+as\s+/);
        map.set((alias ?? orig).trim(), { kind: orig.trim() === "default" ? "default" : "named", spec });
      }
    }
  }
  return map;
}

function resolveSpec(fromFile, spec) {
  let base;
  if (spec.startsWith("@/")) base = path.join(repo, "src", spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(fromFile), spec);
  else return null;
  const cands = [base, ...[".ts", ".tsx", ".d.ts"].map((e) => base + e), ...["index.ts", "index.tsx"].map((e) => path.join(base, e))];
  return cands.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

const TYPEISH = new Set([":", "<", "|", "&", "extends", "implements", "as", "satisfies", "keyof", ",", "[", "("]);

function guess(file, toks, k) {
  const t = toks[k];
  const p = toks[k - 1]?.text;
  const pp = toks[k - 2]?.text;
  if (t.kind !== "id" || KEYWORDS.has(t.text)) return null;
  if ((p === "." || p === "?.") && pp === "this") return "this";
  if (p === "." || p === "?.") return toks[k - 2]?.kind === "id" ? "member" : null;
  const before = toks[k - 2];
  const typeArgs = p === "<" && before && (before.kind === "id" || before.text === ")" || before.text === "]");
  if (file.endsWith(".tsx") && (p === "<" && !typeArgs || p === "</") && /^[A-Z]/.test(t.text)) return "jsx";
  if (toks[k + 1]?.text === ":" && (p === "{" || p === ",")) return null;
  return "ref";
}

const rel = (p) => path.relative(repo, p);
const firstLine = (hover) => {
  const v = hover?.contents;
  const s = typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => x.value ?? x).join("\n") : v?.value ?? "";
  const m = /\u0060\u0060\u0060\w*\n([\s\S]*?)\u0060\u0060\u0060/.exec(s);
  return (m ? m[1] : s).trim();
};

async function main() {
  const tsc = path.join(repo, "node_modules/.bin/tsc");
  const lsp = startLsp(tsc, ["--lsp", "--stdio"], { cwd: repo });
  await lsp.request("initialize", { processId: process.pid, rootUri: pathToFileURL(repo).href, capabilities: { textDocument: { hover: { contentFormat: ["markdown", "plaintext"] }, definition: { linkSupport: false } } }, workspaceFolders: [{ uri: pathToFileURL(repo).href, name: "lume" }] }, 120000);
  lsp.notify("initialized", {});
  const opened = new Set();
  const open = (file, text) => {
    if (opened.has(file)) return;
    opened.add(file);
    lsp.notify("textDocument/didOpen", { textDocument: { uri: pathToFileURL(file).href, languageId: file.endsWith("x") ? "typescriptreact" : "typescript", version: 1, text } });
  };
  const at = (file, text, offset) => ({ textDocument: { uri: pathToFileURL(file).href }, position: (({ line, column }) => ({ line: line - 1, character: column - 1 }))(lineCol(text, offset)) });
  const defs = async (file, text, offset) => {
    const r = await lsp.request("textDocument/definition", at(file, text, offset)).catch(() => null);
    const list = !r ? [] : Array.isArray(r) ? r : [r];
    return list.map((l) => {
      const uri = l.uri ?? l.targetUri;
      const range = l.range ?? l.targetSelectionRange;
      return { file: rel(fileURLToPath(uri)), line: range.start.line + 1, column: range.start.character + 1 };
    });
  };
  const cache = new Map();
  const load = (file) => {
    if (!cache.has(file)) {
      const text = fs.readFileSync(file, "utf8");
      cache.set(file, { text, toks: tokens(text), imports: importsOf(text) });
    }
    return cache.get(file);
  };
  const hoverAt = async (file, text, offset) => firstLine(await lsp.request("textDocument/hover", at(file, text, offset)).catch(() => null));

  // Classify one sampled site; null when it is not a usable case.
  async function classify(site) {
    const { text, toks, imports } = load(site.file);
    const t = toks[site.k];
    open(site.file, text);
    const truth = await defs(site.file, text, t.start);
    if (!truth.length) return null;
    const here = { file: rel(site.file), ...lineCol(text, t.start) };
    if (truth.some((d) => d.file === here.file && d.line === here.line && d.column === here.column)) return null;
    const hover = await hoverAt(site.file, text, t.start);
    let cat = null;
    const p = toks[site.k - 1]?.text;
    if (site.g === "this") cat = "this-member";
    else if (site.g === "jsx") cat = "jsx-component";
    else if (site.g === "member") {
      const recv = toks[site.k - 2];
      if (toks[site.k - 3]?.text === "." || toks[site.k - 3]?.text === "?.") return null;
      const rd = await defs(site.file, text, recv.start);
      if (!rd.length) return null;
      const imp = imports.get(recv.text);
      const defText = rd[0].file.includes("node_modules") || !fs.existsSync(path.join(repo, rd[0].file)) ? "" : fs.readFileSync(path.join(repo, rd[0].file), "utf8").split("\n")[rd[0].line - 1] ?? "";
      const esc = recv.text.replace(/\$/g, "\\$");
      const explicit = imp || new RegExp("\\b" + esc + "\\s*[?!]?:\\s*[\\w{]").test(defText) || new RegExp("\\b" + esc + "\\s*=\\s*new\\b").test(defText) || new RegExp("(class|enum|namespace)\\s+" + esc + "\\b").test(defText);
      if (!explicit) return null;
      cat = "typed-member";
    } else {
      const d = truth[0];
      const imp = imports.get(t.text);
      if (/^(interface|type) /.test(hover) && TYPEISH.has(p)) cat = "type-position";
      else if (d.file.includes("node_modules")) cat = imp ? "package-dts" : null;
      else if (d.file !== here.file) {
        if (!imp) return null;
        const target = resolveSpec(site.file, imp.spec);
        if (target && rel(target) !== d.file) cat = "reexport-chain";
        else if (imp.spec.startsWith("@/")) cat = "path-alias";
        else cat = "import-" + imp.kind;
      } else if (hover.startsWith("(parameter)")) cat = "param";
      else if (/^(const|let|var|function|\(local)/.test(hover) && d.column > 1) cat = "local";
    }
    if (!cat) return null;
    return { category: cat, file: here.file, line: here.line, column: here.column, offset: t.start, name: t.text, truth, hover };
  }

  // Re-ask tsc for a kept case at its unchanged offset.
  async function refresh(c) {
    const file = path.join(repo, c.file);
    if (!fs.existsSync(file)) return null;
    const { text } = load(file);
    if (text.slice(c.offset, c.offset + c.name.length) !== c.name) return null;
    open(file, text);
    const truth = await defs(file, text, c.offset);
    if (!truth.length || truth.some((t) => !fs.existsSync(path.join(repo, t.file)))) return null;
    const here = lineCol(text, c.offset);
    if (truth.some((t) => t.file === c.file && t.line === here.line && t.column === here.column)) return null;
    return { ...c, ...lineCol(text, c.offset), truth, hover: await hoverAt(file, text, c.offset) };
  }

  // Sites and targets of other sets are off limits (keeps sets disjoint).
  const usedSites = new Set();
  const usedTargets = new Set();
  for (const p of EXCLUDE) {
    for (const c of readSet(p)?.cases ?? []) {
      usedSites.add(siteKey(c));
      c.truth.forEach((t) => usedTargets.add(targetKey(t)));
    }
  }
  const quota = Object.fromEntries(CATEGORIES.map((c) => [c, PER]));
  const cases = [];
  const nextId = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  let dropped = 0;
  if (FILL_SET) {
    for (const c of CATEGORIES) quota[c] = FILL_SET.cases.filter((x) => x.category === c).length;
    for (const c of FILL_SET.cases) {
      const n = Number(/-(\d+)$/.exec(c.id)?.[1] ?? 0);
      nextId[c.category] = Math.max(nextId[c.category], n);
      let kept = usedSites.has(siteKey(c)) ? null : await refresh(c);
      // Targets already covered by another set or by an earlier kept case
      // are dropped too, so the sets share no declaration.
      if (kept && kept.truth.some((t) => usedTargets.has(targetKey(t)))) kept = null;
      if (!kept) {
        dropped++;
        continue;
      }
      cases.push(kept);
      usedSites.add(siteKey(kept));
      kept.truth.forEach((t) => usedTargets.add(targetKey(t)));
    }
  }
  const count = Object.fromEntries(CATEGORIES.map((c) => [c, cases.filter((x) => x.category === c).length]));
  const rand = mulberry32(SEED);
  const files = walk(path.join(repo, "src")).sort();
  const pool = [];
  for (const file of files) {
    const { toks } = load(file);
    toks.forEach((t, k) => {
      const g = guess(file, toks, k);
      if (g) pool.push({ file, k, g, r: rand() });
    });
  }
  pool.sort((a, b) => a.r - b.r);
  let added = 0;
  for (const site of pool) {
    if (CATEGORIES.every((c) => count[c] >= quota[c])) break;
    const { toks } = load(site.file);
    if (usedSites.has(rel(site.file) + ":" + toks[site.k].start)) continue;
    const c = await classify(site);
    if (!c || count[c.category] >= quota[c.category]) continue;
    if (c.truth.some((t) => usedTargets.has(targetKey(t)))) continue;
    count[c.category]++;
    nextId[c.category]++;
    added++;
    cases.push({ id: c.category + "-" + nextId[c.category], ...c });
    usedSites.add(siteKey(c));
    c.truth.forEach((t) => usedTargets.add(targetKey(t)));
  }
  await lsp.shutdown();
  cases.sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) || a.id.localeCompare(b.id, "en", { numeric: true }));
  const ordered = cases.map(({ id, category, file, line, column, offset, name, truth, hover }) => ({ id, category, file, line, column, offset, name, truth, hover }));
  const version = JSON.parse(fs.readFileSync(path.join(repo, "node_modules/typescript/package.json"), "utf8")).version;
  const body = ordered.map((c) => "    " + JSON.stringify(c)).join(",\n");
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, "{\n  \"oracle\": \"tsc --lsp " + version + "\",\n  \"seed\": " + SEED + ",\n  \"cases\": [\n" + body + "\n  ]\n}\n");
  console.log(JSON.stringify({ out: rel(OUT), total: ordered.length, kept: ordered.length - added, dropped, added, count }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
