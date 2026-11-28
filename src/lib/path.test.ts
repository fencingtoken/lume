import { test } from "node:test";
import assert from "node:assert/strict";
import {
  baseName,
  changedPathMatcher,
  compactHomePath,
  dirName,
  extName,
  isAbsoluteLike,
  isWithin,
  joinPath,
  locationParts,
  relativePath,
} from "./path";

test("locationParts drops a last segment that repeats the title and splits off the tail", () => {
  assert.deepEqual(locationParts("/Users/me/Project/acme/widgets/widgets-gateway", "widgets-gateway"), {
    head: "~/Project/acme/",
    tail: "widgets",
  });
  // A different title (spec file, renamed workspace) keeps the full path.
  assert.deepEqual(locationParts("/Users/me/Project/Widgets.code-workspace", "Widgets"), {
    head: "~/Project/",
    tail: "Widgets.code-workspace",
  });
  // A parent that is only home or the filesystem root keeps the full path.
  assert.deepEqual(locationParts("/Users/me/notes/", "notes"), { head: "~/", tail: "notes" });
  assert.deepEqual(locationParts("/opt/data", "data"), { head: "/", tail: "opt" });
  assert.deepEqual(locationParts("/data", "data"), { head: "/", tail: "data" });
  assert.deepEqual(locationParts("C:\\work\\lume", "lume"), { head: "C:/", tail: "work" });
});

test("baseName, dirName and extName handle both separators and trailing slashes", () => {
  assert.equal(baseName("/Users/me/project/src/main.rs"), "main.rs");
  assert.equal(baseName("/Users/me/project/"), "project");
  assert.equal(baseName("C:\\work\\notes.md"), "notes.md");
  assert.equal(dirName("/Users/me/project/src/main.rs"), "/Users/me/project/src");
  assert.equal(dirName("docs/guide.md"), "docs");
  // Callers rely on "no parent" returning the input unchanged.
  assert.equal(dirName("README.md"), "README.md");
  assert.equal(extName("/a/archive.tar.GZ"), "gz");
  assert.equal(extName("/a/.gitignore"), "");
  assert.equal(extName("/a.b/Makefile"), "");
});

test("joinPath keeps absolute and URL targets and follows the directory separator", () => {
  assert.equal(joinPath("/Users/me/notes/", "./img/a.png"), "/Users/me/notes/img/a.png");
  assert.equal(joinPath("/Users/me/notes", "img\\a.png"), "/Users/me/notes/img/a.png");
  assert.equal(joinPath("C:\\notes", "a.md"), "C:\\notes\\a.md");
  assert.equal(joinPath("/Users/me", "/etc/hosts"), "/etc/hosts");
  assert.equal(joinPath("/Users/me", "https://example.com/a.png"), "https://example.com/a.png");
});

test("relativePath only strips a real parent directory", () => {
  assert.equal(relativePath("/ws/app/", "/ws/app/src/a.ts"), "src/a.ts");
  assert.equal(relativePath("/ws/app", "/ws/app"), "");
  // A sibling that shares the prefix is not inside the root.
  assert.equal(relativePath("/ws/app", "/ws/apple/a.ts"), "/ws/apple/a.ts");
  assert.equal(relativePath("C:\\ws", "C:\\ws\\a.ts"), "a.ts");
});

test("isWithin is segment-aware and case-insensitive", () => {
  assert.equal(isWithin("/ws/app", "/ws/app"), true);
  assert.equal(isWithin("/ws/app/", "/ws/app/src/a.ts"), true);
  assert.equal(isWithin("/WS/App", "/ws/app/a.ts"), true);
  assert.equal(isWithin("/ws/app", "/ws/apple/a.ts"), false);
});

test("compactHomePath shortens macOS and Windows home folders", () => {
  assert.equal(compactHomePath("/Users/me/project/a.ts"), "~/project/a.ts");
  assert.equal(compactHomePath("/Users/me"), "~");
  assert.equal(compactHomePath("C:\\Users\\me\\a.txt"), "~/a.txt");
  assert.equal(compactHomePath("/opt/data"), "/opt/data");
});

test("isAbsoluteLike recognises paths and URL schemes", () => {
  for (const value of ["/a", "C:\\a", "C:/a", "https://x", "data:,", "blob:x", "lume://x", "asset://x"]) {
    assert.equal(isAbsoluteLike(value), true, value);
  }
  assert.equal(isAbsoluteLike("docs/a.md"), false);
  assert.equal(isAbsoluteLike("./a.md"), false);
});

test("changedPathMatcher matches files and folders by root-relative suffix", () => {
  const matches = changedPathMatcher(["src/a.ts", "assets/", "\\docs\\Guide.md", "", "."]);
  assert.equal(matches("/ws/app/src/a.ts"), true);
  // A symlinked spelling of the root still matches.
  assert.equal(matches("/private/ws/app/src/a.ts"), true);
  assert.equal(matches("/ws/app/assets/logo.png"), true);
  assert.equal(matches("/ws/app/docs/guide.md"), true);
  assert.equal(matches("/ws/app/src/a.tsx"), false);
  assert.equal(matches("/ws/app/lib/src/a.ts.bak"), false);
  assert.equal(changedPathMatcher([])("/ws/app/a.ts"), false);
  assert.equal(changedPathMatcher(["", "."])("/ws/app/a.ts"), false);
});
