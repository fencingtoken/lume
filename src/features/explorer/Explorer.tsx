import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import {
  CircleAlert,
  Eye,
  EyeOff,
  FolderPlus,
  ListCollapse,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { TextField } from "@/ui/TextField";
import { ExplorerFilter, ExplorerFilterMeta } from "./ExplorerFilter";
import { ExplorerTree } from "./ExplorerTree";
import { fuzzyRank } from "./fuzzy";
import { useFileIndex } from "./useFileIndex";
import { FolderDropOverlay } from "./useFolderDrop";
import "./explorer.css";

const RESULT_LIMIT = 300;

function workspaceFrom(state: { workspaces: Workspace[]; activeWorkspaceId: string | null }): Workspace | null {
  return state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId) ?? null;
}

export function Explorer() {
  const t = useT();
  const workspace = useAppStore(workspaceFrom);
  const refreshToken = useAppStore((state) => state.refreshToken);
  const showIgnored = useAppStore((state) => state.settings.showIgnored);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const addWorkspaceInteractive = useAppStore((state) => state.addWorkspaceInteractive);
  const refreshWorkspace = useAppStore((state) => state.refreshWorkspace);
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

  const workspaceUnavailable = workspace?.available === false;
  const index = useFileIndex(workspace, filterOpen && Boolean(workspace) && !workspaceUnavailable);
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
  }, [workspace?.id]);

  const addFolder = useCallback(() => {
    void addWorkspaceInteractive();
  }, [addWorkspaceInteractive]);

  const removeUnavailableWorkspace = useCallback(
    (target: Workspace) => {
      if (!window.confirm(t("explorer.workspaceRemoveConfirm"))) return;
      removeWorkspace(target.id);
    },
    [removeWorkspace, t],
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

  const refresh = useCallback(() => {
    refreshWorkspace();
  }, [refreshWorkspace]);

  const collapseAll = useCallback(() => {
    if (!workspace) return;
    setExpanded(workspace.id, []);
  }, [setExpanded, workspace]);

  const selectResult = useCallback(
    (path: string, preview: boolean) => {
      if (preview) openFile(path, { preview: true });
      else openFile(path);
    },
    [openFile],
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
      if (result) openFile(result.path);
    }
  };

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
              icon={RefreshCw}
              label={t("explorer.refresh")}
              disabled={!workspace || workspaceUnavailable}
              onClick={refresh}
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
              size="sm"
              tipPos="right"
              icon={FolderPlus}
              label={t("explorer.addFolder")}
              onClick={addFolder}
            />
          </div>
        </div>
        {filterOpen && !workspaceUnavailable ? (
          <div className="explorer-filterbar">
            <TextField
              inputSize="sm"
              icon={<Search size={13} strokeWidth={1.9} />}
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
                    <X size={12} strokeWidth={2.1} />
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
                  <FolderPlus size={13} strokeWidth={1.8} />
                  {t("explorer.addFolder")}
                </Button>
              }
            />
          </div>
        ) : workspaceUnavailable ? (
          <div className="explorer-state explorer-state--unavailable">
            <span className="explorer-state__icon">
              <CircleAlert size={20} strokeWidth={1.6} />
            </span>
            <div className="explorer-state__title">{t("explorer.unavailable")}</div>
            <div className="explorer-state__path">{workspace.path}</div>
            <div className="explorer-state__detail">{t("explorer.unavailableDetail")}</div>
            <div className="explorer-state__actions">
              <Button variant="soft" size="sm" onClick={() => removeUnavailableWorkspace(workspace)}>
                <Trash2 size={13} strokeWidth={1.8} />
                {t("workspace.remove")}
              </Button>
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
          />
        )}
      </div>

      <FolderDropOverlay />
    </div>
  );
}