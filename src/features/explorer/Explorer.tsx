import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  CircleAlert,
  Eye,
  EyeOff,
  FilePlus2,
  FileText,
  FolderOpen,
  FolderPlus,
  ListCollapse,
  ListTree,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { useConfirm } from "@/ui/useConfirm";
import { useAppStore } from "@/store/appStore";
import { revealPath } from "@/lib/ipc";
import { compactHomePath } from "@/lib/path";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { TextField } from "@/ui/TextField";
import { ExplorerFilter, ExplorerFilterMeta } from "./ExplorerFilter";
import { ExplorerTree } from "./ExplorerTree";
import { FileOpToast } from "../file-ops/FileOpToast";
import { MultiRootExplorer } from "./MultiRootExplorer";
import { useFileOps } from "../file-ops/useFileOps";
import { fuzzyRank } from "./fuzzy";
import { useFileIndex } from "./useFileIndex";
import { FolderDropOverlay } from "./useFolderDrop";
import "./explorer.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

const RESULT_LIMIT = 300;

// Standalone single-file sidebar. Styling is inline on purpose: the explorer
// stylesheet is owned by the explorer feature and this card is a shell-level
// addition for the "Open File…" model.
const FILE_CARD: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  padding: "26px 18px 22px",
  margin: "14px 12px 0",
  border: "1px solid var(--border)",
  borderRadius: 14,
  background: "var(--surface)",
};
const FILE_CARD_ICON: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  width: 96,
  height: 96,
  marginBottom: 12,
  borderRadius: 20,
  border: "1px solid var(--border)",
  background: "var(--surface-2)",
};
const FILE_CARD_BADGE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  padding: "2px 8px",
  borderRadius: 999,
  background: "var(--accent-soft)",
  color: "var(--accent)",
  fontSize: "var(--fs-10)",
  fontWeight: 650,
  letterSpacing: "var(--tracking-label)",
  textTransform: "uppercase",
};
const FILE_CARD_NAME: CSSProperties = {
  marginTop: 10,
  maxWidth: "100%",
  fontSize: "var(--fs-15)",
  fontWeight: 600,
  lineHeight: 1.3,
  color: "var(--text)",
  textAlign: "center",
  wordBreak: "break-word",
};
const FILE_CARD_PARENT: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  maxWidth: "100%",
  marginTop: 10,
  padding: "5px 9px",
  borderRadius: 8,
  background: "var(--surface-2)",
  color: "var(--text-3)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--fs-12)",
  lineHeight: 1.5,
  wordBreak: "break-all",
};
const FILE_CARD_HINT: CSSProperties = {
  marginTop: 10,
  fontSize: "var(--fs-12)",
  lineHeight: 1.65,
  color: "var(--text-3)",
  textAlign: "center",
};
const FILE_CARD_ACTIONS: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  width: "100%",
  marginTop: 18,
};

function workspaceFrom(state: { workspaces: Workspace[]; activeWorkspaceId: string | null }): Workspace | null {
  return state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId) ?? null;
}

