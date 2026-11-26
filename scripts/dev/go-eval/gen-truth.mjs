#!/usr/bin/env node
// OFFLINE ground-truth generator for the Go navigation benchmark.
//
// Dev-time only: this is the one place that runs the go command and gopls.
// It samples identifier sites with sitegen (go/packages + go/types), asks
// gopls (LSP over stdio) for definition / implementation / references /
// hover at each site, and writes tests/go-eval/<corpus>.truth.json (public,
// committed) or tests/go-eval/private/<corpus>.truth.json (gitignored). The
// benchmark runner, unit tests, cargo tests and the app only read those files.
//
//   node scripts/dev/go-eval/gen-truth.mjs [--corpus goroot,eino] [--gopls PATH] [--go PATH]
//
// Requires: gopls (GOPLS or --gopls; default ~/go/1.23.0/bin/gopls), a go
// command whose GOROOT matches the corpus, and the module cache already
// populated (GOPROXY=off: nothing is downloaded).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { goEnv, loadCorpora, makePaths, parseArgs, utf16Position, expandRoot, repoRoot } from "./common.mjs";
import { startLsp } from "./lsp.mjs";

const args = parseArgs(process.argv.slice(2));
const home = os.homedir();
// Scratch outputs (sitegen binary, raw sites) live here only.
const scratch = "/tmp/go-eval";
fs.mkdirSync(scratch, { recursive: true });
const gopls = args.gopls || process.env.GOPLS || path.join(home, "go/1.23.0/bin/gopls");
if (!fs.existsSync(gopls)) {
  console.error(`gen-truth: gopls not found at ${gopls}.\nThis offline generator needs gopls (set GOPLS or --gopls). The benchmark runner does not.`);
  process.exit(2);
}
const wanted = args.corpus ? String(args.corpus).split(",") : null;
const corpora = loadCorpora().filter((c) => !wanted || wanted.includes(c.name));
if (corpora.length === 0) {
  console.error("gen-truth: no matching corpus (see tests/go-eval/corpora.json)");
  process.exit(2);
}

/** go binary of a toolchain module already in the module cache (no download). */
function cachedToolchain(version, env) {
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const dir = path.join(env.GOMODCACHE ?? "", `golang.org/toolchain@v0.0.1-${version}.${process.platform}-${arch}`);
  const go = path.join(dir, "bin/go");
  if (!fs.existsSync(go)) {
    console.error(`gen-truth: toolchain ${version} not in the module cache (${dir})`);
    process.exit(2);
  }
  return go;
}

function goFor(corpus, env) {
  const go = corpus.toolchain
    ? cachedToolchain(corpus.toolchain, env)
    : args.go || process.env.GO_EVAL_GO || path.join(env.GOROOT, "bin/go");
  if (!fs.existsSync(go)) {
    console.error(`gen-truth: go command not found at ${go} (set GO_EVAL_GO or --go)`);
    process.exit(2);
  }
  return go;
}

function toolEnv(corpus, env, go) {
  const e = { ...process.env, GOPROXY: "off", GOFLAGS: corpus.goflags ?? "", GOTOOLCHAIN: "local" };
  e.PATH = `${path.dirname(go)}:${e.PATH}`;
  delete e.GOROOT;
  if (env.GOMODCACHE) e.GOMODCACHE = env.GOMODCACHE;
  return e;
}

function buildSitegen(env) {
  const go = cachedToolchain("go1.25.0", env);
  const dir = path.join(repoRoot, "scripts/dev/go-eval/sitegen");
  const out = path.join(scratch, "sitegen");
  // x/tools v0.45 needs go1.25; use the cached toolchain module directly.
  execFileSync(go, ["build", "-o", out, "."], {
    cwd: dir,
    stdio: "inherit",
    env: { ...toolEnv({ goflags: "-mod=mod" }, env, go), GOSUMDB: "off" },
  });
  return out;
}

const location = (paths, loc) => {
  const range = loc.range ?? loc.targetSelectionRange ?? loc.targetRange;
  const uri = loc.uri ?? loc.targetUri;
  return {
    file: paths.toPortable(fileURLToPath(uri)),
    line: range.start.line + 1,
    col: range.start.character + 1,
    endCol: range.end.line === range.start.line ? range.end.character + 1 : undefined,
  };
};

const hoverSignature = (hover) => {
  const value = typeof hover?.contents === "string" ? hover.contents : hover?.contents?.value ?? "";
  const block = /```go\n([\s\S]*?)\n```/.exec(value);
  return (block ? block[1] : value).trim() || undefined;
};

async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const index = next++;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
}

