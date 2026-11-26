#!/usr/bin/env node
// Go navigation accuracy benchmark runner. Reads committed truth
// (tests/go-eval/*.truth.json, plus tests/go-eval/private/ when present) and
// scores an adapter on every site. Never runs go or gopls.
//
//   cargo build --release --example go_nav_cli --manifest-path src-tauri/Cargo.toml
//   node scripts/dev/go-eval/run.mjs [--native definition=go_definition,...]
//        [--corpus goroot,eino] [--public] [--goroot-default | --app-env] [--category field,local] [--limit N]
//        [--out /tmp/go-eval/results] [--summary FILE.md] [--cli PATH]
import fs from "node:fs";
import path from "node:path";
import { createAdapter } from "./adapters.mjs";
import { defaultCliPath, startCli } from "./cli-client.mjs";
import { expandRoot, goEnv, loadCorpora, makePaths, parseArgs, repoRoot } from "./common.mjs";
import { aggregate, scoreDefinition, scoreHover, scoreSet, table } from "./score.mjs";

const args = parseArgs(process.argv.slice(2));
process.chdir(repoRoot);

const adapter = createAdapter(args.adapter ?? "native", args);
const wanted = args.corpus ? String(args.corpus).split(",") : null;
const categories = args.category ? new Set(String(args.category).split(",")) : null;
const corpora = loadCorpora().filter(
  (c) => fs.existsSync(c.truthFile) && (!wanted || wanted.includes(c.name)) && (!args.public || !c.private),
);
const outDir = path.resolve(args.out ?? "/tmp/go-eval/results");
fs.mkdirSync(outDir, { recursive: true });

const rows = [];
let stale = 0;
for (const corpus of corpora) {
  const truthDoc = JSON.parse(fs.readFileSync(corpus.truthFile, "utf8"));
  const env = goEnv(corpus);
  const root = expandRoot(corpus.root, env);
  const paths = makePaths(root, env);
  const version = env.GOROOT && fs.existsSync(path.join(env.GOROOT, "VERSION"))
    ? fs.readFileSync(path.join(env.GOROOT, "VERSION"), "utf8").split("\n")[0]
    : "?";
  if (version !== truthDoc.goVersion) {
    console.error(`warning: GOROOT ${env.GOROOT} is ${version}, truth was made with ${truthDoc.goVersion}; std sites may be stale`);
  }
  // env maps truth paths. What the CLI sees: by default env itself (a corpus
  // with a toolchain gets that toolchain as GOROOT); --goroot-default passes
  // the default GOROOT instead, so modules.rs must select the toolchain from
  // go.mod itself; --app-env passes no go env at all, so GOROOT, GOPATH and
  // GOMODCACHE come from types::file_only_env like an app started from the Dock.
  const cliEnv = args["app-env"] ? {}
    : args["goroot-default"] ? { ...env, GOROOT: env.defaultGOROOT ?? env.GOROOT }
    : env;
  const cli = startCli(args.cli ?? defaultCliPath, cliEnv);
  const session = await adapter.open({ cli, root, env });
  const texts = new Map();
  let sites = truthDoc.sites.filter((s) => !categories || categories.has(s.category));
  if (args.limit) sites = sites.slice(0, Number(args.limit));
  const started = Date.now();
  for (const site of sites) {
    const file = paths.fromPortable(site.file);
    if (!texts.has(file)) texts.set(file, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
    const text = texts.get(file);
    if (text === null || text.slice(site.utf16Offset, site.utf16Offset + site.name.length) !== site.name) {
      stale++;
      continue;
    }
    const req = { path: file, text, offset: site.utf16Offset, byteOffset: site.byteOffset, line: site.line, col: site.col, workspaceRoot: root };
    const truthLocs = (list) => (list ?? []).map((t) => ({ ...t, path: paths.fromPortable(t.file) }));
    const base = { corpus: corpus.name, category: site.category, id: site.id };
    for (const query of [...site.queries, ...(site.queries.includes("definition") ? ["hover"] : [])]) {
      if (!session[query]) {
        rows.push({ ...base, query, outcome: "unsupported" });
        continue;
      }
      const t0 = performance.now();
      let result;
      try {
        result = await session[query](req);
      } catch (error) {
        rows.push({ ...base, query, outcome: "error", error: String(error?.message ?? error), ms: performance.now() - t0 });
        continue;
      }
      const ms = performance.now() - t0;
      const score =
        query === "definition" ? scoreDefinition(result, truthLocs(site.truth.definition))
        : query === "hover" ? scoreHover(result, site.truth.hover)
        : scoreSet(result, truthLocs(site.truth[query]), req);
      const first = result?.locations?.[0];
      rows.push({ ...base, query, ms, ...score, got: first ? `${paths.toPortable(first.path)}:${first.line}:${first.column}` : query === "hover" ? result?.signature : score.got });
    }
  }
  console.error(`${corpus.name}: ${sites.length} sites in ${((Date.now() - started) / 1000).toFixed(1)} s, ${cli.stats.calls} native calls`);
  await cli.close();
}

const byQuery = (q) => rows.filter((r) => r.query === q);
let report = `## Go navigation benchmark: ${adapter.name}\n\n`;
report += `Corpora: ${corpora.map((c) => c.name).join(", ")}. Sites with stale truth skipped: ${stale}.\n\n`;
report += table("Definition by corpus", aggregate(byQuery("definition"), (r) => r.corpus));
report += "\n" + table("Definition by category (all corpora)", aggregate(byQuery("definition"), (r) => r.category));
report += "\n" + table("Hover by corpus (signature agreement)", aggregate(byQuery("hover"), (r) => r.corpus));
for (const q of ["implementation", "references"]) {
  report += "\n" + table(`${q[0].toUpperCase() + q.slice(1)} by category`, aggregate(byQuery(q), (r) => r.category));
}
const all = aggregate(byQuery("definition"), () => "all")[0];
if (all) report += `\nDefinition overall: ${all.exactPct}% exact, ${all.hitPct}% hit (exact+approx), column agrees on ${all.colExact}/${all.exact} exact hits.\n`;
const tag = adapter.name.replace(/[^a-z0-9-]+/gi, "_");
fs.writeFileSync(path.join(outDir, `${tag}.rows.json`), JSON.stringify(rows, null, 1));
fs.writeFileSync(path.join(outDir, `${tag}.md`), report);
if (args.summary) fs.writeFileSync(path.resolve(String(args.summary)), report);
console.log(report);
console.error(`per-site rows: ${path.join(outDir, `${tag}.rows.json`)}`);
