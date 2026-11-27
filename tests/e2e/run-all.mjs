// Runs the e2e scripts against one shared browser server with a small worker
// pool. Usage:
//   node tests/e2e/run-all.mjs [--jobs N] [--shots] [--grep NAME] [filter...]
// A filter selects a script by exact name ("e2e-edit" selects e2e-edit.mjs,
// never e2e-editor-habits.mjs; the e2e- prefix and .mjs suffix are optional) or
// a suite by case-insensitive substring ("word-highlight" runs only that suite
// of e2e-code.mjs, through LUME_E2E_GREP). --grep passes LUME_E2E_GREP to every
// selected script as is.
// Browser: LUME_E2E_CHANNEL=chrome uses the system Google Chrome; without it the
// bundled Chromium is used if installed, else Chrome (harness launchOptions).
// LUME_E2E_BROWSER=webkit runs everything in Playwright's WebKit instead.
// Without LUME_URL a private vite dev server is started on LUME_E2E_PORT (or a
// free port) with its own dependency cache and no file watching (see startVite).
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { browserName, browserType, launchOptions } from "./harness.mjs";
import { E2E_DIST, buildE2E } from "../../scripts/build-e2e.mjs";
import { startDistServer } from "./serve-dist.mjs";

/* ------------------------------------------------------------------ */
/* Tiers                                                              */
/* ------------------------------------------------------------------ */
// fast    — key paths only (~30 s wall on an idle machine), prod bundle,
//           instant motion, 0-5 ms mock latency, one page per worker slot.
// full    — every suite, same speedups; default.
// release — the strict settings: vite dev server, real motion durations,
//           fixed 25 ms mock latency, a fresh page per case.
// Every preset can be overridden for a one-off experiment:
//   LUME_E2E_MODE=dev|prod LUME_E2E_MOTION=real|instant
//   LUME_E2E_REUSE=0|1 LUME_E2E_MOCK_DELAY=<ms>
const TIERS = {
  fast: { mode: "prod", motion: "instant", mockDelay: null, reuse: true, jobs: 4, shuffle: true },
  full: { mode: "prod", motion: "instant", mockDelay: null, reuse: true, jobs: 4, shuffle: true },
  release: { mode: "dev", motion: "real", mockDelay: 25, reuse: false, jobs: 3, shuffle: false },
};
const TIER = process.env.LUME_E2E_TIER || "full";
if (!TIERS[TIER]) throw new Error("LUME_E2E_TIER must be fast, full or release, got " + TIER);

// Suites that assert real motion: they keep the real --motion-* durations and
// are never run on a reused page mid-suite unless they ask for it.
const MOTION_SCRIPTS = new Set([
  "e2e-motion-check.mjs",
  "e2e-reduced-motion.mjs",
  "e2e-tree-motion.mjs",
  "e2e-tab-motion.mjs",
  "e2e-change-highlight.mjs",
]);

// Key paths: open a file, switch tabs, edit and save, stage in git, render
// Markdown, jump to a definition. Selected by script name or by suite name
// (the same syntax as the CLI filters). The list also carries the regression
// suites for bug classes the strict tier guards, so a fast run can catch a
// reverted fix instead of only running the happy path:
//   smoke                          open a file, switch a tab, restore a session
//   e2e-edit                       edit / save / conflict / draft recovery
//   e2e-git-write                  stage, commit, discard
//   md-sanitize, md-codelines      Markdown render + code-line mapping
//   md-split                       split preview/editor sync (WebKit line-1 bug)
//   md-images                      pasted/dropped assets (same-second suffix bug)
//   theme-system                   theme switch + crossfade
//   go-ui                          Go definition/hover/implementation UI
// extras and the remaining suites stay in full; see tests/e2e/README.md for why.
// Includes the regression suites for the bug classes the strict tier guards
// (same-second paste names, theme crossfade, WebKit split locate): a fast run
// that cannot catch a deliberately reverted fix is not a smaller gate, it is
// a weaker one. extras is left out on purpose; smoke covers open/switch.
const FAST_FILTERS = [
  "smoke",
  "e2e-edit",
  "e2e-git-write",
  "md-sanitize",
  "md-codelines",
  "md-split",
  "md-images",
  "theme-system",
  "go-ui",
];

