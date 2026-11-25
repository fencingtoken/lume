import { useCallback, useEffect, useRef, useState, type CSSProperties, type WheelEvent as ReactWheelEvent } from "react";
import {
  Columns2,
  Ellipsis,
  FileDiff,
  GitCommitHorizontal,
  GitCompareArrows,
  PanelRightClose,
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
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

/** Full-path tooltip for a tab; a comparison shows both sides. */
function tabTooltip(tab: Tab): string {
  if (tab.target.kind === "file-diff") {
    return tab.target.left.path + " ↔ " + tab.target.right.path;
  }
  if (tab.target.kind === "file" || tab.target.kind === "git-diff") return tab.target.path;
  return tab.title;
}

/** The tab target when it has exactly one file path (copy/reveal actions). */
function pathTargetOf(tab: Tab): { path: string; relPath: string } | null {
  return tab.target.kind === "file" || tab.target.kind === "git-diff" ? tab.target : null;
}

/**
 * The rendered element of a tab. Tab ids embed file paths, which may contain
 * quotes or backslashes, so an id is never spliced into a selector: a quote in a
 * file name made querySelector throw and took the whole window down.
 */
function tabElement(track: HTMLElement | null, tabId: string): HTMLElement | null {
  if (!track) return null;
  return (
    Array.from(track.querySelectorAll<HTMLElement>("[data-tab-id]")).find(
      (item) => item.dataset.tabId === tabId,
    ) ?? null
  );
}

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
  const keepTab = useAppStore((state) => state.keepTab);
  const reorderTab = useAppStore((state) => state.reorderTab);
  const closeAllTabs = useAppStore((state) => state.closeAllTabs);
  const closeOtherTabs = useAppStore((state) => state.closeOtherTabs);
  const secondaryTabId = useAppStore((state) => state.secondaryTabId);
  const openInSplit = useAppStore((state) => state.openInSplit);
  const closeSplit = useAppStore((state) => state.closeSplit);
  const tabBarMode = useAppStore((state) => state.settings.tabBarMode);
  // Defensive: the store normalises this, but the bar renders in the same tick.
  const splitTabId = secondaryTabId && secondaryTabId !== activeTabId ? secondaryTabId : null;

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
      const width = tabElement(trackRef.current, tabId)?.getBoundingClientRect().width ?? 0;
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
    tabElement(trackRef.current, activeTabId)?.scrollIntoView({ inline: "nearest", block: "nearest" });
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

  const tabMenuItems = (tab: Tab): MenuEntry[] => {
    const pathTarget = pathTargetOf(tab);
    return [
      {
        id: "close",
        label: t("tabs.close"),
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
      ...(tab.preview
        ? ([
            { id: "sep-1", separator: true },
            { id: "keep", label: t("tabs.keepOpen"), onSelect: () => keepTab(tab.id) },
          ] satisfies MenuEntry[])
        : []),
      { id: "sep-split", separator: true },
      {
        id: "open-in-split",
        label: t("tabs.openToSide"),
        icon: Columns2,
        // The active tab already owns the primary pane, and the secondary tab
        // is already on the side; both would duplicate a pane.
        disabled: tab.id === activeTabId || tab.id === splitTabId,
        onSelect: () => openInSplit(tab.id),
      },
      ...(splitTabId
        ? [
            {
              id: "close-split",
              label: t("tabs.closeSplit"),
              icon: PanelRightClose,
              onSelect: () => closeSplit(),
            },
          ]
        : []),
      { id: "sep-2", separator: true },
      {
        id: "copy-path",
        label: t("tabs.copyPath"),
        icon: ACTION_ICON.copyPath,
        disabled: !pathTarget,
        onSelect: () => {
          if (pathTarget) void copyText(pathTarget.path);
        },
      },
      {
        id: "copy-rel",
        label: t("tabs.copyRelativePath"),
        icon: ACTION_ICON.copyRelativePath,
        disabled: !pathTarget,
        onSelect: () => {
          if (pathTarget) void copyText(pathTarget.relPath);
        },
      },
      {
        id: "reveal",
        label: t("tabs.reveal"),
        icon: ACTION_ICON.reveal,
        disabled: !pathTarget,
        onSelect: () => {
          // A tab can outlive its file; revealing a vanished path fails quietly.
          if (pathTarget) void revealPath(pathTarget.path).catch(() => undefined);
        },
      },
    ];
  };

  return (
    <div className={"tabbar tabbar--" + tabBarMode} data-tab-mode={tabBarMode}>
      <div className="tabbar__track" ref={trackRef} role="tablist" onWheel={handleWheel}>
        {visibleTabs.map((tab, index) => {
          const active = tab.id === activeTabId;
          const inSplit = tab.id === splitTabId;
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
              title={tabTooltip(tab)}
              tabIndex={active ? 0 : -1}
              draggable={!closingTab}
              className={
                "tabbar__tab" +
                (active ? " is-active" : "") +
                (tab.preview ? " is-preview" : "") +
                (inSplit ? " is-split" : "") +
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
              onDoubleClick={() => keepTab(tab.id)}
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
              {tab.target.kind === "file" ? (
                <FileTypeIcon name={baseName(tab.target.path)} size={15} className="tabbar__icon" />
              ) : tab.target.kind === "git-diff" ? (
                <LineIcon icon={GitCompareArrows} size={16} className="tabbar__icon" />
              ) : tab.target.kind === "file-diff" ? (
                <LineIcon icon={FileDiff} size={16} className="tabbar__icon" />
              ) : (
                <LineIcon icon={GitCommitHorizontal} size={16} className="tabbar__icon" />
              )}
              <span className="tabbar__label">
                {tab.target.kind === "git-diff"
                  ? t("tabs.diffLabel", { name: tab.title })
                  : tab.target.kind === "commit"
                    ? t("tabs.commitLabel", { id: tab.title })
                    : tab.title}
              </span>
              {inSplit ? (
                <span
                  className="tabbar__split"
                  role="img"
                  title={t("tabs.splitMarker")}
                  aria-label={t("tabs.splitMarker")}
                >
                  <LineIcon icon={Columns2} size={12} aria-hidden="true" />
                </span>
              ) : null}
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
                <LineIcon icon={X} size={12} />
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
            { id: "close-all", label: t("tabs.closeAll"), onSelect: () => closeAllTabs() },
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
