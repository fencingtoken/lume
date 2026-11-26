// Client of src-tauri/examples/go_nav_cli (JSON lines over stdio).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { repoRoot } from "./common.mjs";

// The newer of the release and debug builds (debug when neither exists).
export const defaultCliPath = ["release", "debug"]
  .map((profile) => path.join(repoRoot, `src-tauri/target/${profile}/examples/go_nav_cli`))
  .filter((p) => fs.existsSync(p))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
  ?? path.join(repoRoot, "src-tauri/target/debug/examples/go_nav_cli");

export function startCli(cliPath, env) {
  if (!fs.existsSync(cliPath)) {
    throw new Error(
      `go_nav_cli not found at ${cliPath}. Build it with:\n  cargo build --example go_nav_cli --manifest-path src-tauri/Cargo.toml`,
    );
  }
  // Only the roots the native code would otherwise ask `go env` for.
  const childEnv = { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" };
  for (const key of ["GOROOT", "GOMODCACHE", "GOPATH", "GOOS", "GOARCH"]) if (env[key]) childEnv[key] = env[key];
  const child = spawn(cliPath, [], { stdio: ["pipe", "pipe", "inherit"], env: childEnv });
  const pending = new Map();
  let nextId = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    entry.resolve(message);
  });
  child.on("exit", (code) => {
    for (const entry of pending.values()) entry.reject(new Error(`go_nav_cli exited (${code})`));
    pending.clear();
  });
  const stats = { calls: 0, nativeUs: 0, byCmd: {} };
  return {
    stats,
    /** Resolves with the command's value; rejects with its error string. */
    async call(cmd, args) {
      const id = nextId++;
      const message = await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, cmd, args }) + "\n");
      });
      stats.calls++;
      stats.nativeUs += message.us ?? 0;
      stats.byCmd[cmd] = (stats.byCmd[cmd] ?? 0) + 1;
      if (message.error !== undefined) throw new Error(message.error);
      return message.ok;
    },
    close() {
      child.stdin.end();
      return new Promise((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.on("exit", resolve);
      });
    },
  };
}
