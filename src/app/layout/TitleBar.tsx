import { useRef, type MouseEvent as ReactMouseEvent } from "react";
import { Search, RefreshCw, Settings2, PanelLeft, Sun, Moon } from "lucide-react";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { WorkspaceSwitcher } from "@/features/workspace/WorkspaceSwitcher";
import { BranchSwitcher } from "@/features/git/BranchSwitcher";
import { isMac, isTauri } from "@/lib/platform";
import { resolveTheme, THEME_IDS } from "@/lib/theme";

export function TitleBar() {
  const t = useT();
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const toggleSidebar = useAppStore((state) => state.toggleSidebar);
  const setQuickOpenOpen = useAppStore((state) => state.setQuickOpenOpen);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const refreshWorkspace = useAppStore((state) => state.refreshWorkspace);
  // A multi-root group has no single branch; show branch chips only for a
  // plain folder/file workspace. Root branches stay inside their trees.
  const activeWorkspace = useAppStore(
    (state) => state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );
  const theme = useAppStore((state) => state.settings.theme);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const themeLabel = resolveTheme(theme);

  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const dragListenersRef = useRef<(() => void) | null>(null);

  const isInteractive = (target: EventTarget | null): boolean =>
    target instanceof HTMLElement &&
    Boolean(target.closest('button, a, input, textarea, select, [role="button"], [data-no-drag]'));

  // Start the native drag only after the pointer actually moves. Calling
  // startDragging on mousedown used to swallow the titlebar double-click that
  // macOS uses for Zoom/Minimize.
  const beginWindowDrag = (event: ReactMouseEvent<HTMLElement>) => {
    if (!isMac || !isTauri || event.button !== 0 || isInteractive(event.target)) return;
    dragStartRef.current = { x: event.clientX, y: event.clientY };
    dragListenersRef.current?.();

    const cleanup = () => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", onUp, true);
      dragStartRef.current = null;
      dragListenersRef.current = null;
    };
    const onMove = (moveEvent: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < 4) return;
      cleanup();
      moveEvent.preventDefault();
      void import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => getCurrentWindow().startDragging())
        .catch(() => undefined);
    };
    const onUp = () => cleanup();
    dragListenersRef.current = cleanup;
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onUp, true);
  };

  const handleTitleBarDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (!isMac || !isTauri || isInteractive(event.target)) return;
    event.preventDefault();
    void (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const action = await invoke<string>("macos_double_click_action");
        if (action === "none") return;
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const window = getCurrentWindow();
        if (action === "minimize") await window.minimize();
        else await window.toggleMaximize();
      } catch {
        // Native window actions are an enhancement; never break the titlebar.
      }
    })();
  };

  return (
    <header
      className="titlebar drag-region"
      style={{ paddingLeft: isMac ? 82 : 12 }}
      onMouseDown={beginWindowDrag}
      onDoubleClick={handleTitleBarDoubleClick}
    >
      <div className="titlebar__left">
        <WorkspaceSwitcher />
        {activeWorkspace?.kind === "workspace" ? null : <BranchSwitcher />}
      </div>
      <div className="titlebar__center">
        <button
          type="button"
          className="titlebar__search"
          onClick={() => setQuickOpenOpen(true)}
          aria-label={t("titlebar.quickOpen")}
        >
          <Search size={14} strokeWidth={1.9} />
          <span className="titlebar__search-text">{t("titlebar.quickOpen")}</span>
          <Kbd keys="mod+p" />
        </button>
      </div>
      <div className="titlebar__right">
        <IconButton icon={RefreshCw} label={t("common.refresh")} onClick={() => refreshWorkspace()} />
        <IconButton
          icon={themeLabel === "ink" || themeLabel === "slate" ? Moon : Sun}
          label={t("theme.next")}
          onClick={() => {
            const current = THEME_IDS.indexOf(themeLabel);
            updateSettings({ theme: THEME_IDS[(current + 1) % THEME_IDS.length] });
          }}
        />
        <IconButton icon={Settings2} label={t("common.settings")} onClick={() => setSettingsOpen(true)} />
        <IconButton
          icon={PanelLeft}
          label={t("sidebar.toggle")}
          active={sidebarOpen}
          onClick={toggleSidebar}
        />
      </div>
    </header>
  );
}
