/**
 * Contract between the native commands (src-tauri) and the browser mock.
 *
 * The mock answers every Tauri command for `pnpm dev` and the e2e suites, so a
 * command renamed or a payload field changed on the Rust side keeps those
 * suites green while the desktop app breaks (or the other way round). Two
 * cheap checks keep the sides in step:
 *
 * - names: every command the renderer invokes is registered in lib.rs, and
 *   every registered command is either mocked or listed in NATIVE_ONLY with
 *   the reason the browser never calls it;
 * - shapes: the mock's answers carry the fields (and JSON kinds) recorded in
 *   tests/contract/ipc-shapes.json, which src-tauri/src/ipc_contract.rs
 *   generates from Rust struct literals (`cargo test ipc_contract`).
 *
 * null is accepted for any field: the snapshot samples fill every Option, so
 * it records the type behind it, not whether it may be absent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mockInvoke } from "./index";
import { setMockUpdateScenario } from "./updater";

const ATLAS = "/Users/demo/atlas";

// ---------------------------------------------------------------------------
// Command names
// ---------------------------------------------------------------------------

/** Registered commands the mock leaves out on purpose, and why. */
const NATIVE_ONLY: Record<string, string> = {
  app_info: "not invoked by the renderer",
  macos_titlebar_double_click: "TitleBar invokes it only when isTauri",
  set_app_language: "useShellChrome rebuilds the native menu only when isTauri",
  cli_install: "ipc.ts answers notBundled in the browser",
  cli_uninstall: "ipc.ts answers notBundled in the browser",
  workspace_read_spec: "ipc.ts reads window.__lumeMockOpen in the browser",
  workspace_create_spec: "ipc.ts writes window.__lumeMockOpen in the browser",
  workspace_update_spec: "ipc.ts writes window.__lumeMockOpen in the browser",
  fs_watch_start: "ipc.ts resolves without a call in the browser (no filesystem to watch)",
  fs_watch_configure: "ipc.ts resolves without a call in the browser",
  fs_watch_stop: "ipc.ts resolves without a call in the browser",
  fs_grant_read: "read grants are requested only when isTauri",
  zip_list: "the browser opens archives with JSZip (zip/archiveSource.ts)",
  zip_read_entry: "the browser opens archives with JSZip (zip/archiveSource.ts)",
  // Known gap: the browser call rejects and pyNavDeps degrades to "no result".
  py_resolve_import: "unmocked; pyNavDeps turns the rejection into no result",
  py_find_symbols: "unmocked; pyNavDeps turns the rejection into no result",
  py_resolve_name: "unmocked; pyNavDeps turns the rejection into no result",
};

function stripLineComments(text: string): string {
  return text.replace(/\/\/[^\n]*/g, "");
}

function registeredCommands(): Set<string> {
  const lib = stripLineComments(fs.readFileSync("src-tauri/src/lib.rs", "utf8"));
  const block = /generate_handler!\[([\s\S]*?)\]/.exec(lib);
  assert.ok(block, "generate_handler![...] not found in src-tauri/src/lib.rs");
  const names = block[1]
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => item.split("::").pop() as string);
  return new Set(names);
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== path.join("src", "mock")) sourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Literal command names passed to invoke / tauriInvoke anywhere in the renderer. */
function invokedCommands(): Map<string, string> {
  const found = new Map<string, string>();
  const pattern = /\b(?:invoke|tauriInvoke)\s*(?:<[^"]*?>)?\s*\(\s*"([a-z][a-z0-9_]*)"/g;
  for (const file of sourceFiles("src")) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(pattern)) if (!found.has(match[1])) found.set(match[1], file);
  }
  return found;
}

/** Commands mockInvoke answers: its case labels and the *_EMPTY stub tables. */
function mockedCommands(): Set<string> {
  const text = fs.readFileSync("src/mock/index.ts", "utf8");
  const start = text.indexOf("export async function mockInvoke");
  assert.ok(start >= 0, "mockInvoke not found in src/mock/index.ts");
  const names = new Set<string>();
  for (const match of text.slice(start).matchAll(/^\s*case "([a-z][a-z0-9_]*)":/gm)) names.add(match[1]);
  for (const table of text.matchAll(/const [A-Z_]+_EMPTY: Record<string, unknown> = \{([\s\S]*?)\n\};/g)) {
    for (const key of table[1].matchAll(/^\s*([a-z][a-z0-9_]*):/gm)) names.add(key[1]);
  }
  return names;
}

test("every command the renderer invokes is registered in lib.rs", () => {
  const registered = registeredCommands();
  const invoked = invokedCommands();
  // Guards the scan itself: a broken pattern would pass with an empty set.
  assert.ok(registered.size > 50 && invoked.size > 50, "command scan found too few names");
  const unknown = [...invoked].filter(([name]) => !registered.has(name)).map(([name, file]) => name + " (" + file + ")");
  assert.deepEqual(unknown, [], "invoked but not registered in generate_handler!");
});

