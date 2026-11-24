import type { MouseEvent as ReactMouseEvent } from "react";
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

  // data-tauri-drag-region only covers the header element itself; every child
  // wrapper blocks it. Delegate mousedown from non-interactive space so the
  // whole titlebar is a drag handle while buttons keep working.
  const beginWindowDrag = (event: ReactMouseEvent<HTMLElement>) => {
    if (!isMac || !isTauri || event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest('button, a, input, textarea, select, [role="button"], [data-no-drag]')) {
      return;
    }
    event.preventDefault();
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => getCurrentWindow().startDragging())
      .catch(() => undefined);
  };

  return (
    <header
      className="titlebar drag-region"
      data-tauri-drag-region
      style={{ paddingLeft: isMac ? 82 : 12 }}
      onMouseDown={beginWindowDrag}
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
