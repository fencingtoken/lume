import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  Check,
  ChevronRight,
  Copy,
  CopyPlus,
  CornerDownLeft,
  Eye,
  FileDiff,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  GitCompareArrows,
  Link2,
  Pencil,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import type { FileNode, GitFileStatus, GitStatusEntry, Language, Workspace } from "@/types";
import { translate, useT } from "@/i18n";
import { api, copyText, revealPath } from "@/lib/ipc";
import { baseName, dirName } from "@/lib/path";
import { isModPressed, isTauri, shortcut } from "@/lib/platform";
import { clipboardItemFor, useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { MOTION, useReducedMotion } from "@/hooks/useMotion";
import {
  buildGitStatusIndex,
  GIT_STATUS_BADGE,
  GIT_STATUS_CLASS,
  GIT_STATUS_KEY,
  sortFileNodes,
} from "./gitStatus";
import { takeExplorerFocus } from "@/lib/explorerFocus";
import {
  createListingOrder,
  createPendingRefresh,
  notePendingChange,
  sameListing,
  takePendingRefresh,
} from "./treeRefresh";
import type { FileOpParent, FileOpTarget } from "../file-ops/useFileOps";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

const EMPTY_PATHS: string[] = [];
const GUIDE_WIDTH = 14;

type DirEntry =
  | { status: "loading" }
  | { status: "ready"; nodes: FileNode[] }
  | { status: "error"; message: string };

type Row =
  | { type: "node"; key: string; node: FileNode; depth: number; index: number }
  | { type: "loading"; key: string; depth: number; rel: string; index: number }
  | { type: "error"; key: string; depth: number; rel: string; message: string; index: number }
  | { type: "empty"; key: string; depth: number; rel: string; index: number };

/** The folder in `roots` that strictly contains `path`, if any. */
function ancestorIn(path: string, roots: ReadonlyMap<string, unknown>): string | null {
  if (roots.size === 0) return null;
  for (const root of roots.keys()) {
    if (path.startsWith(root + "/")) return root;
  }
  return null;
}

/** WAAPI id of the FLIP slide, so the next toggle can cancel a running one. */
const TREE_SLIDE_ID = "explorer-tree-slide";

function rowElement(container: HTMLElement, rel: string): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-rel="' + CSS.escape(rel) + '"]');
}

/** Row height and how many rows fit in the tree viewport (plus a partial one). */
function viewportRows(container: HTMLElement | null): { rowHeight: number; count: number } | null {
  const sample = container?.querySelector<HTMLElement>(".explorer-row[data-rel]");
  if (!container || !sample || sample.offsetHeight === 0) return null;
  return {
    rowHeight: sample.offsetHeight,
    count: Math.ceil(container.clientHeight / sample.offsetHeight) + 1,
  };
}

/** Index of a folder row and the end (exclusive) of its visible subtree. */
function subtreeRange(list: readonly Row[], path: string): { start: number; end: number } | null {
  const key = "n:" + path;
  const start = list.findIndex((row) => row.key === key);
  if (start < 0) return null;
  const depth = list[start].depth;
  let end = start + 1;
  while (end < list.length && list[end].depth > depth) end += 1;
  return { start, end };
}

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
  /**
   * Workspace id used when a file is opened. Multi-root groups pass the group id
   * so every root's tree feeds the same unified tab set.
   */
  openInWorkspaceId?: string;
  /** Per-root git status (multi-root groups fetch one set per root). */
  gitEntriesOverride?: GitStatusEntry[];
  /**
   * Namespaces the persisted expansion state. Multi-root groups pass the root
   * id so two roots with identical relative paths ("src") do not collide.
   */
  relPrefix?: string;
  /** Root name, used for the tree's accessible label. */
  rootLabel?: string;
  /** Root folder to list; defaults to the workspace path (single-root trees). */
  rootPath?: string;
  /** Create a file/folder inside a directory (the explorer owns the dialog). */
  onCreate?: (parent: FileOpParent, kind: "file" | "dir") => void;
  /** Rename a file or folder in place (dialog + native command live in the explorer). */
  onRename?: (target: FileOpTarget) => void;
  /** Move a file or folder to another folder of the same workspace root. */
  onMove?: (target: FileOpTarget) => void;
  /** Move a file or folder to the system Trash. */
  onDelete?: (target: FileOpTarget) => void;
}

function fileOpTargetOf(node: FileNode): FileOpTarget {
  return {
    path: node.path,
    relPath: node.relPath,
    name: node.name,
    kind: node.kind === "dir" ? "dir" : "file",
  };
}

function skeletonWidth(depth: number): string {
  return 34 + ((depth * 9 + 17) % 26) + "%";
}

function nodeKey(node: FileNode): string {
  return "n:" + node.relPath;
}

/** Row callbacks; one stable object per tree so memoised rows never re-render for them. */
interface NodeRowHandlers {
  mouseDown: () => void;
  click: (node: FileNode) => void;
  doubleClick: (node: FileNode) => void;
  contextMenu: (event: ReactMouseEvent<HTMLDivElement>, node: FileNode) => void;
}

interface NodeRowProps {
  node: FileNode;
  index: number;
  depth: number;
  /** Stagger slot for the entrance (top-down) or the exit (bottom-up). */
  motionIndex: number;
  open: boolean;
  loading: boolean;
  reveal: boolean;
  /**
   * A leaving copy of a row whose folder just collapsed: drawn for the exit
   * fade only, so it carries no id, index, path or treeitem role.
   */
  ghost?: boolean;
  selected: boolean;
  compareSelected: boolean;
  focused: boolean;
  fileStatus: GitFileStatus | null;
  /** Folder summary dot, only shown when the row has no file badge. */
  dirStatus: GitFileStatus | null;
  dirCount: number;
  language: Language;
  handlers: NodeRowHandlers;
}

