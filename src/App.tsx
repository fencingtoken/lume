import { useEffect, useRef, useState } from "react";
import { useAppStore } from "@/store/appStore";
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
import { Logo } from "@/features/shell/Logo";
import { isMarkdownPath } from "@/lib/language";
import { isTauri } from "@/lib/platform";
import { useT } from "@/i18n";

export default function App() {
  const t = useT();
  const init = useAppStore((state) => state.init);
  const booted = useRef(false);
  const [sidebarWidth, setSidebarWidth] = useState(288);
  const [resizing, setResizing] = useState(false);

  const hydrated = useAppStore((state) => state.hydrated);
  const bootError = useAppStore((state) => state.bootError);
  const workspaces = useAppStore((state) => state.workspaces);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const outlineOpen = useAppStore((state) => state.outlineOpen);
  const settings = useAppStore((state) => state.settings);
  const welcomeOpen = useAppStore((state) => state.welcomeOpen);
  const workspaceError = useAppStore((state) => state.workspaceError);
  const setWorkspaceError = useAppStore((state) => state.setWorkspaceError);
  const tabs = useAppStore((state) => state.tabs);
  const activeTabId = useAppStore((state) => state.activeTabId);
  const updateSettings = useAppStore((state) => state.updateSettings);

  useThemeSync();
  useGlobalShortcuts();

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void init();
  }, [init]);

  useEffect(() => {
    setSidebarWidth(settings.sidebarWidth);
  }, [settings.sidebarWidth]);

  useEffect(() => {
    document.documentElement.dataset.reduceMotion = settings.reduceMotion ? "true" : "false";
  }, [settings.reduceMotion]);

  useEffect(() => {
    document.documentElement.lang = settings.language === "zh" ? "zh-CN" : "en";
  }, [settings.language]);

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
    <div className="app" data-resizing={resizing ? "true" : "false"}>
      <TitleBar />
      <div className="app-body">
        <ActivityRail />
        {sidebarOpen ? (
          <>
            <aside className="app-sidebar" style={{ width: sidebarWidth }}>
              <Sidebar />
            </aside>
            <div
              className="app-resizer"
              role="separator"
              aria-orientation="vertical"
              onPointerDown={(event) => {
                event.preventDefault();
                setResizing(true);
              }}
            />
          </>
        ) : null}
        <main className="app-main">
          <TabBar />
          <section className="app-viewer">
            {showWelcome ? (
              <Welcome />
            ) : activeTab ? (
              <ViewerPane key={activeTab.id} tab={activeTab} workspace={workspace} />
            ) : (
              <EmptyViewer workspace={workspace} />
            )}
          </section>
        </main>
        {showOutline && workspace ? (
          <aside className="app-outline" style={{ width: settings.outlineWidth }}>
            <OutlinePanel />
          </aside>
        ) : null}
      </div>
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
    </div>
  );
}