// Page reuse (one page per worker slot, in-page reset between suites) is
// opt-in per script: a merged script that builds every suite from a fresh
// page and never assumes a virgin one. It is paid for one page load per suite
// and verified script by script; anything else keeps the fresh-page semantics
// the strict tier gives it.
const REUSE_SCRIPTS = new Set(["e2e-code.mjs"]);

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
  // Frame-timing checks (per-frame positions, glide budgets, frozen frames)
  // that are sensitive to another frame-heavy script on the same browser
  // process. They still run alongside everything else.
  ["e2e-motion-check.mjs", "frames"],
  ["e2e-change-highlight.mjs", "frames"],
]);

// Scripts that assert a wall-clock budget for synchronous work (md-live: one
// keystroke in a 20k-line document under 10 ms at p95). The renderers of the
// other scripts share the CPU and set that number, so these run alone.
// tab-motion and tree-motion assert glide/exit budgets in milliseconds
// (e.g. the strip settles within 200 ms) for the same reason.
const SOLO = new Set(["e2e-md-live.mjs", "e2e-tab-motion.mjs", "e2e-tree-motion.mjs"]);

const SCRIPT_TIMEOUT_MS = 300_000;

function parseArgs(argv) {
  const options = { jobs: 4, shots: false, grep: null, filters: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--shots") options.shots = true;
    else if (arg === "--jobs" || arg === "-j") options.jobs = Number(argv[++index]);
    else if (arg.startsWith("--jobs=")) options.jobs = Number(arg.slice(7));
    else if (arg === "--grep") options.grep = argv[++index];
    else if (arg.startsWith("--grep=")) options.grep = arg.slice(7);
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

// The private server runs the checkout's vite config with two differences:
// - its own dependency cache under the OS temp dir (one per engine), so it
//   never rebuilds node_modules/.vite under a teammate's dev server (that
//   answers them with 504 Outdated Optimize Dep). The directory still ends in
//   .vite, so dep URLs keep the /.vite/deps/ shape some scripts look up;
// - no file watcher and no HMR, so edits made while the suite runs cannot
//   reload a page in the middle of a test. Each run starts a fresh server.
async function startVite() {
  const port = Number(process.env.LUME_E2E_PORT) || (await freePort());
  const { createServer: createViteServer } = await import("vite");
  // realpath: on macOS the temp dir sits behind the /var -> /private/var link,
  // and vite checks fs.allow against resolved paths.
  mkdirSync(join(tmpdir(), "lume-e2e-vite-" + browserName), { recursive: true });
  const cacheDir = join(realpathSync(tmpdir()), "lume-e2e-vite-" + browserName, ".vite");
  const server = await createViteServer({
    root,
    configFile: join(root, "vite.config.ts"),
    cacheDir,
    logLevel: "warn",
    clearScreen: false,
    // node_modules may be a link into another checkout (a snapshot copy);
    // allow its real path too. In a normal checkout it is inside root.
    server: {
      port,
      strictPort: true,
      host: "127.0.0.1",
      watch: null,
      hmr: false,
      fs: { allow: [root, realpathSync(root), realpathSync(join(root, "node_modules")), cacheDir] },
    },
  });
  await server.listen();
  return { url: "http://127.0.0.1:" + port, stop: () => server.close() };
}

// LUME_E2E_MODE=prod: one test build (mock backend kept, no dev-server
// transforms, no HMR) served as static files on a random port. A page load
// drops from ~0.4-1.4 s of module work to ~0.2 s; the build is reused while
// its inputs are unchanged (scripts/build-e2e.mjs).
async function startProd() {
  const build = await buildE2E();
  const server = await startDistServer(E2E_DIST);
  return { url: server.url, stop: () => server.stop(), build };
}

// One browser for the whole run; scripts attach over its websocket and open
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
    this.server = await browserType.launchServer(launchOptions());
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
// page when it discovers more; visit every scene the scripts use once, a few
// at a time, so no script pays for (or gets reloaded by) that. networkidle is
// right here: the point is to have every lazy chunk requested.
const WARM_SCENES = [
  "docs", "code", "diff", "commit", "compare", "patch", "pdf", "docx", "pptx", "xlsx", "zip",
  "html", "notebook", "audio", "video", "search", "multiroot", "welcome", "terminal",
];
const WARM_PAGES = 4;

async function warmUp(ws, url) {
  const client = await browserType.connect(ws);
  try {
    const queue = WARM_SCENES.slice();
    await Promise.all(
      Array.from({ length: WARM_PAGES }, async () => {
        const page = await client.newPage();
        while (queue.length) {
          const scene = queue.shift();
          await page.goto(url + "/?scene=" + scene, { waitUntil: "networkidle", timeout: 60_000 }).catch(() => {});
        }
      }),
    );
  } finally {
    await client.close();
  }
}

function runScript(job, env, logDir) {
  const { script, grep } = job;
  return new Promise((done) => {
    const started = Date.now();
    const childEnv = {
      ...env,
      ...(grep ? { LUME_E2E_GREP: grep } : {}),
      LUME_E2E_MOTION: MOTION_SCRIPTS.has(script) ? "real" : env.LUME_E2E_MOTION,
      // Page reuse only pays off inside a merged script; a single-suite script
      // has one page anyway and keeps its own close() semantics.
      LUME_E2E_REUSE:
        env.LUME_E2E_REUSE === "1" && REUSE_SCRIPTS.has(script) && suitesOf(script).length > 1 ? "1" : "0",
      LUME_E2E_STATS: "1",
    };
    const child = spawn(process.execPath, [join(here, script)], { cwd: root, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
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
      const lines = output.split("\n");
      const fails = lines.filter((line) => line.startsWith("FAIL "));
      const passes = lines.filter((line) => line.startsWith("PASS ")).length;
      const statsLine = lines.find((line) => line.startsWith("STATS "));
      let stats = null;
      if (statsLine) {
        try {
          stats = JSON.parse(statsLine.slice(6));
        } catch {
          stats = null;
        }
      }
      done({ script, grep, ok: code === 0, code: code ?? signal, seconds: (Date.now() - started) / 1000, passes, fails, log, output, stats });
    });
  });
}

// Longest-first scheduling from the previous run's timings keeps the slowest
// script from starting last and stretching the wall time.
async function runPool(jobs, workers, makeEnv, logDir, timings, onDone, orderByTimings) {
  // Longest-first scheduling shortens the tail; a shuffled tier keeps the
  // seeded order so a failure reproduces with the same seed.
  const queue = orderByTimings
    ? jobs.slice().sort((left, right) => (timings[right.script] ?? 60) - (timings[left.script] ?? 60))
    : jobs.slice();
  const busy = new Set();
  const results = [];
  const waiters = [];
  let running = 0;
  let solo = false;
  const ready = (job) => !busy.has(EXCLUSIVE.get(job.script)) && !solo && (!SOLO.has(job.script) || running === 0);
  async function worker() {
    while (queue.length) {
      const index = queue.findIndex(ready);
      if (index < 0) {
        // Every queued script waits on a resource another worker holds, or
        // on the pool emptying for a solo script.
        await new Promise((done) => waiters.push(done));
        continue;
      }
      const [job] = queue.splice(index, 1);
      const resource = EXCLUSIVE.get(job.script);
      if (resource) busy.add(resource);
      running += 1;
      if (SOLO.has(job.script)) solo = true;
      const result = await runScript(job, await makeEnv(), logDir);
      running -= 1;
      if (SOLO.has(job.script)) solo = false;
      if (resource) busy.delete(resource);
      for (const done of waiters.splice(0)) done();
      results.push(result);
      onDone(result);
    }
  }
  await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, worker));
  return results;
}

