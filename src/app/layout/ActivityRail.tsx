import { memo, useRef } from "react";
import { Files, GitBranch, Search, PanelRight } from "lucide-react";
import { rootsOf, useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { ACTION_ICON } from "@/ui/actionIcons";
import { ICON } from "@/ui/icon";
import { resolveTheme, THEME_IDS } from "@/lib/theme";
import { TerminalGlyph } from "@/features/terminal/TerminalGlyph";

export const ActivityRail = memo(function ActivityRail() {
  const t = useT();
  const sidebarView = useAppStore((state) => state.sidebarView);
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  const toggleSidebar = useAppStore((state) => state.toggleSidebar);
  const lastViewChange = useRef(0);
  // Short enough to feel immediate, long enough to swallow the second click of
  // a double click that lands just after switching panes.
  const VIEW_SWITCH_GUARD_MS = 180;
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const gitStatus = useAppStore((state) => (state.activeWorkspaceId ? state.gitStatus[state.activeWorkspaceId] : undefined));
  // No Git root in the current workspace: the Changes entry stays in place
  // (stable rail positions) but steps back instead of inviting a click.
  const noGit = useAppStore((state) => {
    const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    return workspace ? !rootsOf(workspace).some((root) => root.isGit) : false;
  });
  const outlineOpen = useAppStore((state) => state.outlineOpen);
  const toggleOutline = useAppStore((state) => state.toggleOutline);
  const terminalOpen = useAppStore((state) => state.terminalOpen);
  const toggleTerminal = useAppStore((state) => state.toggleTerminal);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const theme = useAppStore((state) => state.settings.theme);
  const updateSettings = useAppStore((state) => state.updateSettings);

  const systemLightTheme = useAppStore((state) => state.settings.systemLightTheme);
  const systemDarkTheme = useAppStore((state) => state.settings.systemDarkTheme);

  const changes = gitStatus?.length ?? 0;
  const themeId = resolveTheme(theme, { systemLightTheme, systemDarkTheme });

  const activate = (view: "files" | "git" | "search") => {
    const now = performance.now();
    if (sidebarOpen && sidebarView === view) {
      // Deliberate second click collapses the sidebar. Ignore the accidental
      // second half of a double click right after switching panes.
      if (now - lastViewChange.current < VIEW_SWITCH_GUARD_MS) return;
      toggleSidebar();
      return;
    }
    lastViewChange.current = now;
    setSidebarView(view);
  };

  return (
    <nav className="activity-rail" aria-label="Activity">
      <div className="activity-rail__group">
        <div className={"activity-rail__item" + (sidebarOpen && sidebarView === "files" ? " is-active" : "")}>
          <IconButton
            iconSize={ICON.lg}
            icon={Files}
            label={t("sidebar.files")}
            tipPos="right"
            active={sidebarOpen && sidebarView === "files"}
            onClick={() => activate("files")}
          />
        </div>
        <div
          className={
            "activity-rail__item" +
            (sidebarOpen && sidebarView === "git" ? " is-active" : "") +
            (noGit ? " is-muted" : "")
          }
        >
          <IconButton
            iconSize={ICON.lg}
            icon={GitBranch}
            label={t("sidebar.git")}
            tipPos="right"
            active={sidebarOpen && sidebarView === "git"}
            onClick={() => activate("git")}
          />
          {activeWorkspaceId && changes > 0 ? <span className="activity-rail__dot" /> : null}
        </div>
        <div className={"activity-rail__item" + (sidebarOpen && sidebarView === "search" ? " is-active" : "")}>
          <IconButton
            iconSize={ICON.lg}
            icon={Search}
            label={t("sidebar.search")}
            tipPos="right"
            active={sidebarOpen && sidebarView === "search"}
            onClick={() => activate("search")}
          />
        </div>
      </div>
      <div className="activity-rail__group activity-rail__group--bottom">
        <div className="activity-rail__item">
          <IconButton
            iconSize={ICON.lg}
            icon={TerminalGlyph}
            label={t("terminal.title")}
            tipPos="right"
            active={terminalOpen}
            onClick={toggleTerminal}
          />
        </div>
        <div className="activity-rail__item">
          <IconButton
            iconSize={ICON.lg}
            icon={PanelRight}
            label={t("cmd.toggleOutline")}
            tipPos="right"
            active={outlineOpen}
            onClick={toggleOutline}
          />
        </div>
        <div className="activity-rail__item">
          <IconButton
            iconSize={ICON.lg}
            icon={ACTION_ICON.cycleTheme}
            label={t("theme.next")}
            tipPos="right"
            onClick={() => {
              const index = THEME_IDS.indexOf(themeId);
              updateSettings({ theme: THEME_IDS[(index + 1) % THEME_IDS.length] });
            }}
          />
        </div>
        <div className="activity-rail__item">
          <IconButton
            iconSize={ICON.lg}
            icon={ACTION_ICON.settings}
            label={t("common.settings")}
            tipPos="right"
            onClick={() => setSettingsOpen(true)}
          />
        </div>
      </div>
    </nav>
  );
});