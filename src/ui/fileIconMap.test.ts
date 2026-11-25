import test from "node:test";
import assert from "node:assert/strict";
import { GLYPHS, TONE_IDS } from "../assets/icons/fileGlyphs";
import { resolveFileIcon } from "./fileIconMap";

// [name, glyph, tone]
const FILES: [string, string, string][] = [
  ["index.ts","ts-tile","ts"],
  ["App.tsx","ts-tile","ts"],
  ["types.d.ts","ts-tile","ts"],
  ["app.js","js-logo","js"],
  ["vite.config.mjs","js-logo","js"],
  ["lib.rs","rust-gear","rust"],
  ["main.py","python","py"],
  ["stub.pyi","python","py"],
  ["main.go","gopher","go"],
  ["go.mod","go","go"],
  ["go.work","go","go"],
  ["go.sum","lock","lock"],
  ["Main.java","duke","java"],
  ["Foo.kt","kotlin","kotlin"],
  ["App.swift","swift","swift"],
  ["main.c","c","c"],
  ["util.h","c","c"],
  ["util.hpp","cpp","cpp"],
  ["Program.cs","csharp","csharp"],
  ["app.rb","ruby","ruby"],
  ["index.php","php","php"],
  ["query.sql","sql","sql"],
  ["App.vue","vue","vue"],
  ["main.tf","terraform","terraform"],
  ["api.proto","proto","proto"],
  ["schema.graphql","graphql","graphql"],
  ["analysis.R","r","r"],
  ["flake.nix","code","code"],
  ["Dockerfile","container","docker"],
  ["Dockerfile.dev","container","docker"],
  ["backend.Dockerfile","container","docker"],
  ["api.dockerfile","container","docker"],
  ["Containerfile","container","docker"],
  [".dockerignore","container","docker"],
  ["docker-compose.yml","container","docker"],
  ["docker-compose.prod.yaml","container","docker"],
  ["compose.yaml","container","docker"],
  ["compose.override.yml","container","docker"],
  ["composer.json","json","json"],
  ["config.yaml","yaml","yaml"],
  ["Cargo.toml","toml","toml"],
  ["package.json","json","json"],
  ["README.md","md","md"],
  ["README","text","text"],
  ["LICENSE","text","text"],
  ["notes.txt","text","text"],
  ["data.csv","csv","csv"],
  ["data.tsv","tsv","csv"],
  ["budget.xlsx","sheet","sheet"],
  ["deck.pptx","slides","slides"],
  ["spec.docx","doc","doc"],
  ["report.pdf","pdf","pdf"],
  ["server.key","key","key"],
  ["id_rsa","key","key"],
  ["book.epub","book","text"],
  ["yarn.lock","lock","lock"],
  [".gitignore","git","git"],
  ["Makefile","config","config"],
  [".env.local","config","config"],
  ["styles.css","style","style"],
  ["index.html","html","html"],
  ["logo.svg","svg","svg"],
  ["photo.png","image","image"],
  ["demo.mp4","video","video"],
  ["song.mp3","audio","audio"],
  ["bundle.zip","archive","archive"],
  ["disk.dmg","disk","disk"],
  ["setup.pkg","pkg","package"],
  ["lib.so","package","package"],
  ["app.db","db","db"],
  ["font.woff2","font","font"],
  ["demo.ipynb","notebook","notebook"],
  ["fix.patch","patch","patch"],
  ["run.sh","shell","shell"],
  ["gradlew","shell","shell"],
  ["config.json.example","json","json"],
  ["unknownfile","file","muted"],
];

const FOLDERS: [string, string, string][] = [
  ["src","folder-src","code"],
  [".git","folder-git","git"],
  [".github","folder-git","git"],
  [".vscode","folder-config","config"],
  ["tests","folder-test","patch"],
  ["scripts","folder-src","shell"],
  ["node_modules","folder-package","muted"],
  ["dist","folder-package","muted"],
  ["packages","folder-package","package"],
  ["docs","folder-docs","md"],
  ["assets","folder-assets","image"],
  ["music","folder-media","audio"],
  ["components","folder","folder"],
];

test("files resolve to the expected glyph and tone", () => {
  for (const [name, glyph, tone] of FILES) {
    assert.deepEqual({ ...resolveFileIcon(name, false) }, { glyph, tone }, name);
  }
});

test("folders resolve to the expected glyph and tone", () => {
  for (const [name, glyph, tone] of FOLDERS) {
    assert.deepEqual({ ...resolveFileIcon(name, true) }, { glyph, tone }, name + "/");
  }
});

test("matching ignores case", () => {
  assert.deepEqual(resolveFileIcon("DOCKERFILE", false), resolveFileIcon("Dockerfile", false));
  assert.deepEqual(resolveFileIcon("MAIN.GO", false), resolveFileIcon("main.go", false));
  assert.deepEqual(resolveFileIcon("SRC", true), resolveFileIcon("src", true));
});

test("every mapped glyph exists and every tone is declared", () => {
  for (const [name, isDir] of [...FILES.map(([n]) => [n, false] as const), ...FOLDERS.map(([n]) => [n, true] as const)]) {
    const { glyph, tone } = resolveFileIcon(name, isDir);
    assert.ok(GLYPHS[glyph], name + " → missing glyph " + glyph);
    assert.ok((TONE_IDS as readonly string[]).includes(tone), name + " → undeclared tone " + tone);
  }
});

test("folders have an open state; files do not", () => {
  assert.ok(GLYPHS[resolveFileIcon("src", true).glyph].open);
  assert.equal(GLYPHS[resolveFileIcon("main.go", false).glyph].open, undefined);
});
