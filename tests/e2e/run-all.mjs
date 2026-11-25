// Runs the e2e scripts against one shared browser server with a small worker
// pool. Usage: node tests/e2e/run-all.mjs [--jobs N] [--shots] [filter...]
// Filters are substrings of script names ("git" runs every git script).
// Without LUME_URL a private vite dev server is started on a free port.
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

// Scripts that touch state shared by every context of one browser, keyed by
// that resource. Scripts with the same key never run at the same time; they
// still run alongside everything else.
const EXCLUSIVE = new Map([
  // Both copy text and read it back through navigator.clipboard, which is one
  // clipboard per browser process, not per context.
  ["e2e-edit.mjs", "clipboard"],
  ["e2e-json-tools.mjs", "clipboard"],
]);

const SCRIPT_TIMEOUT_MS = 300_000;

function parseArgs(argv) {
  const options = { jobs: 4, shots: false, filters: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--shots") options.shots = true;
    else if (arg === "--jobs" || arg === "-j") options.jobs = Number(argv[++index]);
    else if (arg.startsWith("--jobs=")) options.jobs = Number(arg.slice(7));
    else if (arg.startsWith("-")) throw new Error("unknown flag " + arg);
    else options.filters.push(arg);
  }
  if (!Number.isInteger(options.jobs) || options.jobs < 1) throw new Error("--jobs needs a positive integer");
  return options;
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function startVite() {
  const port = await freePort();
  const url = "http://127.0.0.1:" + port;
  const vite = spawn(join(root, "node_modules/.bin/vite"), ["--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  vite.stdout.on("data", (chunk) => (log += chunk));
  vite.stderr.on("data", (chunk) => (log += chunk));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (vite.exitCode !== null) throw new Error("vite exited early:\n" + log);
    try {
      const response = await fetch(url + "/");
      if (response.ok) return { url, stop: () => vite.kill() };
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  vite.kill();
  throw new Error("vite did not answer within 60 s:\n" + log);
}

// One Chromium for the whole run; scripts attach over its websocket and open
// their own contexts. A crashed server is replaced before the next script.
class BrowserServer {
  constructor() {
    this.server = null;
    this.alive = false;
    this.restarts = 0;
  }

  // Workers call this concurrently; share one launch instead of racing.
  ensure() {
    if (!this.pending) this.pending = this.launch().finally(() => (this.pending = null));
    return this.pending;
  }

  async launch() {
    if (this.server && this.alive) return this.server.wsEndpoint();
    if (this.server) this.restarts += 1;
    this.server = await chromium.launchServer();
    this.alive = true;
    const current = this.server;
    current.process().once("exit", () => {
      if (this.server === current) this.alive = false;
    });
    return current.wsEndpoint();
  }

  async close() {
    const current = this.server;
    this.server = null;
    if (current) await current.close().catch(() => {});
  }
}

// A fresh vite pre-bundles dependencies on first request and may reload the
// page when it discovers more; visit the heavy scenes once so no script pays
// for (or gets reloaded by) that.
const WARM_SCENES = ["docs", "code", "diff", "pdf", "docx", "xlsx", "pptx", "zip", "terminal"];

async function warmUp(ws, url) {
  const client = await chromium.connect(ws);
  try {
    const page = await client.newPage();
    for (const scene of WARM_SCENES) {
      await page.goto(url + "/?scene=" + scene, { waitUntil: "networkidle", timeout: 60_000 }).catch(() => {});
    }
  } finally {
    await client.close();
  }
}

function runScript(script, env, logDir) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(process.execPath, [join(here, script)], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => {
      output += "\n[run-all] killed after " + SCRIPT_TIMEOUT_MS / 1000 + " s\n";
      child.kill("SIGKILL");
    }, SCRIPT_TIMEOUT_MS);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const log = join(logDir, script.replace(/\.mjs$/, ".log"));
      writeFileSync(log, output);
      const fails = output.split("\n").filter((line) => line.startsWith("FAIL "));
      const passes = output.split("\n").filter((line) => line.startsWith("PASS ")).length;
      done({ script, ok: code === 0, code: code ?? signal, seconds: (Date.now() - started) / 1000, passes, fails, log, output });
    });
  });
}