/**
 * One file or folder row. Every prop is a primitive or a stable reference, so a
 * tab switch, a git refresh or a silent listing refresh re-renders only the
 * rows whose state changed instead of every row of a large tree.
 */
const NodeRow = memo(function NodeRow({
  node,
  index,
  depth,
  motionIndex,
  open,
  loading,
  reveal,
  ghost = false,
  selected,
  compareSelected,
  focused,
  fileStatus,
  dirStatus,
  dirCount,
  language,
  handlers,
}: NodeRowProps) {
  const isDir = node.kind === "dir";
  return (
    <div
      id={ghost ? undefined : "explorer-row-" + index}
      data-index={ghost ? undefined : index}
      data-rel={ghost ? undefined : node.relPath}
      role={ghost ? undefined : "treeitem"}
      aria-level={depth + 1}
      aria-expanded={isDir ? open : undefined}
      aria-selected={selected}
      title={node.name}
      className={clsx(
        "explorer-row",
        isDir && "is-dir",
        selected && "is-active",
        compareSelected && "is-compare-selected",
        focused && "is-focused",
        node.hidden && "is-hidden-file",
        reveal && "is-revealing",
        ghost && "is-leaving",
      )}
      style={{ "--motion-index": motionIndex } as CSSProperties}
      onMouseDown={handlers.mouseDown}
      onClick={() => handlers.click(node)}
      onDoubleClick={() => handlers.doubleClick(node)}
      onContextMenu={(event) => handlers.contextMenu(event, node)}
    >
      {depth > 0 ? (
        <span className="explorer-guides" aria-hidden="true">
          {Array.from({ length: depth }, (_, guide) => (
            <span key={guide} className="explorer-guide" />
          ))}
        </span>
      ) : null}
      <span className={clsx("explorer-row__chevron", open && "is-open")}>
        {isDir ? <LineIcon icon={ChevronRight} size={12} /> : null}
      </span>
      {isDir ? (
        <span className={clsx("explorer-ic", "explorer-ic--dir", open && "is-open")}>
          <span className="explorer-ic__glyph explorer-ic__glyph--closed" aria-hidden="true">
            <FileTypeIcon name={node.name} isDir expanded={false} size={18} />
          </span>
          <span className="explorer-ic__glyph explorer-ic__glyph--open" aria-hidden="true">
            <FileTypeIcon name={node.name} isDir expanded size={18} />
          </span>
        </span>
      ) : (
        <span className="explorer-ic">
          <FileTypeIcon name={node.name} isDir={false} size={18} />
        </span>
      )}
      <span className="explorer-name">{node.name}</span>
      {loading ? <span className="explorer-row__loading" aria-hidden="true" /> : null}
      {node.isSymlink ? (
        <span className="explorer-symlink" title={translate(language, "explorer.symlink")}>
          <LineIcon icon={Link2} size={10} />
        </span>
      ) : null}
      {compareSelected ? (
        <span
          className="explorer-compare-mark"
          role="img"
          aria-label={translate(language, "compare.selected")}
          title={translate(language, "compare.selected")}
        >
          <LineIcon icon={GitCompareArrows} size={12} />
        </span>
      ) : null}
      {fileStatus ? (
        <span
          className={clsx("explorer-badge", GIT_STATUS_CLASS[fileStatus])}
          role="img"
          aria-label={translate(language, GIT_STATUS_KEY[fileStatus])}
          title={translate(language, GIT_STATUS_KEY[fileStatus])}
        >
          {GIT_STATUS_BADGE[fileStatus]}
        </span>
      ) : null}
      {dirStatus ? (
        <span
          className={clsx("explorer-dot", GIT_STATUS_CLASS[dirStatus])}
          role="img"
          aria-label={translate(language, "explorer.changeCount", { count: dirCount })}
          title={translate(language, "explorer.changeCount", { count: dirCount })}
        />
      ) : null}
    </div>
  );
});

