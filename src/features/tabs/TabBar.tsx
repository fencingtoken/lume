import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from "react";
import {
  Check,
  CircleAlert,
  Columns2,
  Ellipsis,
  FileDiff,
  GitCommitHorizontal,
  GitCompareArrows,
  GitPullRequestArrow,
  LocateFixed,
  PanelRightClose,
  ScrollText,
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
import { canRevealTab, revealInExplorer } from "@/features/explorer/revealInExplorer";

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
  if (tab.target.kind === "git-story") return tab.target.rootPath;
  if (tab.target.kind === "git-range") {
    return tab.target.headLabel + " ↔ " + tab.target.baseLabel + "\n" + tab.target.rootPath;
  }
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

/** Movement past this many CSS px starts a drag; below it the press is a click. */
const DRAG_THRESHOLD = 4;

/** The primary pointer that may still become a tab drag. */
interface DragCandidate {
  pointerId: number;
  tabId: string;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  session: TabDragSession | null;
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
  const closeTabsToRight = useAppStore((state) => state.closeTabsToRight);
  const secondaryTabId = useAppStore((state) => state.secondaryTabId);
  const openInSplit = useAppStore((state) => state.openInSplit);
  const closeSplit = useAppStore((state) => state.closeSplit);
  const tabBarMode = useAppStore((state) => state.settings.tabBarMode);
  // Defensive: the store normalises this, but the bar renders in the same tick.
  const splitTabId = secondaryTabId && secondaryTabId !== activeTabId ? secondaryTabId : null;

  const [menu, setMenu] = useState<{ x: number; y: number; tab: Tab } | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  // Copy actions close their menu at once; the result shows under the bar.
  const [copyToast, setCopyToast] = useState<{ id: number; ok: boolean } | null>(null);
  const copyToastTimer = useRef<number | null>(null);
  const copyWithFeedback = useCallback(async (text: string) => {
    const ok = await copyText(text);
    if (copyToastTimer.current !== null) window.clearTimeout(copyToastTimer.current);
    setCopyToast({ id: Date.now(), ok });
    copyToastTimer.current = window.setTimeout(() => {
      copyToastTimer.current = null;
      setCopyToast(null);
    }, ok ? 1500 : 3000);
  }, []);
  useEffect(
    () => () => {
      if (copyToastTimer.current !== null) window.clearTimeout(copyToastTimer.current);
    },
    [],
  );
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const drag = useRef<DragCandidate | null>(null);
  const autoScrollFrame = useRef<number | null>(null);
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

  const stopAutoScroll = useCallback(() => {
    if (autoScrollFrame.current !== null) cancelAnimationFrame(autoScrollFrame.current);
    autoScrollFrame.current = null;
  }, []);

  /**
   * While a drag runs, one rAF loop keeps auto-scroll alive at the ends of the
   * strip and re-reads the hovered slot as the content moves under a still
   * pointer: pointermove only fires when the pointer itself moves, so a
   * pointer parked at the edge would scroll once and stop without this.
   */
  const autoScrollStep = useCallback(() => {
    autoScrollFrame.current = null;
    const state = drag.current;
    if (!state?.session) return;
    state.session.autoscroll(state.lastX, reducedMotion);
    state.session.update(state.lastX, state.lastY);
    autoScrollFrame.current = requestAnimationFrame(autoScrollStep);
  }, [reducedMotion]);

  /**
   * Ends the gesture. A press that never crossed the threshold is a click and
   * selects its tab here, on release. A real drag commits reorderTab once: the
   * store update measures the bar synchronously, then the commit FLIPs from
   * the drawn positions. A cancelled one slides every tab home.
   */
  const endDrag = useCallback(
    (commit: boolean, clientX: number, clientY: number) => {
      const state = drag.current;
      drag.current = null;
      stopAutoScroll();
      const track = trackRef.current;
      track?.classList.remove("is-dragging");
      if (state && track?.hasPointerCapture?.(state.pointerId)) {
        track.releasePointerCapture(state.pointerId);
      }
      const session = state?.session ?? null;
      if (!session) {
        // A press that never became a drag is a click: select on release.
        if (commit && state) selectTab(state.tabId);
        return;
      }
      const target = commit ? session.update(clientX, clientY) : session.target;
      const moved = commit && session.from >= 0 && target !== session.from;
      if (moved) reorderTab(session.id, target);
      session.end(moved);
      setDraggingId(null);
    },
    [reorderTab, selectTab, stopAutoScroll],
  );

  const cancelDrag = useCallback(() => {
    const state = drag.current;
    if (!state) return;
    endDrag(false, state.lastX, state.lastY);
  }, [endDrag]);

  const handleTabPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, tab: Tab) => {
      if (event.button === 1) {
        event.preventDefault();
        requestClose(tab.id);
        return;
      }
      if (event.button !== 0) return;
      // Ctrl+click is the macOS secondary click; the menu owns it.
      if (event.ctrlKey) return;
      // The tab is selected on release (see endDrag): selecting on press
      // starts a View Transition whose snapshot can swallow the pointerup, and
      // a gesture that never sees its release could arm a drag forever.
      drag.current = {
        pointerId: event.pointerId,
        tabId: tab.id,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        session: null,
      };
    },
    [requestClose],
  );

  const handleTrackPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const state = drag.current;
      if (!state || event.pointerId !== state.pointerId) return;
      if (event.buttons === 0) {
        // The release was lost (a View Transition snapshot or another app took
        // it): finish the gesture instead of keeping a drag armed.
        if (state.session) cancelDrag();
        else drag.current = null;
        return;
      }
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      if (!state.session) {
        const dx = event.clientX - state.startX;
        const dy = event.clientY - state.startY;
        // A few pixels of hand tremor must stay a click.
        if (dx * dx + dy * dy <= DRAG_THRESHOLD * DRAG_THRESHOLD) return;
        const track = trackRef.current;
        if (!track) return;
        const session = new TabDragSession(
          track,
          state.tabId,
          tabBarMode === "wrap",
          !reducedMotion,
          state.startX,
          state.startY,
        );
        if (session.from < 0) {
          drag.current = null;
          return;
        }
        state.session = session;
        // Capture on the strip: the pointer may leave the tab, or the bar,
        // while the gesture continues.
        try {
          track.setPointerCapture(event.pointerId);
        } catch {
          // The pointer was released between the event and this call.
        }
        track.classList.add("is-dragging");
        setDraggingId(state.tabId);
        autoScrollFrame.current = requestAnimationFrame(autoScrollStep);
        event.preventDefault();
      }
      state.session.update(event.clientX, event.clientY);
    },
    [autoScrollStep, cancelDrag, reducedMotion, tabBarMode],
  );

  const handleTrackPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const state = drag.current;
      if (!state || event.pointerId !== state.pointerId) return;
      endDrag(true, event.clientX, event.clientY);
    },
    [endDrag],
  );

  const handleTrackPointerCancel = useCallback(() => {
    cancelDrag();
  }, [cancelDrag]);

  // Esc cancels an in-flight drag before any overlay sees the key.
  useEffect(() => {
    if (!draggingId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancelDrag();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancelDrag, draggingId]);

  // A bar that unmounts mid-gesture must not leave a rAF loop or offsets.
  useEffect(
    () => () => {
      stopAutoScroll();
      trackRef.current?.classList.remove("is-dragging");
      drag.current?.session?.end(true);
      drag.current = null;
    },
    [stopAutoScroll],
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
    const isLast = visibleTabs[visibleTabs.length - 1]?.id === tab.id;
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
        id: "close-right",
        label: t("tabs.closeRight"),
        disabled: isLast,
        onSelect: () => closeTabsToRight(tab.id),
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
        id: "reveal-in-tree",
        label: t("tabs.revealInTree"),
        icon: LocateFixed,
        // Only a file inside the workspace has a row; outside / diff tabs do not.
        disabled: !canRevealTab(tab.id),
        onSelect: () => {
          if (tab.target.kind === "file") revealInExplorer(tab.target.path, { explicit: true });
        },
      },
      {
        id: "copy-path",
        label: t("tabs.copyPath"),
        icon: ACTION_ICON.copyPath,
        disabled: !pathTarget,
        onSelect: () => {
          if (pathTarget) void copyWithFeedback(pathTarget.path);
        },
      },
      {
        id: "copy-rel",
        label: t("tabs.copyRelativePath"),
        icon: ACTION_ICON.copyRelativePath,
        disabled: !pathTarget,
        onSelect: () => {
          if (pathTarget) void copyWithFeedback(pathTarget.relPath);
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
      {/* A constant className: is-reordering/is-dragging are toggled by the
          gesture itself, and a React className change would wipe one of them. */}
      <div
        className="tabbar__track"
        ref={trackRef}
        role="tablist"
        onWheel={handleWheel}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={handleTrackPointerUp}
        onPointerCancel={handleTrackPointerCancel}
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
              // A drag gesture is pointer-driven; the tooltip is suppressed
              // while one runs so hovering neighbours shows nothing.
              title={draggingId ? undefined : tabTooltip(tab, language)}
              tabIndex={active ? 0 : -1}
              className={
                "tabbar__tab" +
                (active ? " is-active" : "") +
                (tab.preview ? " is-preview" : "") +
                (inSplit ? " is-split" : "") +
                (draggingId === tab.id ? " is-drag-source" : "")
              }
              onPointerDown={(event) => handleTabPointerDown(event, tab)}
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
              ) : tab.target.kind === "git-range" ? (
                <LineIcon icon={GitPullRequestArrow} size={16} className="tabbar__icon" />
              ) : tab.target.kind === "git-story" ? (
                <LineIcon icon={ScrollText} size={16} className="tabbar__icon" />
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
                onPointerDown={(event) => event.stopPropagation()}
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
            {
              id: "close-right",
              label: t("tabs.closeRight"),
              disabled: !activeTabId || visibleTabs[visibleTabs.length - 1]?.id === activeTabId,
              onSelect: () => activeTabId && closeTabsToRight(activeTabId),
            },
          ]}
          onClose={() => setMoreMenu(null)}
        />
      ) : null}
      {copyToast ? (
        <div
          key={copyToast.id}
          className={"tabbar-toast" + (copyToast.ok ? "" : " is-error")}
          role={copyToast.ok ? "status" : "alert"}
          data-copy-result={copyToast.ok ? "ok" : "failed"}
        >
          <LineIcon icon={copyToast.ok ? Check : CircleAlert} size={12} aria-hidden="true" />
          {copyToast.ok ? t("common.copied") : t("tabs.copyFailed")}
        </div>
      ) : null}
      <TabSwitcher />
    </div>
  );
}