test("every registered command is mocked or listed as native-only", () => {
  const registered = registeredCommands();
  const mocked = mockedCommands();
  const missing = [...registered].filter((name) => !mocked.has(name) && !(name in NATIVE_ONLY));
  assert.deepEqual(missing, [], "add a case to mockInvoke, or a NATIVE_ONLY entry with the reason");
  const stale = Object.keys(NATIVE_ONLY).filter((name) => !registered.has(name) || mocked.has(name));
  assert.deepEqual(stale, [], "NATIVE_ONLY entries that are mocked or no longer registered");
  const dead = [...mocked].filter((name) => !registered.has(name));
  assert.deepEqual(dead, [], "mocked commands that lib.rs does not register");
});
// ---------------------------------------------------------------------------
// Payload shapes
// ---------------------------------------------------------------------------

interface Shape {
  fields: Record<string, string>;
  optional: string[];
  maps: string[];
}

const SHAPES = JSON.parse(fs.readFileSync("tests/contract/ipc-shapes.json", "utf8")) as Record<string, Shape>;

type Args = Record<string, unknown>;

/** A commit the blame mock knows (its revisions come from a fixed pool, not git_log). */
async function blameCommitId(): Promise<string> {
  const blame = await mockInvoke<{ commits: Record<string, unknown> }>("git_blame", {
    workspacePath: ATLAS,
    relPath: "README.md",
    rev: null,
    range: null,
  });
  return Object.keys(blame.commits).sort().at(-1) as string;
}

/**
 * Mock invoke arguments per snapshot command (the same names ipc.ts sends);
 * a function prepares mock state first. Cases run in this order.
 */
const CASES: Record<string, Args | (() => Promise<Args>)> = {
  git_info: { workspacePath: ATLAS },
  git_status: { workspacePath: ATLAS, ignore: [] },
  git_status_and_info: { workspacePath: ATLAS, ignore: [] },
  git_head_text: { workspacePath: ATLAS, relPath: "README.md" },
  git_log: { workspacePath: ATLAS, relPath: null, limit: 100 },
  git_file_history: { workspacePath: ATLAS, relPath: "README.md", limit: 50 },
  git_commit_detail: { workspacePath: ATLAS },
  git_worktree_diff: { workspacePath: ATLAS, relPath: "README.md" },
  git_commit_diff: { workspacePath: ATLAS, commitId: "HEAD", relPath: "src/app/reading.ts" },
  git_diff_range: { workspacePath: ATLAS, base: "main", head: "HEAD", mode: "mergeBase" },
  git_diff_range_file: async () => {
    const range = { workspacePath: ATLAS, base: "main", head: "HEAD", mode: "mergeBase" };
    const diff = await mockInvoke<{ files: { path: string }[] }>("git_diff_range", range);
    return { ...range, relPath: diff.files[0].path };
  },
  git_worktree_hunks: { workspacePath: ATLAS, relPath: "README.md" },
  git_blame: { workspacePath: ATLAS, relPath: "README.md", rev: null, range: null },
  git_file_at: async () => ({ workspacePath: ATLAS, relPath: "README.md", rev: await blameCommitId() }),
  git_line_before: async () => ({ workspacePath: ATLAS, commit: await blameCommitId(), relPath: "README.md", line: 1 }),
  git_branches: { workspacePath: ATLAS, includeRemote: true },
  git_stage: { workspacePath: ATLAS, paths: ["README.md"] },
  git_unstage: { workspacePath: ATLAS, paths: ["README.md"] },
  git_commit: { workspacePath: ATLAS, message: "contract" },
  git_discard: { workspacePath: ATLAS, paths: ["README.md"], includeUntracked: false },
  git_checkout: async () => {
    // The seeded tree is dirty and checkout refuses that, like the Rust command.
    const status = await mockInvoke<{ relPath: string; status: string }[]>("git_status", { workspacePath: ATLAS });
    const tracked = status.filter((entry) => entry.status !== "untracked").map((entry) => entry.relPath);
    await mockInvoke("git_discard", { workspacePath: ATLAS, paths: tracked, includeUntracked: false });
    return { workspacePath: ATLAS, branchName: "main" };
  },
  fs_list_dir: { workspacePath: ATLAS, relPath: "", ignore: [], showIgnored: false },
  fs_read_file: { path: ATLAS + "/README.md", maxBytes: null },
  fs_write: { path: ATLAS + "/README.md", content: "# contract\n", expectedMtime: null },
  fs_stat: { paths: [ATLAS + "/README.md"] },
  fs_create: { path: ATLAS + "/contract-new.txt", kind: "file" },
  fs_rename: { path: ATLAS + "/contract-new.txt", newPath: ATLAS + "/contract-renamed.txt" },
  fs_copy: { source: ATLAS + "/README.md", destination: ATLAS + "/docs", name: "contract-copy.md" },
  fs_file_index: { workspacePath: ATLAS, ignore: [], limit: null },
  search_text: { opts: { workspacePath: ATLAS, query: "the" } },
  md_asset_write: { docPath: ATLAS + "/README.md", fileName: "contract.png", size: 1 },
  md_asset_import: { docPath: ATLAS + "/README.md", sourcePath: ATLAS + "/README.md", allowCopy: false },
  workspace_open: { path: ATLAS },
  terminal_create: { cwd: null, cols: 80, rows: 24 },
  terminal_foreground: { id: "mock-terminal" },
  update_check: async () => {
    setMockUpdateScenario({ version: "0.2.0" });
    return {};
  },
  update_location: {},
};

