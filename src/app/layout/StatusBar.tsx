import { memo, useMemo } from "react";
import { GitBranch, Lock, Pencil, Languages, ArrowUp, ArrowDown } from "lucide-react";
import { ACTION_ICON } from "@/ui/actionIcons";
import type { Tab, Workspace } from "@/types";
import { rootsOf, useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { languageLabelForPath, viewerKindForPath } from "@/lib/language";
import { compactHomePath } from "@/lib/path";
import { APP_VERSION } from "@/lib/defaults";
import { LineIcon } from "@/ui/icon";

export const StatusBar = memo(function StatusBar({
  workspace,
  activeTab,
}: {
  workspace: Workspace | null;
  activeTab: Tab | null;
}) {
  const t = useT();
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const language = useAppStore((state) => state.settings.language);
  const editableText = useAppStore((state) => state.settings.editableText);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const git = useAppStore((state) => (workspace ? state.gitInfo[workspace.id] : null));
  const statuses = useAppStore((state) => (workspace ? state.gitStatus[workspace.id] : undefined));

  const roots = useMemo(() => (workspace ? rootsOf(workspace) : []), [workspace]);
  const isGroup = workspace?.kind === "workspace";
  const changeCount = statuses?.length ?? 0;
  const filePath =
    activeTab?.target.kind === "file"
      ? activeTab.target.path
      : activeTab?.target.kind === "git-diff" || activeTab?.target.kind === "file-rev"
        ? activeTab.target.path
        : null;
  const languageLabel = useMemo(() => (filePath ? languageLabelForPath(filePath) : ""), [filePath]);
  const textKind = filePath ? viewerKindForPath(filePath) : null;
  const editableTab = Boolean(
    activeTab?.target.kind === "file" &&
      // Dependency/stdlib sources opened from a definition jump are read-only tabs.
      !activeTab.external &&
      editableText &&
      (textKind === "code" || textKind === "markdown"),
  );

  return (
    <footer className="statusbar">
      <div className="statusbar__left">
        {editableTab ? (
          <span className="statusbar__readonly statusbar__editable">
            <LineIcon icon={Pencil} size={12} />
            {t("status.editable")}
            {activeTab?.dirty ? <span className="statusbar__unsaved">{t("status.unsaved")}</span> : null}
          </span>
        ) : (
          <span className="statusbar__readonly">
            <LineIcon icon={Lock} size={12} />
            {t("status.readOnly")}
          </span>
        )}
        {workspace?.isGit || isGroup ? (
          <button
            type="button"
            className="statusbar__item statusbar__branch"
            onClick={() => setSidebarView("git")}
            title={workspace?.specPath ?? workspace?.path}
          >
            <LineIcon icon={GitBranch} size={12} />
            <span className="statusbar__branch-name">{git?.branch ?? workspace?.gitBranch ?? "—"}</span>
            {git && git.ahead > 0 ? (
              <span className="statusbar__ahead">
                <LineIcon icon={ArrowUp} size={10} />
                {git.ahead}
              </span>
            ) : null}
            {git && git.behind > 0 ? (
              <span className="statusbar__behind">
                <LineIcon icon={ArrowDown} size={10} />
                {git.behind}
              </span>
            ) : null}
            {changeCount > 0 ? <span className="statusbar__changes">{changeCount}</span> : null}
          </button>
        ) : null}
        {isGroup ? (
          <span className="statusbar__item statusbar__roots" title={workspace?.specPath ?? workspace?.path}>
            {t("workspace.foldersCount", { count: roots.length })}
          </span>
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
          <LineIcon icon={Languages} size={12} />
          {language === "zh" ? "中文" : "EN"}
        </button>
        <button
          type="button"
          className="statusbar__item statusbar__button"
          onClick={() => setSettingsOpen(true)}
          aria-label={t("common.settings")}
        >
          <LineIcon icon={ACTION_ICON.settings} size={12} />
        </button>
      </div>
    </footer>
  );
});
