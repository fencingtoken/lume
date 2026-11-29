import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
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
import { UI_TEXT_SIZE_EVENT } from "@/lib/uiTextSize";
import { useSystemPasteable } from "@/features/file-ops/useSystemPasteable";
import { clipboardItemFor, useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { useReducedMotion } from "@/hooks/useMotion";
import { EASE, MOTION, waitForAnimations } from "@/lib/motion";
import {
  anchorShift,
  clampTo,
  DEFAULT_ROW_HEIGHT,
  parseRowHeight,
  renderIndices,
  rowWindow,
  scrollWindow,
  type RowWindow,
} from "./virtualRows";
import {
  buildGitStatusIndex,
  GIT_STATUS_BADGE,
  GIT_STATUS_CLASS,
  GIT_STATUS_KEY,
  sortFileNodes,
} from "./gitStatus";
import { explorerFocusVersion, subscribeExplorerFocus, takeExplorerFocusRequest } from "@/lib/explorerFocus";
import {
  createListingOrder,
  createPendingRefresh,
  notePendingChange,
  sameListing,
  takePendingRefresh,
} from "./treeRefresh";
import type { FileOpParent, FileOpTarget } from "../file-ops/useFileOps";
import { LineIcon } from "@/ui/icon";
import { OverlayScrollbar } from "@/ui/OverlayScrollbar";
import { ACTION_ICON } from "@/ui/actionIcons";

const EMPTY_PATHS: string[] = [];

type DirEntry =
  | { status: "loading" }
  | { status: "ready"; nodes: FileNode[] }
  | { status: "error"; message: string };

type RowBase = { key: string; depth: number; index: number; setSize: number };
type Row =
  | (RowBase & { type: "node"; node: FileNode })
  | (RowBase & { type: "loading"; rel: string })
  | (RowBase & { type: "error"; rel: string; message: string })
  | (RowBase & { type: "empty"; rel: string });

/**
 * Virtualization and motion model (docs/MOTION.md, "File tree"). Row i sits at
 * y = i x rowHeight; a toggle is one store commit, and the motion is derived
 * from how row indices change between the two lists:
 * - rows that keep their key slide (WAAPI `translate`) from the old y to the new;
 * - new rows on screen fade/rise in (top-down);
 * - removed rows that were on screen stay in the render list, fade out
 *   (bottom-up) and drop in one commit once their exit finishes.
 */
interface Transition {
  id: number;
  rows: Row[];
  index: ReadonlyMap<string, number>;
  prevIndex: ReadonlyMap<string, number>;
  /** Tree-relative y of leaving rows in the previous commit. */
  prevLeavingY: ReadonlyMap<string, number>;
  /** Tree-relative viewport top before the change, and the anchoring shift. */
  viewTop: number;
  shift: number;
  animated: boolean;
  /** The change carried the user's toggle, so the intent is spent. */
  consumed: boolean;
  leaving: LeavingRow[];
  /** Entering keys -> top-down stagger slot. */
  entering: ReadonlyMap<string, number>;
  /** Keys rendered outside the window because they slide on or off screen. */
  keep: string[];
}

interface LeavingRow {
  row: Row;
  y: number;
  /** Bottom-up stagger slot; -1 for a row already fading from an earlier toggle. */
  slot: number;
}

/** A user toggle waiting for the rows it changes. */
interface ToggleIntent {
  path: string;
  expires: number;
}

interface ViewMetrics {
  /** Tree-relative y of the viewport's top edge (negative: tree starts below it). */
  top: number;
  height: number;
  /** Scroller distance to its bottom: a removal larger than this clamps scrollTop. */
  slack: number;
}

/** A listing can still be in flight when the folder opens; its rows animate if they land in time. */
const INTENT_TTL_MS = 1500;
const TYPEAHEAD_RESET_MS = 700;
/** WAAPI ids: one slide (`translate`) and one presence (opacity/transform) per row. */
const SLIDE_ID = "explorer-row-slide";
const PRESENCE_ID = "explorer-row-presence";
const slideSpans = new WeakMap<Animation, { from: number; to: number }>();
/** Exit animations, so a row that turns around mid-exit can be found. */
const leaveAnimations = new WeakSet<Animation>();

function animationsOf(element: Element, id: string): Animation[] {
  return element.getAnimations().filter((animation) => animation.id === id);
}

/** Current slide offset of a row, so a new slide continues from what is on screen. */
function slideOffset(element: Element): number {
  for (const animation of animationsOf(element, SLIDE_ID)) {
    const span = slideSpans.get(animation);
    const progress = animation.effect?.getComputedTiming().progress;
    if (span && progress !== null && progress !== undefined) return span.from + (span.to - span.from) * progress;
  }
  return 0;
}

function playSlide(element: HTMLElement, from: number, to: number): Animation | null {
  for (const animation of animationsOf(element, SLIDE_ID)) animation.cancel();
  if (Math.abs(from) < 0.5 && Math.abs(to) < 0.5) return null;
  const animation = element.animate(
    [{ translate: "0 " + from + "px" }, { translate: "0 " + to + "px" }],
    { duration: MOTION.treeSlide, easing: EASE.emphasized, id: SLIDE_ID },
  );
  slideSpans.set(animation, { from, to });
  return animation;
}

/**
 * Entrance (open) or exit of one row. Interrupting turns around from the
 * current opacity without a stagger delay, so a re-click reads at once.
 */
function playPresence(element: HTMLElement, open: boolean, slot: number): Animation | null {
  let from = open ? 0 : 1;
  let delaySlot = slot;
  const running = animationsOf(element, PRESENCE_ID);
  if (running.length > 0) {
    from = Number.parseFloat(getComputedStyle(element).opacity) || 0;
    delaySlot = 0;
    for (const animation of running) animation.cancel();
  }
  const distance = open ? 1 - from : from;
  if (distance < 0.02) return null;
  const base = open ? MOTION.treeEnter : MOTION.treeLeave;
  const step = open ? MOTION.treeEnterStep : MOTION.treeLeaveStep;
  const keyframes = open
    ? [{ opacity: from, transform: from === 0 ? "translateY(5px) scale(0.997)" : "none" }, { opacity: 1, transform: "none" }]
    : [{ opacity: from, transform: "none" }, { opacity: 0, transform: "translateY(-4px)" }];
  return element.animate(keyframes, {
    duration: Math.max(MOTION.treeEnterStep, base * distance),
    delay: Math.min(delaySlot, MOTION.staggerCap) * step,
    easing: open ? EASE.emphasized : EASE.standard,
    fill: open ? "backwards" : "both",
    id: PRESENCE_ID,
  });
}

/**
 * The motion plan for `rows` replacing `previous.rows`, computed during render
 * so the leaving rows are part of the very commit that removes them.
 */
function deriveTransition(
  previous: Transition,
  rows: Row[],
  index: ReadonlyMap<string, number>,
  intent: ToggleIntent | null,
  view: ViewMetrics,
  rowHeight: number,
  reduced: boolean,
): Transition {
  const shift = anchorShift(previous.rows, index, rows.length, view.top, rowHeight);
  const prevLeavingY = new Map(previous.leaving.map((item) => [item.row.key, item.y] as const));
  const base: Transition = {
    id: previous.id + 1,
    rows,
    index,
    prevIndex: previous.index,
    prevLeavingY,
    viewTop: view.top,
    shift,
    animated: false,
    consumed: false,
    leaving: [],
    entering: new Map(),
    keep: [],
  };
  // Only a user toggle moves; refreshes, expand-all and reduced motion are instant.
  // A list of the same length is the toggle's spinner commit, not its rows.
  const live = intent !== null && intent.expires > performance.now();
  if (reduced || !live || view.height <= 0 || rows.length === previous.rows.length) {
    return { ...base, consumed: live && rows.length !== previous.rows.length };
  }
  const top = view.top;
  const bottom = top + view.height;
  const newTop = top + shift;
  const newBottom = newTop + view.height;
  // Removing more than the scroller can absorb clamps scrollTop: rows past the
  // new end would hold the old scroll height and jump when they drop.
  const clamps = (previous.rows.length - rows.length) * rowHeight > view.slack + 0.5;
  const newEnd = rows.length * rowHeight;
  const leaving: LeavingRow[] = [];
  for (const item of previous.leaving) {
    if (!index.has(item.row.key)) leaving.push({ row: item.row, y: item.y + shift, slot: -1 });
  }
  const keep = previous.keep.filter((key) => index.has(key));
  const fresh: LeavingRow[] = [];
  const firstOld = Math.max(0, Math.floor(top / rowHeight));
  const lastOld = Math.min(previous.rows.length, Math.ceil(bottom / rowHeight));
  for (let old = firstOld; old < lastOld; old += 1) {
    const row = previous.rows[old];
    const next = index.get(row.key);
    if (next === undefined) {
      const y = old * rowHeight + shift;
      if (!clamps || y + rowHeight <= newEnd) fresh.push({ row, y, slot: 0 });
    } else if ((next + 1) * rowHeight <= newTop || next * rowHeight >= newBottom) {
      keep.push(row.key);
    }
  }
  fresh.forEach((item, position) => (item.slot = fresh.length - 1 - position));
  const entering = new Map<string, number>();
  const firstNew = Math.max(0, Math.floor(newTop / rowHeight));
  const lastNew = Math.min(rows.length, Math.ceil(newBottom / rowHeight));
  for (let next = firstNew; next < lastNew; next += 1) {
    const key = rows[next].key;
    if (!previous.index.has(key)) entering.set(key, entering.size);
  }
  return { ...base, animated: true, consumed: true, leaving: [...leaving, ...fresh], entering, keep };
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
  /**
   * The tree sits in a scroller shared with other roots (multi-root groups):
   * the closest [data-tree-scroller] ancestor scrolls it, not the tree itself.
   */
  sharedScroller?: boolean;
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
  mouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
  click: (node: FileNode) => void;
  doubleClick: (node: FileNode) => void;
  contextMenu: (event: ReactMouseEvent<HTMLDivElement>, node: FileNode) => void;
}

interface NodeRowProps {
  node: FileNode;
  index: number;
  depth: number;
  /** Tree-relative top in px (index x row height, or a leaving row's last place). */
  y: number;
  setSize: number;
  /** 1-based position among the folder's children. */
  posInSet: number;
  open: boolean;
  loading: boolean;
  /**
   * A row whose folder just collapsed, kept for its exit only: no index,
   * path or treeitem role, hidden from assistive tech and the pointer.
   */
  leaving: boolean;
  /** The roving tab stop: the one row with tabIndex 0. */
  tabStop: boolean;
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
 * rows whose state changed; a toggle re-renders only rows whose y changed.
 */
const NodeRow = memo(function NodeRow({
  node,
  index,
  depth,
  y,
  setSize,
  posInSet,
  open,
  loading,
  leaving,
  tabStop,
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
      data-key={nodeKey(node)}
      data-y={y}
      data-leaving={leaving ? "true" : undefined}
      data-index={leaving ? undefined : index}
      data-rel={leaving ? undefined : node.relPath}
      data-path={leaving ? undefined : node.path}
      data-kind={leaving ? undefined : node.kind}
      role={leaving ? undefined : "treeitem"}
      aria-hidden={leaving ? true : undefined}
      aria-level={leaving ? undefined : depth + 1}
      aria-setsize={leaving ? undefined : setSize}
      aria-posinset={leaving ? undefined : posInSet}
      aria-expanded={isDir && !leaving ? open : undefined}
      aria-selected={leaving ? undefined : selected}
      tabIndex={leaving ? undefined : tabStop ? 0 : -1}
      title={node.name}
      className={clsx(
        "explorer-row",
        isDir && "is-dir",
        selected && "is-active",
        compareSelected && "is-compare-selected",
        focused && "is-focused",
        node.hidden && "is-hidden-file",
        leaving && "is-leaving",
      )}
      style={{ top: y } as CSSProperties}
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
  sharedScroller = false,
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
  // Files or an image copied in another app (Finder ⌘C) also enable Paste.
  const systemPaste = useSystemPasteable(menu !== null);
  const [copied, setCopied] = useState(false);
  // Virtualization and motion (docs/MOTION.md, "File tree"). The store is
  // always updated at once, so keyboard navigation never waits on motion;
  // rows are placed from their index and motion is derived from index changes.
  const reducedMotion = useReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  const treeHostRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const copiedTimer = useRef<number | null>(null);
  // A user toggle whose rows have not changed yet (its listing may be in flight).
  const intentRef = useRef<ToggleIntent | null>(null);
  // Ends the wait for the previous toggle's exits when a new one starts.
  const settleRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const current = generation.current;
    return () => {
      if (generation.current === current) generation.current += 1;
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      settleRef.current?.abort();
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

  // An explicit refresh (Refresh, a discard, a file operation, a folder that
  // came back) re-reads every loaded folder in place. The tree used to be
  // remounted for it, which dropped the scroll position and keyboard focus.
  const refreshToken = useAppStore((state) => state.refreshToken);
  const listedRefreshToken = useRef(refreshToken);
  useEffect(() => {
    if (listedRefreshToken.current === refreshToken) return;
    listedRefreshToken.current = refreshToken;
    refreshDirs(Object.keys(dirsRef.current));
  }, [refreshToken, refreshDirs]);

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
        if (rel === "") output.push({ type: "loading", key: "loading:" + rel, depth, rel, index: 0, setSize: 1 });
        return;
      }
      if (entry.status === "error") {
        output.push({ type: "error", key: "error:" + rel, depth, rel, message: entry.message, index: 0, setSize: 1 });
        return;
      }
      if (entry.nodes.length === 0) {
        if (rel !== "") output.push({ type: "empty", key: "empty:" + rel, depth, rel, index: 0, setSize: 1 });
        return;
      }
      for (let index = 0; index < entry.nodes.length; index += 1) {
        const node = entry.nodes[index];
        output.push({ type: "node", key: nodeKey(node), node, depth, index, setSize: entry.nodes.length });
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
  // Checked on every new request too, so one for a row already listed is
  // consumed now rather than at the next unrelated change of the rows.
  const focusRequestVersion = useSyncExternalStore(subscribeExplorerFocus, explorerFocusVersion);
  useEffect(() => {
    const request = takeExplorerFocusRequest((path) =>
      rows.some((row) => row.type === "node" && row.node.path === path),
    );
    if (!request) return;
    const row = rows.find((item) => item.type === "node" && item.node.path === request.path);
    if (!row) return;
    setFocusedKey(row.key);
    // Following the active file moves the cursor without a keyboard ring.
    if (request.keyboard) setKeyboardFocus(true);
  }, [rows, focusRequestVersion]);

  // ---- Virtual window ---------------------------------------------------
  // Rows are uniform; --tree-row-h is read on mount and on resize (an
  // interface text size setting changes it).
  const [rowHeight, setRowHeight] = useState(DEFAULT_ROW_HEIGHT);
  const rowHeightRef = useRef(rowHeight);
  rowHeightRef.current = rowHeight;
  const [win, setWin] = useState<RowWindow>(() => ({ start: 0, end: 64 }));
  const winRef = useRef(win);
  winRef.current = win;
  const viewRef = useRef<ViewMetrics>({ top: 0, height: 0, slack: Number.POSITIVE_INFINITY });

  /** What scrolls this tree: itself, or the multi-root group's shared scroller. */
  const scrollerOf = useCallback((): HTMLElement | null => {
    const container = containerRef.current;
    if (!container) return null;
    return sharedScroller ? (container.closest<HTMLElement>("[data-tree-scroller]") ?? container) : container;
  }, [sharedScroller]);

  /**
   * Reads the viewport against the spacer and moves the window when the rows
   * needed soon are not rendered (`scrollWindow`). A scroll that uncovers
   * rows which are not rendered commits synchronously, in the same frame;
   * extending the lead renders right after the frame (a transition was tried:
   * it lags behind a fling and lets rows go missing).
   */
  const lastTopRef = useRef<number | null>(null);
  const measureView = useCallback(
    (fromScroll = false): ViewMetrics | null => {
      const scroller = scrollerOf();
      const spacer = spacerRef.current;
      if (!scroller || !spacer) return null;
      const top = scroller.getBoundingClientRect().top + scroller.clientTop - spacer.getBoundingClientRect().top;
      const view = {
        top,
        height: scroller.clientHeight,
        slack: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      };
      viewRef.current = view;
      const delta = fromScroll && lastTopRef.current !== null ? top - lastTopRef.current : 0;
      lastTopRef.current = top;
      const next = scrollWindow(winRef.current, top, view.height, rowHeightRef.current, delta, rowsRef.current.length);
      if (next) {
        winRef.current = next.window;
        // Rows on screen are missing (a jump past the lead): render them in
        // this frame. Otherwise the lead covers the next frames and the new
        // window renders off the critical path.
        if (fromScroll && next.urgent) flushSync(() => setWin(next.window));
        else setWin(next.window);
      }
      return view;
    },
    [scrollerOf],
  );

  const treeReady = dirs[""]?.status === "ready" && rows.length > 0;
  useLayoutEffect(() => {
    if (!treeReady) return;
    const container = containerRef.current;
    const scroller = scrollerOf();
    if (!container || !scroller) return;
    const readRowHeight = (anchor = false) => {
      const next = parseRowHeight(getComputedStyle(container).getPropertyValue("--tree-row-h"));
      const previous = rowHeightRef.current;
      if (next === previous) return;
      // Keep the row at the top of the viewport in place: its fractional
      // index under the old height maps to the same index under the new one.
      const spacer = spacerRef.current;
      const before = anchor && spacer ? viewRef.current.top : null;
      rowHeightRef.current = next;
      if (before === null || !spacer) {
        setRowHeight(next);
        return;
      }
      flushSync(() => setRowHeight(next));
      const after = scroller.getBoundingClientRect().top + scroller.clientTop - spacer.getBoundingClientRect().top;
      if (before > 0) scroller.scrollTop += (before / previous) * next - after;
    };
    readRowHeight();
    measureView();
    const onScroll = () => measureView(true);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    // The interface text size setting changes --tree-row-h without a resize.
    const onTextSize = () => {
      measureView();
      readRowHeight(true);
      measureView();
    };
    window.addEventListener(UI_TEXT_SIZE_EVENT, onTextSize);
    const resize = new ResizeObserver(() => {
      readRowHeight();
      measureView();
    });
    resize.observe(scroller);
    // Multi-root: a section above this tree can move it without a scroll event.
    if (scroller !== container) for (const child of Array.from(scroller.children)) resize.observe(child);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      window.removeEventListener(UI_TEXT_SIZE_EVENT, onTextSize);
      resize.disconnect();
    };
  }, [treeReady, measureView, scrollerOf]);

  // ---- Transition: derived during render, so the commit that removes rows
  // already holds their leaving copies (one commit per toggle).
  const [transition, setTransition] = useState<Transition>(() => ({
    id: 0,
    rows,
    index: rowIndexByKey,
    prevIndex: rowIndexByKey,
    prevLeavingY: new Map(),
    viewTop: 0,
    shift: 0,
    animated: false,
    consumed: false,
    leaving: [],
    entering: new Map(),
    keep: [],
  }));
  let motion = transition;
  if (transition.rows !== rows) {
    const view = viewRef.current;
    motion = deriveTransition(transition, rows, rowIndexByKey, intentRef.current, view, rowHeight, reducedMotion);
    setTransition(motion);
    // Anchoring moves the viewport: render the rows it will land on now.
    if (motion.shift !== 0 && view.height > 0) setWin(rowWindow(view.top + motion.shift, view.height, rowHeight));
  }

  // Commit side of a transition: scroll anchoring, then one slide per moved
  // row, entrances and exits, then one commit that drops the leaving rows.
  const appliedRef = useRef(0);
  useLayoutEffect(() => {
    if (appliedRef.current === transition.id) return;
    appliedRef.current = transition.id;
    if (transition.consumed) intentRef.current = null;
    const scroller = scrollerOf();
    const spacer = spacerRef.current;
    if (!scroller || !spacer) return;
    if (transition.shift !== 0) {
      const now = measureView();
      if (now) scroller.scrollTop += transition.viewTop + transition.shift - now.top;
    }
    const view = measureView();
    settleRef.current?.abort();
    settleRef.current = null;
    const elements = Array.from(spacer.children) as HTMLElement[];
    if (!transition.animated || !view) {
      for (const element of elements) {
        for (const animation of element.getAnimations()) {
          if (animation.id === SLIDE_ID || animation.id === PRESENCE_ID) animation.cancel();
        }
      }
      return;
    }
    const height = rowHeight;
    const visible = (y: number) => y > -height && y < view.height;
    const leavingSlot = new Map(transition.leaving.map((item) => [item.row.key, item.slot] as const));
    const moving: HTMLElement[] = [];
    for (const element of elements) {
      const key = element.dataset.key;
      if (!key) continue;
      const leaving = element.dataset.leaving === "true";
      const screen = Number(element.dataset.y) - view.top;
      const previous = transition.prevIndex.get(key);
      const oldY = previous !== undefined ? previous * height : transition.prevLeavingY.get(key);
      let moved = false;
      if (oldY !== undefined) {
        // Old place includes a running slide, so a reversal continues from
        // what is on screen. Both ends are clamped to the viewport: a row
        // coming from (or going to) far away enters or leaves at the edge.
        const oldScreen = oldY - transition.viewTop + slideOffset(element);
        const target = leaving ? oldScreen : screen;
        if (visible(oldScreen) || visible(target)) {
          const from = clampTo(oldScreen, -height, view.height) - screen;
          const to = clampTo(target, -height, view.height) - screen;
          moved = playSlide(element, from, to) !== null;
        } else {
          for (const animation of animationsOf(element, SLIDE_ID)) animation.cancel();
        }
      }
      if (leaving) {
        const slot = leavingSlot.get(key) ?? -1;
        if (slot >= 0) {
          const exit = playPresence(element, false, slot);
          if (exit) leaveAnimations.add(exit);
        }
        moved = true;
      } else {
        const slot = transition.entering.get(key);
        const wasLeaving = animationsOf(element, PRESENCE_ID).some((animation) => leaveAnimations.has(animation));
        if (slot !== undefined || wasLeaving) moved = playPresence(element, true, slot ?? 0) !== null || moved;
      }
      if (moved) moving.push(element);
    }
    if (transition.leaving.length === 0 && transition.keep.length === 0) return;
    const controller = new AbortController();
    settleRef.current = controller;
    const id = transition.id;
    void Promise.all(
      moving.map((element) =>
        waitForAnimations(element, { timeoutMs: MOTION.treeCollapse, signal: controller.signal }),
      ),
    ).then(() => {
      if (controller.signal.aborted) return;
      settleRef.current = null;
      setTransition((current) => (current.id === id ? { ...current, leaving: [], keep: [] } : current));
    });
  }, [transition, measureView, rowHeight, scrollerOf]);

  // ---- Roving tabindex: DOM focus sits on the focused row, which is always
  // rendered, so focus survives virtualization.
  const focusOwnedRef = useRef(false);
  const focusRow = useCallback((index: number) => {
    spacerRef.current
      ?.querySelector<HTMLElement>('[data-index="' + index + '"]')
      ?.focus({ preventScroll: true });
  }, []);
  /** block: "nearest" from row data (the element may be mid-slide). */
  const revealRow = useCallback(
    (index: number) => {
      const scroller = scrollerOf();
      const spacer = spacerRef.current;
      if (!scroller || !spacer || index < 0) return;
      const height = rowHeightRef.current;
      const top =
        spacer.getBoundingClientRect().top + index * height - scroller.getBoundingClientRect().top - scroller.clientTop;
      if (top < 0) scroller.scrollTop += top;
      else if (top + height > scroller.clientHeight) scroller.scrollTop += top + height - scroller.clientHeight;
    },
    [scrollerOf],
  );

  // Follow focus moves only. Rows shifting under a focused row (a silent
  // refresh above it) must not scroll the tree.
  useLayoutEffect(() => {
    if (focusedIndex < 0) return;
    revealRow(focusedIndex);
    if (containerRef.current?.contains(document.activeElement)) focusRow(focusedIndex);
  }, [focusedKey]);

  // The focused row left the DOM (deleted, collapsed into a leaving row):
  // hand DOM focus to the row that took its place.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!focusOwnedRef.current || focusedIndex < 0 || !container) return;
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body || (container.contains(active) && active.dataset.leaving === "true")) {
      focusRow(focusedIndex);
    }
  });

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
   * Notes the user's toggle so the commit that changes its rows animates.
   * The viewport is read now, so anchoring and the slide start from what the
   * reader sees.
   */
  const noteToggle = useCallback(
    (path: string) => {
      measureView();
      intentRef.current = reducedMotion ? null : { path, expires: performance.now() + INTENT_TTL_MS };
    },
    [measureView, reducedMotion],
  );

  const collapse = useCallback(
    (path: string) => {
      noteToggle(path);
      setFolderOpen(path, false);
    },
    [noteToggle, setFolderOpen],
  );

  // Expand (also mid-collapse: the leaving rows turn around and re-enter).
  const expand = useCallback(
    (path: string) => {
      const state = useAppStore.getState();
      if ((state.expanded[stateKey] ?? []).includes(path)) return;
      noteToggle(path);
      setFolderOpen(path, true);
    },
    [noteToggle, setFolderOpen, stateKey],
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
      mouseDown: (event) => event.currentTarget.focus({ preventScroll: true }),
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

  // Type-ahead: printable keys jump to the next row whose name starts with
  // what was typed; searching the row data reaches rows that are not rendered.
  const typed = useRef({ text: "", at: 0 });
  const typeAhead = (key: string) => {
    const now = performance.now();
    const buffer = typed.current;
    buffer.text = now - buffer.at > TYPEAHEAD_RESET_MS ? key : buffer.text + key;
    buffer.at = now;
    const needle = buffer.text.toLowerCase();
    // A fresh letter moves past the current row; a longer prefix may stay on it.
    const from = Math.max(0, focusedIndex) + (buffer.text.length === 1 ? 1 : 0);
    for (let step = 0; step < rows.length; step += 1) {
      const row = rows[(from + step) % rows.length];
      if (row.type === "node" && row.node.name.toLowerCase().startsWith(needle)) {
        setFocusedIndex((from + step) % rows.length);
        return;
      }
    }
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
    // VS Code macOS / Finder tree keys. Enter renames (the Finder default);
    // ⌘↓ opens. These come before the arrow-key navigation below.
    if (current?.type === "node") {
      const node = current.node;
      const target = fileOpTargetOf(node);
      if (isModPressed(event) && event.altKey && !event.shiftKey && event.code === "KeyC") {
        event.preventDefault();
        event.stopPropagation();
        copy(node.path);
        return;
      }
      if (isModPressed(event) && event.altKey && event.shiftKey && event.code === "KeyC") {
        event.preventDefault();
        event.stopPropagation();
        copy(node.relPath);
        return;
      }
      if (isModPressed(event) && event.altKey && !event.shiftKey && event.code === "KeyR") {
        // ⌥⌘R: reveal in Finder (same action as the context menu).
        event.preventDefault();
        event.stopPropagation();
        if (isTauri) void revealPath(node.path).catch(() => undefined);
        return;
      }
      if (isModPressed(event) && !event.altKey && !event.shiftKey && event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        activate(node, true);
        return;
      }
      if (isModPressed(event) && !event.altKey && !event.shiftKey && event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        onDelete?.(target);
        return;
      }
      if (event.key === "F2" || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        onRename?.(target);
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
        // Enter renames (handled above); a non-node row has nothing to rename.
        event.preventDefault();
        break;
      case " ":
        event.preventDefault();
        if (current?.type === "node") activate(current.node, false);
        break;
      default:
        if (event.key.length === 1 && !event.altKey && !isModPressed(event)) {
          event.preventDefault();
          typeAhead(event.key);
        }
        break;
    }
  };

  const menuItems = useMemo<MenuEntry[]>(() => {
    if (!menu) return [];
    const items: MenuEntry[] = [];
    const hasClipboard = (clipboard?.items.length ?? 0) > 0 || systemPaste;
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
    systemPaste,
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

  // Window rows, plus the roving tab stop and rows a running slide still shows.
  const extraIndices = [focusedIndex];
  for (const key of motion.keep) {
    const index = rowIndexByKey.get(key);
    if (index !== undefined) extraIndices.push(index);
  }
  const renderedIndices = renderIndices(win, rows.length, extraIndices);

  /** One positioned row; `leaving` draws a row kept only for its exit. */
  const renderTreeRow = (row: Row, index: number, y: number, leaving: boolean): ReactNode => {
    const place = { top: y } as CSSProperties;
    if (row.type === "loading") {
      return (
        <div key={row.key} data-key={row.key} data-y={y} className="explorer-skeleton-row" style={place}>
          <span className="explorer-skeleton-bar" style={{ width: skeletonWidth(row.depth) }} />
        </div>
      );
    }
    if (row.type === "error" || row.type === "empty") {
      const error = row.type === "error";
      return (
        <div
          key={row.key}
          data-key={row.key}
          data-y={y}
          data-leaving={leaving ? "true" : undefined}
          aria-hidden={leaving ? true : undefined}
          className={clsx(
            "explorer-row",
            error ? "explorer-row--error" : "explorer-row--empty",
            leaving && "is-leaving",
          )}
          style={place}
        >
          <span className="explorer-row__chevron" />
          {error ? <LineIcon icon={TriangleAlert} size={14} /> : null}
          <span className="explorer-row__label">{t(error ? "explorer.error" : "explorer.empty")}</span>
          {error && !leaving ? (
            <button type="button" className="explorer-row__retry" onClick={() => retry(row.rel)}>
              {t("common.retry")}
            </button>
          ) : null}
        </div>
      );
    }
    const node = row.node;
    const isDir = node.kind === "dir";
    const expanded = !leaving && isDir && expandedSet.has(node.relPath);
    const fileStatus = statusIndex.files.get(node.relPath);
    const dirStatus = fileStatus ? undefined : statusIndex.dirs.get(node.relPath);
    return (
      <NodeRow
        key={row.key}
        node={node}
        index={index}
        depth={row.depth}
        y={y}
        setSize={row.setSize}
        posInSet={row.index + 1}
        open={expanded}
        loading={expanded && dirs[node.relPath]?.status === "loading"}
        leaving={leaving}
        tabStop={!leaving && index === focusedIndex}
        selected={node.path === activePath}
        compareSelected={!isDir && compareSelection?.path === node.path}
        focused={!leaving && index === focusedIndex}
        fileStatus={fileStatus?.status ?? null}
        dirStatus={dirStatus?.status ?? null}
        dirCount={dirStatus?.count ?? 0}
        language={language}
        handlers={rowHandlers}
      />
    );
  };

  // The focused row is the tab stop; the tree itself only while none is.
  return (
    <div className="explorer-tree-host" ref={treeHostRef}>
      <div
        ref={containerRef}
        className={"explorer-tree" + (keyboardFocus ? " is-keyboard" : "")}
        data-tree-root={treePath}
        data-workspace-id={openIn}
        data-lume-drop="explorer-tree"
        role="tree"
        aria-label={rootLabel ? t("explorer.treeLabel") + " · " + rootLabel : t("explorer.treeLabel")}
        tabIndex={focusedIndex >= 0 ? -1 : 0}
        onKeyDown={handleKeyDown}
        onPointerDown={() => setKeyboardFocus(false)}
        onFocus={(event) => {
          focusOwnedRef.current = true;
          if (event.target === event.currentTarget && focusedIndex >= 0) focusRow(focusedIndex);
        }}
        onBlur={(event) => {
          const tree = event.currentTarget;
          const next = event.relatedTarget as Node | null;
          if (next) {
            if (!tree.contains(next)) focusOwnedRef.current = false;
            return;
          }
          // Focus went to the body: a removed row (restored above) or a click
          // on something unfocusable (the tree lets go).
          const left = event.target;
          requestAnimationFrame(() => {
            if (left.isConnected && !tree.contains(document.activeElement)) focusOwnedRef.current = false;
          });
        }}
        onContextMenu={(event) => {
          // Rows stop propagation, so this is the empty area below the tree /
          // root background: offer Paste here for the folder being viewed.
          event.preventDefault();
          event.stopPropagation();
          setMenu({ x: event.clientX, y: event.clientY, node: null });
        }}
      >
        <div
          ref={spacerRef}
          className="explorer-tree-spacer"
          role="none"
          style={{ height: rows.length * rowHeight }}
        >
          {renderedIndices.map((index) => renderTreeRow(rows[index], index, index * rowHeight, false))}
          {motion.leaving.map((item) => renderTreeRow(item.row, -1, item.y, true))}
        </div>
      </div>
      <OverlayScrollbar target={containerRef} host={treeHostRef} />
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
