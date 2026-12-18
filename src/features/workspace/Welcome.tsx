import { useCallback, useMemo, useState } from "react";
import clsx from "clsx";
import {
  ArrowUpRight,
  BookOpen,
  CircleAlert,
  FolderGit2,
  FolderTree,
  GitBranch,
  GitCompare,
  Keyboard,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type { Workspace } from "@/types";
import { useLanguage, useT } from "@/i18n";
import { useConfirm } from "@/ui/useConfirm";
import { formatTime } from "@/lib/format";
import { compactHomePath } from "@/lib/path";
import { rootsOf, useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { Spinner } from "@/ui/Spinner";
import { FolderDropOverlay } from "../explorer/useFolderDrop";
import "../explorer/explorer.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

/** Recent rows shown before "Show all": enough to pick from, short enough to scan. */
const RECENT_VISIBLE = 8;

const SHORTCUTS = [
  { keys: "mod+p", labelKey: "shortcut.quickOpen" },
  { keys: "mod+shift+f", labelKey: "shortcut.search" },
  { keys: "mod+k", labelKey: "shortcut.cmdPalette" },
  { keys: "mod+,", labelKey: "shortcut.settings" },
] as const;

function initialOf(workspace: Workspace): string {
  const name = workspace.name?.trim();
  return name ? name.slice(0, 1).toUpperCase() : "?";
}

export function Welcome() {
  const t = useT();
  const language = useLanguage();
  const workspaces = useAppStore((state) => state.workspaces);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const selectWorkspace = useAppStore((state) => state.selectWorkspace);
  const addWorkspaceInteractive = useAppStore((state) => state.addWorkspaceInteractive);
  const openFileInteractive = useAppStore((state) => state.openFileInteractive);
  const openWorkspaceFileInteractive = useAppStore((state) => state.openWorkspaceFileInteractive);
  const removeWorkspace = useAppStore((state) => state.removeWorkspace);
  const confirm = useConfirm();
  const [showAll, setShowAll] = useState(false);
  const welcomeOpen = useAppStore((state) => state.welcomeOpen);
  const setWelcomeOpen = useAppStore((state) => state.setWelcomeOpen);
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const [opening, setOpening] = useState(false);

  const recent = useMemo(
    () => [...workspaces].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt),
    [workspaces],
  );

  const openFolder = useCallback(async () => {
    setOpening(true);
    try {
      await addWorkspaceInteractive();
    } finally {
      setOpening(false);
    }
  }, [addWorkspaceInteractive]);

  const requestRemove = useCallback(
    (workspace: Workspace) => {
      void (async () => {
        if (!(await confirm(t("explorer.workspaceRemoveConfirm")))) return;
        await removeWorkspace(workspace.id);
      })();
    },
    [confirm, removeWorkspace, t],
  );

  const visible = showAll ? recent : recent.slice(0, RECENT_VISIBLE);
  const hidden = recent.length - RECENT_VISIBLE;
  const showClose = welcomeOpen && workspaces.length > 0;

  return (
    <div className="welcome-screen">
      {showClose ? (
        <div className="welcome__close">
          <IconButton
            icon={X}
            size="sm"
            label={t("welcome.close")}
            onClick={() => setWelcomeOpen(false)}
          />
        </div>
      ) : null}

      <div className="welcome-inner">
        <div className="welcome-top">
          <span className="welcome-eyebrow">
            <span className="welcome-eyebrow__mark" aria-hidden="true" />
            {t("app.name")}
          </span>
        </div>

        <h1 className="welcome-title">{t("welcome.title")}</h1>
        <p className="welcome-sub">{t("welcome.subtitle")}</p>

        <div className="welcome-actions">
          <Button variant="primary" onClick={() => void openFolder()} disabled={opening}>
            {opening ? <Spinner size={13} /> : <LineIcon icon={ACTION_ICON.chooseFolder} size={14} />}
            {t("welcome.openFolder")}
          </Button>
          <Button variant="ghost" data-action="open-file" onClick={() => void openFileInteractive()}>
            <LineIcon icon={ACTION_ICON.openFile} size={14} />
            {t("welcome.openFile")}
          </Button>
          <Button
            variant="ghost"
            data-action="open-workspace-file"
            onClick={() => void openWorkspaceFileInteractive()}
          >
            <LineIcon icon={FolderTree} size={14} />
            {t("welcome.openWorkspaceFile")}
          </Button>
          <span className="welcome-drop-hint">
            <LineIcon icon={ACTION_ICON.chooseFolder} size={14} />
            {t("welcome.dropHint")}
          </span>
        </div>

        <section className="welcome-recent" aria-label={t("welcome.recent")}>
          <div className="welcome-section-head">
            <span className="welcome-section-title">{t("welcome.recent")}</span>
            {recent.length > 0 ? <span className="welcome-section-count">{recent.length}</span> : null}
          </div>
          {recent.length > 0 ? (
            <div className="welcome-recent-list">
              {visible.map((workspace) => {
                const unavailable = workspace.available === false;
                return (
                  <div
                    key={workspace.id}
                    className={clsx("welcome-recent-row", workspace.id === activeWorkspaceId && "is-current")}
                    data-workspace-id={workspace.id}
                  >
                  <button
                    type="button"
                    className={clsx(
                      "welcome-recent-item",
                      workspace.id === activeWorkspaceId && "is-current",
                      unavailable && "is-unavailable",
                    )}
                    title={workspace.specPath ?? workspace.path}
                    onClick={() => selectWorkspace(workspace.id)}
                  >
                    <span className="welcome-recent-item__avatar">{initialOf(workspace)}</span>
                    <span className="welcome-recent-item__text">
                      <span className="welcome-recent-item__name">{workspace.name}</span>
                      <span className="welcome-recent-item__path">
                        {compactHomePath(workspace.specPath ?? workspace.path)}
                      </span>
                    </span>
                    <span className="welcome-recent-item__meta">
                      {workspace.kind === "workspace" ? (
                        <span className="welcome-recent-item__folders">
                          <LineIcon icon={FolderTree} size={10} />
                          {t("workspace.foldersCount", { count: rootsOf(workspace).length })}
                        </span>
                      ) : null}
                      {unavailable ? (
                        <span
                          className="welcome-recent-item__unavailable"
                          title={t("explorer.unavailable")}
                        >
                          <LineIcon icon={CircleAlert} size={10} />
                          {t("explorer.unavailableShort")}
                        </span>
                      ) : workspace.isGit && workspace.gitBranch ? (
                        <span className="welcome-recent-item__branch" title={t("explorer.branch")}>
                          <LineIcon icon={GitBranch} size={10} />
                          <span className="welcome-recent-item__branch-name">
                            {workspace.gitBranch}
                          </span>
                        </span>
                      ) : null}
                      <span className="welcome-recent-item__time">
                        {t("welcome.lastOpened", {
                          when: formatTime(workspace.lastOpenedAt, language),
                        })}
                      </span>
                      <LineIcon
                        icon={ArrowUpRight}
                        size={14}
                        className="welcome-recent-item__arrow"
                      />
                    </span>
                  </button>
                  <IconButton
                    icon={Trash2}
                    size="sm"
                    className="welcome-recent-row__remove"
                    label={t("workspace.remove")}
                    onClick={() => requestRemove(workspace)}
                  />
                  </div>
                );
              })}
              {hidden > 0 ? (
                <button
                  type="button"
                  className="welcome-recent-more"
                  aria-expanded={showAll}
                  onClick={() => setShowAll((value) => !value)}
                >
                  {showAll ? t("welcome.showLess") : t("welcome.showAll", { count: recent.length })}
                </button>
              ) : null}
            </div>
          ) : (
            <div className="welcome-recent-empty">
              <LineIcon icon={FolderGit2} size={16} />
              <span>{t("welcome.emptyRecent")}</span>
            </div>
          )}
        </section>

        {/* What Lume reads, as plain notes: these are not commands. */}
        <div className="welcome-pills">
          <span className="welcome-pill">
            <LineIcon icon={BookOpen} size={14} />
            {t("welcome.pillDocs")}
          </span>
          <span className="welcome-pill">
            <LineIcon icon={GitCompare} size={14} />
            {t("welcome.pillGit")}
          </span>
          <span className="welcome-pill">
            <LineIcon icon={ShieldCheck} size={14} />
            {t("welcome.pillReview")}
          </span>
        </div>

        <div className="welcome-shortcuts">
          <span className="welcome-shortcuts__title">
            <LineIcon icon={Keyboard} size={14} />
            {t("welcome.shortcuts")}
          </span>
          <span className="welcome-shortcuts__items">
            {SHORTCUTS.map((item) => (
              <span key={item.keys} className="welcome-shortcut">
                <Kbd keys={item.keys} />
                <span>{t(item.labelKey)}</span>
              </span>
            ))}
          </span>
        </div>
      </div>

      {!sidebarOpen ? <FolderDropOverlay /> : null}
    </div>
  );
}
