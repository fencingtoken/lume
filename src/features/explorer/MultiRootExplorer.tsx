import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import clsx from "clsx";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUp,
  CircleAlert,
  ClipboardPaste,
  Eye,
  EyeOff,
  FilePlus2,
  FolderGit2,
  FolderOpen,
  ListCollapse,
  ListTree,
  MoreHorizontal,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { Workspace, WorkspaceManageNotice, WorkspaceRoot } from "@/types";
import { useT, type TFn } from "@/i18n";
import { useConfirm } from "@/ui/useConfirm";
import { revealPath } from "@/lib/ipc";
import { shortcut } from "@/lib/platform";
import { useSystemPasteable } from "@/features/file-ops/useSystemPasteable";
import { useAppStore, expandedStateKey, rootsOf } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { ConfirmDialog } from "../file-ops/ConfirmDialog";
import { ExplorerTree } from "./ExplorerTree";
import { FileOpToast } from "../file-ops/FileOpToast";
import { FolderDropOverlay } from "./useFolderDrop";
import { useFileOps } from "../file-ops/useFileOps";
import { RecheckButton, RecheckNote } from "./RecheckControls";
import { useExplorerFilter } from "./useExplorerFilter";
import { useRecheck } from "./useRecheck";
import "./explorer.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

interface MultiRootExplorerProps {
  workspace: Workspace;
  onAddFolder: () => void;
}

interface MenuAnchor {
  x: number;
  y: number;
}

/** Place a menu under the button that opened it, clamped to a narrow sidebar. */
function menuAt(button: HTMLElement, width = 224): MenuAnchor {
  const rect = button.getBoundingClientRect();
  return { x: Math.max(8, rect.right - width), y: rect.bottom + 6 };
}

function manageMessage(notice: WorkspaceManageNotice, t: TFn): string {
  switch (notice.kind) {
    case "root-added":
      return t("workspace.rootAdded", { name: notice.name ?? "" });
    case "root-removed":
      return t("workspace.rootRemoved", { name: notice.name ?? "" });
    case "reloaded": {
      const base =
        (notice.skipped ?? 0) > 0
          ? t("workspace.reloadedSkipped", {
              count: notice.count,
              skipped: notice.skipped ?? 0,
            })
          : t("workspace.reloaded", { count: notice.count });
      const changes: string[] = [];
      if ((notice.added ?? 0) > 0) {
        changes.push(t("workspace.reloadedAdded", { count: notice.added ?? 0 }));
      }
      if ((notice.removed ?? 0) > 0) {
        changes.push(t("workspace.reloadedRemoved", { count: notice.removed ?? 0 }));
      }
      return changes.length > 0 ? base + " · " + changes.join(" · ") : base;
    }
    default:
      return notice.message ?? "";
  }
}

/**
 * Sidebar body for a `.code-workspace` group: one header per root and one
 * ExplorerTree per root. Every tree opens files into the group's unified tab
 * set and reads its own git status, so the sections stay independent while the
 * tabs, search, quick open and watchers stay shared.
 *
 * Root management lives in two overflow menus (group and per root): add a
 * folder, reload the .code-workspace file, reveal in Finder, refresh, and remove
 * a single root with a confirmation that names it and states files stay on disk.
 */
