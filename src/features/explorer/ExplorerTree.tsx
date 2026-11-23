import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import clsx from "clsx";
import {
  Check,
  ChevronRight,
  Copy,
  CornerDownLeft,
  Eye,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Link2,
  TriangleAlert,
} from "lucide-react";
import type { FileNode, Workspace } from "@/types";
import { useT } from "@/i18n";
import { api, copyText, revealPath } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { fileIconFor } from "./fileIcons";
import {
  buildGitStatusIndex,
  GIT_STATUS_BADGE,
  GIT_STATUS_CLASS,
  GIT_STATUS_KEY,
  sortFileNodes,
} from "./gitStatus";

const EMPTY_PATHS: string[] = [];
const GUIDE_WIDTH = 13;

type DirEntry =
  | { status: "loading" }
  | { status: "ready"; nodes: FileNode[] }
  | { status: "error"; message: string };

type Row =
  | { type: "node"; key: string; node: FileNode; depth: number }
  | { type: "loading"; key: string; depth: number; rel: string }
  | { type: "error"; key: string; depth: number; rel: string; message: string }
  | { type: "empty"; key: string; depth: number; rel: string };

const ROOT_SKELETON = [
  { depth: 0, width: 52 },
  { depth: 0, width: 38 },
  { depth: 1, width: 44 },
  { depth: 1, width: 58 },
  { depth: 1, width: 34 },
  { depth: 0, width: 46 },
  { depth: 1, width: 40 },
  { depth: 1, width: 62 },
  { depth: 0, width: 36 },
  { depth: 0, width: 50 },
];

interface ExplorerTreeProps {
  workspace: Workspace;
  onAddFolder: () => void;
}

function skeletonWidth(depth: number): string {
  return 34 + ((depth * 9 + 17) % 26) + "%";
}

