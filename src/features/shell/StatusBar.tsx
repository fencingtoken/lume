import { useMemo } from "react";
import { GitBranch, Lock, Settings2, Languages, ArrowUp, ArrowDown } from "lucide-react";
import type { Tab, Workspace } from "@/types";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { languageLabelForPath } from "@/lib/language";
import { compactHomePath } from "@/lib/path";
import { APP_VERSION } from "@/lib/defaults";

export function StatusBar({ workspace, activeTab }: { workspace: Workspace | null; activeTab: Tab | null }) {
  const t = useT();
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const language = useAppStore((state) => state.settings.language);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const git = useAppStore((state) => (workspace ? state.gitInfo[workspace.id] : null));
  const statuses = useAppStore((state) => (workspace ? state.gitStatus[workspace.id] : undefined));

  const changeCount = statuses?.length ?? 0;
  const filePath =
    activeTab?.target.kind === "file"
      ? activeTab.target.path
      : activeTab?.target.kind === "git-diff"
        ? activeTab.target.path
        : null;
  const languageLabel = useMemo(() => (filePath ? languageLabelForPath(filePath) : ""), [filePath]);

  return (
    <footer className="statusbar">
      <div className="statusbar__left">
        <span className="statusbar__readonly">
          <Lock size={10.5} strokeWidth={2} />
          {t("status.readOnly")}
        </span>
        {workspace?.isGit ? (
          <button
            type="button"
            className="statusbar__item statusbar__branch"
            onClick={() => setSidebarView("git")}
            title={t("sidebar.git")}
          >
            <GitBranch size={11.5} />
            <span className="statusbar__branch-name">{git?.branch ?? workspace.gitBranch ?? "—"}</span>
            {git && git.ahead > 0 ? (
              <span className="statusbar__ahead">
                <ArrowUp size={9} />
                {git.ahead}
              </span>
            ) : null}
            {git && git.behind > 0 ? (
              <span className="statusbar__behind">
                <ArrowDown size={9} />
                {git.behind}
              </span>
            ) : null}
            {changeCount > 0 ? <span className="statusbar__changes">{changeCount}</span> : null}
          </button>
        ) : null}
        {filePath ? (
          <span className="statusbar__item statusbar__path" title={filePath}>
            {compactHomePath(filePath)}
          </span>
        ) : null}
      </div>
      <div className="statusbar__right">
        {languageLabel ? <span className="statusbar__item">{languageLabel}</span> : null}
        <span className="statusbar__item statusbar__muted">v{APP_VERSION}</span>
        <button
          type="button"
          className="statusbar__item statusbar__button"
          onClick={() => updateSettings({ language: language === "zh" ? "en" : "zh" })}
        >
          <Languages size={11.5} />
          {language === "zh" ? "中文" : "EN"}
        </button>
        <button
          type="button"
          className="statusbar__item statusbar__button"
          onClick={() => setSettingsOpen(true)}
          aria-label={t("common.settings")}
        >
          <Settings2 size={12} />
        </button>
      </div>
    </footer>
  );
}
