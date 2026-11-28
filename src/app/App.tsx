import { useEffect, useState, type CSSProperties } from "react";
import { useAppStore } from "@/store/appStore";
import { useThemeSync } from "@/app/useTheme";
import { useGlobalShortcuts } from "@/app/shortcuts";
import { useBootRecovery } from "@/app/hooks/useBootRecovery";
import { useWorkspaceWatchers } from "@/app/hooks/useWorkspaceWatchers";
import { useFsChangeEvents } from "@/app/hooks/useFsChangeEvents";
import { useNoticeTimers, useWorkspaceErrorTimer } from "@/app/hooks/useToastTimers";
import { useShellChrome } from "@/app/hooks/useShellChrome";
import { useSidebarResize, useTerminalResize } from "@/app/hooks/usePanelResize";
import { useNativeMenu } from "@/app/hooks/useNativeMenu";
import { useOpenRequests } from "@/app/hooks/useOpenRequests";
import { useUiZoomSync } from "@/app/hooks/useUiZoom";
import { ZoomIndicator } from "@/app/layout/ZoomIndicator";
import { MediaLightboxHost } from "@/features/viewer/markdown/MediaLightbox";
import { useWindowCloseGuard } from "@/app/hooks/useWindowCloseGuard";
import { useSplitResize } from "@/app/hooks/useSplitResize";
import { useThemeCrossfade } from "@/app/hooks/useThemeCrossfade";
import { useDocumentTitle } from "@/app/hooks/useDocumentTitle";
import { TitleBar } from "@/app/layout/TitleBar";
import { ActivityRail } from "@/app/layout/ActivityRail";
import { Sidebar } from "@/app/layout/Sidebar";
import { StatusBar } from "@/app/layout/StatusBar";
import { FileWorkspacePane } from "@/app/layout/FileWorkspacePane";
import { BootErrorScreen, BootScreen } from "@/app/layout/BootScreen";
import { ViewerStage } from "@/app/layout/ViewerStage";
import { TerminalDrawer } from "@/app/layout/TerminalDrawer";
import { OutlineDrawer } from "@/app/layout/OutlineDrawer";
import { AppToasts } from "@/app/layout/AppToasts";
import { TabBar } from "@/features/tabs/TabBar";
import { useTextViewerCache } from "@/features/viewer/ViewerCache";
import { WorkspaceCreateDialog } from "@/features/workspace/WorkspaceCreateDialog";
import { CommandPalette } from "@/features/command/CommandPalette";
import { QuickOpen } from "@/features/search/QuickOpen";
import { SettingsModal } from "@/features/settings/SettingsModal";
import { ShortcutsModal } from "@/features/settings/ShortcutsModal";
import { useUpdateScheduler } from "@/features/update/useUpdateScheduler";
import { isMarkdownPath, viewerKindForPath } from "@/lib/language";
import { isCodeSymbolPath } from "@/features/codeintel/symbols";
import { useReducedMotion } from "@/hooks/useMotion";
import { installMouseNavigation } from "@/features/navigation/navigation";
import { installCssTipWarmth } from "@/ui/tooltipWarmth";

