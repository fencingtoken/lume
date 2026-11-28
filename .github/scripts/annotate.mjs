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
// Per step: 3 located errors + 5 digests + failed tests + tail = 10, GitHub's
// limit of error annotations per step. GitHub cuts a message at about 4 KB.
const TARGETED_LIMIT = 3;
const DIGESTS = 5;
const MESSAGE_BYTES = 3900;
const LINE_CHARS = 360;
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

// Drop what repeats in every line: runner temp folders, Rust's assertion
// boilerplate, doubled escape backslashes.
function shorten(text) {
  return text
    .replace(/[A-Za-z]:(\\\\|\\|\/)+Users(\\\\|\\|\/)+[^\\/]+(\\\\|\\|\/)+AppData(\\\\|\\|\/)+Local(\\\\|\\|\/)+Temp/gi, "$TMP")
    .replace(/assertion `left == right` failed/g, "left!=right")
    .replace(/\\\\/g, "\\")
    .replace(/\s+\|\s+/g, " | ");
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
    const first = shorten(item.message.split("\n").slice(0, 4).join(" | "));
    return `${item.title.replace(/^panic in /, "")} @ ${where}: ${first}`.slice(0, LINE_CHARS);
  });
  const chunks = [];
  for (const line of rest) {
    const last = chunks[chunks.length - 1];
    if (last && last.join("\n").length + line.length + 1 <= MESSAGE_BYTES) last.push(line);
    else chunks.push([line]);
  }
  let done = 0;
  for (const part of chunks.slice(0, DIGESTS)) {
    annotate({ title: `more errors (${done + 1}-${done + part.length} of ${rest.length})`, message: part.join("\n") });
    done += part.length;
  }
  if (failedTests.length) {
    annotate({ title: `${failedTests.length} failed tests`, message: failedTests.join("\n") });
  }
  const tail = lines.slice(-TAIL_LINES).join("\n").slice(-MESSAGE_BYTES);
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
  else {
    // Passing runs: surface cargo's totals ("test result: ok. 350 passed; ...").
    const totals = lines.filter((line) => /^test result: /.test(line));
    if (totals.length) process.stdout.write(`::notice title=${escapeProperty(command)} totals::${escapeData(totals.join("\n"))}\n`);
  }
  process.exit(status);
});
