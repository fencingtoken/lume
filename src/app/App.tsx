import { useEffect, useRef, useState, type CSSProperties } from "react";
import { GitBranch, Search } from "lucide-react";
import { clampSplitRatio, rootsOf, useAppStore } from "@/store/appStore";
import { useThemeSync } from "@/app/useTheme";
import { useGlobalShortcuts } from "@/app/shortcuts";
import { TitleBar } from "@/app/layout/TitleBar";
import { ActivityRail } from "@/app/layout/ActivityRail";
import { Sidebar } from "@/app/layout/Sidebar";
import { StatusBar } from "@/app/layout/StatusBar";
import { TabBar } from "@/features/tabs/TabBar";
import { ViewerPane } from "@/features/viewer/ViewerPane";
import { SplitPane } from "@/features/viewer/SplitPane";
import { EmptyViewer } from "@/features/viewer/EmptyViewer";
import { CachedViewerLayer, useTextViewerCache } from "@/features/viewer/ViewerCache";
import { Welcome } from "@/features/workspace/Welcome";
import { WorkspaceCreateDialog } from "@/features/workspace/WorkspaceCreateDialog";
import { OutlinePanel } from "@/features/outline/OutlinePanel";
import { CommandPalette } from "@/features/command/CommandPalette";
import { QuickOpen } from "@/features/search/QuickOpen";
import { SettingsModal } from "@/features/settings/SettingsModal";
import { ShortcutsModal } from "@/features/settings/ShortcutsModal";
import { TerminalPanel } from "@/features/terminal/TerminalPanel";
import { Logo } from "@/ui/Logo";
import type { FsChangeEvent } from "@/types";
import { isMarkdownPath } from "@/lib/language";
import { isCodeSymbolPath } from "@/features/viewer/code/symbols";
import { isTauri } from "@/lib/platform";
import { translate, useT } from "@/i18n";
import { api } from "@/lib/ipc";
import { flushPendingDrafts } from "@/lib/drafts";
import { formatBytes } from "@/lib/format";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { MOTION, usePresence, useReducedMotion } from "@/hooks/useMotion";
import type { SidebarView } from "@/types";

/**
 * A standalone file workspace has no folder tree, search index or git status.
 * Instead of faking those panes, show one calm, actionable empty state.
 */
