#!/usr/bin/env node
// Run a command, stream its output, and turn its failures into GitHub
// Actions error annotations. Annotations are readable without signing in
// (check-run annotations API), while raw job logs are not; that is the only
// way to debug the Windows job from outside the runner.
//
// Usage: node .github/scripts/annotate.mjs [--root <dir>] -- <command> [args...]
//   --root  directory the command's file paths are relative to (repo-relative),
//           e.g. src-tauri for cargo run there.
//
// On a non-zero exit it prints at most 8 targeted annotations (compiler
// errors, test panics), one with the failed test names and one with the tail
// of the output, so a single step stays under GitHub's 10-error limit.

import { spawn } from "node:child_process";
import path from "node:path";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 0 || sep === argv.length - 1) {
  console.error("usage: annotate.mjs [--root <dir>] -- <command> [args...]");
  process.exit(2);
}
const options = argv.slice(0, sep);
const rootIndex = options.indexOf("--root");
const root = rootIndex >= 0 ? options[rootIndex + 1] : ".";
const [command, ...args] = argv.slice(sep + 1);

const TAIL_LINES = 80;
// Per step: 5 located errors + 3 panic digests + failed tests + tail = 10,
// GitHub's limit of error annotations per step.
const TARGETED_LIMIT = 5;
const DIGESTS = 3;
const DIGEST_LINES = 60;
const lines = [];
let pending = { stdout: "", stderr: "" };

function collect(stream, chunk) {
  const text = pending[stream] + chunk.toString("utf8");
  const parts = text.split(/\r?\n/);
  pending[stream] = parts.pop() ?? "";
  for (const line of parts) {
    lines.push(line);
    if (lines.length > 20000) lines.splice(0, 10000);
  }
}

// Escaping rules of workflow commands.
const escapeData = (value) =>
  value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (value) => escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");

function repoPath(file) {
  const normalized = file.replace(/\\/g, "/");
  if (path.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)) {
    const relative = path.relative(process.cwd(), normalized).replace(/\\/g, "/");
    return path.posix.join(root, relative);
  }
  return path.posix.join(root, normalized);
}

function annotate({ file, line, col, title, message }) {
  const props = [];
  if (file) props.push(`file=${escapeProperty(repoPath(file))}`);
  if (line) props.push(`line=${line}`);
  if (col) props.push(`col=${col}`);
  if (title) props.push(`title=${escapeProperty(title)}`);
  const head = props.length ? `::error ${props.join(",")}::` : "::error::";
  process.stdout.write(`${head}${escapeData(message)}\n`);
}

function report(code) {
  const targeted = [];
  const failedTests = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\x1b\[[0-9;]*m/g, "");
    // cargo --message-format=short: "src/x.rs:12:5: error[E0433]: ..."
    let match = /^(.+?\.rs):(\d+):(\d+): (error(?:\[\w+\])?: .*)$/.exec(line);
    if (match) {
      const key = line;
      if (!seen.has(key)) {
        seen.add(key);
        targeted.push({ file: match[1], line: match[2], col: match[3], title: "rustc", message: match[4] });
      }
      continue;
    }
    // Test panic: "thread 'a::b' (123) panicked at src/x.rs:10:5:" + message lines.
    match = /^thread '([^']+)'.* panicked at (.+?):(\d+):(\d+):$/.exec(line);
    if (match) {
      const message = [];
      for (let j = i + 1; j < lines.length && j <= i + 12; j += 1) {
        if (/^(note: |stack backtrace:|\s*$|---- |thread ')/.test(lines[j])) break;
        message.push(lines[j]);
      }
      targeted.push({
        file: match[2],
        line: match[3],
        col: match[4],
        title: `panic in ${match[1]}`,
        message: message.join("\n") || "panicked",
      });
      continue;
    }
    match = /^test (\S+) \.\.\. FAILED$/.exec(line);
    if (match) failedTests.push(match[1]);
  }
  for (const item of targeted.slice(0, TARGETED_LIMIT)) annotate(item);
  // The rest, one line each, packed into a few digest annotations.
  const rest = targeted.slice(TARGETED_LIMIT).map((item) => {
    const where = item.file ? `${repoPath(item.file)}:${item.line}` : "";
    const first = item.message.split("\n").slice(0, 3).join(" | ").slice(0, 400);
    return `${item.title} @ ${where}: ${first}`;
  });
  for (let chunk = 0; chunk < DIGESTS && chunk * DIGEST_LINES < rest.length; chunk += 1) {
    const part = rest.slice(chunk * DIGEST_LINES, (chunk + 1) * DIGEST_LINES);
    annotate({ title: `more errors (${chunk * DIGEST_LINES + 1}-${chunk * DIGEST_LINES + part.length} of ${rest.length})`, message: part.join("\n") });
  }
  if (failedTests.length) {
    annotate({ title: `${failedTests.length} failed tests`, message: failedTests.join("\n") });
  }
  const tail = lines.slice(-TAIL_LINES).join("\n");
  const shown = [command, ...args].join(" ");
  const label = shown.length > 60 ? `${shown.slice(0, 57)}...` : shown;
  annotate({ title: `exit ${code}: ${label} (last ${TAIL_LINES} lines)`, message: tail });
}

const child = spawn(command, args, {
  stdio: ["inherit", "pipe", "pipe"],
  // pnpm and npx are .cmd shims on Windows.
  shell: process.platform === "win32",
});
child.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
  collect("stdout", chunk);
});
child.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
  collect("stderr", chunk);
});
child.on("error", (error) => {
  annotate({ title: "spawn failed", message: `${command}: ${error.message}` });
  process.exit(1);
});
child.on("close", (code, signal) => {
  for (const rest of Object.values(pending)) if (rest) lines.push(rest);
  const status = code ?? (signal ? 1 : 0);
  if (status !== 0) report(signal ? `signal ${signal}` : status);
  process.exit(status);
});