// Longest-first scheduling from the previous run's timings keeps the slowest
// script from starting last and stretching the wall time.
async function runPool(scripts, jobs, makeEnv, logDir, timings, onDone) {
  const queue = scripts.slice().sort((left, right) => (timings[right] ?? 60) - (timings[left] ?? 60));
  const busy = new Set();
  const results = [];
  const waiters = [];
  async function worker() {
    while (queue.length) {
      const index = queue.findIndex((script) => !busy.has(EXCLUSIVE.get(script)));
      if (index < 0) {
        // Every queued script waits on a resource another worker holds.
        await new Promise((done) => waiters.push(done));
        continue;
      }
      const [script] = queue.splice(index, 1);
      const resource = EXCLUSIVE.get(script);
      if (resource) busy.add(resource);
      const result = await runScript(script, await makeEnv(), logDir);
      if (resource) busy.delete(resource);
      for (const done of waiters.splice(0)) done();
      results.push(result);
      onDone(result);
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, scripts.length) }, worker));
  return results;
}

function printTable(results, wall) {
  const width = Math.max(6, ...results.map((result) => result.script.length));
  console.log("\n" + "script".padEnd(width) + "  status  seconds");
  for (const result of results) {
    const status = result.ok ? "PASS" : "FAIL";
    console.log(result.script.padEnd(width) + "  " + status.padEnd(6) + "  " + result.seconds.toFixed(1).padStart(7));
  }
  const failed = results.filter((result) => !result.ok).length;
  console.log("\n" + (results.length - failed) + " passed, " + failed + " failed, wall " + wall.toFixed(1) + " s");
}

const options = parseArgs(process.argv.slice(2));
const all = readdirSync(here).filter((name) => /^e2e.*\.mjs$/.test(name)).sort();
const scripts = options.filters.length ? all.filter((name) => options.filters.some((filter) => name.includes(filter))) : all;
if (!scripts.length) {
  console.error("no e2e script matches " + options.filters.join(", "));
  process.exit(2);
}

const logDir = join(tmpdir(), "lume-e2e-logs");
mkdirSync(logDir, { recursive: true });
if (options.shots) mkdirSync(join(root, ".screenshots"), { recursive: true });

const started = Date.now();
const vite = process.env.LUME_URL ? null : await startVite();
const url = process.env.LUME_URL ?? vite.url;
const browser = new BrowserServer();
let exitCode = 1;

async function cleanup() {
  await browser.close();
  vite?.stop();
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    cleanup().finally(() => process.exit(130));
  });
}

try {
  console.log("e2e: " + scripts.length + " scripts against " + url + ", " + options.jobs + " jobs" + (options.shots ? ", screenshots on" : ""));
  const makeEnv = async () => ({
    ...process.env,
    LUME_URL: url,
    LUME_E2E_WS: await browser.ensure(),
    LUME_E2E_SHOTS: options.shots ? "1" : "0",
  });
  const report = (result) => {
    console.log((result.ok ? "PASS " : "FAIL ") + result.script + " (" + result.seconds.toFixed(1) + " s)");
    if (!result.ok) {
      for (const line of result.fails.slice(0, 8)) console.log("    " + line);
      if (!result.fails.length) console.log("    " + result.output.trim().split("\n").slice(-6).join("\n    "));
      console.log("    log: " + result.log);
    }
  };
  if (vite) {
    const warmStarted = Date.now();
    await warmUp(await browser.ensure(), url);
    console.log("vite warmed up in " + ((Date.now() - warmStarted) / 1000).toFixed(1) + " s");
  }
  const timingsFile = join(logDir, "timings.json");
  let timings = {};
  try {
    timings = JSON.parse(readFileSync(timingsFile, "utf8"));
  } catch {
    // First run: fall back to alphabetical order with equal weights.
  }
  const results = await runPool(scripts, options.jobs, makeEnv, logDir, timings, report);
  for (const result of results) timings[result.script] = Math.round(result.seconds);
  writeFileSync(timingsFile, JSON.stringify(timings, null, 2));
  results.sort((left, right) => left.script.localeCompare(right.script));
  printTable(results, (Date.now() - started) / 1000);
  if (browser.restarts) console.log("browser server restarted " + browser.restarts + " time(s)");
  exitCode = results.every((result) => result.ok) ? 0 : 1;
} finally {
  await cleanup();
}
process.exit(exitCode);
