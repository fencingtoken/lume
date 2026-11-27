import { useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent, type WheelEvent as ReactWheelEvent } from "react";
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
import type { Language, Tab } from "@/types";
import { useLanguage } from "@/i18n";
import { formatBlameTime } from "@/features/viewer/code/blame/model";
import { shortcut } from "@/lib/platform";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { useReducedMotion } from "@/hooks/useMotion";
import { runViewTransition } from "@/hooks/viewTransition";
import { TabDragSession, glideScroll, stopGlide, useTabBarMotion } from "./tabMotion";
import "./tabs.css";
import { TabSwitcher } from "./TabSwitcher";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

/** Full-path tooltip for a tab; a comparison shows both sides. */
function tabTooltip(tab: Tab, language: Language): string {
  if (tab.target.kind === "file-diff") {
    return tab.target.left.path + " ↔ " + tab.target.right.path;
  }
  if (tab.target.kind === "file-rev") {
    // Full path, the revision and its commit time (once known).
    const time = tab.target.time !== undefined ? " · " + formatBlameTime(tab.target.time, language) : "";
    return tab.target.rootPath.replace(/\/+$/, "") + "/" + tab.target.relPath + "\n@ " + tab.target.shortRev + time;
  }
  if (tab.target.kind === "file" || tab.target.kind === "git-diff") return tab.target.path;
  return tab.title;
}

/**
 * The tab target when it has exactly one file path (copy/reveal actions). A
 * revision tab (file-rev) shows history, not a file on disk: none.
 */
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

export function TabBar() {
  const t = useT();
  const language = useLanguage();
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
  const trackRef = useRef<HTMLDivElement>(null);
  const dragSession = useRef<TabDragSession | null>(null);
  const reducedMotion = useReducedMotion();

  const visibleTabs = tabs.filter((tab) => tab.workspaceId === activeWorkspaceId);

  // Close ghosts, neighbour FLIP, indicator slide and the kept-label crossfade
  // all follow the store; see tabMotion.ts.
  useTabBarMotion(trackRef, reducedMotion);

  /**
   * The store closes the tab at once (a dirty tab asks first); the leaving
   * ghost and the neighbours' slide are drawn by useTabBarMotion.
   */
  const requestClose = useCallback(
    (tabId: string) => {
      void closeTab(tabId);
    },
    [closeTab],
  );

  // Bring an off-screen active tab into view. Only the track scrolls (never an
  // ancestor); glideScroll keeps it within the motion budget.
  //
  // The geometry is read in an IntersectionObserver callback, which runs after
  // the browser's own layout of the frame. Reading offsetLeft right after the
  // commit forced a second, synchronous layout of the page on every tab switch
  // (the incoming viewer included). A fully visible tab needs no reads at all.
  useEffect(() => {
    const track = trackRef.current;
    if (!activeTabId || tabBarMode !== "scroll" || !track) return;
    const tab = tabElement(track, activeTabId);
    if (!tab || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        observer.disconnect();
        if (!entry || !tab.isConnected) return;
        const inset = parseFloat(getComputedStyle(track).paddingLeft) || 0;
        const box = entry.boundingClientRect;
        const root = entry.rootBounds;
        if (root && box.left >= root.left + inset - 0.5 && box.right <= root.right - inset + 0.5) return;
        const start = tab.offsetLeft - inset;
        const end = tab.offsetLeft + tab.offsetWidth + inset - track.clientWidth;
        const left = start < track.scrollLeft ? start : end > track.scrollLeft ? end : null;
        if (left === null) return;
        glideScroll(track, left, reducedMotion);
      },
      { root: track, threshold: 1 },
    );
    observer.observe(tab);
    return () => observer.disconnect();
  }, [activeTabId, tabBarMode, reducedMotion]);

  const endDrag = useCallback((instant: boolean) => {
    dragSession.current?.end(instant);
    dragSession.current = null;
    setDraggingId(null);
  }, []);

  const handleTrackDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    const session = dragSession.current;
    if (!session) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    session.update(event.clientX, event.clientY);
  }, []);

  const handleTrackDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      const session = dragSession.current;
      if (!session) return;
      event.preventDefault();
      const target = session.update(event.clientX, event.clientY);
      const moved = session.from >= 0 && target !== session.from;
      // Store first: its subscription measures the tabs where they are drawn,
      // offsets included; then the offsets go and the commit FLIPs from there.
      if (moved) reorderTab(session.id, target);
      endDrag(moved);
    },
    [endDrag, reorderTab],
  );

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
      stopGlide(trackRef.current);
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
      <div
        className="tabbar__track"
        ref={trackRef}
        role="tablist"
        onWheel={handleWheel}
        onDragOver={handleTrackDragOver}
        onDrop={handleTrackDrop}
      >
        {visibleTabs.map((tab) => {
          const active = tab.id === activeTabId;
          const inSplit = tab.id === splitTabId;
          return (
            <div
              key={tab.id}
              data-tab-id={tab.id}
              role="tab"
              aria-selected={active}
              title={tabTooltip(tab, language)}
              tabIndex={active ? 0 : -1}
              draggable
              className={
                "tabbar__tab" +
                (active ? " is-active" : "") +
                (tab.preview ? " is-preview" : "") +
                (inSplit ? " is-split" : "") +
                (draggingId === tab.id ? " is-drag-source" : "")
              }
              onMouseDown={(event) => {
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
                const track = trackRef.current;
                dragSession.current?.end(true);
                dragSession.current = track
                  ? new TabDragSession(track, tab.id, tabBarMode === "wrap", !reducedMotion)
                  : null;
                setDraggingId(tab.id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", tab.id);
              }}
              // A drop already ended the session; this covers Escape and
              // drops outside the bar: the tabs slide back to their slots.
              onDragEnd={() => {
                if (dragSession.current) endDrag(false);
              }}
            >
              {tab.target.kind === "file" && tab.outside ? (
                // Corner badge on the type icon: "outside the workspaces". It
                // stays off the slot right of the name, which belongs to the
                // unsaved dot, and is a hollow ring so it never reads as an action.
                <span className="tabbar__icon-host">
                  <FileTypeIcon name={baseName(tab.target.path)} size={15} className="tabbar__icon" />
                  <span
                    className="tabbar__outside"
                    title={t("tabs.outsideMarker")}
                    aria-label={t("tabs.outsideMarker")}
                    role="img"
                    data-outside="true"
                  />
                </span>
              ) : tab.target.kind === "file" ? (
                <FileTypeIcon name={baseName(tab.target.path)} size={15} className="tabbar__icon" />
              ) : tab.target.kind === "file-rev" ? (
                // Same corner-badge family as "outside": a small filled
                // diamond marks a historical, read-only version.
                <span className="tabbar__icon-host">
                  <FileTypeIcon name={baseName(tab.target.relPath)} size={15} className="tabbar__icon" />
                  <span
                    className="tabbar__revision"
                    title={t("blame.revisionMarker")}
                    aria-label={t("blame.revisionMarker")}
                    role="img"
                    data-revision="true"
                  />
                </span>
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
      <TabSwitcher />
    </div>
  );
}
