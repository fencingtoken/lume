#!/usr/bin/env node
/**
 * Write latest.json for tauri-plugin-updater from the signed release assets.
 *
 *   node scripts/updater-manifest.mjs --dir release --tag v0.2.0 \
 *     --repo fencingtoken/lume --notes-file release/update-notes.md \
 *     --require darwin-aarch64[,windows-x86_64] --out release/latest.json
 *
 * Platforms come from the files in --dir:
 *   Lume-<version>-<arm64|x86_64>.app.tar.gz + .sig  -> darwin-aarch64 / darwin-x86_64
 *   Lume-<version>-x64-setup.exe + .sig              -> windows-x86_64 (NSIS)
 * Every --require platform must be present with a non-empty signature, and
 * every asset must carry the tag's version; otherwise nothing is written and
 * the exit code is 1, so a release never publishes a manifest it cannot honour.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PATTERNS = [
  { re: /^Lume-(.+)-(arm64|aarch64)\.app\.tar\.gz$/, platform: "darwin-aarch64" },
  { re: /^Lume-(.+)-(x86_64|x64)\.app\.tar\.gz$/, platform: "darwin-x86_64" },
  { re: /^Lume-(.+)-x64-setup\.exe$/, platform: "windows-x86_64" },
];

/**
 * files: asset names in the release folder; readSig(name) returns the .sig
 * content or null. Returns { manifest, errors }.
 */
export function buildManifest({ files, readSig, tag, repo, notes, pubDate, require = [] }) {
  const version = tag.replace(/^v/, "");
  const errors = [];
  const platforms = {};
  for (const name of files) {
    const match = PATTERNS.map((p) => ({ p, m: p.re.exec(name) })).find((item) => item.m);
    if (!match) continue;
    const { platform } = match.p;
    if (match.m[1] !== version) {
      errors.push(name + ": version " + match.m[1] + " does not match tag " + tag);
      continue;
    }
    const signature = (readSig(name) ?? "").trim();
    if (!signature) {
      errors.push(name + ": missing or empty " + name + ".sig");
      continue;
    }
    if (platforms[platform]) {
      errors.push(platform + ": more than one asset (" + platforms[platform].url + ", " + name + ")");
      continue;
    }
    platforms[platform] = {
      signature,
      url: "https://github.com/" + repo + "/releases/download/" + encodeURIComponent(tag) + "/" + encodeURIComponent(name),
    };
  }
  for (const platform of require) {
    if (!platforms[platform]) errors.push(platform + ": required but no signed asset was found");
  }
  if (Object.keys(platforms).length === 0 && errors.length === 0) errors.push("no updater assets found");
  return {
    errors,
    manifest: { version, notes: (notes ?? "").trim(), pub_date: pubDate, platforms },
  };
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) throw new Error("unexpected argument " + key);
    args[key.slice(2)] = argv[index + 1];
    index += 1;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  for (const key of ["dir", "tag", "repo", "out"]) {
    if (!args[key]) throw new Error("--" + key + " is required");
  }
  const dir = args.dir;
  const files = fs.readdirSync(dir);
  const readSig = (name) => {
    const file = path.join(dir, name + ".sig");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  const notes = args["notes-file"] && fs.existsSync(args["notes-file"]) ? fs.readFileSync(args["notes-file"], "utf8") : "";
  const { manifest, errors } = buildManifest({
    files,
    readSig,
    tag: args.tag,
    repo: args.repo,
    notes,
    // RFC 3339 without milliseconds.
    pubDate: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    require: (args.require ?? "").split(",").filter(Boolean),
  });
  if (errors.length) {
    for (const error of errors) console.error("::error::latest.json: " + error);
    process.exit(1);
  }
  fs.writeFileSync(args.out, JSON.stringify(manifest, null, 2) + "\n");
  console.log("latest.json: " + manifest.version + " for " + Object.keys(manifest.platforms).join(", "));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