export function MultiRootExplorer({ workspace }: MultiRootExplorerProps) {
  const t = useT();
  const confirm = useConfirm();
  const roots = rootsOf(workspace);
  const showIgnored = useAppStore((state) => state.settings.showIgnored);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const setExpanded = useAppStore((state) => state.setExpanded);
  const removeWorkspace = useAppStore((state) => state.removeWorkspace);
  const addRootToWorkspace = useAppStore((state) => state.addRootToWorkspace);
  const removeRootFromWorkspace = useAppStore((state) => state.removeRootFromWorkspace);
  const reloadWorkspaceSpec = useAppStore((state) => state.reloadWorkspaceSpec);
  const workspaceManage = useAppStore((state) => state.workspaceManage);
  const dismissWorkspaceManage = useAppStore((state) => state.dismissWorkspaceManage);
  const rootGitStatus = useAppStore((state) => state.rootGitStatus);
  const changesCount = useAppStore((state) => state.gitStatus[workspace.id]?.length ?? 0);
  const clipboard = useAppStore((state) => state.clipboard);
  const pasteClipboard = useAppStore((state) => state.pasteClipboard);

  const [collapsedRoots, setCollapsedRoots] = useState<ReadonlySet<string>>(() => new Set());
  const [newMenu, setNewMenu] = useState<MenuAnchor | null>(null);
  const [groupMenu, setGroupMenu] = useState<MenuAnchor | null>(null);
  const [rootMenu, setRootMenu] = useState<{ anchor: MenuAnchor; rootId: string } | null>(null);
  // Right-click on a root header: the VS Code "Paste here" for that folder.
  const [pasteMenu, setPasteMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  // Files copied in Finder also enable Paste (Lume's own clipboard is not required).
  const systemPaste = useSystemPasteable(pasteMenu !== null);
  const hasClipboard = (clipboard?.items.length ?? 0) > 0 || systemPaste;
  const [pendingRemove, setPendingRemove] = useState<WorkspaceRoot | null>(null);
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const openFile = useAppStore((state) => state.openFile);
  const openCreatedFile = useCallback(
    (path: string) => openFile(path, { workspaceId: workspace.id }),
    [openFile, workspace.id],
  );
  const fileOps = useFileOps({ workspace, openCreatedFile });
  const filter = useExplorerFilter(workspace, roots.some((root) => root.available !== false));
  const recheck = useRecheck(workspace.id);
  const openNewMenu = useCallback(() => {
    const rect = newButtonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setNewMenu({ x: Math.max(8, rect.right - 196), y: rect.bottom + 6 });
  }, []);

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

  const requestExpandAll = useAppStore((state) => state.requestExpandAll);

  const collapseAll = useCallback(() => {
    for (const root of roots) {
      setExpanded(expandedStateKey(workspace.id, root.id), []);
    }
  }, [roots, setExpanded, workspace.id]);

  const addRoot = useCallback(() => {
    void addRootToWorkspace(workspace.id);
  }, [addRootToWorkspace, workspace.id]);

  const reloadSpec = useCallback(() => {
    void reloadWorkspaceSpec(workspace.id);
  }, [reloadWorkspaceSpec, workspace.id]);

  const remove = useCallback(() => {
    void (async () => {
      if (!(await confirm(t("explorer.workspaceRemoveConfirm")))) return;
      await removeWorkspace(workspace.id);
    })();
  }, [confirm, removeWorkspace, t, workspace.id]);

  // A notice belongs to the group that raised it; never render it on another one.
  const manage =
    workspaceManage &&
    (!workspaceManage.workspaceId || workspaceManage.workspaceId === workspace.id)
      ? workspaceManage
      : null;

  // Success feedback is a short sidebar toast; errors stay until dismissed.
  useEffect(() => {
    if (!manage || manage.kind === "error") return;
    const timer = window.setTimeout(() => dismissWorkspaceManage(), 2800);
    return () => window.clearTimeout(timer);
  }, [manage, dismissWorkspaceManage]);

  const openGroupMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    setGroupMenu(menuAt(event.currentTarget));
  }, []);

  const openRootMenu = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, rootId: string) => {
      setRootMenu({ anchor: menuAt(event.currentTarget), rootId });
    },
    [],
  );

  const allRootsCollapsed =
    roots.length > 0 && roots.every((root) => collapsedRoots.has(root.id));
  const toggleAllRoots = () => {
    setCollapsedRoots(
      allRootsCollapsed ? new Set<string>() : new Set(roots.map((root) => root.id)),
    );
  };

  const groupMenuItems: MenuEntry[] = [
    {
      id: "add-folder",
      label: t("workspace.addRoot"),
      icon: ACTION_ICON.chooseFolder,
      onSelect: addRoot,
    },
    {
      id: "reload-spec",
      label: t("workspace.reloadSpec"),
      icon: ACTION_ICON.refresh,
      disabled: !workspace.specPath,
      onSelect: reloadSpec,
    },
    { id: "group-sep-1", separator: true },
    {
      id: "reveal-spec",
      label: t("workspace.revealSpec"),
      icon: ACTION_ICON.reveal,
      disabled: !workspace.specPath,
      onSelect: () => {
        if (workspace.specPath) void revealPath(workspace.specPath).catch(() => undefined);
      },
    },
    { id: "group-sep-2", separator: true },
    {
      id: "remove-workspace",
      label: t("workspace.remove"),
      icon: Trash2,
      danger: true,
      onSelect: remove,
    },
  ];

  const rootMenuRoot = rootMenu ? roots.find((root) => root.id === rootMenu.rootId) ?? null : null;
  const rootMenuItems: MenuEntry[] = rootMenuRoot
    ? [
        {
          id: "reveal-root",
          label: t("workspace.reveal"),
          icon: ACTION_ICON.reveal,
          onSelect: () => void revealPath(rootMenuRoot.path).catch(() => undefined),
        },
        { id: "root-sep-2", separator: true },
        {
          id: "remove-root",
          label: t("workspace.removeRoot"),
          icon: Trash2,
          danger: true,
          disabled: roots.length <= 1,
          onSelect: () => setPendingRemove(rootMenuRoot),
        },
      ]
    : [];

  const manageError = manage?.kind === "error" ? manage : null;
  const manageToast = manage && manage.kind !== "error" ? manage : null;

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
              icon={Search}
              label={t("explorer.filter")}
              active={filter.open}
              disabled={availableRoots.length === 0}
              onClick={filter.toggle}
            />
            <IconButton
              size="sm"
              tipPos="right"
              icon={ListTree}
              label={t("explorer.expandAll")}
              onClick={() => requestExpandAll()}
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
              ref={newButtonRef}
              size="sm"
              tipPos="right"
              icon={FilePlus2}
              label={t("file.new")}
              disabled={availableRoots.length === 0}
              onClick={openNewMenu}
            />
            <IconButton
              size="sm"
              tipPos="right"
              icon={MoreHorizontal}
              label={t("workspace.manage")}
              tip={t("workspace.manageHint")}
              aria-haspopup="menu"
              aria-expanded={groupMenu !== null}
              data-workspace-menu="group"
              onClick={openGroupMenu}
            />
          </div>
        </div>
        <div className="explorer-multiroot__meta" title={workspace.specPath ?? workspace.path}>
          <LineIcon icon={FolderGit2} size={12} aria-hidden="true" />
          <span className="explorer-multiroot__name">{workspace.name}</span>
          <span className="explorer-multiroot__count" data-root-count={roots.length}>
            {t("workspace.foldersCount", { count: roots.length })}
          </span>
          <button
            type="button"
            className="explorer-multiroot__fold"
            aria-expanded={!allRootsCollapsed}
            aria-label={allRootsCollapsed ? t("workspace.expandRoots") : t("workspace.collapseRoots")}
            title={allRootsCollapsed ? t("workspace.expandRoots") : t("workspace.collapseRoots")}
            data-fold-all-roots="true"
            onClick={toggleAllRoots}
          >
            <LineIcon
              icon={ChevronsUp}
              size={12}
              className={allRootsCollapsed ? "is-flipped" : undefined}
              aria-hidden="true"
            />
            <span>{allRootsCollapsed ? t("workspace.expandRoots") : t("workspace.collapseRoots")}</span>
          </button>
        </div>
        {filter.bar}
      </header>

      {manageError ? (
        <div className="explorer-manage-error" role="alert" data-workspace-error>
          <LineIcon icon={CircleAlert} size={12} aria-hidden="true" />
          <span className="explorer-manage-error__text">{manageError.message}</span>
          <button
            type="button"
            className="explorer-manage-error__close"
            aria-label={t("common.close")}
            onClick={dismissWorkspaceManage}
          >
            <LineIcon icon={X} size={12} />
          </button>
        </div>
      ) : null}

      <div className="explorer-body">
        {availableRoots.length === 0 ? (
          <div className="explorer-body__center">
            <div className="explorer-state explorer-state--unavailable" role="alert">
              <span className="explorer-state__icon">
                <LineIcon icon={CircleAlert} size={20} />
              </span>
              <div className="explorer-state__title">{t("explorer.unavailable")}</div>
              <div className="explorer-state__path">{workspace.specPath ?? workspace.path}</div>
              <div className="explorer-state__detail">{t("explorer.unavailableDetail")}</div>
              <div className="explorer-state__actions">
                <RecheckButton status={recheck.status} onClick={recheck.run} />
                {workspace.specPath ? (
                  <Button variant="ghost" size="sm" onClick={reloadSpec}>
                    <LineIcon icon={ACTION_ICON.refresh} size={14} />
                    {t("workspace.reloadSpec")}
                  </Button>
                ) : null}
                <Button variant="ghost" size="sm" onClick={remove}>
                  <LineIcon icon={Trash2} size={14} />
                  {t("workspace.remove")}
                </Button>
              </div>
              <RecheckNote status={recheck.status} />
            </div>
          </div>
        ) : filter.body ? (
          filter.body
        ) : (
          <div className="explorer-multiroot" data-tree-scroller="true">
            {unavailableCount > 0 ? (
              <div className="explorer-root-warning" role="status">
                <LineIcon icon={CircleAlert} size={12} />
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
                  <div
                    className="explorer-root__head"
                    onContextMenu={(event) => {
                      // A root can receive a paste from another root of the group.
                      event.preventDefault();
                      event.stopPropagation();
                      setPasteMenu({ x: event.clientX, y: event.clientY, path: root.path });
                    }}
                  >
                    <button
                      type="button"
                      className="explorer-root__toggle"
                      aria-expanded={!collapsed}
                      title={root.path}
                      onClick={() => toggleRoot(root.id)}
                    >
                      <span className={clsx("explorer-root__chevron", !collapsed && "is-open")}>
                        {collapsed ? (
                          <LineIcon icon={ChevronRight} size={12} />
                        ) : (
                          <LineIcon icon={ChevronDown} size={12} />
                        )}
                      </span>
                      <span className="explorer-root__icon" aria-hidden="true">
                        {root.isGit ? (
                          <LineIcon icon={FolderGit2} size={14} />
                        ) : (
                          <LineIcon icon={FolderOpen} size={14} />
                        )}
                      </span>
                      <span className="explorer-root__name">{root.name}</span>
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
                          <LineIcon icon={CircleAlert} size={10} />
                          {t("workspace.rootUnavailable")}
                        </span>
                      ) : null}
                    </button>
                    <IconButton
                      size="sm"
                      icon={MoreHorizontal}
                      label={t("workspace.rootActions", { name: root.name })}
                      className="explorer-root__menu"
                      aria-haspopup="menu"
                      aria-expanded={rootMenu?.rootId === root.id}
                      data-root-menu={root.id}
                      onClick={(event) => openRootMenu(event, root.id)}
                    />
                  </div>
                  {collapsed ? null : available ? (
                    <ExplorerTree
                      key={workspace.id + ":" + root.id + ":" + (showIgnored ? "ignored" : "visible")}
                      workspace={workspace}
                      onAddFolder={addRoot}
                      openInWorkspaceId={workspace.id}
                      gitEntriesOverride={rootGitStatus[root.id]}
                      relPrefix={root.id}
                      rootLabel={root.name}
                      rootPath={root.path}
                      onCreate={fileOps.createAt}
                      onRename={fileOps.rename}
                      onMove={fileOps.move}
                      onDelete={fileOps.remove}
                      sharedScroller
                    />
                  ) : (
                    <div className="explorer-root__missing" data-root-missing={root.id}>
                      <div>{t("explorer.rootUnavailableDetail")}</div>
                      <div className="explorer-state__actions">
                        <RecheckButton status={recheck.status} onClick={recheck.run} />
                        {roots.length > 1 ? (
                          <Button variant="ghost" size="sm" onClick={() => setPendingRemove(root)}>
                            <LineIcon icon={Trash2} size={14} />
                            {t("workspace.removeRoot")}
                          </Button>
                        ) : null}
                      </div>
                      <RecheckNote status={recheck.status} />
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      <FolderDropOverlay />
      <FileOpToast />
      {manageToast ? (
        <div
          className="explorer-toast explorer-toast--manage"
          role="status"
          aria-live="polite"
          data-workspace-notice={manageToast.kind}
        >
          <LineIcon icon={Check} size={12} aria-hidden="true" />
          <span className="explorer-toast__text">{manageMessage(manageToast, t)}</span>
        </div>
      ) : null}
      {fileOps.dialogs}
      {newMenu ? (
        <Menu
          x={newMenu.x}
          y={newMenu.y}
          items={
            [
              {
                id: "new-file",
                label: t("file.newFile"),
                icon: FilePlus2,
                onSelect: () => fileOps.createAt(null, "file"),
              },
              {
                id: "new-folder",
                label: t("file.newFolder"),
                icon: ACTION_ICON.newFolder,
                onSelect: () => fileOps.createAt(null, "dir"),
              },
            ] as MenuEntry[]
          }
          onClose={() => setNewMenu(null)}
        />
      ) : null}
      {groupMenu ? (
        <Menu
          x={groupMenu.x}
          y={groupMenu.y}
          items={groupMenuItems}
          onClose={() => setGroupMenu(null)}
        />
      ) : null}
      {rootMenu ? (
        <Menu
          x={rootMenu.anchor.x}
          y={rootMenu.anchor.y}
          items={rootMenuItems}
          onClose={() => setRootMenu(null)}
        />
      ) : null}
      {pasteMenu ? (
        <Menu
          x={pasteMenu.x}
          y={pasteMenu.y}
          items={
            [
              {
                id: "paste-root",
                label: t("file.pasteHere"),
                icon: ClipboardPaste,
                shortcut: shortcut("mod+v"),
                disabled: !hasClipboard,
                onSelect: () => void pasteClipboard(pasteMenu.path, { workspaceId: workspace.id }),
              },
            ] as MenuEntry[]
          }
          onClose={() => setPasteMenu(null)}
        />
      ) : null}
      <ConfirmDialog
        open={pendingRemove !== null}
        title={t("workspace.removeRootTitle", { name: pendingRemove?.name ?? "" })}
        description={
          pendingRemove
            ? roots.length <= 1
              ? t("workspace.removeLastRootDesc")
              : t("workspace.removeRootDesc")
            : undefined
        }
        warning={t("workspace.filesKept")}
        confirmLabel={t("workspace.removeRoot")}
        danger
        onConfirm={async () => {
          const root = pendingRemove;
          if (!root) return;
          await removeRootFromWorkspace(workspace.id, root.id);
        }}
        onClose={() => setPendingRemove(null)}
      />
    </div>
  );
}