function sumStat(results, key) {
  return results.reduce((sum, result) => sum + (result.stats?.[key] ?? 0), 0);
}

function printTable(results, wall) {
  const width = Math.max(6, ...results.map((result) => result.script.length));
  console.log(
    "\n" + "script".padEnd(width) + "  status  steps  seconds   loads  resets  waits",
  );
  for (const result of results) {
    const status = result.ok ? "PASS" : "FAIL";
    const stats = result.stats ?? {};
    console.log(
      result.script.padEnd(width) + "  " + status.padEnd(6) + "  " + String(result.passes).padStart(5) + "  " +
        result.seconds.toFixed(1).padStart(7) + "  " + String(stats.goto ?? "-").padStart(6) + "  " +
        String(stats.softReset ?? "-").padStart(6) + "  " + String(stats.waits ?? "-").padStart(5),
    );
  }
  const failed = results.filter((result) => !result.ok).length;
  const steps = results.reduce((sum, result) => sum + result.passes, 0);
  const serial = results.reduce((sum, result) => sum + result.seconds, 0);
  console.log(
    "\n" + (results.length - failed) + " passed, " + failed + " failed, " + steps + " steps passed, serial " +
      serial.toFixed(1) + " s, wall " + wall.toFixed(1) + " s",
  );
  console.log(
    "totals: page loads " + sumStat(results, "goto") + " (in-page resets " + sumStat(results, "softReset") +
      ", reloads " + sumStat(results, "reload") + ", resetApp " + sumStat(results, "reset") +
      "), harness waits " + sumStat(results, "waits"),
  );
}

