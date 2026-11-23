import { useCallback, useEffect, useRef, useState, type CSSProperties, type WheelEvent as ReactWheelEvent } from "react";
import {
  Ellipsis,
  GitCommitHorizontal,
  GitCompareArrows,
  Pin,
  X,
} from "lucide-react";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { copyText, revealPath } from "@/lib/ipc";
import { baseName } from "@/lib/path";
import type { Tab } from "@/types";
import { shortcut } from "@/lib/platform";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { MOTION, useReducedMotion } from "@/hooks/useMotion";
import { runViewTransition } from "@/hooks/viewTransition";
import "./tabs.css";

/** Measured once when closing starts; the next frame collapses it to 0. */
interface ClosingTab {
  width: number;
  collapsed: boolean;
}

export function TabBar() {
  const t = useT();
  const tabs = useAppStore((state) => state.tabs);
  const activeTabId = useAppStore((state) => state.activeTabId);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const activateTab = useAppStore((state) => state.activateTab);
  const closeTab = useAppStore((state) => state.closeTab);
  const pinTab = useAppStore((state) => state.pinTab);
  const reorderTab = useAppStore((state) => state.reorderTab);
  const closeAllTabs = useAppStore((state) => state.closeAllTabs);
  const closeOtherTabs = useAppStore((state) => state.closeOtherTabs);
  const tabBarMode = useAppStore((state) => state.settings.tabBarMode);

  const [menu, setMenu] = useState<{ x: number; y: number; tab: Tab } | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [closing, setClosing] = useState<Record<string, ClosingTab>>({});
  const trackRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const closingTimers = useRef(new Map<string, number>());
  const closingIds = useRef(new Set<string>());

  const visibleTabs = tabs.filter((tab) => tab.workspaceId === activeWorkspaceId);

  useEffect(() => {
    return () => {
      for (const timer of closingTimers.current.values()) window.clearTimeout(timer);
      closingTimers.current.clear();
      closingIds.current.clear();
    };
  }, []);

  /**
   * Plays the tab exit beat: fade + width collapse (~120ms), then the store
   * removes the tab. Reduced motion skips straight to closeTab().
   */
  const requestClose = useCallback(
    (tabId: string) => {
      if (reducedMotion) {
        closeTab(tabId);
        return;
      }
      if (closingIds.current.has(tabId)) return;
      const element = Array.from(
        trackRef.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? [],
      ).find((item) => item.dataset.tabId === tabId);
      const width = element?.getBoundingClientRect().width ?? 0;
      closingIds.current.add(tabId);
      setClosing((previous) => ({ ...previous, [tabId]: { width, collapsed: false } }));
      // Next frame: the measured width is committed, so width can transition.
      window.requestAnimationFrame(() => {
        setClosing((previous) =>
          previous[tabId] ? { ...previous, [tabId]: { ...previous[tabId], collapsed: true } } : previous,
        );
      });
      const timer = window.setTimeout(() => {
        closingTimers.current.delete(tabId);
        closingIds.current.delete(tabId);
        setClosing((previous) => {
          if (!(tabId in previous)) return previous;
          const next = { ...previous };
          delete next[tabId];
          return next;
        });
        closeTab(tabId);
      }, MOTION.tabExit);
      closingTimers.current.set(tabId, timer);
    },
    [closeTab, reducedMotion],
  );

  useEffect(() => {
    if (!activeTabId || tabBarMode !== "scroll") return;
    const element = trackRef.current?.querySelector<HTMLElement>('[data-tab-id="' + activeTabId + '"]');
    element?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeTabId, tabBarMode]);

  const selectTab = useCallback(
    (tabId: string) => {
      // Clicking the already-active tab must not start a view transition; its
      // top-layer snapshot otherwise swallows the close button's click.
      if (tabId === activeTabId) return;
      if (reducedMotion) {
        activateTab(tabId);
        return;
      }
      runViewTransition(() => activateTab(tabId));
    },
    [activeTabId, activateTab, reducedMotion],
  );

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (tabBarMode !== "scroll" || !trackRef.current) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      trackRef.current.scrollLeft += event.deltaY;
    },
    [tabBarMode],
  );

  const tabMenuItems = (tab: Tab): MenuEntry[] => [
    {
      id: "close",
      label: t("tabs.close"),
      icon: X,
      shortcut: shortcut("mod+w"),
      onSelect: () => requestClose(tab.id),
    },
    {
      id: "close-others",
      label: t("tabs.closeOthers"),
      onSelect: () => closeOtherTabs(tab.id),
    },
    {
      id: "close-all",
      label: t("tabs.closeAll"),
      onSelect: () => closeAllTabs(),
    },
    { id: "sep-1", separator: true },
    {
      id: "pin",
      label: tab.pinned ? t("tabs.unpin") : t("tabs.pin"),
      icon: Pin,
      onSelect: () => pinTab(tab.id),
    },
    { id: "sep-2", separator: true },
    {
      id: "copy-path",
      label: t("tabs.copyPath"),
      onSelect: () => {
        if (tab.target.kind === "commit") return;
        void copyText(tab.target.path);
      },
    },
    {
      id: "copy-rel",
      label: t("tabs.copyRelativePath"),
      disabled: tab.target.kind === "commit",
      onSelect: () => {
        if (tab.target.kind === "commit") return;
        void copyText(tab.target.relPath);
      },
    },
    {
      id: "reveal",
      label: t("tabs.reveal"),
      disabled: tab.target.kind === "commit",
      onSelect: () => {
        if (tab.target.kind === "commit") return;
        void revealPath(tab.target.path);
      },
    },
  ];

  return (
    <div className={"tabbar tabbar--" + tabBarMode} data-tab-mode={tabBarMode}>
      <div className="tabbar__track" ref={trackRef} role="tablist" onWheel={handleWheel}>
        {visibleTabs.map((tab, index) => {
          const active = tab.id === activeTabId;
          const closingTab = closing[tab.id];
          const closingStyle = closingTab
            ? ({
                width: closingTab.collapsed ? 0 : closingTab.width,
                minWidth: closingTab.collapsed ? 0 : closingTab.width,
                maxWidth: closingTab.collapsed ? 0 : closingTab.width,
              } as CSSProperties)
            : undefined;
          return (
            <div
              key={tab.id}
              data-tab-id={tab.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              draggable={!closingTab}
              className={
                "tabbar__tab" +
                (active ? " is-active" : "") +
                (tab.preview ? " is-preview" : "") +
                (tab.pinned ? " is-pinned" : "") +
                (closingTab ? " is-closing" : "")
              }
              style={closingStyle}
              onMouseDown={(event) => {
                if (closingTab) return;
                if (event.button === 1) {
                  event.preventDefault();
                  requestClose(tab.id);
                  return;
                }
                if (event.button !== 0) return;
                selectTab(tab.id);
              }}
              onDoubleClick={() => pinTab(tab.id)}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({ x: event.clientX, y: event.clientY, tab });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  selectTab(tab.id);
                }
              }}
              onDragStart={(event) => {
                setDraggingId(tab.id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", tab.id);
              }}
              onDragEnd={() => setDraggingId(null)}
              onDragOver={(event) => {
                if (draggingId && draggingId !== tab.id) event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (draggingId && draggingId !== tab.id) reorderTab(draggingId, index);
                setDraggingId(null);
              }}
            >
              {tab.pinned ? <Pin size={11} className="tabbar__pin" /> : null}
              {tab.target.kind === "file" ? (
                <FileTypeIcon name={baseName(tab.target.path)} size={15} className="tabbar__icon" />
              ) : tab.target.kind === "git-diff" ? (
                <GitCompareArrows size={15} strokeWidth={1.7} className="tabbar__icon" />
              ) : (
                <GitCommitHorizontal size={15} strokeWidth={1.7} className="tabbar__icon" />
              )}
              <span className="tabbar__label">
                {tab.target.kind === "git-diff"
                  ? t("tabs.diffLabel", { name: tab.title })
                  : tab.target.kind === "commit"
                    ? t("tabs.commitLabel", { id: tab.title })
                    : tab.title}
              </span>
              {tab.dirty ? (
                <span
                  className="tabbar__dirty"
                  role="img"
                  title={t("edit.unsaved")}
                  aria-label={t("edit.unsaved")}
                />
              ) : null}
              <button
                type="button"
                className="tabbar__close"
                aria-label={t("tabs.close")}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  requestClose(tab.id);
                }}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
        {visibleTabs.length === 0 ? <div className="tabbar__placeholder" /> : null}
      </div>
      <div className="tabbar__actions">
        <IconButton
          icon={Ellipsis}
          label={t("common.more")}
          size="sm"
          onClick={(event) => {
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            setMoreMenu({ x: rect.right - 190, y: rect.bottom + 4 });
          }}
          disabled={visibleTabs.length === 0}
        />
      </div>
      {menu ? (
        <Menu x={menu.x} y={menu.y} items={tabMenuItems(menu.tab)} onClose={() => setMenu(null)} />
      ) : null}
      {moreMenu ? (
        <Menu
          x={moreMenu.x}
          y={moreMenu.y}
          items={[
            { id: "close-all", label: t("tabs.closeAll"), icon: X, onSelect: () => closeAllTabs() },
            {
              id: "close-others",
              label: t("tabs.closeOthers"),
              disabled: !activeTabId,
              onSelect: () => activeTabId && closeOtherTabs(activeTabId),
            },
          ]}
          onClose={() => setMoreMenu(null)}
        />
      ) : null}
    </div>
  );
}
