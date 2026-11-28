import { memo, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Check, GitBranch, Lock, Pencil, Languages, ArrowUp, ArrowDown } from "lucide-react";
import { ACTION_ICON } from "@/ui/actionIcons";
import type { Tab, Workspace } from "@/types";
import { rootsOf, useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { languageLabelForPath, viewerKindForPath } from "@/lib/language";
import { compactHomePath } from "@/lib/path";
import { APP_VERSION } from "@/lib/defaults";
import { copyText } from "@/lib/ipc";
import { LineIcon } from "@/ui/icon";

/** How long the path item shows its copy result before the path returns. */
const COPY_FEEDBACK_MS = 1400;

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
  // The usual states (an editable text file, a read-only image or diff) stay
  // quiet; the chip only stands out when something differs from the default:
  // unsaved edits, or a text file that cannot be edited here (dependency
  // source, or "editable text" turned off).
  const lockedText =
    !editableTab && activeTab?.target.kind === "file" && (textKind === "code" || textKind === "markdown");
  const notice = Boolean(activeTab?.dirty) || lockedText;

  const [copied, setCopied] = useState<boolean | null>(null);
  const copyTimer = useRef<number | null>(null);
  useEffect(() => {
    setCopied(null);
  }, [filePath]);
  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );
  const copyPath = async () => {
    if (!filePath) return;
    const ok = await copyText(filePath);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    setCopied(ok);
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null;
      setCopied(null);
    }, COPY_FEEDBACK_MS);
  };

  return (
    <footer className="statusbar">
      <div className="statusbar__left">
        {/* No tab on screen (welcome page): nothing to be read-only about. */}
        {!activeTab ? null : editableTab ? (
          <span className={clsx("statusbar__readonly statusbar__editable", notice && "is-notice")}>
            <LineIcon icon={Pencil} size={12} />
            {t("status.editable")}
            {activeTab.dirty ? <span className="statusbar__unsaved">{t("status.unsaved")}</span> : null}
          </span>
        ) : (
          <span className={clsx("statusbar__readonly", notice && "is-notice")}>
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
          <button
            type="button"
            className={clsx("statusbar__item statusbar__button statusbar__path", copied !== null && "is-copied")}
            title={filePath}
            aria-label={t("code.copyPath")}
            data-copied={copied === null ? undefined : copied ? "true" : "false"}
            onClick={() => void copyPath()}
          >
            {copied === null ? (
              compactHomePath(filePath)
            ) : (
              <span className="statusbar__copied" role="status">
                {copied ? <LineIcon icon={Check} size={12} /> : null}
                {t(copied ? "common.copied" : "common.copyFailed")}
              </span>
            )}
          </button>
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
