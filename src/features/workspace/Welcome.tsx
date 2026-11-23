import { useCallback, useMemo, useState } from "react";
import clsx from "clsx";
import {
  ArrowUpRight,
  BookOpen,
  CircleAlert,
  FolderGit2,
  FolderInput,
  FolderPlus,
  FolderTree,
  GitBranch,
  GitCompare,
  Keyboard,
  ShieldCheck,
  X,
} from "lucide-react";
import type { Workspace } from "@/types";
import { useLanguage, useT } from "@/i18n";
import { formatTime } from "@/lib/format";
import { compactHomePath } from "@/lib/path";
import { rootsOf, useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { Spinner } from "@/ui/Spinner";
import { FolderDropOverlay } from "../explorer/useFolderDrop";
import "../explorer/explorer.css";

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
            {opening ? <Spinner size={13} /> : <FolderPlus size={14.5} strokeWidth={1.9} />}
            {t("welcome.openFolder")}
          </Button>
          <span className="welcome-drop-hint">
            <FolderInput size={13} strokeWidth={1.8} />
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
              {recent.map((workspace) => {
                const unavailable = workspace.available === false;
                return (
                  <button
                    key={workspace.id}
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
                          <FolderTree size={10} strokeWidth={2} />
                          {t("workspace.foldersCount", { count: rootsOf(workspace).length })}
                        </span>
                      ) : null}
                      {unavailable ? (
                        <span
                          className="welcome-recent-item__unavailable"
                          title={t("explorer.unavailable")}
                        >
                          <CircleAlert size={10} strokeWidth={2} />
                          {t("explorer.unavailableShort")}
                        </span>
                      ) : workspace.isGit && workspace.gitBranch ? (
                        <span className="welcome-recent-item__branch" title={t("explorer.branch")}>
                          <GitBranch size={10} strokeWidth={2} />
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
                      <ArrowUpRight
                        size={14}
                        strokeWidth={1.9}
                        className="welcome-recent-item__arrow"
                      />
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="welcome-recent-empty">
              <FolderGit2 size={15} strokeWidth={1.7} />
              <span>{t("welcome.emptyRecent")}</span>
            </div>
          )}
        </section>

        <div className="welcome-pills">
          <span className="welcome-pill">
            <BookOpen size={13} strokeWidth={1.8} />
            {t("welcome.pillDocs")}
          </span>
          <span className="welcome-pill">
            <GitCompare size={13} strokeWidth={1.8} />
            {t("welcome.pillGit")}
          </span>
          <span className="welcome-pill">
            <ShieldCheck size={13} strokeWidth={1.8} />
            {t("welcome.pillReview")}
          </span>
        </div>

        <div className="welcome-shortcuts">
          <span className="welcome-shortcuts__title">
            <Keyboard size={13} strokeWidth={1.8} />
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