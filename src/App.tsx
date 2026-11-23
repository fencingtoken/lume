import { useEffect, useRef, useState, type CSSProperties } from "react";
import { GitBranch, Search } from "lucide-react";
import { rootsOf, useAppStore } from "@/store/appStore";
import { useThemeSync } from "@/app/useTheme";
import { useGlobalShortcuts } from "@/app/shortcuts";
import { TitleBar } from "@/features/shell/TitleBar";
import { ActivityRail } from "@/features/shell/ActivityRail";
import { Sidebar } from "@/features/shell/Sidebar";
import { StatusBar } from "@/features/shell/StatusBar";
import { TabBar } from "@/features/tabs/TabBar";
import { ViewerPane } from "@/features/viewer/ViewerPane";
import { EmptyViewer } from "@/features/viewer/EmptyViewer";
import { Welcome } from "@/features/explorer/Welcome";
import { OutlinePanel } from "@/features/viewer/outline/OutlinePanel";
import { CommandPalette } from "@/features/command/CommandPalette";
import { QuickOpen } from "@/features/search/QuickOpen";
import { SettingsModal } from "@/features/settings/SettingsModal";
import { ShortcutsModal } from "@/features/settings/ShortcutsModal";
import { TerminalPanel } from "@/features/terminal/TerminalPanel";
import { Logo } from "@/features/shell/Logo";
import type { FsChangeEvent } from "@/types";
import { isMarkdownPath } from "@/lib/language";
import { isTauri } from "@/lib/platform";
import { translate, useT } from "@/i18n";
import { api } from "@/lib/ipc";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { MOTION, usePresence, useReducedMotion } from "@/ui/useMotion";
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
  const updateSettings = useAppStore((state) => state.updateSettings);
  const fsNotice = useAppStore((state) => state.fsNotice);
  const dismissFsNotice = useAppStore((state) => state.dismissFsNotice);

  useThemeSync();
  useGlobalShortcuts();

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void init();
  }, [init]);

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
        case "refresh":
          state.refreshWorkspace();
          break;
        case "save":
          if (state.activeTabId) state.requestSave(state.activeTabId);
          break;
        case "save-all":
          state.requestSaveAll();
          break;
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
            const confirmed = window.confirm(translate(state.settings.language, "edit.unsavedQuit"));
            if (!confirmed) return;
          }
          try {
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
  const activeFilePath = activeTab?.target.kind === "file" ? activeTab.target.path : null;
  const showOutline =
    outlineOpen &&
    !welcomeOpen &&
    settings.showOutline &&
    activeFilePath !== null &&
    isMarkdownPath(activeFilePath);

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
    if (!activeTab || activeTab.target.kind === "commit") {
      document.title = "Lume";
      return;
    }
    const name = activeTab.target.kind === "file" ? activeTab.target.path.split(/[\\/]/).pop() : activeTab.title + " · Diff";
    document.title = name ? name + " — Lume" : "Lume";
  }, [activeTab]);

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
          Reload
        </button>
      </div>
    );
  }

  const showWelcome = welcomeOpen || !workspace;

  return (
    <div
      className="app"
      data-resizing={resizing ? "true" : "false"}
      data-resizing-terminal={resizingTerminal ? "true" : "false"}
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
          <section className="app-viewer">
            {showWelcome ? (
              <Welcome />
            ) : activeTab ? (
              // Remount on an external file change so the viewer re-reads from
              // disk; readers restore their saved position on mount.
              <ViewerPane
                key={activeTab.id + ":" + (activeTab.reloadToken ?? 0)}
                tab={activeTab}
                workspace={workspace}
              />
            ) : (
              <EmptyViewer workspace={workspace} />
            )}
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
    </div>
  );
}