export default function App() {
  const hydrated = useAppStore((state) => state.hydrated);
  const bootError = useAppStore((state) => state.bootError);
  const workspaces = useAppStore((state) => state.workspaces);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const terminalOpen = useAppStore((state) => state.terminalOpen);
  const outlineOpen = useAppStore((state) => state.outlineOpen);
  // Only the settings the shell renders itself: subscribing to the whole object
  // re-rendered the entire tree for unrelated changes (font size, word wrap,
  // every tick of the material opacity slider).
  const sidebarWidthSetting = useAppStore((state) => state.settings.sidebarWidth);
  const terminalHeightSetting = useAppStore((state) => state.settings.terminalHeight);
  const reduceMotionSetting = useAppStore((state) => state.settings.reduceMotion);
  const language = useAppStore((state) => state.settings.language);
  const showOutlineSetting = useAppStore((state) => state.settings.showOutline);
  const outlineWidth = useAppStore((state) => state.settings.outlineWidth);
  const ignorePatterns = useAppStore((state) => state.settings.ignorePatterns);
  const showIgnored = useAppStore((state) => state.settings.showIgnored);
  const welcomeOpen = useAppStore((state) => state.welcomeOpen);
  const sidebarView = useAppStore((state) => state.sidebarView);
  const workspaceError = useAppStore((state) => state.workspaceError);
  const notice = useAppStore((state) => state.notice);
  const dismissNotice = useAppStore((state) => state.dismissNotice);
  const setWorkspaceError = useAppStore((state) => state.setWorkspaceError);
  const tabs = useAppStore((state) => state.tabs);
  const activeTabId = useAppStore((state) => state.activeTabId);
  const secondaryTabId = useAppStore((state) => state.secondaryTabId);
  const focusedPane = useAppStore((state) => state.focusedPane);
  const splitRatio = useAppStore((state) => state.splitRatio);
  const setFocusedPane = useAppStore((state) => state.setFocusedPane);
  const setSplitRatio = useAppStore((state) => state.setSplitRatio);
  const closeSplit = useAppStore((state) => state.closeSplit);
  const swapPanes = useAppStore((state) => state.swapPanes);
  const requestSaveFocused = useAppStore((state) => state.requestSaveFocused);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const fsNotice = useAppStore((state) => state.fsNotice);
  const dismissFsNotice = useAppStore((state) => state.dismissFsNotice);
  const draftNotice = useAppStore((state) => state.draftNotice);
  const dismissDraftNotice = useAppStore((state) => state.dismissDraftNotice);

  useThemeSync();
  useUiZoomSync(hydrated);
  useGlobalShortcuts();
  // Mouse back / forward buttons, window-wide (one handler, one step per press).
  useEffect(() => installMouseNavigation(), []);
  // CSS [data-tip] tooltips share the warm start with IconButton's tips.
  useEffect(() => installCssTipWarmth(), []);

  // Effects below keep the registration order they had when this file held
  // them inline; each hook owns one contiguous run of them.
  useBootRecovery(hydrated);
  useWorkspaceWatchers({ workspaces, hydrated, ignorePatterns, showIgnored });
  useFsChangeEvents();
  useNoticeTimers({
    fsNotice,
    dismissFsNotice,
    notice,
    dismissNotice,
    draftNotice,
    dismissDraftNotice,
  });
  const {
    sidebarWidth,
    setSidebarWidth,
    sidebarHidden,
    terminalHeight,
    setTerminalHeight,
    narrowViewport,
    terminalEverOpened,
  } = useShellChrome({
    sidebarWidthSetting,
    terminalHeightSetting,
    reduceMotionSetting,
    sidebarOpen,
    terminalOpen,
    language,
    hydrated,
  });
  const { resizingTerminal, setResizingTerminal, terminalRef } = useTerminalResize(
    terminalHeight,
    setTerminalHeight,
    updateSettings,
  );
  useNativeMenu();
  useOpenRequests(hydrated);
  useUpdateScheduler(hydrated);
  useWorkspaceErrorTimer(workspaceError, setWorkspaceError);
  useWindowCloseGuard();
  const split = useSplitResize(splitRatio, setSplitRatio);
  const { resizing, setResizing, sidebarRef } = useSidebarResize(
    sidebarWidth,
    setSidebarWidth,
    updateSettings,
  );

  const workspace = workspaces.find((item) => item.id === activeWorkspaceId) ?? null;
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  // The store normalises the split on every mutation; this guard keeps the
  // first render after a race from ever mounting a duplicate or missing tab.
  const secondaryTab =
    secondaryTabId && secondaryTabId !== activeTabId
      ? (tabs.find((tab) => tab.id === secondaryTabId) ?? null)
      : null;
  // Outline and save-from-menu follow the focused pane.
  const focusedTab = focusedPane === "secondary" && secondaryTab ? secondaryTab : activeTab;
  const activeFilePath = focusedTab?.target.kind === "file" ? focusedTab.target.path : null;
  const splitOpen = !(welcomeOpen || !workspace) && Boolean(secondaryTab);
  const showOutline =
    outlineOpen &&
    !welcomeOpen &&
    showOutlineSetting &&
    // Narrow windows give the two viewers the outline's space instead.
    !(splitOpen && narrowViewport) &&
    activeFilePath !== null &&
    (isMarkdownPath(activeFilePath) || isCodeSymbolPath(activeFilePath) || viewerKindForPath(activeFilePath) === "notebook" || viewerKindForPath(activeFilePath) === "pdf");

  // Recently used code/Markdown viewers stay mounted (visible or hidden) so a
  // tab switch never re-reads a file or rebuilds the CodeMirror/Markdown DOM.
  // The cache expires entries on tab close, workspace switch and when a target
  // disappears (see useTextViewerCache), and caps itself at four viewers.
  const viewerCache = useTextViewerCache({
    tabs,
    activeTabId,
    secondaryTabId,
    workspaceId: activeWorkspaceId,
  });
  // Pane bodies and the hidden pool are plain DOM targets. Cached layers are
  // moved between them imperatively (see ViewerCache), never re-parented by
  // React, so a viewer instance survives a switch between panes and the pool.
  const [primaryBody, setPrimaryBody] = useState<HTMLDivElement | null>(null);
  const [secondaryBody, setSecondaryBody] = useState<HTMLDivElement | null>(null);
  const [viewerPool, setViewerPool] = useState<HTMLDivElement | null>(null);

  const reducedMotion = useReducedMotion();

  useThemeCrossfade(reducedMotion);
  useDocumentTitle(focusedTab);

  if (!hydrated) return <BootScreen />;
  if (bootError) return <BootErrorScreen message={bootError} />;

  return (
    <div
      className="app"
      data-resizing={resizing ? "true" : "false"}
      data-resizing-terminal={resizingTerminal ? "true" : "false"}
      data-resizing-split={split.draggingSplit ? "true" : "false"}
    >
      <TitleBar />
      {/* The rail spans the full height between title bar and status bar; the
          terminal drawer opens in the column beside it, so opening it never
          moves the rail buttons out from under the pointer. */}
      <div className="app-frame">
        <ActivityRail />
        <div className="app-column">
          <div className="app-body">
            <aside
              className="app-sidebar"
              ref={sidebarRef}
              style={{
                width: sidebarOpen ? sidebarWidth : 0,
                display: sidebarHidden ? "none" : undefined,
                "--sidebar-width": sidebarWidth + "px",
              } as CSSProperties}
              data-closed={sidebarOpen ? "false" : "true"}
              aria-hidden={!sidebarOpen}
            >
              {workspace?.kind === "file" && workspace.entryFile && sidebarView !== "files" ? (
                <FileWorkspacePane view={sidebarView} />
              ) : (
                <Sidebar />
              )}
            </aside>
            {sidebarOpen ? (
              <div
                className="app-resizer"
                role="separator"
                aria-orientation="vertical"
                onPointerDown={(event) => {
                  event.preventDefault();
                  setResizing(true);
                }}
              />
            ) : null}
            <main className="app-main">
              <TabBar />
              <ViewerStage
                workspace={workspace}
                activeTab={activeTab}
                secondaryTab={secondaryTab}
                welcomeOpen={welcomeOpen}
                splitOpen={splitOpen}
                focusedPane={focusedPane}
                splitRatio={splitRatio}
                setFocusedPane={setFocusedPane}
                setSplitRatio={setSplitRatio}
                swapPanes={swapPanes}
                closeSplit={closeSplit}
                split={split}
                viewerCache={viewerCache}
                primaryBody={primaryBody}
                setPrimaryBody={setPrimaryBody}
                secondaryBody={secondaryBody}
                setSecondaryBody={setSecondaryBody}
                viewerPool={viewerPool}
                setViewerPool={setViewerPool}
              />
            </main>
            <OutlineDrawer open={showOutline} hasWorkspace={workspace !== null} width={outlineWidth} />
          </div>
          {terminalEverOpened ? (
            <TerminalDrawer
              terminalOpen={terminalOpen}
              terminalHeight={terminalHeight}
              terminalRef={terminalRef}
              setResizingTerminal={setResizingTerminal}
            />
          ) : null}
        </div>
      </div>
      {/* The welcome page covers the open tab: the status bar describes what is
          on screen, so it shows no file (no read-only chip, no path) there. */}
      <StatusBar workspace={workspace} activeTab={welcomeOpen || !workspace ? null : activeTab} />
      <CommandPalette />
      <QuickOpen />
      <SettingsModal />
      <WorkspaceCreateDialog />
      <ShortcutsModal />
      <AppToasts
        workspaceError={workspaceError}
        setWorkspaceError={setWorkspaceError}
        notice={notice}
        dismissNotice={dismissNotice}
        fsNotice={fsNotice}
        dismissFsNotice={dismissFsNotice}
        draftNotice={draftNotice}
        dismissDraftNotice={dismissDraftNotice}
      />
      <MediaLightboxHost />
      <ZoomIndicator />
    </div>
  );
}
