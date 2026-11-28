import { memo, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { ChevronLeft, ChevronRight, Search, PanelLeft, PanelRight } from "lucide-react";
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

// Shown in the back / forward tooltips; the keys themselves live in
// shortcuts.ts (VS Code defaults per platform).
const BACK_KEYS = isMac ? "⌃-" : "Alt+←";
const FORWARD_KEYS = isMac ? "⌃⇧-" : "Alt+→";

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

  const isInteractive = (target: EventTarget | null): boolean =>
    target instanceof HTMLElement &&
    Boolean(target.closest('button, a, input, textarea, select, [role="button"], [data-no-drag]'));

  // Start the native drag only after the pointer actually moves. Calling
  // startDragging on mousedown used to swallow the titlebar double-click that
  // macOS uses for Zoom/Minimize.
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

  return (
    <header
      className="titlebar drag-region"
      style={{ paddingLeft: isMac ? 82 : 12 }}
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
      </div>
    </header>
  );
});
