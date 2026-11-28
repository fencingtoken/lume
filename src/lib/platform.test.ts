import { test } from "node:test";
import assert from "node:assert/strict";
import { isMac, pcShortcutText, shortcut } from "./platform";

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

test("pcShortcutText rewrites macOS glyphs in prose as PC key names", () => {
  assert.equal(pcShortcutText("保存修改（⌘S）"), "保存修改（Ctrl+S）");
  assert.equal(pcShortcutText("⌘↵ to commit"), "Ctrl+Enter to commit");
  assert.equal(pcShortcutText("替换当前匹配（在替换框中按 ↵）"), "替换当前匹配（在替换框中按 Enter）");
  assert.equal(pcShortcutText("use ⌘= / ⌘- / ⌘0"), "use Ctrl+= / Ctrl+- / Ctrl+0");
  // Modifiers follow the PC order whatever the macOS order was.
  assert.equal(pcShortcutText("⌥⌘F"), "Ctrl+Alt+F");
  assert.equal(pcShortcutText("⌥⇧]"), "Alt+Shift+]");
  assert.equal(pcShortcutText("⌃-"), "Ctrl+-");
  assert.equal(pcShortcutText("no shortcut here"), "no shortcut here");
});