export function ExplorerTree({ workspace, onAddFolder }: ExplorerTreeProps) {
  const t = useT();
  const expandedPaths = useAppStore((state) => state.expanded[workspace.id]) ?? EMPTY_PATHS;
  const setExpanded = useAppStore((state) => state.setExpanded);
  const openFile = useAppStore((state) => state.openFile);
  const ignorePatterns = useAppStore((state) => state.settings.ignorePatterns);
  const showIgnored = useAppStore((state) => state.settings.showIgnored);
  const gitEntries = useAppStore((state) => state.gitStatus[workspace.id]);
  const activePath = useAppStore((state) => {
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    return tab && tab.target.kind === "file" && tab.workspaceId === workspace.id ? tab.target.path : null;
  });

  const ignore = useMemo(
    () => [...ignorePatterns, ...workspace.ignore],
    [ignorePatterns, workspace.ignore],
  );
  const expandedSet = useMemo(() => new Set(expandedPaths), [expandedPaths]);
  const statusIndex = useMemo(() => buildGitStatusIndex(gitEntries), [gitEntries]);

  const [dirs, setDirs] = useState<Record<string, DirEntry>>({});
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const [menu, setMenu] = useState<{ x: number; y: number; node: FileNode } | null>(null);
  const [copied, setCopied] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const copiedTimer = useRef<number | null>(null);

  useEffect(() => {
    const current = generation.current;
    return () => {
      if (generation.current === current) generation.current += 1;
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  const loadDir = useCallback(
    (rel: string) => {
      const gen = generation.current;
      setDirs((previous) => (previous[rel] ? previous : { ...previous, [rel]: { status: "loading" } }));
      api
        .listDir(workspace.path, rel, ignore, showIgnored)
        .then((nodes) => {
          if (generation.current !== gen) return;
          setDirs((previous) => ({ ...previous, [rel]: { status: "ready", nodes: sortFileNodes(nodes) } }));
        })
        .catch((error: unknown) => {
          if (generation.current !== gen) return;
          const message = error instanceof Error ? error.message : String(error);
          setDirs((previous) => ({ ...previous, [rel]: { status: "error", message } }));
        });
    },
    [workspace.path, ignore, showIgnored],
  );

  useEffect(() => {
    const needed: string[] = [];
    if (!dirs[""]) needed.push("");
    for (const path of expandedPaths) {
      if (!dirs[path]) needed.push(path);
    }
    for (const path of needed) loadDir(path);
  }, [dirs, expandedPaths, loadDir]);

  const retry = useCallback((rel: string) => {
    setDirs((previous) => {
      if (!(rel in previous)) return previous;
      const next = { ...previous };
      delete next[rel];
      return next;
    });
  }, []);

  const rows = useMemo(() => {
    const output: Row[] = [];
    const visit = (rel: string, depth: number) => {
      const entry = dirs[rel];
      if (!entry || entry.status === "loading") {
        output.push({ type: "loading", key: "loading:" + rel, depth, rel });
        return;
      }
      if (entry.status === "error") {
        output.push({ type: "error", key: "error:" + rel, depth, rel, message: entry.message });
        return;
      }
      if (entry.nodes.length === 0) {
        if (rel !== "") output.push({ type: "empty", key: "empty:" + rel, depth, rel });
        return;
      }
      for (const node of entry.nodes) {
        output.push({ type: "node", key: "n:" + node.relPath, node, depth });
        if (node.kind === "dir" && expandedSet.has(node.relPath)) visit(node.relPath, depth + 1);
      }
    };
    visit("", 0);
    return output;
  }, [dirs, expandedSet]);

  useEffect(() => {
    setFocusedIndex((current) => (current >= rows.length ? rows.length - 1 : current));
  }, [rows.length]);

  useEffect(() => {
    if (focusedIndex < 0) return;
    const element = containerRef.current?.querySelector<HTMLElement>(
      '[data-index="' + focusedIndex + '"]',
    );
    element?.scrollIntoView({ block: "nearest" });
  }, [focusedIndex, rows.length]);

  const toggle = useCallback(
    (path: string) => {
      if (expandedSet.has(path)) {
        setExpanded(
          workspace.id,
          expandedPaths.filter((item) => item !== path),
        );
      } else {
        setExpanded(workspace.id, [...expandedPaths, path]);
      }
    },
    [expandedSet, expandedPaths, setExpanded, workspace.id],
  );

  const ensureExpanded = useCallback(
    (path: string) => {
      if (!expandedSet.has(path)) setExpanded(workspace.id, [...expandedPaths, path]);
    },
    [expandedSet, expandedPaths, setExpanded, workspace.id],
  );

  const activate = useCallback(
    (node: FileNode, permanent: boolean) => {
      if (node.kind === "dir") {
        toggle(node.relPath);
        return;
      }
      if (!permanent) {
        openFile(node.path, { preview: true });
        return;
      }
      openFile(node.path);
      // A preview tab that was already open must be promoted, not replaced.
      const state = useAppStore.getState();
      const tab = state.tabs.find(
        (item) => item.target.kind === "file" && item.target.path === node.path,
      );
      if (tab?.preview) state.pinTab(tab.id);
    },
    [openFile, toggle],
  );

  const copy = useCallback((value: string) => {
    void copyText(value);
    setCopied(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!rows.length) return;
    const current = focusedIndex >= 0 && focusedIndex < rows.length ? rows[focusedIndex] : null;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setFocusedIndex(current ? Math.min(rows.length - 1, focusedIndex + 1) : 0);
        break;
      case "ArrowUp":
        event.preventDefault();
        setFocusedIndex(current ? Math.max(0, focusedIndex - 1) : rows.length - 1);
        break;
      case "Home":
        event.preventDefault();
        setFocusedIndex(0);
        break;
      case "End":
        event.preventDefault();
        setFocusedIndex(rows.length - 1);
        break;
      case "ArrowRight": {
        event.preventDefault();
        if (!current || current.type !== "node" || current.node.kind !== "dir") break;
        if (!expandedSet.has(current.node.relPath)) {
          ensureExpanded(current.node.relPath);
        } else {
          const next = rows[focusedIndex + 1];
          if (next && next.depth > current.depth) setFocusedIndex(focusedIndex + 1);
        }
        break;
      }
      case "ArrowLeft": {
        event.preventDefault();
        if (!current || current.type !== "node") break;
        if (current.node.kind === "dir" && expandedSet.has(current.node.relPath)) {
          toggle(current.node.relPath);
          break;
        }
        for (let index = focusedIndex - 1; index >= 0; index -= 1) {
          if (rows[index].depth < current.depth) {
            setFocusedIndex(index);
            break;
          }
        }
        break;
      }
      case "Enter":
        event.preventDefault();
        if (current?.type === "node") activate(current.node, true);
        break;
      case " ":
        event.preventDefault();
        if (current?.type === "node") activate(current.node, false);
        break;
      default:
        break;
    }
  };

  const menuItems = useMemo<MenuEntry[]>(() => {
    if (!menu) return [];
    const node = menu.node;
    const items: MenuEntry[] = [];
    if (node.kind === "file") {
      items.push({
        id: "open",
        label: t("explorer.open"),
        icon: CornerDownLeft,
        onSelect: () => activate(node, true),
      });
      items.push({
        id: "preview",
        label: t("explorer.openPreview"),
        icon: Eye,
        onSelect: () => openFile(node.path, { preview: true }),
      });
      items.push({ id: "separator-1", separator: true });
    }
    items.push({
      id: "reveal",
      label: t("explorer.reveal"),
      icon: FolderSearch,
      disabled: !isTauri,
      onSelect: () => void revealPath(node.path),
    });
    items.push({
      id: "copy-path",
      label: t("explorer.copyFilePath"),
      icon: Copy,
      onSelect: () => copy(node.path),
    });
    items.push({
      id: "copy-relative",
      label: t("explorer.copyRelativePath"),
      icon: Copy,
      onSelect: () => copy(node.relPath),
    });
    return items;
  }, [menu, t, activate, openFile, copy]);

  const root = dirs[""];

  if (!root || root.status === "loading") {
    return (
      <div className="explorer-tree-host">
        <div className="explorer-tree" aria-busy="true">
          {ROOT_SKELETON.map((row, index) => (
            <div
              key={index}
              className="explorer-skeleton-row"
              style={{ paddingLeft: 10 + row.depth * GUIDE_WIDTH }}
            >
              <span className="explorer-skeleton-bar" style={{ width: row.width + "%" }} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (root.status === "error") {
    return (
      <div className="explorer-tree-host">
        <div className="explorer-state" role="alert">
          <span className="explorer-state__icon">
            <TriangleAlert size={20} strokeWidth={1.6} />
          </span>
          <div className="explorer-state__title">{t("explorer.error")}</div>
          <div className="explorer-state__detail">{root.message}</div>
          <Button variant="soft" size="sm" onClick={() => retry("")}>
            {t("common.retry")}
          </Button>
        </div>
      </div>
    );
  }

  if (!rows.length) {
    return (
      <div className="explorer-tree-host">
        <EmptyState
          icon={FolderOpen}
          title={t("explorer.empty")}
          description={t("explorer.addFirst")}
          action={
            <Button variant="soft" size="sm" onClick={onAddFolder}>
              <FolderPlus size={13} strokeWidth={1.8} />
              {t("explorer.addFolder")}
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="explorer-tree-host">
      <div
        ref={containerRef}
        className="explorer-tree"
        role="tree"
        aria-label={t("explorer.treeLabel")}
        aria-activedescendant={focusedIndex >= 0 ? "explorer-row-" + focusedIndex : undefined}
        tabIndex={0}
        onKeyDown={handleKeyDown}
      >
        {rows.map((row, index) => {
          if (row.type === "loading") {
            return (
              <div
                key={row.key}
                className="explorer-skeleton-row"
                style={{ paddingLeft: 10 + row.depth * GUIDE_WIDTH }}
              >
                <span className="explorer-skeleton-bar" style={{ width: skeletonWidth(row.depth) }} />
              </div>
            );
          }
          if (row.type === "error") {
            return (
              <div
                key={row.key}
                className="explorer-row explorer-row--error"
                style={{ paddingLeft: 10 + row.depth * GUIDE_WIDTH }}
              >
                <span className="explorer-row__chevron" />
                <TriangleAlert size={13} strokeWidth={1.8} />
                <span className="explorer-row__label">{t("explorer.error")}</span>
                <button type="button" className="explorer-row__retry" onClick={() => retry(row.rel)}>
                  {t("common.retry")}
                </button>
              </div>
            );
          }
          if (row.type === "empty") {
            return (
              <div
                key={row.key}
                className="explorer-row explorer-row--empty"
                style={{ paddingLeft: 10 + row.depth * GUIDE_WIDTH }}
              >
                <span className="explorer-row__chevron" />
                <span className="explorer-row__label">{t("explorer.empty")}</span>
              </div>
            );
          }

          const node = row.node;
          const isDir = node.kind === "dir";
          const expanded = isDir && expandedSet.has(node.relPath);
          const icon = fileIconFor(node.name, isDir, expanded);
          const Icon = icon.Icon;
          const fileStatus = statusIndex.files.get(node.relPath);
          const dirStatus = statusIndex.dirs.get(node.relPath);
          const selected = node.path === activePath;
          return (
            <div
              key={row.key}
              id={"explorer-row-" + index}
              data-index={index}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={isDir ? expanded : undefined}
              aria-selected={selected}
              title={node.name}
              className={clsx(
                "explorer-row",
                isDir && "is-dir",
                selected && "is-active",
                index === focusedIndex && "is-focused",
                node.hidden && "is-hidden-file",
              )}
              onMouseDown={() => containerRef.current?.focus()}
              onClick={() => {
                setFocusedIndex(index);
                activate(node, false);
              }}
              onDoubleClick={() => {
                if (isDir) ensureExpanded(node.relPath);
                else activate(node, true);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setFocusedIndex(index);
                setMenu({ x: event.clientX, y: event.clientY, node });
              }}
            >
              {row.depth > 0 ? (
                <span className="explorer-guides" aria-hidden="true">
                  {Array.from({ length: row.depth }, (_, guide) => (
                    <span key={guide} className="explorer-guide" />
                  ))}
                </span>
              ) : null}
              <span className={clsx("explorer-row__chevron", expanded && "is-open")}>
                {isDir ? <ChevronRight size={12} strokeWidth={2.1} /> : null}
              </span>
              <span className={"explorer-ic explorer-ic--" + icon.tone}>
                <Icon size={13.5} strokeWidth={1.7} />
              </span>
              <span className="explorer-name">{node.name}</span>
              {node.isSymlink ? (
                <span className="explorer-symlink" title={t("explorer.symlink")}>
                  <Link2 size={10.5} strokeWidth={2} />
                </span>
              ) : null}
              {fileStatus ? (
                <span
                  className={clsx("explorer-badge", GIT_STATUS_CLASS[fileStatus.status])}
                  title={t(GIT_STATUS_KEY[fileStatus.status])}
                >
                  {GIT_STATUS_BADGE[fileStatus.status]}
                </span>
              ) : null}
              {!fileStatus && dirStatus ? (
                <span
                  className={clsx("explorer-dot", GIT_STATUS_CLASS[dirStatus.status])}
                  title={t("explorer.changeCount", { count: dirStatus.count })}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      {copied ? (
        <div className="explorer-toast" role="status">
          <Check size={12} strokeWidth={2.2} />
          {t("common.copied")}
        </div>
      ) : null}
      {menu ? <Menu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}
