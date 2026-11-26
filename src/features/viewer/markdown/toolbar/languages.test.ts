import test from "node:test";
import assert from "node:assert/strict";
import { codeLanguages, filterLanguages, languageForTag } from "./languages";

test("common languages come first with the tags people type", () => {
  const list = codeLanguages();
  assert.deepEqual(list.slice(0, 3).map((l) => l.tag), ["typescript", "javascript", "python"]);
  assert.equal(list.find((l) => l.name === "C++")?.tag, "cpp");
  assert.equal(list.find((l) => l.name === "Shell")?.tag, "bash");
});

test("filter matches aliases and ranks exact and prefix matches first", () => {
  assert.equal(filterLanguages("ts")[0].name, "TypeScript");
  assert.equal(filterLanguages("py")[0].name, "Python");
  assert.ok(filterLanguages("zsh").some((l) => l.name === "Shell"));
  assert.equal(filterLanguages("nope-nothing").length, 0);
});

test("languageForTag resolves aliases", () => {
  assert.equal(languageForTag("js")?.name, "JavaScript");
  assert.equal(languageForTag(""), null);
});
