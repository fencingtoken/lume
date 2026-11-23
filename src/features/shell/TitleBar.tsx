import { Search, RefreshCw, Settings2, PanelLeft, Sun, Moon } from "lucide-react";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { WorkspaceSwitcher } from "@/features/explorer/WorkspaceSwitcher";
import { BranchSwitcher } from "@/features/shell/BranchSwitcher";
import { isMac } from "@/lib/platform";
import { resolveTheme, THEME_IDS } from "@/app/theme";

export function TitleBar() {
  const t = useT();
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const toggleSidebar = useAppStore((state) => state.toggleSidebar);
  const setQuickOpenOpen = useAppStore((state) => state.setQuickOpenOpen);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const refreshWorkspace = useAppStore((state) => state.refreshWorkspace);
  const theme = useAppStore((state) => state.settings.theme);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const themeLabel = resolveTheme(theme);

  return (
    <header
      className="titlebar drag-region"
      data-tauri-drag-region
      style={{ paddingLeft: isMac ? 82 : 12 }}
    >
      <div className="titlebar__left no-drag">
        <WorkspaceSwitcher />
        <BranchSwitcher />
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
      <div className="titlebar__right no-drag">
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
