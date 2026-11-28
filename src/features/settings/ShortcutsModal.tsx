import { Fragment, memo, useEffect, useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { useAppStore } from "@/store/appStore";
import { useT, type TKey } from "@/i18n";
import { isMac } from "@/lib/platform";
import { Modal } from "@/ui/Modal";
import { Kbd } from "@/ui/Kbd";
import { TextField } from "@/ui/TextField";
import { IconButton } from "@/ui/IconButton";
import { EmptyState } from "@/ui/EmptyState";
import { LineIcon } from "@/ui/icon";
import { shortcut } from "@/lib/platform";

type ShortcutItem = {
  labelKey: TKey;
  /** One chord, or several rendered as alternatives (e.g. the emacs line). */
  keys: string | readonly string[];
};

const GROUPS: { titleKey: TKey; items: ShortcutItem[] }[] = [
  {
    titleKey: "shortcut.navigation",
    items: [
      { labelKey: "shortcut.cmdPalette", keys: "mod+k" },
      { labelKey: "shortcut.quickOpen", keys: "mod+p" },
      { labelKey: "shortcut.search", keys: "mod+shift+f" },
      { labelKey: "shortcut.find", keys: "mod+f" },
      { labelKey: "shortcut.save", keys: "mod+s" },
      { labelKey: "shortcut.goToLine", keys: "ctrl+g" },
      { labelKey: "code.hover.openDefinition", keys: "mod+click" },
      { labelKey: "shortcut.definitionPreview", keys: "mod+hover" },
      { labelKey: "viewer.findReferences", keys: "shift+f12" },
      { labelKey: "code.goToImplementation", keys: "mod+alt+b" },
      { labelKey: "code.goToImplementationClick", keys: "mod+alt+click" },
      // VS Code defaults; they match the global and editor keymaps.
      { labelKey: "cmd.goBack", keys: isMac ? "ctrl+-" : "alt+left" },
      { labelKey: "cmd.goForward", keys: isMac ? "ctrl+shift+-" : "alt+right" },
      { labelKey: "shortcut.nextSearchResult", keys: "f4" },
      { labelKey: "shortcut.prevSearchResult", keys: "shift+f4" },
    ],
  },
  {
    titleKey: "shortcut.tabs",
    items: [
      { labelKey: "shortcut.closeTab", keys: "mod+w" },
      { labelKey: "shortcut.reopenTab", keys: "mod+shift+t" },
      { labelKey: "shortcut.nextTab", keys: "ctrl+tab" },
      { labelKey: "shortcut.prevTab", keys: "ctrl+shift+tab" },
      { labelKey: "shortcut.nextTabAlt", keys: "mod+shift+]" },
      { labelKey: "shortcut.prevTabAlt", keys: "mod+shift+[" },
      { labelKey: "shortcut.tabByIndex", keys: "mod+1" },
      { labelKey: "shortcut.lastTab", keys: "mod+9" },
      { labelKey: "shortcut.copyPath", keys: "mod+shift+c" },
      { labelKey: "shortcut.copyRelativePath", keys: "mod+alt+shift+c" },
    ],
  },
  {
    titleKey: "shortcut.files",
    items: [
      { labelKey: "shortcut.treeRename", keys: "enter" },
      { labelKey: "shortcut.treeRenameAlt", keys: "f2" },
      { labelKey: "shortcut.treeOpen", keys: "mod+down" },
      { labelKey: "shortcut.treePreview", keys: "space" },
      { labelKey: "shortcut.treeDelete", keys: "mod+backspace" },
      { labelKey: "shortcut.treeReveal", keys: "mod+alt+r" },
      { labelKey: "shortcut.treeCopyPath", keys: "mod+alt+c" },
      { labelKey: "shortcut.treeCopyRelativePath", keys: "mod+alt+shift+c" },
    ],
  },
  {
    titleKey: "shortcut.multicursor",
    items: [
      { labelKey: "shortcut.addCursor", keys: "alt+click" },
      { labelKey: "shortcut.selectNextOccurrence", keys: "mod+d" },
      { labelKey: "shortcut.selectAllOccurrences", keys: "mod+shift+l" },
      { labelKey: "shortcut.splitSelectionLines", keys: "shift+alt+i" },
      { labelKey: "shortcut.addCursorAbove", keys: "mod+alt+up" },
      { labelKey: "shortcut.addCursorBelow", keys: "mod+alt+down" },
    ],
  },
  {
    // macOS editor habits shared by the code viewer and both Markdown edit
    // styles (VS Code / Xcode / Sublime). Go to Line moved to Ctrl+G so
    // Cmd+G can be Find Next, as on Xcode.
    titleKey: "shortcut.editor",
    items: [
      { labelKey: "shortcut.useSelectionForFind", keys: "mod+e" },
      { labelKey: "shortcut.findNext", keys: "mod+g" },
      { labelKey: "shortcut.findPrev", keys: "shift+mod+g" },
      { labelKey: "shortcut.replaceFind", keys: "mod+alt+f" },
      { labelKey: "shortcut.toggleComment", keys: "mod+/" },
      { labelKey: "shortcut.selectLine", keys: "mod+l" },
      { labelKey: "shortcut.moveLineUp", keys: "alt+up" },
      { labelKey: "shortcut.moveLineDown", keys: "alt+down" },
      { labelKey: "shortcut.copyLineUp", keys: "shift+alt+up" },
      { labelKey: "shortcut.copyLineDown", keys: "shift+alt+down" },
      { labelKey: "shortcut.deleteLine", keys: "shift+mod+k" },
      { labelKey: "shortcut.insertLineBelow", keys: "mod+enter" },
      { labelKey: "shortcut.insertLineAbove", keys: "shift+mod+enter" },
      { labelKey: "shortcut.indentLine", keys: "mod+]" },
      { labelKey: "shortcut.outdentLine", keys: "mod+[" },
      { labelKey: "shortcut.deleteWordBackward", keys: "alt+backspace" },
      { labelKey: "shortcut.deleteToLineStart", keys: "mod+backspace" },
      { labelKey: "shortcut.emacsBindings", keys: ["ctrl+a", "ctrl+e", "ctrl+k", "ctrl+d"] },
      { labelKey: "shortcut.smartHome", keys: "mod+left" },
      { labelKey: "shortcut.lineEnd", keys: "mod+right" },
      { labelKey: "shortcut.docStart", keys: "mod+up" },
      { labelKey: "shortcut.docEnd", keys: "mod+down" },
    ],
  },
  {
    // Changes review (docs/GIT.md, "Review progress"): Option + bracket walks
    // the changed files that are not viewed yet.
    titleKey: "shortcut.review",
    items: [
      { labelKey: "shortcut.reviewNext", keys: "alt+]" },
      { labelKey: "shortcut.reviewPrev", keys: "alt+[" },
      { labelKey: "shortcut.reviewToggle", keys: "alt+v" },
      { labelKey: "shortcut.reviewMarkNext", keys: "alt+shift+]" },
    ],
  },
  {
    titleKey: "shortcut.view",
    items: [
      { labelKey: "shortcut.sidebar", keys: "mod+b" },
      // Both work (app/shortcuts.ts); ⌘J is the one the palette and menu show.
      { labelKey: "shortcut.terminal", keys: ["mod+j", "ctrl+`"] },
      { labelKey: "shortcut.toggleOutline", keys: "mod+shift+u" },
      { labelKey: "blame.toggle", keys: "mod+alt+a" },
      { labelKey: "shortcut.zoomIn", keys: "mod+=" },
      { labelKey: "shortcut.zoomOut", keys: "mod+-" },
      { labelKey: "shortcut.zoomReset", keys: "mod+0" },
      { labelKey: "shortcut.settings", keys: "mod+," },
      { labelKey: "cmd.shortcuts", keys: "mod+/" },
      { labelKey: "shortcut.refresh", keys: "mod+r" },
      { labelKey: "shortcut.openFile", keys: "mod+shift+o" },
      { labelKey: "shortcut.openWorkspaceFile", keys: "mod+alt+o" },
      { labelKey: "shortcut.openFolder", keys: "mod+o" },
    ],
  },
];

/**
 * One keystroke as platform glyphs, or several alternatives separated by a
 * slash. Each chord is formatted separately: the formatter only understands a
 * single "ctrl+x" spec, so a joined string would render as raw "CTRL".
 */
function ShortcutKeys({ keys }: { keys: ShortcutItem["keys"] }) {
  const chords = typeof keys === "string" ? [keys] : keys;
  return (
    <span className="shortcuts__keys" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      {chords.map((chord, index) => (
        <Fragment key={chord}>
          {index > 0 ? <span aria-hidden="true">/</span> : null}
          <Kbd keys={chord} />
        </Fragment>
      ))}
    </span>
  );
}

export const ShortcutsModal = memo(function ShortcutsModal() {
  const t = useT();
  const open = useAppStore((state) => state.shortcutsOpen);
  const setOpen = useAppStore((state) => state.setShortcutsOpen);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    if (!open) setFilter("");
  }, [open]);

  // Matches the action name, its group, or the key glyphs ("⌘J", "ctrl").
  const groups = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return GROUPS;
    return GROUPS.map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        const chords = typeof item.keys === "string" ? [item.keys] : item.keys;
        const haystack = [t(item.labelKey), t(group.titleKey), ...chords, ...chords.map((chord) => shortcut(chord))]
          .join(" ")
          .toLowerCase();
        return needle.split(/\s+/).every((part) => haystack.includes(part));
      }),
    })).filter((group) => group.items.length > 0);
  }, [filter, t]);

  return (
    <Modal open={open} onClose={() => setOpen(false)} title={t("shortcut.title")} size="md">
      <div style={{ marginBottom: 12 }}>
      <TextField
        inputSize="sm"
        className="shortcuts__filter"
        icon={<LineIcon icon={Search} size={14} />}
        placeholder={t("shortcut.filter")}
        aria-label={t("shortcut.filter")}
        // Modal focuses the first field on open, so typing filters at once.
        value={filter}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setFilter(event.target.value)}
        trailing={
          filter ? (
            <IconButton size="sm" icon={X} label={t("settings.searchClear")} onClick={() => setFilter("")} />
          ) : null
        }
      />
      </div>
      {groups.length === 0 ? <EmptyState compact icon={Search} title={t("shortcut.noMatch")} /> : null}
      <div className="shortcuts">
        {groups.map((group) => (
          <section className="shortcuts__group" key={group.titleKey}>
            <h4 className="shortcuts__title">{t(group.titleKey)}</h4>
            {group.items.map((item) => (
              <div className="shortcuts__row" key={item.labelKey}>
                <span>{t(item.labelKey)}</span>
                <ShortcutKeys keys={item.keys} />
              </div>
            ))}
          </section>
        ))}
      </div>
    </Modal>
  );
});
