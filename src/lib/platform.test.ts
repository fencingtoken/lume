import { test } from "node:test";
import assert from "node:assert/strict";
import { isMac, shortcut } from "./platform";

test("shortcut labels follow the platform conventions", () => {
  if (isMac) {
    assert.equal(shortcut("mod+shift+f"), "⌘⇧F");
    assert.equal(shortcut("ctrl+-"), "⌃-");
    assert.equal(shortcut("ctrl+shift+-"), "⌃⇧-");
    assert.equal(shortcut("mod+hover"), "⌘Hover");
  } else {
    assert.equal(shortcut("mod+shift+f"), "Ctrl+Shift+F");
    assert.equal(shortcut("alt+left"), "Alt+←");
    assert.equal(shortcut("alt+right"), "Alt+→");
    assert.equal(shortcut("mod+click"), "Ctrl+Click");
    assert.equal(shortcut("mod+hover"), "Ctrl+Hover");
  }
  assert.equal(shortcut("shift+f12").endsWith("F12"), true);
  assert.equal(shortcut("escape"), "Esc");
});