export function Explorer() {
  const t = useT();
  const confirm = useConfirm();
  const workspace = useAppStore(workspaceFrom);
  const refreshToken = useAppStore((state) => state.refreshToken);
  const showIgnored = useAppStore((state) => state.settings.showIgnored);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const addWorkspaceInteractive = useAppStore((state) => state.addWorkspaceInteractive);
  const addWorkspace = useAppStore((state) => state.addWorkspace);
  const requestExpandAll = useAppStore((state) => state.requestExpandAll);
  const setExpanded = useAppStore((state) => state.setExpanded);
  const openFile = useAppStore((state) => state.openFile);
  const removeWorkspace = useAppStore((state) => state.removeWorkspace);
  const changesCount = useAppStore((state) =>
    state.activeWorkspaceId ? (state.gitStatus[state.activeWorkspaceId]?.length ?? 0) : 0,
  );
  const expandedCount = useAppStore((state) =>
    state.activeWorkspaceId ? (state.expanded[state.activeWorkspaceId]?.length ?? 0) : 0,
  );

  const [filterOpen, setFilterOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [newMenu, setNewMenu] = useState<{ x: number; y: number } | null>(null);
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const openCreatedFile = useCallback(
    (path: string) => openFile(path, { workspaceId: workspace?.id }),
    [openFile, workspace?.id],
  );
  const fileOps = useFileOps({ workspace, openCreatedFile });
  const openNewMenu = useCallback(() => {
    const rect = newButtonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setNewMenu({ x: Math.max(8, rect.right - 196), y: rect.bottom + 6 });
  }, []);

  const workspaceUnavailable = workspace?.available === false;
  const singleFile = workspace?.kind === "file" ? (workspace.entryFile ?? null) : null;
  const index = useFileIndex(
    workspace,
    filterOpen && Boolean(workspace) && !workspaceUnavailable && !singleFile,
  );
  const filterActive = filterOpen && query.trim().length > 0;
  const results = useMemo(
    () => (filterActive && index.status === "ready" ? fuzzyRank(query, index.paths, RESULT_LIMIT) : []),
    [filterActive, index.status, index.paths, query],
  );

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    setQuery("");
    setFilterOpen(false);
  }, [workspace?.id, singleFile]);

  const addFolder = useCallback(() => {
    void addWorkspaceInteractive();
  }, [addWorkspaceInteractive]);

  const removeUnavailableWorkspace = useCallback(
    (target: Workspace) => {
      void (async () => {
        if (!(await confirm(t("explorer.workspaceRemoveConfirm")))) return;
        removeWorkspace(target.id);
      })();
    },
    [confirm, removeWorkspace, t],
  );

  const closeFilter = useCallback(() => {
    setFilterOpen(false);
    setQuery("");
    setSelectedIndex(0);
  }, []);

  useEffect(() => {
    if (!filterOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest(".explorer-filterbar")) return;
      event.preventDefault();
      event.stopPropagation();
      if (query) {
        setQuery("");
        setSelectedIndex(0);
      } else {
        closeFilter();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [filterOpen, query, closeFilter]);

  const toggleFilter = useCallback(() => {
    if (filterOpen) closeFilter();
    else setFilterOpen(true);
  }, [filterOpen, closeFilter]);

  const expandAll = useCallback(() => {
    requestExpandAll();
  }, [requestExpandAll]);

  const collapseAll = useCallback(() => {
    if (!workspace) return;
    setExpanded(workspace.id, []);
  }, [setExpanded, workspace]);

  // The file index lists workspace-relative paths; tabs and reads need the
  // absolute path (a relative one resolved against the app's working directory).
  const workspacePath = workspace?.path ?? null;
  const selectResult = useCallback(
    (relPath: string, preview: boolean) => {
      if (!workspacePath) return;
      const path = workspacePath.replace(/\/+$/, "") + "/" + relPath;
      if (preview) openFile(path, { preview: true });
      else openFile(path);
    },
    [openFile, workspacePath],
  );

  const onFilterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (query) {
        setQuery("");
        setSelectedIndex(0);
      } else {
        closeFilter();
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (!results.length) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setSelectedIndex((current) => {
        const base = current < 0 ? (delta === 1 ? -1 : 0) : current;
        return Math.max(0, Math.min(results.length - 1, base + delta));
      });
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const result = results[Math.max(0, selectedIndex)] ?? results[0];
      if (result) selectResult(result.path, false);
    }
  };

  // A `.code-workspace` group owns several roots: one section per root, with a
  // shared header, while tabs/search/git stay unified under the group.
  if (workspace?.kind === "workspace") {
    return <MultiRootExplorer workspace={workspace} onAddFolder={addFolder} />;
  }

  return (
    <div className="explorer">
      <header className="explorer-head">
        <div className="explorer-head__row">
          <span className="explorer-label">{t("explorer.title")}</span>
          {workspace && changesCount > 0 ? (
            <span
              className="explorer-changes"
              title={t("explorer.changeCount", { count: changesCount })}
            >
              <span className="explorer-changes__dot" />
              {changesCount}
            </span>
          ) : null}
          <span className="explorer-head__spacer" />
          {singleFile ? null : (
            <div className="explorer-actions">
              <IconButton
                size="sm"
                tipPos="right"
                icon={Search}
                label={t("explorer.filter")}
                active={filterOpen}
                disabled={!workspace || workspaceUnavailable}
                onClick={toggleFilter}
              />
              <IconButton
                size="sm"
                tipPos="right"
                icon={ListTree}
                label={t("explorer.expandAll")}
                disabled={!workspace || workspaceUnavailable}
                onClick={expandAll}
              />
              <IconButton
                size="sm"
                tipPos="right"
                icon={ListCollapse}
                label={t("explorer.collapseAll")}
                disabled={!workspace || workspaceUnavailable || expandedCount === 0}
                onClick={collapseAll}
              />
              <IconButton
                size="sm"
                tipPos="right"
                icon={showIgnored ? EyeOff : Eye}
                label={showIgnored ? t("explorer.hideIgnored") : t("explorer.showIgnored")}
                active={showIgnored}
                disabled={!workspace || workspaceUnavailable}
                onClick={() => updateSettings({ showIgnored: !showIgnored })}
              />
              <IconButton
                ref={newButtonRef}
                size="sm"
                tipPos="right"
                icon={FilePlus2}
                label={t("file.new")}
                disabled={!workspace || workspaceUnavailable || Boolean(singleFile)}
                onClick={openNewMenu}
              />
            </div>
          )}
        </div>
        {filterOpen && !workspaceUnavailable && !singleFile ? (
          <div className="explorer-filterbar">
            <TextField
              inputSize="sm"
              icon={<LineIcon icon={Search} size={14} />}
              placeholder={t("explorer.filterPlaceholder")}
              value={query}
              autoFocus
              spellCheck={false}
              autoComplete="off"
              aria-label={t("explorer.filter")}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onFilterKeyDown}
              trailing={
                query ? (
                  <button
                    type="button"
                    className="explorer-filter-clear"
                    aria-label={t("explorer.clearFilter")}
                    onClick={() => setQuery("")}
                  >
                    <LineIcon icon={X} size={12} />
                  </button>
                ) : (
                  <Kbd keys="escape" />
                )
              }
            />
          </div>
        ) : null}
      </header>

      <div className="explorer-body">
        {!workspace ? (
          <div className="explorer-body__center">
            <EmptyState
              icon={FolderPlus}
              title={t("explorer.noWorkspace")}
              description={t("explorer.addFirst")}
              action={
                <Button variant="soft" size="sm" onClick={addFolder}>
                  <LineIcon icon={ACTION_ICON.chooseFolder} size={14} />
                  {t("explorer.addFolder")}
                </Button>
              }
            />
          </div>
        ) : workspaceUnavailable ? (
          <div className="explorer-state explorer-state--unavailable">
            <span className="explorer-state__icon">
              <LineIcon icon={CircleAlert} size={20} />
            </span>
            <div className="explorer-state__title">{t("explorer.unavailable")}</div>
            <div className="explorer-state__path">{workspace.entryFile ?? workspace.path}</div>
            <div className="explorer-state__detail">{t("explorer.unavailableDetail")}</div>
            <div className="explorer-state__actions">
              <Button variant="soft" size="sm" onClick={() => removeUnavailableWorkspace(workspace)}>
                <LineIcon icon={Trash2} size={14} />
                {t("workspace.remove")}
              </Button>
            </div>
          </div>
        ) : singleFile ? (
          <div className="explorer-filecard" data-kind="file">
            <div style={FILE_CARD}>
              <span style={FILE_CARD_ICON}>
                <FileTypeIcon name={singleFile} size={60} />
              </span>
              <span style={FILE_CARD_BADGE}>
                <LineIcon icon={FileText} size={10} />
                {t("open.fileKind")}
              </span>
              <div style={FILE_CARD_NAME}>{singleFile.slice(singleFile.lastIndexOf("/") + 1)}</div>
              <div style={FILE_CARD_PARENT} title={workspace.path}>
                <LineIcon icon={FolderOpen} size={12} />
                <span>{compactHomePath(workspace.path)}</span>
              </div>
              <p style={FILE_CARD_HINT}>{t("open.fileHint")}</p>
              <div style={FILE_CARD_ACTIONS}>
                <Button
                  variant="soft"
                  size="sm"
                  style={{ width: "100%" }}
                  onClick={() => openFile(singleFile, { workspaceId: workspace.id })}
                >
                  <LineIcon icon={ACTION_ICON.openFile} size={14} />
                  {t("open.openFile")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  style={{ width: "100%" }}
                  onClick={() => void revealPath(singleFile).catch(() => undefined)}
                >
                  <LineIcon icon={ACTION_ICON.reveal} size={14} />
                  {t("workspace.reveal")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  style={{ width: "100%" }}
                  onClick={() => void addWorkspace(workspace.path)}
                >
                  <LineIcon icon={ACTION_ICON.chooseFolder} size={14} />
                  {t("open.parentFolder")}
                </Button>
              </div>
            </div>
          </div>
        ) : filterActive ? (
          <>
            <ExplorerFilterMeta status={index.status} count={results.length} />
            <ExplorerFilter
              status={index.status}
              error={index.error}
              results={results}
              selectedIndex={selectedIndex}
              onSelect={selectResult}
              onHover={setSelectedIndex}
              onRetry={index.reload}
            />
          </>
        ) : (
          <ExplorerTree
            key={workspace.id + ":" + refreshToken + ":" + (showIgnored ? "ignored" : "visible")}
            workspace={workspace}
            onAddFolder={addFolder}
            onCreate={fileOps.createAt}
            onRename={fileOps.rename}
            onMove={fileOps.move}
            onDelete={fileOps.remove}
          />
        )}
      </div>

      <FolderDropOverlay />
      <FileOpToast />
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
                icon: FolderPlus,
                onSelect: () => fileOps.createAt(null, "dir"),
              },
            ] as MenuEntry[]
          }
          onClose={() => setNewMenu(null)}
        />
      ) : null}
    </div>
  );
}
