import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest } from "../../scripts/updater-manifest.mjs";

const base = {
  tag: "v0.2.0",
  repo: "fencingtoken/lume",
  notes: "  ## What's Changed\n* feat: x  ",
  pubDate: "2026-12-01T08:00:00Z",
};
const sigs = { "Lume-0.2.0-arm64.app.tar.gz": "SIGMAC\n", "Lume-0.2.0-x64-setup.exe": "SIGWIN" };
const readSig = (name) => sigs[name] ?? null;

test("macOS and Windows assets become platform entries with release URLs", () => {
  const { manifest, errors } = buildManifest({
    ...base,
    files: ["Lume-0.2.0-arm64.dmg", "Lume-0.2.0-arm64.app.tar.gz", "Lume-0.2.0-arm64.app.tar.gz.sig", "Lume-0.2.0-x64-setup.exe", "Lume-0.2.0-x64-setup.exe.sig"],
    readSig,
    require: ["darwin-aarch64", "windows-x86_64"],
  });
  assert.deepEqual(errors, []);
  assert.equal(manifest.version, "0.2.0");
  assert.equal(manifest.notes, "## What's Changed\n* feat: x");
  assert.equal(manifest.pub_date, "2026-12-01T08:00:00Z");
  assert.deepEqual(manifest.platforms["darwin-aarch64"], {
    signature: "SIGMAC",
    url: "https://github.com/fencingtoken/lume/releases/download/v0.2.0/Lume-0.2.0-arm64.app.tar.gz",
  });
  assert.equal(manifest.platforms["windows-x86_64"].url, "https://github.com/fencingtoken/lume/releases/download/v0.2.0/Lume-0.2.0-x64-setup.exe");
});

test("Windows is optional until required", () => {
  const { manifest, errors } = buildManifest({ ...base, files: ["Lume-0.2.0-arm64.app.tar.gz"], readSig, require: ["darwin-aarch64"] });
  assert.deepEqual(errors, []);
  assert.deepEqual(Object.keys(manifest.platforms), ["darwin-aarch64"]);
  const strict = buildManifest({ ...base, files: ["Lume-0.2.0-arm64.app.tar.gz"], readSig, require: ["darwin-aarch64", "windows-x86_64"] });
  assert.match(strict.errors.join(), /windows-x86_64: required/);
});

test("a missing signature, a wrong version or no assets fail", () => {
  assert.match(buildManifest({ ...base, files: ["Lume-0.2.0-arm64.app.tar.gz"], readSig: () => "" }).errors.join(), /missing or empty/);
  assert.match(buildManifest({ ...base, files: ["Lume-0.1.9-arm64.app.tar.gz"], readSig: () => "S" }).errors.join(), /does not match tag/);
  assert.match(buildManifest({ ...base, files: ["Lume-0.2.0-arm64.dmg"], readSig }).errors.join(), /no updater assets/);
});
