import { useCallback, useMemo, useState } from "react";
import clsx from "clsx";
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Eye,
  EyeOff,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  ListCollapse,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { compactHomePath } from "@/lib/path";
import { useAppStore, expandedStateKey, rootsOf } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { ExplorerTree } from "./ExplorerTree";
import { FolderDropOverlay } from "./useFolderDrop";
import "./explorer.css";

interface MultiRootExplorerProps {
  workspace: Workspace;
  onAddFolder: () => void;
}

/**
 * Sidebar body for a `.code-workspace` group: one header per root and one
 * ExplorerTree per root. Every tree opens files into the group's unified tab
 * set and reads its own git status, so the sections stay independent while the
 * tabs, search, quick open and watchers stay shared.
 */
export function MultiRootExplorer({ workspace, onAddFolder }: MultiRootExplorerProps) {
  const t = useT();
  const roots = rootsOf(workspace);
  const refreshToken = useAppStore((state) => state.refreshToken);
  const showIgnored = useAppStore((state) => state.settings.showIgnored);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const refreshWorkspace = useAppStore((state) => state.refreshWorkspace);
  const setExpanded = useAppStore((state) => state.setExpanded);
  const removeWorkspace = useAppStore((state) => state.removeWorkspace);
  const rootGitStatus = useAppStore((state) => state.rootGitStatus);
  const changesCount = useAppStore((state) => state.gitStatus[workspace.id]?.length ?? 0);

  const [collapsedRoots, setCollapsedRoots] = useState<ReadonlySet<string>>(() => new Set());

  const availableRoots = useMemo(
    () => roots.filter((root) => root.available !== false),
    [roots],
  );
  const unavailableCount = roots.length - availableRoots.length;
  const totalChanges = changesCount;

  const toggleRoot = useCallback((rootId: string) => {
    setCollapsedRoots((previous) => {
      const next = new Set(previous);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  }, []);

  const refresh = useCallback(() => refreshWorkspace(), [refreshWorkspace]);

  const collapseAll = useCallback(() => {
    for (const root of roots) {
      setExpanded(expandedStateKey(workspace.id, root.id), []);
    }
  }, [roots, setExpanded, workspace.id]);

  const remove = useCallback(() => {
    if (!window.confirm(t("explorer.workspaceRemoveConfirm"))) return;
    removeWorkspace(workspace.id);
  }, [removeWorkspace, t, workspace.id]);

  return (
    <div className="explorer explorer--multiroot">
      <header className="explorer-head">
        <div className="explorer-head__row">
          <span className="explorer-label">{t("explorer.title")}</span>
          {totalChanges > 0 ? (
            <span className="explorer-changes" title={t("explorer.changeCount", { count: totalChanges })}>
              <span className="explorer-changes__dot" />
              {totalChanges}
            </span>
          ) : null}
          <span className="explorer-head__spacer" />
          <div className="explorer-actions">
            <IconButton
              size="sm"
              tipPos="right"
              icon={RefreshCw}
              label={t("explorer.refresh")}
              onClick={refresh}
            />
            <IconButton
              size="sm"
              tipPos="right"
              icon={ListCollapse}
              label={t("explorer.collapseAll")}
              onClick={collapseAll}
            />
            <IconButton
              size="sm"
              tipPos="right"
              icon={showIgnored ? EyeOff : Eye}
              label={showIgnored ? t("explorer.hideIgnored") : t("explorer.showIgnored")}
              active={showIgnored}
              onClick={() => updateSettings({ showIgnored: !showIgnored })}
            />
            <IconButton
              size="sm"
              tipPos="right"
              icon={FolderPlus}
              label={t("explorer.addFolder")}
              onClick={onAddFolder}
            />
          </div>
        </div>
        <div className="explorer-multiroot__meta" title={workspace.specPath ?? workspace.path}>
          <FolderGit2 size={11} strokeWidth={1.8} aria-hidden="true" />
          <span className="explorer-multiroot__name">{workspace.name}</span>
          <span className="explorer-multiroot__count">
            {t("workspace.foldersCount", { count: roots.length })}
          </span>
        </div>
      </header>

      <div className="explorer-body">
        {availableRoots.length === 0 ? (
          <div className="explorer-body__center">
            <div className="explorer-state explorer-state--unavailable" role="alert">
              <span className="explorer-state__icon">
                <CircleAlert size={20} strokeWidth={1.6} />
              </span>
              <div className="explorer-state__title">{t("explorer.unavailable")}</div>
              <div className="explorer-state__path">{workspace.specPath ?? workspace.path}</div>
              <div className="explorer-state__detail">{t("explorer.unavailableDetail")}</div>
              <div className="explorer-state__actions">
                <Button variant="soft" size="sm" onClick={remove}>
                  <Trash2 size={13} strokeWidth={1.8} />
                  {t("workspace.remove")}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="explorer-multiroot">
            {unavailableCount > 0 ? (
              <div className="explorer-root-warning" role="status">
                <CircleAlert size={12} strokeWidth={1.9} />
                <span>{t("workspace.someRootsUnavailable", { count: unavailableCount })}</span>
              </div>
            ) : null}
            {roots.map((root) => {
              const collapsed = collapsedRoots.has(root.id);
              const available = root.available !== false;
              const rootChanges = rootGitStatus[root.id]?.length ?? 0;
              return (
                <section
                  className={clsx(
                    "explorer-root",
                    !available && "is-unavailable",
                    collapsed && "is-collapsed",
                  )}
                  key={root.id}
                  data-root={root.id}
                >
                  <div className="explorer-root__head">
                    <button
                      type="button"
                      className="explorer-root__toggle"
                      aria-expanded={!collapsed}
                      title={root.path}
                      onClick={() => toggleRoot(root.id)}
                    >
                      <span className={clsx("explorer-root__chevron", !collapsed && "is-open")}>
                        {collapsed ? (
                          <ChevronRight size={12} strokeWidth={2.1} />
                        ) : (
                          <ChevronDown size={12} strokeWidth={2.1} />
                        )}
                      </span>
                      <span className="explorer-root__icon" aria-hidden="true">
                        {root.isGit ? (
                          <FolderGit2 size={14} strokeWidth={1.7} />
                        ) : (
                          <FolderOpen size={14} strokeWidth={1.7} />
                        )}
                      </span>
                      <span className="explorer-root__name">{root.name}</span>
                      {available && root.isGit && root.gitBranch ? (
                        <span className="explorer-root__branch" title={t("explorer.branch")}>
                          <GitBranch size={10} strokeWidth={2} />
                          <span className="explorer-root__branch-name">{root.gitBranch}</span>
                        </span>
                      ) : null}
                      {rootChanges > 0 ? (
                        <span
                          className="explorer-root__changes"
                          title={t("explorer.changeCount", { count: rootChanges })}
                        >
                          {rootChanges}
                        </span>
                      ) : null}
                      {!available ? (
                        <span className="explorer-root__unavailable">
                          <CircleAlert size={9.5} strokeWidth={2} />
                          {t("workspace.rootUnavailable")}
                        </span>
                      ) : null}
                    </button>
                    <span className="explorer-root__path" title={root.path}>
                      {compactHomePath(root.path)}
                    </span>
                  </div>
                  {collapsed ? null : available ? (
                    <ExplorerTree
                      key={
                        workspace.id +
                        ":" +
                        root.id +
                        ":" +
                        refreshToken +
                        ":" +
                        (showIgnored ? "ignored" : "visible")
                      }
                      workspace={workspace}
                      onAddFolder={onAddFolder}
                      openInWorkspaceId={workspace.id}
                      gitEntriesOverride={rootGitStatus[root.id]}
                      relPrefix={root.id}
                      rootLabel={root.name}
                      rootPath={root.path}
                    />
                  ) : (
                    <div className="explorer-root__missing">{t("explorer.unavailableDetail")}</div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      <FolderDropOverlay />
    </div>
  );
}