export function ExplorerTree({
  workspace,
  onAddFolder,
  openInWorkspaceId,
  gitEntriesOverride,
  relPrefix,
  rootLabel,
  rootPath,
  onCreate,
  onRename,
  onMove,
  onDelete,
}: ExplorerTreeProps) {
  const t = useT();
  // Multi-root groups render one tree per root; each tree lists its own root.
  const treePath = rootPath ?? workspace.path;
  const stateKey = relPrefix ? workspace.id + "\u0000" + relPrefix : workspace.id;
  const openIn = openInWorkspaceId ?? workspace.id;
  const expandedPaths = useAppStore((state) => state.expanded[stateKey]) ?? EMPTY_PATHS;
  const setExpanded = useAppStore((state) => state.setExpanded);
  const expandAllToken = useAppStore((state) => state.expandAllToken);
  const expandAllActive = useRef(false);
  const openFile = useAppStore((state) => state.openFile);
  const compareSelection = useAppStore((state) => state.compareSelection);
  const selectForCompare = useAppStore((state) => state.selectForCompare);
  const clearCompareSelection = useAppStore((state) => state.clearCompareSelection);
  const openFileCompare = useAppStore((state) => state.openFileCompare);
  const clipboard = useAppStore((state) => state.clipboard);
  const copySelection = useAppStore((state) => state.copySelection);
  const cutSelection = useAppStore((state) => state.cutSelection);
  const pasteClipboard = useAppStore((state) => state.pasteClipboard);
  const duplicateSelection = useAppStore((state) => state.duplicateSelection);
  const ignorePatterns = useAppStore((state) => state.settings.ignorePatterns);
  const showIgnored = useAppStore((state) => state.settings.showIgnored);
  const storedEntries = useAppStore((state) => state.gitStatus[workspace.id]);
  const gitEntries = gitEntriesOverride ?? storedEntries;
  const language = useAppStore((state) => state.settings.language);
  const activePath = useAppStore((state) => {
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    // Paths are absolute, so the active row can be matched without a root check.
    return tab && tab.target.kind === "file" ? tab.target.path : null;
  });

  const ignore = useMemo(
    () => [...ignorePatterns, ...workspace.ignore],
    [ignorePatterns, workspace.ignore],
  );
  const ignoreKey = ignore.join("\u0000");
  const expandedSet = useMemo(() => new Set(expandedPaths), [expandedPaths]);
  const statusIndex = useMemo(() => buildGitStatusIndex(gitEntries), [gitEntries]);

  const [dirs, setDirs] = useState<Record<string, DirEntry>>({});
  // Latest listings without making the silent-refresh effect depend on `dirs`.
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  const [listingOrder] = useState(createListingOrder);
  // Focus follows the row, not its position: a silent refresh that inserts
  // rows above must not retarget Enter / ⌘C / ⌘X to a different file.
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  // `node === null` is the tree background / root area: its menu only offers Paste.
  const [menu, setMenu] = useState<{ x: number; y: number; node: FileNode | null } | null>(null);
  const [copied, setCopied] = useState(false);
  // Transient motion bookkeeping (docs/MOTION.md, "File tree"). The store is
  // always updated at once, so keyboard navigation never waits on motion.
  // `revealing`: folder -> how many rows below it are on screen; those rows
  //   run the entrance, the rest mount still.
  // `ghosts`: folder -> leaving copies of its on-screen descendants, drawn in a
  //   zero-height layer under the folder until one commit drops them.
  const reducedMotion = useReducedMotion();
  const [revealing, setRevealing] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [ghosts, setGhosts] = useState<ReadonlyMap<string, readonly Row[]>>(() => new Map());
  const ghostTimers = useRef(new Map<string, number>());
  // On-screen tops of the rows a toggle is about to move, keyed by relPath;
  // the layout effect below plays them as one transform-only FLIP slide.
  const pendingSlide = useRef(new Map<string, number>());

  const containerRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const copiedTimer = useRef<number | null>(null);
  const revealTimers = useRef(new Map<string, number>());
  // Folders the user just expanded whose directory listing is still in flight.
  // Their reveal and slide run once, in the commit that mounts the children.
  const pendingReveals = useRef(new Set<string>());
  const markRevealingRef = useRef<(path: string) => void>(() => {});

  useEffect(() => {
    const current = generation.current;
    const reveals = revealTimers.current;
    const leaving = ghostTimers.current;
    return () => {
      if (generation.current === current) generation.current += 1;
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      for (const timer of reveals.values()) window.clearTimeout(timer);
      for (const timer of leaving.values()) window.clearTimeout(timer);
      reveals.clear();
      leaving.clear();
    };
  }, []);

  /**
   * Store fresh listings in one update. A listing equal to the one on screen
   * keeps its identity, so a refresh that found nothing new re-renders nothing.
   * `onlyExisting` drops folders that left the cache meanwhile (a retry), whose
   * own load replaces them.
   */
  const commitListings = useCallback(
    (updates: { rel: string; nodes: FileNode[] }[], onlyExisting: boolean) => {
      if (updates.length === 0) return;
      setDirs((previous) => {
        let next: Record<string, DirEntry> | null = null;
        for (const { rel, nodes } of updates) {
          const current = previous[rel];
          if (onlyExisting && !current) continue;
          if (current?.status === "ready" && sameListing(current.nodes, nodes)) continue;
          next ??= { ...previous };
          next[rel] = { status: "ready", nodes };
        }
        return next ?? previous;
      });
      for (const { rel } of updates) {
        // A folder opened before its listing arrived: its rows mount in this
        // commit, so the entrance and the slide of the rows below start here.
        if (pendingReveals.current.delete(rel)) markRevealingRef.current(rel);
      }
    },
    [],
  );

  const loadDir = useCallback(
    (rel: string) => {
      const gen = generation.current;
      const ticket = listingOrder.next();
      setDirs((previous) => (previous[rel] ? previous : { ...previous, [rel]: { status: "loading" } }));
      api
        .listDir(treePath, rel, ignore, showIgnored)
        .then((nodes) => {
          if (generation.current !== gen || !listingOrder.accept(rel, ticket)) return;
          commitListings([{ rel, nodes: sortFileNodes(nodes) }], false);
        })
        .catch((error: unknown) => {
          if (generation.current !== gen || !listingOrder.accept(rel, ticket)) return;
          const message = error instanceof Error ? error.message : String(error);
          setDirs((previous) => ({ ...previous, [rel]: { status: "error", message } }));
        });
    },
    [commitListings, listingOrder, treePath, ignore, showIgnored],
  );

  useEffect(() => {
    const needed: string[] = [];
    if (!dirs[""]) needed.push("");
    for (const path of expandedPaths) {
      if (!dirs[path]) needed.push(path);
    }
    for (const path of needed) loadDir(path);
  }, [dirs, expandedPaths, loadDir]);

  useEffect(() => {
    if (expandAllToken > 0) expandAllActive.current = true;
  }, [expandAllToken]);

  // Expand-all walks the directories already loaded, then keeps going as their
  // children arrive. It is capped so a huge repository cannot lock the tree up.
  useEffect(() => {
    if (!expandAllActive.current) return;
    const next = new Set(expandedPaths);
    for (const entry of Object.values(dirs)) {
      if (entry.status !== "ready") continue;
      for (const node of entry.nodes) {
        if (node.kind === "dir") next.add(node.relPath);
      }
    }
    if (next.size > 2000) {
      expandAllActive.current = false;
      return;
    }
    if (next.size > expandedPaths.length) {
      setExpanded(stateKey, Array.from(next));
      return;
    }
    const pending =
      Object.values(dirs).some((entry) => entry.status === "loading") ||
      expandedPaths.some((path) => !dirs[path] || dirs[path].status === "loading");
    if (!pending) {
      expandAllActive.current = false;
    }
  }, [dirs, expandedPaths, expandAllToken, setExpanded, stateKey]);

  /**
   * Re-read already-loaded directories in place. Unlike `loadDir` this never
   * flips an entry to "loading", so external changes swap rows without a
   * skeleton flash, and a directory that vanished keeps its last rows until the
   * user re-opens it. All answers land in one update.
   */
  const refreshDirs = useCallback(
    (rels: readonly string[]) => {
      if (rels.length === 0) return;
      const gen = generation.current;
      const reads = rels.map((rel) => {
        const ticket = listingOrder.next();
        return api.listDir(treePath, rel, ignore, showIgnored).then(
          (nodes) => ({ rel, ticket, nodes }),
          () => null,
        );
      });
      void Promise.all(reads)
        .then((results) => {
          if (generation.current !== gen) return;
          const updates: { rel: string; nodes: FileNode[] }[] = [];
          for (const result of results) {
            if (!result || !listingOrder.accept(result.rel, result.ticket)) continue;
            updates.push({ rel: result.rel, nodes: sortFileNodes(result.nodes) });
          }
          commitListings(updates, true);
        })
        .catch(() => undefined);
    },
    [commitListings, listingOrder, treePath, ignore, showIgnored],
  );
  const refreshDirsRef = useRef(refreshDirs);
  refreshDirsRef.current = refreshDirs;

  // Silent refresh on external changes, keeping expansion, focus and scroll
  // untouched. The store records the paths of each watcher batch; only the
  // loaded folders those paths can affect are re-read (all of them when a
  // batch cannot be narrowed down). A short debounce coalesces bursts (a `git
  // checkout` emits many batches). Listening to the store directly means a
  // batch does not re-render the tree by itself, and a tree that mounts after
  // a change does not re-read what it has just loaded.
  const workspaceId = workspace.id;
  useEffect(() => {
    const pending = createPendingRefresh();
    let timer: number | null = null;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.fsRevision[workspaceId] === previous.fsRevision[workspaceId]) return;
      const paths = state.fsChangedPaths[workspaceId];
      // A revision bump without a new path list carries no detail.
      notePendingChange(pending, paths !== previous.fsChangedPaths[workspaceId] ? paths : undefined);
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        refreshDirsRef.current(takePendingRefresh(pending, Object.keys(dirsRef.current)));
      }, 120);
    });
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [workspaceId]);

  // New ignore rules (Settings, a reloaded workspace file) change what every
  // loaded folder lists, and the tree is not remounted for them.
  const listedIgnoreKey = useRef(ignoreKey);
  useEffect(() => {
    if (listedIgnoreKey.current === ignoreKey) return;
    listedIgnoreKey.current = ignoreKey;
    refreshDirs(Object.keys(dirsRef.current));
  }, [ignoreKey, refreshDirs]);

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
        // Nested folders keep their row and show an inline spinner instead of
        // inserting skeleton rows that get replaced (which read as a flash).
        if (rel === "") output.push({ type: "loading", key: "loading:" + rel, depth, rel, index: 0 });
        return;
      }
      if (entry.status === "error") {
        output.push({ type: "error", key: "error:" + rel, depth, rel, message: entry.message, index: 0 });
        return;
      }
      if (entry.nodes.length === 0) {
        if (rel !== "") output.push({ type: "empty", key: "empty:" + rel, depth, rel, index: 0 });
        return;
      }
      for (let index = 0; index < entry.nodes.length; index += 1) {
        const node = entry.nodes[index];
        output.push({ type: "node", key: nodeKey(node), node, depth, index });
        if (node.kind === "dir" && expandedSet.has(node.relPath)) visit(node.relPath, depth + 1);
      }
    };
    visit("", 0);
    return output;
  }, [dirs, expandedSet]);

  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const rowIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (let index = 0; index < rows.length; index += 1) map.set(rows[index].key, index);
    return map;
  }, [rows]);
  // Index the focused row had when it was last on screen.
  const lastFocusedIndex = useRef(-1);
  const resolvedIndex = focusedKey === null ? -1 : rowIndexByKey.get(focusedKey);
  // A focused row that left the tree (deleted, or its folder collapsed) hands
  // focus to whatever row now sits at its position, clamped to the last row.
  const focusedIndex = resolvedIndex ?? Math.min(lastFocusedIndex.current, rows.length - 1);
  const setFocusedIndex = useCallback((index: number) => {
    setFocusedKey(rowsRef.current[index]?.key ?? null);
  }, []);

  useEffect(() => {
    if (resolvedIndex === undefined) {
      setFocusedKey(rows[focusedIndex]?.key ?? null);
      return;
    }
    if (resolvedIndex >= 0) lastFocusedIndex.current = resolvedIndex;
  }, [focusedIndex, resolvedIndex, rows]);

  // A file operation asks for its new row to be focused once this tree has it.
  // The request expires so a keyboard user is never yanked to a stale row.
  useEffect(() => {
    const target = takeExplorerFocus((path) =>
      rows.some((row) => row.type === "node" && row.node.path === path),
    );
    if (!target) return;
    const row = rows.find((item) => item.type === "node" && item.node.path === target);
    if (!row) return;
    setFocusedKey(row.key);
    setKeyboardFocus(true);
  }, [rows]);

  // Follow focus moves only. Rows shifting under a focused row (a silent
  // refresh above it) must not scroll the tree.
  useEffect(() => {
    if (focusedIndex < 0) return;
    const element = containerRef.current?.querySelector<HTMLElement>(
      '[data-index="' + focusedIndex + '"]',
    );
    element?.scrollIntoView({ block: "nearest" });
  }, [focusedKey]);

  /** Collapses or expands `path` in the store; the one state change of a toggle. */
  const setFolderOpen = useCallback(
    (path: string, open: boolean) => {
      const state = useAppStore.getState();
      const current = state.expanded[stateKey] ?? [];
      if (current.includes(path) === open) return;
      state.setExpanded(stateKey, open ? [...current, path] : current.filter((item) => item !== path));
    },
    [stateKey],
  );

  /**
   * Records where the rows a toggle of `path` will move sit on screen now: the
   * on-screen rows above the folder (a collapse can clamp scrollTop), the
   * folder, and one viewport of rows after its subtree. Tops include any
   * running slide, so a reversed toggle continues from what the user sees.
   */
  const captureSlide = useCallback(
    (path: string) => {
      if (reducedMotion) return;
      const container = containerRef.current;
      const view = viewportRows(container);
      const list = rowsRef.current;
      const range = subtreeRange(list, path);
      if (!container || !view || !range) return;
      const firstOnScreen = Math.floor(container.scrollTop / view.rowHeight);
      const from = Math.max(firstOnScreen, range.start - view.count);
      const indices: number[] = [];
      for (let index = from; index <= range.start; index += 1) indices.push(index);
      for (let index = range.end; index < Math.min(list.length, range.end + view.count); index += 1) {
        indices.push(index);
      }
      for (const index of indices) {
        const row = list[index];
        if (row.type !== "node" || pendingSlide.current.has(row.node.relPath)) continue;
        const element = rowElement(container, row.node.relPath);
        if (element) pendingSlide.current.set(row.node.relPath, element.getBoundingClientRect().top);
      }
    },
    [reducedMotion],
  );

  // FLIP: after the commit, every captured row starts at its old top and
  // slides to its new one with one WAAPI transform. Both ends are clamped to
  // the viewport, so a row arriving from (or leaving to) thousands of pixels
  // away enters at the edge instead of streaking across the tree.
  useLayoutEffect(() => {
    const queued = pendingSlide.current;
    if (queued.size === 0) return;
    pendingSlide.current = new Map();
    const container = containerRef.current;
    if (!container) return;
    const moving: { element: HTMLElement; oldTop: number }[] = [];
    for (const [rel, oldTop] of queued) {
      const element = rowElement(container, rel);
      if (!element) continue;
      for (const animation of element.getAnimations()) {
        if (animation.id === TREE_SLIDE_ID) animation.cancel();
      }
      moving.push({ element, oldTop });
    }
    const box = container.getBoundingClientRect();
    const easing = getComputedStyle(container).getPropertyValue("--motion-ease-emphasized").trim() || "ease-out";
    const slides = moving.map(({ element, oldTop }) => {
      const rect = element.getBoundingClientRect();
      const clamp = (top: number) => Math.min(box.bottom, Math.max(box.top - rect.height, top));
      return { element, from: clamp(oldTop) - rect.top, to: clamp(rect.top) - rect.top };
    });
    for (const { element, from, to } of slides) {
      if (from === to) continue;
      element.animate(
        [{ transform: "translateY(" + from + "px)" }, { transform: "translateY(" + to + "px)" }],
        { duration: MOTION.treeSlide, easing, id: TREE_SLIDE_ID },
      );
    }
  });

  const markRevealing = useCallback(
    (path: string) => {
      if (reducedMotion) return;
      const container = containerRef.current;
      const view = viewportRows(container);
      const folder = container ? rowElement(container, path) : null;
      if (!container || !view || !folder) return;
      // Rows that will land on screen below the folder; deeper rows mount still.
      const below = container.getBoundingClientRect().bottom - folder.getBoundingClientRect().bottom;
      const budget = Math.max(0, Math.ceil(below / view.rowHeight));
      if (budget === 0) return;
      captureSlide(path);
      setRevealing((previous) => new Map(previous).set(path, budget));
      const existing = revealTimers.current.get(path);
      if (existing !== undefined) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        revealTimers.current.delete(path);
        setRevealing((previous) => {
          if (!previous.has(path)) return previous;
          const next = new Map(previous);
          next.delete(path);
          return next;
        });
      }, MOTION.treeReveal);
      revealTimers.current.set(path, timer);
    },
    [captureSlide, reducedMotion],
  );
  markRevealingRef.current = markRevealing;

  const dropGhosts = useCallback((path: string) => {
    const timer = ghostTimers.current.get(path);
    if (timer === undefined) return;
    window.clearTimeout(timer);
    ghostTimers.current.delete(path);
    setGhosts((previous) => {
      if (!previous.has(path)) return previous;
      const next = new Map(previous);
      next.delete(path);
      return next;
    });
  }, []);

  /**
   * The on-screen descendants of `path`, copied for the exit fade. Empty when
   * nothing would be seen leaving, or when removing the rows clamps scrollTop
   * (the zero-height layer would hold the old scroll height and jump at the
   * end; the slide alone carries that case).
   */
  const leavingRowsOf = useCallback(
    (path: string): Row[] => {
      const container = containerRef.current;
      const view = viewportRows(container);
      const list = rowsRef.current;
      const range = subtreeRange(list, path);
      const folder = container ? rowElement(container, path) : null;
      if (!container || !view || !range || !folder || range.end === range.start + 1) return [];
      const box = container.getBoundingClientRect();
      const folderBottom = folder.getBoundingClientRect().bottom;
      if (folderBottom < box.top || folderBottom >= box.bottom) return [];
      const removed = (range.end - range.start - 1) * view.rowHeight;
      const maxScroll = container.scrollHeight - removed - container.clientHeight;
      if (container.scrollTop > 0 && maxScroll < container.scrollTop) return [];
      const onScreen = Math.ceil((box.bottom - folderBottom) / view.rowHeight);
      return list.slice(range.start + 1, Math.min(range.end, range.start + 1 + onScreen));
    },
    [],
  );

  // Collapse: one commit removes the subtree from the store and adds the
  // leaving copies; one timed commit drops the copies. No per-row timers.
  const collapse = useCallback(
    (path: string) => {
      pendingReveals.current.delete(path);
      if (!reducedMotion) {
        const leaving = leavingRowsOf(path);
        captureSlide(path);
        dropGhosts(path);
        if (leaving.length > 0) {
          setGhosts((previous) => new Map(previous).set(path, leaving));
          ghostTimers.current.set(
            path,
            window.setTimeout(() => {
              ghostTimers.current.delete(path);
              setGhosts((previous) => {
                const next = new Map(previous);
                next.delete(path);
                return next;
              });
            }, MOTION.treeCollapse),
          );
        }
      }
      setFolderOpen(path, false);
    },
    [captureSlide, dropGhosts, leavingRowsOf, reducedMotion, setFolderOpen],
  );

  // Expand (also mid-collapse: the leaving copies go and the rows re-enter).
  const expand = useCallback(
    (path: string) => {
      const state = useAppStore.getState();
      if ((state.expanded[stateKey] ?? []).includes(path)) return;
      dropGhosts(path);
      if (dirsRef.current[path]?.status === "ready") markRevealing(path);
      else pendingReveals.current.add(path);
      setFolderOpen(path, true);
    },
    [dropGhosts, markRevealing, setFolderOpen, stateKey],
  );

  const toggle = useCallback(
    (path: string) => {
      const state = useAppStore.getState();
      if ((state.expanded[stateKey] ?? []).includes(path)) collapse(path);
      else expand(path);
    },
    [collapse, expand, stateKey],
  );

  // ArrowRight: an explicit "keep it open", even mid-collapse.
  const ensureExpanded = expand;

  const activate = useCallback(
    (node: FileNode, permanent: boolean) => {
      if (node.kind === "dir") {
        toggle(node.relPath);
        return;
      }
      if (!permanent) {
        openFile(node.path, { preview: true, workspaceId: openIn });
        return;
      }
      openFile(node.path, { workspaceId: openIn });
      // A preview tab that was already open must be promoted, not replaced.
      const state = useAppStore.getState();
      const tab = state.tabs.find(
        (item) => item.target.kind === "file" && item.target.path === node.path,
      );
      if (tab?.preview) state.keepTab(tab.id);
    },
    [openFile, openIn, toggle],
  );

  const copy = useCallback((value: string) => {
    void copyText(value);
    setCopied(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
  }, []);

  // Rows call through a ref so the handler object never changes identity.
  const activateRef = useRef(activate);
  activateRef.current = activate;
  const rowHandlers = useMemo<NodeRowHandlers>(
    () => ({
      // preventScroll: focusing a long tree otherwise scrolls it into view
      // between mousedown and contextmenu, which makes a right-click open
      // the menu for a neighbouring row.
      mouseDown: () => containerRef.current?.focus({ preventScroll: true }),
      click: (node) => {
        setFocusedKey(nodeKey(node));
        activateRef.current(node, false);
      },
      doubleClick: (node) => {
        // Folders toggle on single click. Handling dblclick as
        // "ensure expanded" made a quick second click cancel the
        // collapse and replay the reveal — perceived as a refresh flash.
        if (node.kind !== "dir") activateRef.current(node, true);
      },
      contextMenu: (event, node) => {
        event.preventDefault();
        event.stopPropagation();
        setFocusedKey(nodeKey(node));
        setMenu({ x: event.clientX, y: event.clientY, node });
      },
    }),
    [],
  );

  /** Where a paste should land for the focused row: folder itself, or a file's parent. */
  const pasteDirFor = (current: Row | null): string => {
    if (!current || current.type !== "node") return treePath;
    return current.node.kind === "dir" ? current.node.path : dirName(current.node.path);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    setKeyboardFocus(true);
    const current = focusedIndex >= 0 && focusedIndex < rows.length ? rows[focusedIndex] : null;
    // Explorer clipboard shortcuts. Only the focused tree handles them, so the
    // editor and every input keep their native ⌘C/⌘X/⌘V.
    if (isModPressed(event) && !event.altKey && !event.shiftKey) {
      const key = event.key.toLowerCase();
      if (key === "c" || key === "x") {
        if (!current || current.type !== "node") return;
        event.preventDefault();
        event.stopPropagation();
        const item = clipboardItemFor(current.node, openIn, treePath);
        if (key === "c") copySelection([item]);
        else cutSelection([item]);
        return;
      }
      if (key === "v") {
        event.preventDefault();
        event.stopPropagation();
        void pasteClipboard(pasteDirFor(current), { workspaceId: openIn });
        return;
      }
    }
    if (!rows.length) return;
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
    const items: MenuEntry[] = [];
    const hasClipboard = (clipboard?.items.length ?? 0) > 0;
    // Background / root area: VS Code's "Paste" for the folder being viewed.
    if (!menu.node) {
      items.push({
        id: "paste-here",
        label: t("file.pasteHere"),
        icon: ACTION_ICON.paste,
        shortcut: shortcut("mod+v"),
        disabled: !hasClipboard,
        onSelect: () => void pasteClipboard(treePath, { workspaceId: openIn }),
      });
      return items;
    }
    const node = menu.node;
    const target = fileOpTargetOf(node);
    const compareRef = () => ({ path: node.path, relPath: node.relPath, name: node.name });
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
        onSelect: () => openFile(node.path, { preview: true, workspaceId: openIn }),
      });
      items.push({ id: "separator-1", separator: true });

      // VS Code-style comparison: one file is remembered per workspace, and a
      // second file can be compared against it. Directories never participate.
      if (compareSelection?.path === node.path) {
        items.push({
          id: "compare-clear",
          label: t("compare.clear"),
          icon: X,
          onSelect: () => clearCompareSelection(openIn),
        });
      } else {
        if (compareSelection && compareSelection.workspaceId === openIn) {
          items.push({
            id: "compare-with",
            label: t("compare.with", { name: compareSelection.name }),
            icon: FileDiff,
            onSelect: () => openFileCompare(compareSelection, compareRef(), openIn),
          });
        }
        items.push({
          id: "compare-select",
          label: t("compare.select"),
          icon: GitCompareArrows,
          onSelect: () =>
            selectForCompare({ ...compareRef(), workspaceId: openIn, rootPath: treePath }),
        });
      }
      items.push({ id: "separator-compare", separator: true });
    }
    if (node.kind === "dir") {
      items.push({
        id: "new-file",
        label: t("file.newFile"),
        icon: FilePlus2,
        disabled: !onCreate,
        onSelect: () => onCreate?.({ path: node.path, relPath: node.relPath }, "file"),
      });
      items.push({
        id: "new-folder",
        label: t("file.newFolder"),
        icon: ACTION_ICON.newFolder,
        disabled: !onCreate,
        onSelect: () => onCreate?.({ path: node.path, relPath: node.relPath }, "dir"),
      });
      items.push({ id: "separator-create", separator: true });
    }

    // Clipboard: Copy / Cut / Paste / Duplicate. A file row pastes into its
    // parent folder as a convenience; a folder row pastes inside itself.
    const clipItem = clipboardItemFor(node, openIn, treePath);
    const pasteDir = node.kind === "dir" ? node.path : dirName(node.path);
    items.push({
      id: "copy-entry",
      label: t("file.copy"),
      icon: ACTION_ICON.copy,
      shortcut: shortcut("mod+c"),
      onSelect: () => copySelection([clipItem]),
    });
    items.push({
      id: "cut-entry",
      label: t("file.cut"),
      icon: ACTION_ICON.cut,
      shortcut: shortcut("mod+x"),
      onSelect: () => cutSelection([clipItem]),
    });
    items.push({
      id: "paste-entry",
      label:
        node.kind === "dir"
          ? t("file.paste")
          : t("file.pasteInto", { name: baseName(pasteDir) }),
      icon: ACTION_ICON.paste,
      shortcut: shortcut("mod+v"),
      disabled: !hasClipboard,
      onSelect: () => void pasteClipboard(pasteDir, { workspaceId: openIn }),
    });
    items.push({
      id: "duplicate-entry",
      label: t("file.duplicate"),
      icon: CopyPlus,
      onSelect: () => void duplicateSelection(clipItem, { workspaceId: openIn }),
    });
    items.push({ id: "separator-clipboard", separator: true });

    items.push({
      id: "rename",
      label: t("file.rename"),
      icon: Pencil,
      disabled: !onRename,
      onSelect: () => onRename?.(target),
    });
    items.push({
      id: "move",
      label: t("file.move"),
      icon: ACTION_ICON.move,
      disabled: !onMove,
      onSelect: () => onMove?.(target),
    });
    items.push({
      id: "delete",
      label: t("file.deleteToTrash"),
      icon: Trash2,
      danger: true,
      disabled: !onDelete,
      onSelect: () => onDelete?.(target),
    });
    items.push({ id: "separator-actions", separator: true });
    items.push({
      id: "reveal",
      label: t("explorer.reveal"),
      icon: ACTION_ICON.reveal,
      disabled: !isTauri,
      // A row whose file vanished since the last refresh fails quietly.
      onSelect: () => void revealPath(node.path).catch(() => undefined),
    });
    items.push({
      id: "copy-path",
      label: t("explorer.copyFilePath"),
      icon: ACTION_ICON.copyPath,
      onSelect: () => copy(node.path),
    });
    items.push({
      id: "copy-relative",
      label: t("explorer.copyRelativePath"),
      icon: ACTION_ICON.copyRelativePath,
      onSelect: () => copy(node.relPath),
    });
    return items;
  }, [
    menu,
    t,
    activate,
    openFile,
    copy,
    openIn,
    treePath,
    onCreate,
    onRename,
    onMove,
    onDelete,
    compareSelection,
    selectForCompare,
    clearCompareSelection,
    openFileCompare,
    clipboard,
    copySelection,
    cutSelection,
    pasteClipboard,
    duplicateSelection,
  ]);

  const root = dirs[""];

  if (!root || root.status === "loading") {
    return (
      <div className="explorer-tree-host">
        <div className="explorer-tree" aria-busy="true">
          {ROOT_SKELETON.map((row, index) => (
            <div
              key={index}
              className="explorer-skeleton-row"
              style={undefined}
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
            <LineIcon icon={TriangleAlert} size={20} />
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
      <div
        className="explorer-tree-host"
        onContextMenu={(event) => {
          // An empty folder still has a background Paste target.
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY, node: null });
        }}
      >
        <EmptyState
          icon={FolderOpen}
          title={t("explorer.empty")}
          description={t("explorer.addFirst")}
          action={
            <Button variant="soft" size="sm" onClick={onAddFolder}>
              <LineIcon icon={FolderPlus} size={14} />
              {t("explorer.addFolder")}
            </Button>
          }
        />
        {menu ? <Menu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} /> : null}
      </div>
    );
  }

  /**
   * One tree row. `ghost` draws a leaving copy (bottom-up slot in `motionIndex`);
   * otherwise the row runs the entrance when it lands on screen under a
   * revealing folder, staggered top-down by its distance from that folder.
   */
  const renderTreeRow = (row: Row, index: number, ghost: boolean, leaveSlot = 0): ReactNode => {
    const key = ghost ? "ghost:" + row.key : row.key;
    const rel = row.type === "node" ? row.node.relPath : row.rel;
    let reveal = false;
    let motionIndex = ghost ? leaveSlot : 0;
    if (!ghost && revealing.size > 0) {
      const folder = revealing.has(rel) && row.type !== "node" ? rel : ancestorIn(rel, revealing);
      const folderIndex = folder === null ? undefined : rowIndexByKey.get("n:" + folder);
      const offset = folderIndex === undefined ? 0 : index - folderIndex;
      if (folder !== null && offset > 0 && offset <= (revealing.get(folder) ?? 0)) {
        reveal = true;
        motionIndex = offset - 1;
      }
    }
    const motionStyle = { "--motion-index": motionIndex } as CSSProperties;
    if (row.type === "loading") {
      return (
        <div key={key} className="explorer-skeleton-row">
          <span className="explorer-skeleton-bar" style={{ width: skeletonWidth(row.depth) }} />
        </div>
      );
    }
    if (row.type === "error" || row.type === "empty") {
      const error = row.type === "error";
      return (
        <div
          key={key}
          className={clsx(
            "explorer-row",
            error ? "explorer-row--error" : "explorer-row--empty",
            reveal && "is-revealing",
            ghost && "is-leaving",
          )}
          style={motionStyle}
        >
          <span className="explorer-row__chevron" />
          {error ? <LineIcon icon={TriangleAlert} size={14} /> : null}
          <span className="explorer-row__label">{t(error ? "explorer.error" : "explorer.empty")}</span>
          {error && !ghost ? (
            <button type="button" className="explorer-row__retry" onClick={() => retry(row.rel)}>
              {t("common.retry")}
            </button>
          ) : null}
        </div>
      );
    }
    const node = row.node;
    const isDir = node.kind === "dir";
    const expanded = isDir && expandedSet.has(node.relPath);
    const fileStatus = statusIndex.files.get(node.relPath);
    const dirStatus = fileStatus ? undefined : statusIndex.dirs.get(node.relPath);
    return (
      <NodeRow
        key={key}
        node={node}
        index={index}
        depth={row.depth}
        motionIndex={motionIndex}
        open={expanded}
        loading={expanded && dirs[node.relPath]?.status === "loading"}
        reveal={reveal}
        ghost={ghost}
        selected={node.path === activePath}
        compareSelected={!isDir && compareSelection?.path === node.path}
        focused={!ghost && index === focusedIndex}
        fileStatus={fileStatus?.status ?? null}
        dirStatus={dirStatus?.status ?? null}
        dirCount={dirStatus?.count ?? 0}
        language={language}
        handlers={rowHandlers}
      />
    );
  };

  return (
    <div className="explorer-tree-host">
      <div
        ref={containerRef}
        className={"explorer-tree" + (keyboardFocus ? " is-keyboard" : "")}
        data-tree-root={treePath}
        role="tree"
        aria-label={rootLabel ? t("explorer.treeLabel") + " · " + rootLabel : t("explorer.treeLabel")}
        aria-activedescendant={focusedIndex >= 0 ? "explorer-row-" + focusedIndex : undefined}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onPointerDown={() => setKeyboardFocus(false)}
        onContextMenu={(event) => {
          // Rows stop propagation, so this is the empty area below the tree /
          // root background: offer Paste here for the folder being viewed.
          event.preventDefault();
          event.stopPropagation();
          setMenu({ x: event.clientX, y: event.clientY, node: null });
        }}
      >
        {rows.flatMap((row, index) => {
          const out: ReactNode[] = [renderTreeRow(row, index, false)];
          const leaving = row.type === "node" ? ghosts.get(row.node.relPath) : undefined;
          if (leaving && row.type === "node" && !expandedSet.has(row.node.relPath)) {
            // Zero-height layer: the copies overlap the rows sliding up from
            // below (painted first, so the sliding rows cover them).
            out.push(
              <div key={"ghosts:" + row.key} className="explorer-ghosts" aria-hidden="true">
                {leaving.map((ghost, slot) => renderTreeRow(ghost, -1, true, leaving.length - 1 - slot))}
              </div>,
            );
          }
          return out;
        })}
      </div>
      {copied ? (
        <div className="explorer-toast" role="status">
          <LineIcon icon={Check} size={12} />
          {t("common.copied")}
        </div>
      ) : null}
      {menu ? <Menu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}
