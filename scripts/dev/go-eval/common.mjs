// Shared helpers of the Go navigation benchmark: corpus configuration and
// portable paths. Imported by both the offline truth generator and the
// runner; nothing here runs go or gopls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const evalDir = path.join(repoRoot, "tests/go-eval");
export const privateDir = path.join(evalDir, "private");

/** Public corpora (committed) followed by private ones (tests/go-eval/private/corpora.json). */
export function loadCorpora() {
  const read = (file, isPrivate) =>
    fs.existsSync(file)
      ? Object.entries(JSON.parse(fs.readFileSync(file, "utf8"))).map(([name, c]) => ({
          name,
          private: isPrivate,
          truthFile: path.join(isPrivate ? privateDir : evalDir, `${name}.truth.json`),
          ...c,
        }))
      : [];
  return [...read(path.join(evalDir, "corpora.json"), false), ...read(path.join(privateDir, "corpora.json"), true)];
}

/**
 * Machine-specific roots. Truth files store paths as ${GOROOT}/..., ${GOMODCACHE}/...
 * or ${CORPUS}/... so they survive a checkout on another machine. The runner
 * never asks the go command: set GOROOT and GOMODCACHE when the defaults miss.
 */
export function goEnv(corpus = {}) {
  const goVersion = corpus.goVersion;
  const home = os.homedir();
  const gorootCandidates = [
    process.env.LUME_EVAL_GOROOT,
    process.env.GOROOT,
    goVersion && path.join(home, ".goenv/versions", goVersion.replace(/^go/, "")),
    "/usr/local/go",
    "/opt/homebrew/opt/go/libexec",
  ].filter(Boolean);
  const goroot = gorootCandidates.find((dir) => fs.existsSync(path.join(dir, "src/builtin/builtin.go")));
  const gopath = process.env.GOPATH || path.join(home, "go");
  const modcacheCandidates = [
    process.env.LUME_EVAL_GOMODCACHE,
    process.env.GOMODCACHE,
    goVersion && path.join(home, "go", goVersion.replace(/^go/, ""), "pkg/mod"),
    path.join(gopath, "pkg/mod"),
  ].filter(Boolean);
  const gomodcache = modcacheCandidates.find((dir) => fs.existsSync(dir));
  if (corpus.toolchain && gomodcache) {
    // The corpus needs a newer go than goVersion: truth was generated with the
    // toolchain module from the cache, so that is the GOROOT its paths mean.
    const arch = process.arch === "x64" ? "amd64" : process.arch;
    const dir = path.join(gomodcache, `golang.org/toolchain@v0.0.1-${corpus.toolchain}.${process.platform}-${arch}`);
    // defaultGOROOT: the go on PATH, for run.mjs --goroot-default.
    return { GOROOT: fs.existsSync(dir) ? dir : undefined, defaultGOROOT: goroot, GOMODCACHE: gomodcache, GOPATH: gopath };
  }
  return { GOROOT: goroot, GOMODCACHE: gomodcache, GOPATH: gopath };
}

export function expandRoot(text, env) {
  return text.replace(/\$\{(GOROOT|GOMODCACHE)\}/g, (_, key) => env[key] ?? `\${${key}}`);
}

export function makePaths(corpusRoot, env) {
  const prefixes = [
    ["${CORPUS}", corpusRoot],
    ["${GOROOT}", env.GOROOT],
    ["${GOMODCACHE}", env.GOMODCACHE],
  ].filter(([, dir]) => dir);
  return {
    toPortable(abs) {
      // Longest matching root wins (the GOROOT corpus root is inside GOROOT).
      const hit = prefixes
        .filter(([, dir]) => abs === dir || abs.startsWith(dir + "/"))
        .sort((a, b) => b[1].length - a[1].length)[0];
      return hit ? hit[0] + abs.slice(hit[1].length) : abs;
    },
    fromPortable(portable) {
      for (const [key, dir] of prefixes) if (portable.startsWith(key)) return dir + portable.slice(key.length);
      return portable;
    },
  };
}

/** Byte offset/column of a site -> UTF-16 offset/column, as editors count. */
export function utf16Position(buffer, byteOffset, byteCol) {
  const lineStart = byteOffset - (byteCol - 1);
  return {
    utf16Offset: buffer.subarray(0, byteOffset).toString("utf8").length,
    utf16Col: buffer.subarray(lineStart, byteOffset).toString("utf8").length + 1,
  };
}

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [key, inline] = a.slice(2).split("=", 2);
      if (inline !== undefined) args[key] = inline;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) args[key] = argv[++i];
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}
