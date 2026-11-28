import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "@/lib/defaults";
import { sanitizeSettings } from "./persistence";
import type { AppSettings } from "@/types";

test("explorerAutoReveal: kept when saved, defaulted when missing or damaged", () => {
  assert.equal(sanitizeSettings({ ...DEFAULT_SETTINGS, explorerAutoReveal: false }).explorerAutoReveal, false);
  // Settings saved before the switch existed have no such field.
  const legacy = { ...DEFAULT_SETTINGS } as Partial<AppSettings>;
  delete legacy.explorerAutoReveal;
  assert.equal(sanitizeSettings(legacy as AppSettings).explorerAutoReveal, true);
  const damaged = { ...DEFAULT_SETTINGS, explorerAutoReveal: "no" } as unknown as AppSettings;
  assert.equal(sanitizeSettings(damaged).explorerAutoReveal, true);
});
