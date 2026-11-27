import { useEffect } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { cancelTabSwitcher, commitTabSwitcher, useTabSwitcher } from "./tabSwitcherState";

/**
 * The ⌃Tab list: a small palette-styled card, no backdrop. Rendered by the
 * tab bar; the keys that open and advance it live in the global shortcuts.
 */
export function TabSwitcher() {
  const t = useT();
  const open = useTabSwitcher((state) => state.open);
  const order = useTabSwitcher((state) => state.order);
  const index = useTabSwitcher((state) => state.index);
  const tabs = useAppStore((state) => state.tabs);

  useEffect(() => {
    if (!open) return;
    // Releasing ⌃ confirms; so does losing the window while ⌃ is still down.
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Control") commitTabSwitcher();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancelTabSwitcher();
      } else if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        commitTabSwitcher();
      }
    };
    const onBlur = () => commitTabSwitcher();
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  if (!open) return null;
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const rows = order.map((id) => byId.get(id)).filter((tab) => tab !== undefined);

  return createPortal(
    <div className="palette-layer tab-switcher-layer" onMouseDown={() => cancelTabSwitcher()}>
      <div
        className="palette tab-switcher"
        role="listbox"
        aria-label={t("shortcut.recentTab")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="palette__list">
          {rows.map((tab, row) => (
            <button
              key={tab.id}
              type="button"
              role="option"
              aria-selected={row === index}
              data-tab-id={tab.id}
              className={clsx("palette__item", row === index && "is-active")}
              onMouseMove={() => {
                if (useTabSwitcher.getState().index !== row) useTabSwitcher.setState({ index: row });
              }}
              onClick={() => commitTabSwitcher(row)}
            >
              <FileTypeIcon name={tab.title} size={14} className="palette__item-icon" />
              <span className="palette__item-label">{tab.title}</span>
              {tab.subtitle ? <span className="palette__item-shortcut tab-switcher__dir">{tab.subtitle}</span> : null}
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