// Suite names declared in a merged script: await suite("name", ...).
function suitesOf(script) {
  const text = readFileSync(join(here, script), "utf8");
  return [...text.matchAll(/\bsuite\(\s*"([^"]+)"/g)].map((match) => match[1]);
}

// A filter that names a script selects all of it; one that only names suites
// selects that script with LUME_E2E_GREP set to those filters. Script names
// match exactly so a short filter cannot drag in a longer script's wall time
// (the fast filter "e2e-edit" used to also run e2e-editor-habits.mjs); suite
// names keep matching as substrings.
function namesScript(script, filter) {
  const name = script.replace(/\.mjs$/, "");
  return filter === name || filter === name.replace(/^e2e-/, "");
}

function selectJobs(all, filters, grep) {
  if (!filters.length) return all.map((script) => ({ script, grep }));
  const jobs = [];
  for (const script of all) {
    if (filters.some((filter) => namesScript(script, filter))) {
      jobs.push({ script, grep });
      continue;
    }
    const names = suitesOf(script);
    const hits = filters.filter((filter) => names.some((name) => name.toLowerCase().includes(filter.toLowerCase())));
    if (hits.length) jobs.push({ script, grep: [grep, ...hits].filter(Boolean).join(",") });
  }
  return jobs;
}

const options = parseArgs(process.argv.slice(2));
const preset = TIERS[TIER];
const mode = process.env.LUME_E2E_MODE || preset.mode;
const motion = process.env.LUME_E2E_MOTION || preset.motion;
const reuse = process.env.LUME_E2E_REUSE ? process.env.LUME_E2E_REUSE === "1" : preset.reuse;
const mockDelay = process.env.LUME_E2E_MOCK_DELAY ? Number(process.env.LUME_E2E_MOCK_DELAY) : preset.mockDelay;
const jobsCount = options.jobs ?? preset.jobs;
const all = readdirSync(here).filter((name) => /^e2e.*\.mjs$/.test(name)).sort();
const filters = options.filters.length ? options.filters : TIER === "fast" ? FAST_FILTERS : [];
const selected = selectJobs(all, filters, options.grep);
// A fixed seed shuffles case order (fast/full) so cross-case state leaks show
// up instead of hiding behind one canonical order; the seed is printed, and a
// failing run can be replayed with LUME_E2E_SEED=<seed>.
const seed = Number(process.env.LUME_E2E_SEED) || Date.now() % 100000;
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
if (preset.shuffle) {
  const random = mulberry32(seed);
  for (let index = selected.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [selected[index], selected[other]] = [selected[other], selected[index]];
  }
}
const jobs = selected;
if (!jobs.length) {
  console.error("no e2e script or suite matches " + options.filters.join(", "));
  process.exit(2);
}

// Per engine, so a WebKit and a Chromium run at the same time keep their own
// logs and timings.
const logDir = join(tmpdir(), browserName === "chromium" ? "lume-e2e-logs" : "lume-e2e-logs-" + browserName);
mkdirSync(logDir, { recursive: true });
if (options.shots) mkdirSync(join(root, ".screenshots"), { recursive: true });

const started = Date.now();
const server = process.env.LUME_URL ? null : mode === "prod" ? await startProd() : await startVite();
const url = process.env.LUME_URL ?? server.url;
const browser = new BrowserServer();
let exitCode = 1;

async function cleanup() {
  await browser.close();
  await server?.stop();
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    cleanup().finally(() => process.exit(130));
  });
}

