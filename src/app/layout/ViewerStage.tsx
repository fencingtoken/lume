import type { CSSProperties } from "react";
import { useT } from "@/i18n";
import { ViewerPane } from "@/features/viewer/ViewerPane";
import { SplitPane } from "@/features/viewer/SplitPane";
import { EmptyViewer } from "@/features/viewer/EmptyViewer";
import { CachedViewerLayer, type TextViewerCache } from "@/features/viewer/ViewerCache";
import { Welcome } from "@/features/workspace/Welcome";
import { splitPercent, splitRatioAttr, type useSplitResize } from "@/app/hooks/useSplitResize";
import type { PaneFocus, Tab, Workspace } from "@/types";

interface ViewerStageProps {
  workspace: Workspace | null;
  activeTab: Tab | null;
  secondaryTab: Tab | null;
  welcomeOpen: boolean;
  splitOpen: boolean;
  focusedPane: PaneFocus;
  splitRatio: number;
  setFocusedPane: (pane: PaneFocus) => void;
  setSplitRatio: (ratio: number) => void;
  swapPanes: () => void;
  closeSplit: () => void;
  split: ReturnType<typeof useSplitResize>;
  viewerCache: TextViewerCache;
  primaryBody: HTMLDivElement | null;
  setPrimaryBody: (element: HTMLDivElement | null) => void;
  secondaryBody: HTMLDivElement | null;
  setSecondaryBody: (element: HTMLDivElement | null) => void;
  viewerPool: HTMLDivElement | null;
  setViewerPool: (element: HTMLDivElement | null) => void;
}

/** The viewer section: primary pane, optional split pane and the hidden viewer cache pool. */
export function ViewerStage({
  workspace,
  activeTab,
  secondaryTab,
  welcomeOpen,
  splitOpen,
  focusedPane,
  splitRatio,
  setFocusedPane,
  setSplitRatio,
  swapPanes,
  closeSplit,
  split: { splitRef, splitterRef, draggingSplit, setDraggingSplit },
  viewerCache,
  primaryBody,
  setPrimaryBody,
  secondaryBody,
  setSecondaryBody,
  viewerPool,
  setViewerPool,
}: ViewerStageProps) {
  const t = useT();
  const showWelcome = welcomeOpen || !workspace;
  const primaryFocused = !splitOpen || focusedPane === "primary";
  // Only the visible slots receive a cached layer; the rest stay parked in the
  // hidden pool. The welcome screen covers the stage, so every layer hides then.
  const primaryCacheId = showWelcome ? null : viewerCache.primaryId;
  const secondaryCacheId = showWelcome || !splitOpen ? null : viewerCache.secondaryId;
  const cacheHostFor = (id: string): HTMLDivElement | null =>
    id === primaryCacheId ? primaryBody : id === secondaryCacheId ? secondaryBody : null;
  const cacheActiveFor = (id: string): boolean =>
    id === primaryCacheId
      ? primaryFocused
      : id === secondaryCacheId
        ? focusedPane === "secondary"
        : false;

  return (
    <section
      className="app-viewer"
      ref={splitRef}
      data-split={splitOpen ? "true" : "false"}
      data-split-ratio={splitRatioAttr(splitRatio)}
      data-focused-pane={splitOpen ? focusedPane : "primary"}
      style={{ "--split-percent": splitPercent(splitRatio) } as CSSProperties}
      // Cached viewers live in portals, so a click inside the visible
      // layer never reaches the pane's own React capture handler. Resolve
      // the focused pane from the DOM ancestor instead.
      onPointerDownCapture={(event) => {
        if (!splitOpen) return;
        const pane = (event.target as HTMLElement | null)?.closest?.("[data-pane]");
        const name = pane instanceof HTMLElement ? pane.dataset.pane : undefined;
        if (name === "primary" || name === "secondary") setFocusedPane(name);
      }}
    >
      <div
        className={
          "app-viewer__pane app-viewer__pane--primary" + (primaryFocused ? " is-focused" : "")
        }
        data-pane="primary"
        data-tab-id={activeTab?.id ?? ""}
        onPointerDownCapture={() => {
          if (splitOpen) setFocusedPane("primary");
        }}
      >
        <div className="app-viewer__pane-body" ref={setPrimaryBody}>
          {showWelcome ? (
            <Welcome />
          ) : activeTab ? (
            primaryCacheId ? null : (
              // Remount on an external file change so the viewer re-reads
              // from disk; readers restore their saved position on mount.
              <ViewerPane
                key={activeTab.id + ":" + (activeTab.reloadToken ?? 0)}
                tab={activeTab}
                workspace={workspace}
                active={primaryFocused}
              />
            )
          ) : (
            <EmptyViewer workspace={workspace} />
          )}
        </div>
      </div>
      {splitOpen && secondaryTab && workspace ? (
        <>
          <div
            ref={splitterRef}
            className={"app-splitter" + (draggingSplit ? " is-dragging" : "")}
            role="separator"
            aria-orientation="vertical"
            aria-label={t("split.resizeHint")}
            aria-valuemin={25}
            aria-valuemax={75}
            aria-valuenow={Math.round(splitRatio * 100)}
            title={t("split.resizeHint")}
            tabIndex={0}
            data-split-ratio={splitRatioAttr(splitRatio)}
            onPointerDown={(event) => {
              event.preventDefault();
              setDraggingSplit(true);
            }}
            onDoubleClick={() => setSplitRatio(0.5)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              // Moving the divider left widens the secondary pane.
              setSplitRatio(splitRatio + (event.key === "ArrowLeft" ? 0.02 : -0.02));
            }}
          />
          <SplitPane
            key={secondaryTab.id + ":" + (secondaryTab.reloadToken ?? 0)}
            tab={secondaryTab}
            workspace={workspace}
            active={focusedPane === "secondary"}
            onFocus={() => setFocusedPane("secondary")}
            onSwap={swapPanes}
            onClose={closeSplit}
            bodyRef={setSecondaryBody}
            showViewer={secondaryCacheId === null}
          />
        </>
      ) : null}
      {/* Hidden cache layers. Zero-size + absolute, so they never take
          part in layout; each layer is display:none, aria-hidden and
          inert while parked here. */}
      <div
        className="viewer-cache"
        ref={setViewerPool}
        aria-hidden="true"
        data-viewer-cache="pool"
      >
        {workspace
          ? viewerCache.ids.map((id) => {
              const tab = viewerCache.tabsById.get(id);
              if (!tab) return null;
              return (
                <CachedViewerLayer
                  key={id}
                  tab={tab}
                  workspace={workspace}
                  active={cacheActiveFor(id)}
                  host={cacheHostFor(id)}
                  pool={viewerPool}
                />
              );
            })
          : null}
      </div>
    </section>
  );
}
