import { test } from "node:test";
import assert from "node:assert/strict";
import { countWords, formatBytes, formatTime, readingTime } from "./format";

test("formatBytes picks the unit and precision", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(512 * 1024), "512 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.0 MB");
  assert.equal(formatBytes(5 * 1024 ** 5), "5120 TB");
  assert.equal(formatBytes(-1), "—");
  assert.equal(formatBytes(Number.NaN), "—");
});

test("formatBytes promotes a value that would round up to 1024", () => {
  assert.equal(formatBytes(1024 * 1024 - 1), "1.0 MB");
  assert.equal(formatBytes(1023 * 1024 + 600), "1.0 MB");
  assert.equal(formatBytes(1023 * 1024 + 400), "1023 KB");
  assert.equal(formatBytes(1024 ** 3 - 1), "1.0 GB");
});

test("formatTime uses relative wording for the last week", () => {
  const now = Date.now();
  assert.equal(formatTime(now - 5_000, "en"), "just now");
  assert.equal(formatTime(now - 5_000, "zh"), "刚刚");
  assert.equal(formatTime(now - 3 * 60_000, "en"), "3 min ago");
  assert.equal(formatTime(now - 2 * 3_600_000, "zh"), "2 小时前");
  assert.equal(formatTime(now - 3 * 86_400_000, "en"), "3 d ago");
  assert.match(formatTime(now - 30 * 86_400_000, "en"), /^\d{4}-\d{2}-\d{2}$/);
});

test("readingTime and countWords handle Latin and CJK text", () => {
  assert.equal(countWords("Hello world, foo_bar 42"), 4);
  assert.equal(countWords("安静的阅读室 reading room"), 8);
  assert.equal(readingTime(10, "en"), "1 min read");
  assert.equal(readingTime(1100, "en"), "5 min read");
  assert.equal(readingTime(2000, "zh"), "约 5 分钟");
});
