import { memo, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Minus,
  Search,
  PanelLeft,
  PanelRight,
  Square,
  X,
} from "lucide-react";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { ACTION_ICON } from "@/ui/actionIcons";
import { WorkspaceSwitcher } from "@/features/workspace/WorkspaceSwitcher";
import { BranchSwitcher } from "@/features/git/BranchSwitcher";
import { isMac, isTauri } from "@/lib/platform";
import { LineIcon } from "@/ui/icon";
import { goBack, goForward, useNavAvailability } from "@/features/navigation/navigation";
import { maximizeAction, windowControls } from "@/app/windowControls";

// Shown in the back / forward tooltips; the keys themselves live in
// shortcuts.ts (VS Code defaults per platform).
const BACK_KEYS = isMac ? "⌃-" : "Alt+←";
const FORWARD_KEYS = isMac ? "⌃⇧-" : "Alt+→";

/** macOS keeps its native traffic lights; Windows draws the buttons here. */
const SHOW_WINDOW_CONTROLS = !isMac;

export const TitleBar = memo(function TitleBar() {
  const t = useT();
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const toggleSidebar = useAppStore((state) => state.toggleSidebar);
  const setQuickOpenOpen = useAppStore((state) => state.setQuickOpenOpen);
  const refreshWorkspace = useAppStore((state) => state.refreshWorkspace);
  const outlineOpen = useAppStore((state) => state.outlineOpen);
  const toggleOutline = useAppStore((state) => state.toggleOutline);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const nav = useNavAvailability(activeWorkspaceId);
  // A multi-root group has no single branch; show branch chips only for a
  // plain folder/file workspace. Root branches stay inside their trees.
  const activeWorkspace = useAppStore(
    (state) => state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );

  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const dragListenersRef = useRef<(() => void) | null>(null);
  const lastDoubleClickRef = useRef(0);
  const [maximized, setMaximized] = useState(false);

  // Follow the real window state: maximize/restore, double-click on the drag
  // region and Windows snapping all resize the window, so one listener keeps
  // the button glyph honest.
  useEffect(() => {
    if (!SHOW_WINDOW_CONTROLS) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    const refresh = () => {
      void windowControls.isMaximized().then((value) => {
        if (!disposed) setMaximized(value);
      });
    };
    refresh();
    void windowControls.onResized(refresh).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  const isInteractive = (target: EventTarget | null): boolean =>
    target instanceof HTMLElement &&
    Boolean(target.closest('button, a, input, textarea, select, [role="button"], [data-no-drag]'));

  // Start the native drag only after the pointer actually moves. Calling
  // startDragging on mousedown used to swallow the titlebar double-click that
  // macOS uses for Zoom/Minimize. Windows uses Tauri's data-tauri-drag-region
  // instead (drag plus double-click maximize, injected by Tauri).
  const beginWindowDrag = (event: ReactMouseEvent<HTMLElement>) => {
    if (!isMac || !isTauri || event.button !== 0 || isInteractive(event.target)) return;
    if (event.detail >= 2) {
      handleTitleBarDoubleClick(event);
      return;
    }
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
      if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < 8) return;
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
    const now = Date.now();
    // mousedown detail=2 and dblclick can both arrive; run the action once.
    if (now - lastDoubleClickRef.current < 500) return;
    lastDoubleClickRef.current = now;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("macos_titlebar_double_click"))
      .catch(() => undefined);
  };

  const toggleWindowMaximized = () => {
    void windowControls.toggleMaximize().then(() => {
      void windowControls.isMaximized().then(setMaximized);
    });
  };

  const action = maximizeAction(maximized);
  const maximizeLabel = t(action === "restore" ? "titlebar.restore" : "titlebar.maximize");

  return (
    <header
      className="titlebar drag-region"
      style={{ paddingLeft: isMac ? 82 : 12, paddingRight: SHOW_WINDOW_CONTROLS ? 0 : undefined }}
      {...(SHOW_WINDOW_CONTROLS ? { "data-tauri-drag-region": "deep" } : {})}
      onMouseDown={beginWindowDrag}
      onDoubleClick={handleTitleBarDoubleClick}
    >
      <div className="titlebar__left">
        {/* Each panel toggle sits on the side of the panel it opens. */}
        <IconButton
          icon={PanelLeft}
          label={t("sidebar.toggle")}
          active={sidebarOpen}
          data-panel-toggle="sidebar"
          onClick={toggleSidebar}
        />
        <WorkspaceSwitcher />
        {activeWorkspace?.kind === "workspace" ? null : <BranchSwitcher />}
      </div>
      <div className="titlebar__center">
        {/* aria-disabled, not disabled: an empty history still explains itself
            in the tooltip, and the button keeps its place in the tab order. */}
        <div className="titlebar__nav">
          <IconButton
            icon={ChevronLeft}
            label={t("cmd.goBack")}
            tip={t("cmd.goBack") + " (" + BACK_KEYS + ")"}
            aria-disabled={!nav.back}
            data-nav="back"
            onClick={() => {
              if (nav.back) goBack();
            }}
          />
          <IconButton
            icon={ChevronRight}
            label={t("cmd.goForward")}
            tip={t("cmd.goForward") + " (" + FORWARD_KEYS + ")"}
            aria-disabled={!nav.forward}
            data-nav="forward"
            onClick={() => {
              if (nav.forward) goForward();
            }}
          />
        </div>
        <button
          type="button"
          className="titlebar__search"
          onClick={() => setQuickOpenOpen(true)}
          aria-label={t("titlebar.quickOpen")}
        >
          <LineIcon icon={Search} size={14} />
          <span className="titlebar__search-text">{t("titlebar.quickOpen")}</span>
          <Kbd keys="mod+p" />
        </button>
      </div>
      <div className="titlebar__right">
        <IconButton icon={ACTION_ICON.refresh} label={t("common.refresh")} onClick={() => refreshWorkspace()} />
        {/* Theme and settings live at the bottom of the activity rail (settings
            also in the status bar), so the title bar does not repeat them. */}
        <IconButton
          icon={PanelRight}
          label={t("cmd.toggleOutline")}
          active={outlineOpen}
          data-panel-toggle="outline"
          onClick={toggleOutline}
        />
        {SHOW_WINDOW_CONTROLS ? (
          <div className="titlebar__window-controls" data-window-controls="windows">
            <button
              type="button"
              className="titlebar__window-button"
              data-window-control="minimize"
              aria-label={t("titlebar.minimize")}
              title={t("titlebar.minimize")}
              onClick={() => void windowControls.minimize()}
            >
              <Minus size={16} strokeWidth={1.6} aria-hidden />
            </button>
            <button
              type="button"
              className="titlebar__window-button"
              data-window-control={action}
              aria-label={maximizeLabel}
              title={maximizeLabel}
              onClick={toggleWindowMaximized}
            >
              {action === "restore" ? (
                <Copy size={13} strokeWidth={1.6} aria-hidden />
              ) : (
                <Square size={13} strokeWidth={1.6} aria-hidden />
              )}
            </button>
            <button
              type="button"
              className="titlebar__window-button titlebar__window-button--close"
              data-window-control="close"
              aria-label={t("titlebar.close")}
              title={t("titlebar.close")}
              onClick={() => void windowControls.close()}
            >
              <X size={16} strokeWidth={1.6} aria-hidden />
            </button>
          </div>
        ) : null}
      </div>
    </header>
  );
});