try {
  const filtered = jobs.filter((job) => job.grep).map((job) => job.script + " [" + job.grep + "]");
  console.log(
    "e2e: " + TIER + " tier, " + jobs.length + " scripts against " + url + " in " + browserName + ", " + jobsCount + " jobs" +
      (options.shots ? ", screenshots on" : "") + (filtered.length ? ", suites: " + filtered.join(", ") : ""),
  );
  console.log(
    "e2e: mode " + mode + (server?.build ? " (" + (server.build.built ? "built" : "reused") + " dist-e2e)" : "") +
      ", motion " + motion + ", reuse " + (reuse ? "on" : "off") +
      ", mock delay " + (mockDelay == null ? "random 0-5 ms" : mockDelay + " ms") +
      (preset.shuffle ? ", order seed " + seed : ""),
  );
  if (preset.shuffle) console.log("e2e: replay this order with LUME_E2E_SEED=" + seed);
  const makeEnv = async () => ({
    ...process.env,
    LUME_URL: url,
    LUME_E2E_WS: await browser.ensure(),
    LUME_E2E_SHOTS: options.shots ? "1" : "0",
    LUME_E2E_TIER: TIER,
    LUME_E2E_MOTION: motion,
    LUME_E2E_REUSE: reuse ? "1" : "0",
    LUME_E2E_MOCK_DELAY: mockDelay == null ? "" : String(mockDelay),
  });
  const report = (result) => {
    console.log((result.ok ? "PASS " : "FAIL ") + result.script + " (" + result.seconds.toFixed(1) + " s)");
    if (!result.ok) {
      for (const line of result.fails.slice(0, 8)) console.log("    " + line);
      if (!result.fails.length) console.log("    " + result.output.trim().split("\n").slice(-6).join("\n    "));
      console.log("    log: " + result.log);
    }
  };
  // A LUME_URL server can be just as cold as a private one (first transforms,
  // dependency discovery reloads), so warm it too; a warm server answers fast.
  if (mode === "dev") {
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
  const results = await runPool(jobs, jobsCount, makeEnv, logDir, timings, report, !preset.shuffle);
  // Only whole-script runs say how long a script takes.
  for (const result of results) if (!result.grep) timings[result.script] = Math.round(result.seconds);
  for (const script of Object.keys(timings)) if (!all.includes(script)) delete timings[script];
  writeFileSync(timingsFile, JSON.stringify(timings, null, 2));
  results.sort((left, right) => left.script.localeCompare(right.script));
  printTable(results, (Date.now() - started) / 1000);
  if (browser.restarts) console.log("browser server restarted " + browser.restarts + " time(s)");
  exitCode = results.every((result) => result.ok) ? 0 : 1;
} finally {
  await cleanup();
}
process.exit(exitCode);
