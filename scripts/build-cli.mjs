#!/usr/bin/env node
/**
 * Builds the bundled `lume` command before `tauri build`.
 *
 * The command is a small Rust binary (src-tauri/lume-cli) shipped as
 * `bin/lume.exe` beside the app; the installer adds its folder to PATH so a
 * terminal can run `lume <path>`. tauri-build copies bundle resources while
 * the app compiles, so the binary has to exist first: this script is
 * build.beforeBuildCommand. It is a no-op off Windows (macOS ships the shell
 * script in resources/bin/lume instead).
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
if (process.platform !== "win32") {
  console.log("build-cli: not Windows, the bundled lume command is skipped");
  process.exit(0);
}

const tauriDir = path.join(root, "src-tauri");
const cargo = process.env.CARGO ?? "cargo";
const build = spawnSync(cargo, ["build", "--release", "--locked", "-p", "lume-cli"], {
  cwd: tauriDir,
  stdio: "inherit",
});
if (build.error) {
  console.error("build-cli: could not run cargo:", build.error.message);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

// The bundle resource is the directory src-tauri/bin (installed as bin/); a
// tracked .gitignore keeps the staged executable out of git.
const staging = path.join(tauriDir, "bin");
const built = path.join(tauriDir, "target", "release", "lume-cli.exe");
mkdirSync(staging, { recursive: true });
cpSync(built, path.join(staging, "lume.exe"));
console.log("build-cli: staged", path.relative(root, path.join(staging, "lume.exe")));