/**
 * Mismatches the mock has today, each with the reason it is tolerated. A fix
 * on either side makes the entry stale, and the test then asks to drop it.
 */
const KNOWN_DRIFT: Record<string, Record<string, string>> = {};

interface Observed {
  kinds: Map<string, Set<string>>;
  /** Arrays and maps with no element, whose children cannot be checked. */
  empty: Set<string>;
}

/** Same walk as `flatten` in src-tauri/src/ipc_contract.rs. */
function shapeOf(value: unknown, maps: string[]): Observed {
  const observed: Observed = { kinds: new Map(), empty: new Set() };
  const walk = (item: unknown, at: string) => {
    const isMap = maps.includes(at);
    const kind = isMap
      ? "map"
      : item === null
        ? "null"
        : Array.isArray(item)
          ? "array"
          : typeof item === "object"
            ? "object"
            : typeof item;
    let kinds = observed.kinds.get(at);
    if (!kinds) observed.kinds.set(at, (kinds = new Set()));
    kinds.add(kind);
    if (Array.isArray(item)) {
      if (item.length === 0) observed.empty.add(at);
      for (const element of item) walk(element, at + "[]");
    } else if (item !== null && typeof item === "object") {
      const entries = Object.entries(item as Record<string, unknown>);
      if (isMap) {
        if (entries.length === 0) observed.empty.add(at);
        for (const [, element] of entries) walk(element, at + "{}");
      } else {
        for (const [key, element] of entries) if (element !== undefined) walk(element, at + "." + key);
      }
    }
  };
  walk(value, "$");
  return observed;
}

function parentOf(at: string): string | null {
  const match = /^(.*?)(?:\.[^.[\]{}]+|\[\]|\{\})$/.exec(at);
  return match && match[1] ? match[1] : null;
}

function mismatches(shape: Shape, value: unknown): string[] {
  const observed = shapeOf(value, shape.maps);
  const problems: string[] = [];
  for (const [at, kinds] of observed.kinds) {
    const expected = shape.fields[at];
    if (expected === undefined) {
      problems.push(at + ": sent by the mock, not by Rust");
      continue;
    }
    for (const kind of kinds) {
      if (kind !== "null" && kind !== expected) problems.push(at + ": mock " + kind + ", Rust " + expected);
    }
  }
  const excused = (at: string): boolean => {
    for (let up = parentOf(at); up; up = parentOf(up)) {
      if (observed.empty.has(up)) return true;
      const kinds = observed.kinds.get(up);
      if (kinds && [...kinds].every((kind) => kind === "null")) return true;
      if (!kinds && shape.optional.includes(up)) return true;
    }
    return false;
  };
  for (const at of Object.keys(shape.fields)) {
    if (observed.kinds.has(at) || shape.optional.includes(at) || excused(at)) continue;
    problems.push(at + ": sent by Rust, missing from the mock");
  }
  return problems.sort();
}

test("every snapshot command has a mock case", () => {
  assert.deepEqual(
    Object.keys(SHAPES).filter((command) => !(command in CASES)),
    [],
    "add the invoke arguments to CASES",
  );
  assert.deepEqual(
    Object.keys(CASES).filter((command) => !(command in SHAPES)),
    [],
    "CASES entries without a Rust sample in ipc_contract.rs",
  );
});

for (const [command, args] of Object.entries(CASES)) {
  test("mock " + command + " answers the Rust payload shape", async () => {
    const shape = SHAPES[command];
    if (!shape) return;
    const value = await mockInvoke<unknown>(command, typeof args === "function" ? await args() : args);
    const problems = mismatches(shape, value);
    const known = KNOWN_DRIFT[command] ?? {};
    assert.deepEqual(
      problems.filter((problem) => !(problem in known)),
      [],
      "the mock drifted from tests/contract/ipc-shapes.json",
    );
    assert.deepEqual(
      Object.keys(known).filter((problem) => !problems.includes(problem)),
      [],
      "KNOWN_DRIFT entries that no longer occur",
    );
  });
}
