// Tests for the bundled lume command (src-tauri/resources/bin/lume).
//
// Each test builds a fake Lume.app under /tmp/lume-cli/, copies the real
// script into Contents/Resources/bin/, and points LUME_OPEN at a stub that
// records its arguments instead of calling /usr/bin/open.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(repo, "src-tauri/resources/bin/lume");
const BASE = "/tmp/lume-cli";
let root; // per-run directory under BASE
let app; // fake .app bundle (real path, /private/tmp on macOS)
let bin; // script inside the bundle
let log; // stub open's argument log
let stub;

function plist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Lume Test</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
</dict>
</plist>
`;
}

before(() => {
  fs.mkdirSync(BASE, { recursive: true });
  root = fs.realpathSync(fs.mkdtempSync(path.join(BASE, "run-")));
  app = path.join(root, "Apps", "Lume Test.app");
  fs.mkdirSync(path.join(app, "Contents/Resources/bin"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents/Info.plist"), plist("9.8.7"));
  bin = path.join(app, "Contents/Resources/bin/lume");
  fs.copyFileSync(SCRIPT, bin);
  fs.chmodSync(bin, 0o755);
  log = path.join(root, "open.log");
  stub = path.join(root, "fake-open");
  // One argument per line, NUL-free; a record ends with "--end--".
  fs.writeFileSync(
    stub,
    '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a" >> "$LUME_TEST_LOG"; done\necho --end-- >> "$LUME_TEST_LOG"\n',
  );
  fs.chmodSync(stub, 0o755);
  fs.mkdirSync(path.join(root, "work", "sub dir"), { recursive: true });
  fs.writeFileSync(path.join(root, "work", "a.md"), "# a\n");
  fs.writeFileSync(path.join(root, "work", "sub dir", "笔记 一.md"), "中文\n");
  fs.writeFileSync(path.join(root, "work", "-dash.md"), "dash\n");
});

after(() => {
  // Only this run's own directory; other runs and teammates' files stay.
  if (root && root.startsWith(fs.realpathSync(BASE) + "/")) fs.rmSync(root, { recursive: true, force: true });
});

function run(args, { cwd = path.join(root, "work"), lang = "en_US.UTF-8", command = bin } = {}) {
  fs.rmSync(log, { force: true });
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LANG: lang, LUME_OPEN: stub, LUME_TEST_LOG: log },
  });
  const opened = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : null;
  if (opened) assert.equal(opened.pop(), "--end--");
  return { ...result, opened };
}

const work = (...parts) => path.join(root, "work", ...parts);

test("relative paths become absolute and open in the bundle", () => {
  const r = run(["a.md", "sub dir"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.opened, ["-a", app, work("a.md"), work("sub dir")]);
});

test("paths with spaces and Chinese characters stay one argument", () => {
  const r = run(["sub dir/笔记 一.md", work("sub dir", "笔记 一.md")]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.opened, ["-a", app, work("sub dir", "笔记 一.md"), work("sub dir", "笔记 一.md")]);
});

test("a file starting with - opens after --", () => {
  const r = run(["--", "-dash.md"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.opened, ["-a", app, work("-dash.md")]);
  const nested = run(["./-dash.md"]);
  assert.deepEqual(nested.opened, ["-a", app, work("-dash.md")]);
});

test("a - path without -- is an unknown option", () => {
  const r = run(["-dash.md"]);
  assert.equal(r.status, 1);
  assert.equal(r.opened, null);
  assert.match(r.stderr, /unknown option: -dash\.md/);
});

test("lume . opens the current directory", () => {
  const r = run(["."], { cwd: work("sub dir") });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.opened, ["-a", app, work("sub dir")]);
});

test("a missing path fails with exit 1 and opens nothing", () => {
  const r = run(["a.md", "missing.md"]);
  assert.equal(r.status, 1);
  assert.equal(r.opened, null);
  assert.match(r.stderr, /no such file or directory: missing\.md/);
  const zh = run(["missing.md"], { lang: "zh_CN.UTF-8" });
  assert.equal(zh.status, 1);
  assert.match(zh.stderr, /路径不存在：missing\.md/);
});

test("no arguments only brings Lume to the front", () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.opened, ["-a", app]);
});

test("--help and -h print usage without opening", () => {
  for (const flag of ["--help", "-h"]) {
    const r = run([flag]);
    assert.equal(r.status, 0);
    assert.equal(r.opened, null);
    assert.match(r.stdout, /^Usage: lume/);
  }
  assert.match(run(["-h"], { lang: "zh_CN.UTF-8" }).stdout, /^用法：lume/);
});

test("--version and -v read CFBundleShortVersionString", () => {
  for (const flag of ["--version", "-v"]) {
    const r = run([flag]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "9.8.7\n");
    assert.equal(r.opened, null);
  }
});

test("unknown options are rejected", () => {
  for (const flag of ["--wait", "--diff", "-x"]) {
    const r = run([flag, "a.md"]);
    assert.equal(r.status, 1);
    assert.equal(r.opened, null);
    assert.match(r.stderr, new RegExp(`unknown option: ${flag}`));
  }
  assert.match(run(["--wait"], { lang: "zh_CN.UTF-8" }).stderr, /未知选项：--wait/);
});

test("symlinks resolve to the bundle, including relative and chained links", () => {
  const links = path.join(root, "links dir");
  fs.mkdirSync(links, { recursive: true });
  const absolute = path.join(links, "lume");
  fs.symlinkSync(bin, absolute);
  const relative = path.join(links, "lume-rel");
  fs.symlinkSync(path.relative(links, bin), relative);
  const chained = path.join(root, "lume-chain");
  fs.symlinkSync(absolute, chained);
  for (const command of [absolute, relative, chained]) {
    const r = run(["a.md"], { command });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.opened, ["-a", app, work("a.md")]);
  }
  // Found through PATH as a bare name.
  const viaPath = spawnSync("lume", ["--version"], {
    cwd: work(),
    encoding: "utf8",
    env: { PATH: `${links}:/usr/bin:/bin`, LANG: "en_US.UTF-8" },
  });
  assert.equal(viaPath.stdout, "9.8.7\n", viaPath.stderr);
});

test("a copy outside any .app refuses to run", () => {
  const loose = path.join(root, "loose", "bin");
  fs.mkdirSync(loose, { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(loose, "lume"));
  fs.chmodSync(path.join(loose, "lume"), 0o755);
  const r = run(["a.md"], { command: path.join(loose, "lume") });
  assert.equal(r.status, 1);
  assert.equal(r.opened, null);
  assert.match(r.stderr, /not inside a Lume app bundle/);
});