function FileWorkspacePane({ view }: { view: Exclude<SidebarView, "files"> }) {
  const t = useT();
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  return (
    <div className="explorer">
      <div className="explorer-body">
        <div className="explorer-body__center">
          <EmptyState
            icon={view === "git" ? GitBranch : Search}
            title={t("open.paneUnavailableTitle")}
            description={t("open.paneUnavailableDesc")}
            action={
              <Button variant="soft" size="sm" onClick={() => setSidebarView("files")}>
                {t("open.paneShowFiles")}
              </Button>
            }
          />
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const t = useT();
  const init = useAppStore((state) => state.init);
  const booted = useRef(false);
  const watchedPaths = useRef<Set<string>>(new Set());
  const [sidebarWidth, setSidebarWidth] = useState(288);
  const [resizing, setResizing] = useState(false);
  // After the width transition finishes, remove the closed rail from layout
  // entirely so no child can leave a blank column behind.
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(260);
  const [resizingTerminal, setResizingTerminal] = useState(false);
  // Split divider: `dragSplitRatio` is the live value while dragging; the store
  // (and localStorage) only receives the committed value on pointer-up.
  const splitRef = useRef<HTMLElement | null>(null);
  const [dragSplitRatio, setDragSplitRatio] = useState<number | null>(null);
  // At narrow widths the outline is hidden while split so both viewers keep a
  // usable measure (the reader can close the split or resize the window).
  const [narrowViewport, setNarrowViewport] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 1100,
  );

  const hydrated = useAppStore((state) => state.hydrated);
  const bootError = useAppStore((state) => state.bootError);
  const workspaces = useAppStore((state) => state.workspaces);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const terminalOpen = useAppStore((state) => state.terminalOpen);
  // Once opened, the terminal surface stays mounted (hidden) so live PTY
  // sessions survive closing the drawer; only per-tab close kills a shell.
  const [terminalEverOpened, setTerminalEverOpened] = useState(terminalOpen);
  const outlineOpen = useAppStore((state) => state.outlineOpen);
  const settings = useAppStore((state) => state.settings);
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
  useGlobalShortcuts();

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void init();
  }, [init]);

  // A boot that never resolves used to leave the static logo forever. In dev,
  // reload once (HMR/WebView can be left in a bad state); if it stalls again,
  // surface an actionable error instead of an infinite splash.
  useEffect(() => {
    if (hydrated) {
      try {
        window.sessionStorage.removeItem("lume:boot-auto-reload");
      } catch {
        // Storage can be unavailable; recovery still works without it.
      }
      return;
    }
    const timer = window.setTimeout(() => {
      if (useAppStore.getState().hydrated) return;
      let retried = false;
      try {
        retried = window.sessionStorage.getItem("lume:boot-auto-reload") === "1";
      } catch {
        // Treat unavailable storage as already retried so we do not loop.
        retried = true;
      }
      if (import.meta.env.DEV && !retried) {
        try {
          window.sessionStorage.setItem("lume:boot-auto-reload", "1");
        } catch {
          // Ignore and fall through.
        }
        window.location.reload();
        return;
      }
      useAppStore.setState({
        hydrated: true,
        welcomeOpen: true,
        bootError: t("boot.stalled"),
      });
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [hydrated, t]);

  // Keep one read-only watcher per available workspace. Deriving the desired set
  // from the workspace list makes init, add, remove and "folder unavailable"
  // transitions idempotent: only the diff starts or stops a native watcher.
  useEffect(() => {
    if (!isTauri || !hydrated) return;
    // One watcher per *root*: a multi-root group watches every folder it owns,
    // and two workspaces sharing a folder share the same single watcher.
    const wanted = new Set<string>();
    for (const item of workspaces) {
      const roots = rootsOf(item);
      if (roots.length > 0) {
        for (const root of roots) {
          if (root.available !== false) wanted.add(root.path);
        }
      } else if (item.available !== false) {
        wanted.add(item.path);
      }
    }
    for (const path of Array.from(watchedPaths.current)) {
      if (wanted.has(path)) continue;
      watchedPaths.current.delete(path);
      void api.fsWatchStop(path).catch(() => undefined);
    }
    for (const path of wanted) {
      if (watchedPaths.current.has(path)) continue;
      watchedPaths.current.add(path);
      void api.fsWatchStart(path).catch(() => {
        watchedPaths.current.delete(path);
      });
    }
  }, [workspaces, hydrated]);

  useEffect(() => {
    const watched = watchedPaths.current;
    return () => {
      for (const path of watched) void api.fsWatchStop(path).catch(() => undefined);
      watched.clear();
    };
  }, []);

  // External changes arrive as a native event in the desktop app and as a
  // CustomEvent in the browser mock, so the e2e suite can drive the same action.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const apply = (payload: FsChangeEvent | null | undefined) => {
      if (!payload || typeof payload.workspace !== "string" || !Array.isArray(payload.paths)) return;
      useAppStore.getState().applyFsChange(payload);
    };
    const onMockEvent = (event: Event) => {
      apply((event as CustomEvent<FsChangeEvent>).detail);
    };
    window.addEventListener("lume:fs-change", onMockEvent as EventListener);
    if (isTauri) {
      void (async () => {
        try {
          const { listen } = await import("@tauri-apps/api/event");
          const stop = await listen<FsChangeEvent>("lume://fs-change", (event) =>
            apply(event.payload),
          );
          if (disposed) stop();
          else unlisten = stop;
        } catch {
          // Watching is an enhancement; manual refresh still works.
        }
      })();
    }
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("lume:fs-change", onMockEvent as EventListener);
    };
  }, []);

  useEffect(() => {
    if (fsNotice === null) return;
    const timer = window.setTimeout(() => dismissFsNotice(), 2000);
    return () => window.clearTimeout(timer);
  }, [fsNotice, dismissFsNotice]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => dismissNotice(), 2800);
    return () => window.clearTimeout(timer);
  }, [notice, dismissNotice]);

  // Draft recovery / overflow toast: "restored" is informational, overflow
  // warns that some unsaved text will not survive a restart.
  useEffect(() => {
    if (!draftNotice) return;
    const timer = window.setTimeout(
      () => dismissDraftNotice(),
      draftNotice.kind === "restored" ? 4500 : 9000,
    );
    return () => window.clearTimeout(timer);
  }, [draftNotice, dismissDraftNotice]);

  useEffect(() => {
    setSidebarWidth(settings.sidebarWidth);
  }, [settings.sidebarWidth]);

  useEffect(() => {
    document.documentElement.dataset.reduceMotion = settings.reduceMotion ? "true" : "false";
  }, [settings.reduceMotion]);

  useEffect(() => {
    setTerminalHeight(settings.terminalHeight);
  }, [settings.terminalHeight]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 1099px)");
    const update = () => setNarrowViewport(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (sidebarOpen) {
      setSidebarHidden(false);
      return;
    }
    const timer = window.setTimeout(() => setSidebarHidden(true), 280);
    return () => window.clearTimeout(timer);
  }, [sidebarOpen]);

  useEffect(() => {
    document.documentElement.style.setProperty("--material-alpha", String(settings.materialOpacity));
  }, [settings.materialOpacity]);

  useEffect(() => {
    if (terminalOpen) setTerminalEverOpened(true);
  }, [terminalOpen]);

  useEffect(() => {
    document.documentElement.lang = settings.language === "zh" ? "zh-CN" : "en";
    // The native macOS menu is rebuilt in the selected UI language.
    if (isTauri && hydrated) {
      void api.setAppLanguage(settings.language).catch(() => undefined);
    }
  }, [settings.language, hydrated]);

  useEffect(() => {
    if (!resizingTerminal) return;
    const onMove = (event: PointerEvent) => {
      const next = Math.min(620, Math.max(140, window.innerHeight - event.clientY - 26));
      setTerminalHeight(next);
    };
    const onUp = () => {
      setResizingTerminal(false);
      updateSettings({ terminalHeight });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [resizingTerminal, terminalHeight, updateSettings]);

  useEffect(() => {
    const handleMenu = (payload: string) => {
      const state = useAppStore.getState();
      switch (payload) {
        case "open-file":
          void state.openFileInteractive();
          break;
        case "open-workspace-file":
          void state.openWorkspaceFileInteractive();
          break;
        case "open-folder":
          void state.addWorkspaceInteractive();
          break;
        case "open-folder-as-workspace":
          void state.openFolderAsWorkspaceInteractive();
          break;
        case "refresh":
          state.refreshWorkspace();
          break;
        case "save":
          // The focused split pane owns the save command.
          state.requestSaveFocused();
          break;
        case "save-all":
          state.requestSaveAll();
          break;
        case "undo":
        case "redo": {
          const active = document.activeElement;
          if (active instanceof HTMLElement && active.closest(".cm-editor")) {
            window.dispatchEvent(
              new CustomEvent("lume:editor-command", { detail: payload }),
            );
          } else {
            // Native inputs/textareas still use WebKit's undo manager.
            document.execCommand(payload);
          }
          break;
        }
        case "toggle-sidebar":
          state.toggleSidebar();
          break;
        case "toggle-outline":
          state.toggleOutline();
          break;
        case "shortcuts":
          state.setShortcutsOpen(true);
          break;
        default:
          break;
      }
    };
    // The browser mock has no native menu; Playwright drives the same handler
    // through a CustomEvent so menu wiring is covered outside the desktop build.
    const onMockMenu = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "string") handleMenu(detail);
    };
    window.addEventListener("lume:menu", onMockMenu as EventListener);
    if (!isTauri) {
      return () => window.removeEventListener("lume:menu", onMockMenu as EventListener);
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const stop = await listen<string>("lume://menu", (event) => handleMenu(event.payload));
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // Native menu events are an enhancement; JS shortcuts still work.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("lume:menu", onMockMenu as EventListener);
    };
  }, []);

  useEffect(() => {
    if (!workspaceError) return;
    const timer = window.setTimeout(() => setWorkspaceError(null), 8000);
    return () => window.clearTimeout(timer);
  }, [workspaceError, setWorkspaceError]);

  useEffect(() => {
    if (!isTauri) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const current = getCurrentWindow();
        const stop = await current.onCloseRequested(async (event) => {
          event.preventDefault();
          const state = useAppStore.getState();
          // Unsaved edits are never dropped silently on quit.
          if (state.tabs.some((tab) => tab.dirty)) {
            const { confirm } = await import("@tauri-apps/plugin-dialog");
            const confirmed = await confirm(translate(state.settings.language, "edit.unsavedQuit"), {
              title: "Lume",
              kind: "warning",
              okLabel: translate(state.settings.language, "common.confirm"),
              cancelLabel: translate(state.settings.language, "common.cancel"),
            });
            if (!confirmed) return;
          }
          try {
            // Flush any debounced editor text before the forced persist so a
            // quit right after typing still restores the last keystrokes.
            flushPendingDrafts();
            await Promise.race([
              useAppStore.getState().persistNow(true),
              new Promise((resolve) => window.setTimeout(resolve, 1200)),
            ]);
          } finally {
            await current.destroy();
          }
        });
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // Closing without persistence is better than blocking the close.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Divider drag: pointer position relative to the viewers container, with the
  // secondary pane's share clamped to 25–75%. Committed on pointer-up so the
  // preference is written once per drag.
  const draggingSplit = dragSplitRatio !== null;
  const splitRatioLive = dragSplitRatio ?? splitRatio;
  const splitRatioLiveRef = useRef(splitRatioLive);
  splitRatioLiveRef.current = splitRatioLive;

  useEffect(() => {
    if (!draggingSplit) return;
    const onMove = (event: PointerEvent) => {
      const element = splitRef.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0) return;
      setDragSplitRatio(clampSplitRatio((rect.right - event.clientX) / rect.width));
    };
    const onUp = () => {
      const next = splitRatioLiveRef.current;
      setDragSplitRatio(null);
      setSplitRatio(next);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [draggingSplit, setSplitRatio]);

  useEffect(() => {
    if (!resizing) return;
    const onMove = (event: PointerEvent) => {
      const next = Math.min(460, Math.max(220, event.clientX - 50));
      setSidebarWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      updateSettings({ sidebarWidth });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [resizing, sidebarWidth, updateSettings]);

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
    settings.showOutline &&
    // Narrow windows give the two viewers the outline's space instead.
    !(splitOpen && narrowViewport) &&
    activeFilePath !== null &&
    (isMarkdownPath(activeFilePath) || isCodeSymbolPath(activeFilePath));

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

  // Drawers keep their DOM for one exit beat; only App-level state coordinates it.
  const terminal = usePresence(terminalOpen, MOTION.terminalExit);
  const outline = usePresence(showOutline && workspace !== null, MOTION.outlineExit);
  const reducedMotion = useReducedMotion();

  // Theme crossfade on chrome only (base.css excludes code/Markdown text).
  useEffect(() => {
    if (reducedMotion) return;
    const root = document.documentElement;
    let timer: number | null = null;
    const observer = new MutationObserver(() => {
      if (!root.dataset.theme) return;
      root.classList.add("lm-theme-transition");
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        root.classList.remove("lm-theme-transition");
        timer = null;
      }, 320);
    });
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
      root.classList.remove("lm-theme-transition");
    };
  }, [reducedMotion]);

  useEffect(() => {
    if (!focusedTab || focusedTab.target.kind === "commit") {
      document.title = "Lume";
      return;
    }
    const name = focusedTab.target.kind === "file" ? focusedTab.target.path.split(/[\\/]/).pop() : focusedTab.title + " · Diff";
    document.title = name ? name + " — Lume" : "Lume";
  }, [focusedTab]);

  if (!hydrated) {
    return (
      <div className="boot-screen">
        <Logo size={54} />
        <div className="boot-screen__name">Lume</div>
        <div className="boot-screen__hint">…</div>
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="boot-screen">
        <Logo size={48} />
        <div className="boot-screen__name">Lume</div>
        <p className="boot-screen__error">{bootError}</p>
        <button className="lm-btn lm-btn--soft" type="button" onClick={() => window.location.reload()}>
          {t("common.reload")}
        </button>
      </div>
    );
  }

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
    <div
      className="app"
      data-resizing={resizing ? "true" : "false"}
      data-resizing-terminal={resizingTerminal ? "true" : "false"}
      data-resizing-split={draggingSplit ? "true" : "false"}
    >
      <TitleBar />
      <div className="app-body">
        <ActivityRail />
        <aside
          className="app-sidebar"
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
          <section
            className="app-viewer"
            ref={splitRef}
            data-split={splitOpen ? "true" : "false"}
            data-split-ratio={splitRatioLive.toFixed(3)}
            data-focused-pane={splitOpen ? focusedPane : "primary"}
            style={
              { "--split-percent": (splitRatioLive * 100).toFixed(2) + "%" } as CSSProperties
            }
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
                  className={"app-splitter" + (draggingSplit ? " is-dragging" : "")}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t("split.resizeHint")}
                  aria-valuemin={25}
                  aria-valuemax={75}
                  aria-valuenow={Math.round(splitRatioLive * 100)}
                  title={t("split.resizeHint")}
                  tabIndex={0}
                  data-split-ratio={splitRatioLive.toFixed(3)}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    setDragSplitRatio(splitRatioLive);
                  }}
                  onDoubleClick={() => setSplitRatio(0.5)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    // Moving the divider left widens the secondary pane.
                    setSplitRatio(splitRatioLive + (event.key === "ArrowLeft" ? 0.02 : -0.02));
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
        </main>
        {outline.mounted && workspace ? (
          <aside
            className={"app-outline" + (outline.closing ? " is-closing" : "")}
            style={
              { width: settings.outlineWidth, "--outline-width": settings.outlineWidth + "px" } as CSSProperties
            }
          >
            <OutlinePanel />
          </aside>
        ) : null}
      </div>
      {terminalEverOpened ? (
        <>
          {terminal.mounted ? (
            <div
              className={"app-terminal-resizer" + (terminal.closing ? " is-closing" : "")}
              role="separator"
              aria-orientation="horizontal"
              title={t("terminal.resizeHint")}
              onPointerDown={(event) => {
                if (terminal.closing) return;
                event.preventDefault();
                setResizingTerminal(true);
              }}
            />
          ) : null}
          <section
            className={"app-terminal" + (terminal.closing ? " is-closing" : "")}
            style={
              {
                height: terminalHeight,
                "--terminal-height": terminalHeight + "px",
                // Hidden, not unmounted: the PTY keeps running, reopening refits.
                display: terminal.mounted ? undefined : "none",
              } as CSSProperties
            }
            data-hidden={terminal.mounted ? "false" : "true"}
            aria-hidden={!terminalOpen}
          >
            <TerminalPanel visible={terminalOpen} />
          </section>
        </>
      ) : null}
      <StatusBar workspace={workspace} activeTab={activeTab} />
      <CommandPalette />
      <QuickOpen />
      <SettingsModal />
      <WorkspaceCreateDialog />
      <ShortcutsModal />
      {workspaceError ? (
        <div className="app-toast" role="alert">
          <span className="app-toast__text">{workspaceError}</span>
          <button type="button" className="app-toast__close" onClick={() => setWorkspaceError(null)} aria-label={t("common.close")}>
            ×
          </button>
        </div>
      ) : null}
      {notice ? (
        <div
          className="app-toast"
          style={workspaceError ? { bottom: "calc(var(--statusbar-h) + 58px)" } : undefined}
          role="status"
          aria-live="polite"
        >
          <span className="app-toast__text">
            {notice.kind === "workspace-opened"
              ? notice.skipped > 0
                ? t("open.openedWorkspaceSkipped", { count: notice.count, skipped: notice.skipped })
                : t("open.openedWorkspace", { count: notice.count })
              : notice.skipped > 0
                ? t("open.openedFoldersSkipped", { count: notice.count, skipped: notice.skipped })
                : t("open.openedFolders", { count: notice.count })}
          </span>
          <button
            type="button"
            className="app-toast__close"
            onClick={() => dismissNotice()}
            aria-label={t("common.close")}
          >
            ×
          </button>
        </div>
      ) : null}
      {fsNotice !== null ? (
        <div
          className="app-toast"
          // Stack above a workspace error toast so a failed read never hides it.
          style={workspaceError ? { bottom: "calc(var(--statusbar-h) + 58px)" } : undefined}
          role="status"
          aria-live="polite"
          title={t("watch.updatedHint")}
        >
          <span className="app-toast__text">{t("watch.updated")}</span>
          <button
            type="button"
            className="app-toast__close"
            onClick={() => dismissFsNotice()}
            aria-label={t("common.close")}
          >
            ×
          </button>
        </div>
      ) : null}
      {draftNotice ? (
        <div
          className="app-toast app-toast--draft"
          // Keep clear of the error / notice / watcher toasts at the same edge.
          style={
            workspaceError || notice || fsNotice !== null
              ? { bottom: "calc(var(--statusbar-h) + 58px)" }
              : undefined
          }
          role="status"
          aria-live="polite"
        >
          <span className="app-toast__text">
            {draftNotice.kind === "restored"
              ? t("edit.draftRestoredCount", { count: draftNotice.count })
              : draftNotice.kind === "size"
                ? t("edit.draftTooLarge", {
                    count: draftNotice.count,
                    size: formatBytes(draftNotice.limit),
                  })
                : t("edit.draftTooMuch", {
                    count: draftNotice.count,
                    size: formatBytes(draftNotice.limit),
                  })}
          </span>
          <button
            type="button"
            className="app-toast__close"
            onClick={() => dismissDraftNotice()}
            aria-label={t("common.close")}
          >
            ×
          </button>
        </div>
      ) : null}
    </div>
  );
}