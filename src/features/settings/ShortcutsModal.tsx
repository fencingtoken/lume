import { memo } from "react";
import { useAppStore } from "@/store/appStore";
import { useT, type TKey } from "@/i18n";
import { isMac } from "@/lib/platform";
import { Modal } from "@/ui/Modal";
import { Kbd } from "@/ui/Kbd";

const GROUPS: { titleKey: TKey; items: { labelKey: TKey; keys: string }[] }[] = [
  {
    titleKey: "shortcut.navigation",
    items: [
      { labelKey: "shortcut.cmdPalette", keys: "mod+k" },
      { labelKey: "shortcut.quickOpen", keys: "mod+p" },
      { labelKey: "shortcut.search", keys: "mod+shift+f" },
      { labelKey: "shortcut.find", keys: "mod+f" },
      { labelKey: "shortcut.save", keys: "mod+s" },
      { labelKey: "shortcut.goToLine", keys: "mod+g" },
      { labelKey: "code.hover.openDefinition", keys: "mod+click" },
      { labelKey: "shortcut.definitionPreview", keys: "mod+hover" },
      { labelKey: "viewer.findReferences", keys: "shift+f12" },
      { labelKey: "code.goToImplementation", keys: "mod+alt+b" },
      { labelKey: "code.goToImplementationClick", keys: "mod+alt+click" },
      // VS Code defaults; they match the global and editor keymaps.
      { labelKey: "cmd.goBack", keys: isMac ? "ctrl+-" : "alt+left" },
      { labelKey: "cmd.goForward", keys: isMac ? "ctrl+shift+-" : "alt+right" },
    ],
  },
  {
    titleKey: "shortcut.tabs",
    items: [
      { labelKey: "shortcut.closeTab", keys: "mod+w" },
      { labelKey: "shortcut.nextTab", keys: "ctrl+tab" },
      { labelKey: "shortcut.prevTab", keys: "ctrl+shift+tab" },
      { labelKey: "shortcut.copyPath", keys: "mod+shift+c" },
    ],
  },
  {
    titleKey: "shortcut.multicursor",
    items: [
      { labelKey: "shortcut.addCursor", keys: "alt+click" },
      { labelKey: "shortcut.selectNextOccurrence", keys: "mod+d" },
      { labelKey: "shortcut.splitSelectionLines", keys: "mod+shift+l" },
      { labelKey: "shortcut.addCursorAbove", keys: "mod+alt+up" },
      { labelKey: "shortcut.addCursorBelow", keys: "mod+alt+down" },
    ],
  },
  {
    titleKey: "shortcut.view",
    items: [
      { labelKey: "shortcut.sidebar", keys: "mod+b" },
      { labelKey: "shortcut.toggleOutline", keys: "mod+shift+u" },
      { labelKey: "blame.toggle", keys: "mod+alt+a" },
      { labelKey: "shortcut.zoomIn", keys: "mod+=" },
      { labelKey: "shortcut.zoomOut", keys: "mod+-" },
      { labelKey: "shortcut.zoomReset", keys: "mod+0" },
      { labelKey: "shortcut.settings", keys: "mod+," },
      { labelKey: "shortcut.refresh", keys: "mod+r" },
      { labelKey: "shortcut.openFile", keys: "mod+shift+o" },
      { labelKey: "shortcut.openWorkspaceFile", keys: "mod+alt+o" },
      { labelKey: "shortcut.openFolder", keys: "mod+o" },
    ],
  },
];

export const ShortcutsModal = memo(function ShortcutsModal() {
  const t = useT();
  const open = useAppStore((state) => state.shortcutsOpen);
  const setOpen = useAppStore((state) => state.setShortcutsOpen);

  return (
    <Modal open={open} onClose={() => setOpen(false)} title={t("shortcut.title")} size="md">
      <div className="shortcuts">
        {GROUPS.map((group) => (
          <section className="shortcuts__group" key={group.titleKey}>
            <h4 className="shortcuts__title">{t(group.titleKey)}</h4>
            {group.items.map((item) => (
              <div className="shortcuts__row" key={item.labelKey}>
                <span>{t(item.labelKey)}</span>
                <Kbd keys={item.keys} />
              </div>
            ))}
          </section>
        ))}
      </div>
    </Modal>
  );
});