for (const corpus of corpora) {
  const env = goEnv(corpus);
  const root = expandRoot(corpus.root, env);
  const go = goFor(corpus, env);
  const tEnv = toolEnv(corpus, env, go);
  const paths = makePaths(root, env);
  console.error(`== ${corpus.name}: ${root}`);
  const sitegen = buildSitegen(env);
  const sitesFile = path.join(scratch, `${corpus.name}.sites.json`);
  execFileSync(sitegen, ["-dir", root, "-patterns", corpus.patterns.join(","), "-quota", String(corpus.quota),
    "-seed", String(corpus.seed ?? 1), "-out", sitesFile], { cwd: root, stdio: "inherit", env: tEnv });
  const raw = JSON.parse(fs.readFileSync(sitesFile, "utf8"));
  const lsp = startLsp(gopls, ["serve"], { cwd: root, env: tEnv });
  const rootUri = pathToFileURL(root).href;
  await lsp.request("initialize", {
    processId: process.pid,
    rootUri,
    workspaceFolders: [{ uri: rootUri, name: corpus.name }],
    capabilities: { textDocument: { hover: { contentFormat: ["markdown"] } } },
    initializationOptions: {},
  });
  lsp.notify("initialized", {});
  const opened = new Set();
  const open = (file) => {
    if (opened.has(file)) return;
    opened.add(file);
    lsp.notify("textDocument/didOpen", {
      textDocument: { uri: pathToFileURL(file).href, languageId: "go", version: 1, text: fs.readFileSync(file, "utf8") },
    });
  };
  const out = [];
  let done = 0;
  await mapLimit(raw, 6, async (s) => {
    const buffer = fs.readFileSync(s.file);
    const { utf16Offset, utf16Col } = utf16Position(buffer, s.offset, s.col);
    open(s.file);
    const params = { textDocument: { uri: pathToFileURL(s.file).href }, position: { line: s.line - 1, character: utf16Col - 1 } };
    const truth = {};
    const ask = async (method, extra = {}) => {
      try {
        const result = await lsp.request(method, { ...params, ...extra });
        return (Array.isArray(result) ? result : result ? [result] : []).map((loc) => location(paths, loc));
      } catch (error) {
        truth.error = String(error.message ?? error);
        return null;
      }
    };
    for (const query of s.queries) {
      if (query === "definition") truth.definition = await ask("textDocument/definition");
      if (query === "implementation") truth.implementation = await ask("textDocument/implementation");
      if (query === "references") truth.references = await ask("textDocument/references", { context: { includeDeclaration: true } });
    }
    if (s.queries.includes("definition")) {
      try {
        truth.hover = hoverSignature(await lsp.request("textDocument/hover", params));
      } catch {}
    }
    const file = paths.toPortable(s.file);
    out.push({
      id: `${corpus.name}:${file.replace(/^\$\{[A-Z]+\}\//, "")}:${s.line}:${utf16Col}`,
      category: s.category, queries: s.queries, file, line: s.line, col: utf16Col,
      byteOffset: s.offset, utf16Offset, name: s.name, objKind: s.objKind, object: s.object,
      // Export data writes "$GOROOT/..." for std files.
      goTypesDef: s.goTypesDef
        ? { ...s.goTypesDef, file: paths.toPortable(s.goTypesDef.file.replace(/^\$GOROOT(?=\/)/, env.GOROOT)) }
        : undefined,
      truth,
    });
    if (++done % 50 === 0) console.error(`  ${done}/${raw.length}`);
  });
  await lsp.shutdown();
  const kept = trim(out, corpus.quota);
  const goplsVersion = execFileSync(gopls, ["version"], { env: tEnv }).toString().trim().split("\n")[0];
  const goVersion = execFileSync(go, ["env", "GOVERSION"], { env: tEnv, cwd: root }).toString().trim();
  fs.mkdirSync(path.dirname(corpus.truthFile), { recursive: true });
  // One site per line: reviewable diffs without a 1 MB pretty-printed file.
  const head = { schema: 1, corpus: corpus.name, root: corpus.root, goVersion, gopls: goplsVersion,
    generatedAt: new Date().toISOString().slice(0, 10) };
  const body = JSON.stringify(head).slice(0, -1) + ',"sites":[\n' + kept.map((s) => JSON.stringify(s)).join(",\n") + "\n]}\n";
  fs.writeFileSync(corpus.truthFile, body);
  console.error(`  wrote ${kept.length} sites -> ${path.relative(repoRoot, corpus.truthFile)}`);
}

/** Drop sites gopls could not answer and cap the oversampled implementation categories. */
function trim(sites, quota) {
  const sorted = sites.sort((a, b) => (a.category + a.id).localeCompare(b.category + b.id));
  const perCat = {};
  return sorted.filter((s) => {
    const t = s.truth;
    if (t.error && !t.definition && !t.implementation && !t.references) return false;
    if (s.queries.includes("definition") && !(t.definition?.length > 0)) return false;
    if (s.queries.includes("implementation")) {
      if (!(t.implementation?.length > 0)) return false;
      perCat[s.category] = (perCat[s.category] ?? 0) + 1;
      if (perCat[s.category] > quota) return false;
    }
    return true;
  });
}
