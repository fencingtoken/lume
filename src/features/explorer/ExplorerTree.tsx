import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import clsx from "clsx";
import {
  Check,
  ChevronRight,
  ClipboardPaste,
  Copy,
  CopyPlus,
  CornerDownLeft,
  Eye,
  FileDiff,
  FilePlus2,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  GitCompareArrows,
  Link2,
  Pencil,
  Scissors,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import type { FileNode, GitStatusEntry, Workspace } from "@/types";
import { useT } from "@/i18n";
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
import { requestExplorerFocus, takeExplorerFocus } from "./focus";
import type { FileOpParent, FileOpTarget } from "../file-ops/useFileOps";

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

/** True when `path` is `root` or inside it. */
function withinAny(path: string, roots: ReadonlySet<string>): boolean {
  if (roots.size === 0) return false;
  for (const root of roots) {
    if (path === root || path.startsWith(root + "/")) return true;
  }
  return false;
}

/** True only when `path` is strictly inside a root (not the root itself). */
function insideAny(path: string, roots: ReadonlySet<string>): boolean {
  if (roots.size === 0) return false;
  for (const root of roots) {
    if (path.startsWith(root + "/")) return true;
  }
  return false;
}

/** True when `path` is a direct child of a root (one level down). */
function directChildOfAny(path: string, roots: ReadonlySet<string>): boolean {
  if (roots.size === 0) return false;
  for (const root of roots) {
    if (!path.startsWith(root + "/")) continue;
    const rest = path.slice(root.length + 1);
    if (rest.length > 0 && !rest.includes("/")) return true;
  }
  return false;
}

/**
 * Only the first rows of a revealed level get the stagger animation. Beyond
 * this the rows mount instantly — a 5,000-file directory must never schedule
 * thousands of animations (see docs/MOTION.md).
 */
const REVEAL_ANIMATION_LIMIT = 80;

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
  // Bumped by the store whenever this workspace (or any root of the group)
  // changed on disk.
  const fsRevision = useAppStore((state) => state.fsRevision[workspace.id]) ?? 0;
  const activePath = useAppStore((state) => {
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    // Paths are absolute, so the active row can be matched without a root check.
    return tab && tab.target.kind === "file" ? tab.target.path : null;
  });

  const ignore = useMemo(
    () => [...ignorePatterns, ...workspace.ignore],
    [ignorePatterns, workspace.ignore],
  );
  const expandedSet = useMemo(() => new Set(expandedPaths), [expandedPaths]);
  const statusIndex = useMemo(() => buildGitStatusIndex(gitEntries), [gitEntries]);

  const [dirs, setDirs] = useState<Record<string, DirEntry>>({});
  // Latest listings without making the silent-refresh effect depend on `dirs`.
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  const fsRefreshTimer = useRef<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  // `node === null` is the tree background / root area: its menu only offers Paste.
  const [menu, setMenu] = useState<{ x: number; y: number; node: FileNode | null } | null>(null);
  const [copied, setCopied] = useState(false);
  // Transient motion bookkeeping. `revealing` holds folders whose children are
  // in their entrance stagger; `collapsing` holds folders whose children are
  // fading out before the store actually removes them.
  const reducedMotion = useReducedMotion();
  const [revealing, setRevealing] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsing, setCollapsing] = useState<ReadonlySet<string>>(() => new Set());
  /** Rows being removed one-by-one during a collapse (height stays 30px). */
  const [hiddenRows, setHiddenRows] = useState<ReadonlySet<string>>(() => new Set());
  const [leavingRows, setLeavingRows] = useState<ReadonlySet<string>>(() => new Set());
  const rowHideTimers = useRef<number[]>([]);
  /** Folders whose sequential collapse is currently running (survives re-renders). */
  const collapseInFlight = useRef<Set<string>>(new Set());

  const containerRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const copiedTimer = useRef<number | null>(null);
  const revealTimers = useRef(new Map<string, number>());
  const collapseTimers = useRef(new Map<string, number>());
  // Folders the user just expanded whose directory listing is still in flight.
  // Their reveal runs once, when the real children exist — not on the skeleton.
  const pendingReveals = useRef(new Set<string>());
  const markRevealingRef = useRef<(path: string) => void>(() => {});

  useEffect(() => {
    const current = generation.current;
    const reveals = revealTimers.current;
    const collapses = collapseTimers.current;
    return () => {
      if (generation.current === current) generation.current += 1;
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      for (const timer of reveals.values()) window.clearTimeout(timer);
      for (const timer of collapses.values()) window.clearTimeout(timer);
      for (const timer of rowHideTimers.current) window.clearTimeout(timer);
      reveals.clear();
      collapses.clear();
      rowHideTimers.current = [];
      collapseInFlight.current.clear();
    };
  }, []);

  const loadDir = useCallback(
    (rel: string) => {
      const gen = generation.current;
      setDirs((previous) => (previous[rel] ? previous : { ...previous, [rel]: { status: "loading" } }));
      api
        .listDir(treePath, rel, ignore, showIgnored)
        .then((nodes) => {
          if (generation.current !== gen) return;
          setDirs((previous) => ({ ...previous, [rel]: { status: "ready", nodes: sortFileNodes(nodes) } }));
          if (pendingReveals.current.delete(rel)) {
            // Let the real rows commit first, then start their single entrance.
            window.setTimeout(() => markRevealingRef.current(rel), 0);
          }
        })
        .catch((error: unknown) => {
          if (generation.current !== gen) return;
          const message = error instanceof Error ? error.message : String(error);
          setDirs((previous) => ({ ...previous, [rel]: { status: "error", message } }));
        });
    },
    [treePath, ignore, showIgnored],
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
   * Re-read one already-loaded directory in place. Unlike `loadDir` this never
   * flips the entry to "loading", so external changes swap rows without a
   * skeleton flash, and a directory that vanished keeps its last rows until the
   * user re-opens it.
   */
  const refreshDir = useCallback(
    (rel: string) => {
      const gen = generation.current;
      api
        .listDir(treePath, rel, ignore, showIgnored)
        .then((nodes) => {
          if (generation.current !== gen) return;
          setDirs((previous) =>
            previous[rel]
              ? { ...previous, [rel]: { status: "ready", nodes: sortFileNodes(nodes) } }
              : previous,
          );
        })
        .catch(() => undefined);
    },
    [treePath, ignore, showIgnored],
  );

  // Silent refresh on external changes: refetch every directory that is already
  // on screen (root + expanded), keeping expansion, focus and scroll untouched.
  // A short debounce coalesces bursts (a `git checkout` emits many batches).
  useEffect(() => {
    if (fsRevision === 0) return;
    if (fsRefreshTimer.current !== null) window.clearTimeout(fsRefreshTimer.current);
    fsRefreshTimer.current = window.setTimeout(() => {
      fsRefreshTimer.current = null;
      for (const rel of Object.keys(dirsRef.current)) refreshDir(rel);
    }, 120);
    return () => {
      if (fsRefreshTimer.current !== null) {
        window.clearTimeout(fsRefreshTimer.current);
        fsRefreshTimer.current = null;
      }
    };
  }, [fsRevision, refreshDir]);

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
        output.push({ type: "node", key: "n:" + node.relPath, node, depth, index });
        if (node.kind === "dir" && expandedSet.has(node.relPath)) visit(node.relPath, depth + 1);
      }
    };
    visit("", 0);
    return output;
  }, [dirs, expandedSet]);

  // A file operation asks for its new row to be focused once this tree has it.
  // The request expires so a keyboard user is never yanked to a stale row.
  useEffect(() => {
    const target = takeExplorerFocus(treePath);
    if (!target) return;
    const index = rows.findIndex((row) => row.type === "node" && row.node.path === target);
    if (index < 0) {
      requestExplorerFocus(target);
      return;
    }
    setFocusedIndex(index);
    setKeyboardFocus(true);
  }, [rows, treePath]);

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

  const commitCollapse = useCallback(
    (path: string) => {
      const state = useAppStore.getState();
      const current = state.expanded[stateKey] ?? [];
      state.setExpanded(
        stateKey,
        current.filter((item) => item !== path),
      );
    },
    [stateKey],
  );

  const markRevealing = useCallback(
    (path: string) => {
      if (reducedMotion) return;
      setRevealing((previous) => {
        if (previous.has(path)) return previous;
        const next = new Set(previous);
        next.add(path);
        return next;
      });
      const existing = revealTimers.current.get(path);
      if (existing !== undefined) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        revealTimers.current.delete(path);
        setRevealing((previous) => {
          if (!previous.has(path)) return previous;
          const next = new Set(previous);
          next.delete(path);
          return next;
        });
      }, MOTION.treeReveal);
      revealTimers.current.set(path, timer);
    },
    [reducedMotion],
  );
  markRevealingRef.current = markRevealing;

  const clearRowTimers = useCallback(() => {
    for (const timer of rowHideTimers.current) window.clearTimeout(timer);
    rowHideTimers.current = [];
  }, []);

  const startCollapse = useCallback(
    (path: string) => {
      if (collapseInFlight.current.has(path)) return;
      if (reducedMotion) {
        commitCollapse(path);
        return;
      }
      collapseInFlight.current.add(path);
      pendingReveals.current.delete(path);
      clearRowTimers();
      setHiddenRows(new Set());
      setLeavingRows(new Set());
      setCollapsing((previous) => {
        if (previous.has(path)) return previous;
        const next = new Set(previous);
        next.add(path);
        return next;
      });
      const existing = collapseTimers.current.get(path);
      if (existing !== undefined) window.clearTimeout(existing);

      // Collect the flat rows below this folder. Unmount them back-to-front at
      // full row height so the visible count drops 10 → 9 → 8 … instead of
      // squashing every row at once.
      const start = rows.findIndex((row) => row.type === "node" && row.node.relPath === path);
      const folderDepth = start >= 0 && rows[start].type === "node" ? rows[start].depth : -1;
      const keys: string[] = [];
      if (start >= 0 && folderDepth >= 0) {
        for (let index = start + 1; index < rows.length; index += 1) {
          const row = rows[index];
          if (row.depth <= folderDepth) break;
          keys.push(row.key);
        }
      }

      if (keys.length === 0) {
        collapseInFlight.current.delete(path);
        setCollapsing(new Set());
        commitCollapse(path);
        return;
      }

      // Exit animation is 200ms; rows start on an ease-in-out curve so the
      // cadence accelerates and settles instead of ticking at a constant rate.
      const exitMs = 110;
      const spreadMs = 40;
      const ordered = [...keys].reverse();
      const count = Math.max(1, ordered.length - 1);
      const easeInOut = (t: number) =>
        t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

      ordered.forEach((key, index) => {
        const delay = ordered.length <= 1 ? 0 : easeInOut(index / count) * spreadMs;
        const leaveTimer = window.setTimeout(() => {
          setLeavingRows((previous) => {
            const next = new Set(previous);
            next.add(key);
            return next;
          });
        }, delay);
        rowHideTimers.current.push(leaveTimer);

        const hideTimer = window.setTimeout(() => {
          setLeavingRows((previous) => {
            const next = new Set(previous);
            next.delete(key);
            return next;
          });
          setHiddenRows((previous) => {
            const next = new Set(previous);
            next.add(key);
            return next;
          });
        }, delay + exitMs);
        rowHideTimers.current.push(hideTimer);
      });

      const timer = window.setTimeout(() => {
        collapseTimers.current.delete(path);
        collapseInFlight.current.delete(path);
        clearRowTimers();
        setHiddenRows(new Set());
        setLeavingRows(new Set());
        setCollapsing((previous) => {
          if (!previous.has(path)) return previous;
          const next = new Set(previous);
          next.delete(path);
          return next;
        });
        commitCollapse(path);
      }, spreadMs + exitMs + 20);
      collapseTimers.current.set(path, timer);
    },
    [clearRowTimers, commitCollapse, reducedMotion, rows],
  );

  const cancelCollapse = useCallback((path: string) => {
    collapseInFlight.current.delete(path);
    const existing = collapseTimers.current.get(path);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      collapseTimers.current.delete(path);
    }
    clearRowTimers();
    setHiddenRows(new Set());
    setLeavingRows(new Set());
    setCollapsing((previous) => {
      if (!previous.has(path)) return previous;
      const next = new Set(previous);
      next.delete(path);
      return next;
    });
  }, [clearRowTimers]);

  const revealWhenReady = useCallback(
    (path: string) => {
      if (dirs[path]?.status === "ready") markRevealing(path);
      else pendingReveals.current.add(path);
    },
    [dirs, markRevealing],
  );

  const expand = useCallback(
    (path: string) => {
      const state = useAppStore.getState();
      const current = state.expanded[stateKey] ?? [];
      if (current.includes(path)) return;
      revealWhenReady(path);
      state.setExpanded(stateKey, [...current, path]);
    },
    [revealWhenReady, stateKey],
  );

  const toggle = useCallback(
    (path: string) => {
      // Ignore ordinary clicks while the sequential collapse is running. The
      // previous behaviour treated them as "cancel + reopen", which looked like
      // the folder refreshed instead of closing.
      if (collapseInFlight.current.has(path)) return;
      const state = useAppStore.getState();
      const current = state.expanded[stateKey] ?? [];
      if (current.includes(path)) {
        startCollapse(path);
      } else {
        revealWhenReady(path);
        state.setExpanded(stateKey, [...current, path]);
      }
    },
    [revealWhenReady, startCollapse, stateKey],
  );

  const ensureExpanded = useCallback(
    (path: string) => {
      // Double-click is an explicit "keep it open" gesture even mid-collapse.
      if (collapseInFlight.current.has(path)) {
        cancelCollapse(path);
        revealWhenReady(path);
        return;
      }
      expand(path);
    },
    [cancelCollapse, expand, revealWhenReady],
  );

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
      if (tab?.preview) state.pinTab(tab.id);
    },
    [openFile, openIn, toggle],
  );

  const copy = useCallback((value: string) => {
    void copyText(value);
    setCopied(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
  }, []);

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
        icon: ClipboardPaste,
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
        icon: FolderPlus,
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
      icon: Copy,
      shortcut: shortcut("mod+c"),
      onSelect: () => copySelection([clipItem]),
    });
    items.push({
      id: "cut-entry",
      label: t("file.cut"),
      icon: Scissors,
      shortcut: shortcut("mod+x"),
      onSelect: () => cutSelection([clipItem]),
    });
    items.push({
      id: "paste-entry",
      label:
        node.kind === "dir"
          ? t("file.paste")
          : t("file.pasteInto", { name: baseName(pasteDir) }),
      icon: ClipboardPaste,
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
      icon: FolderInput,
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
              <FolderPlus size={13} strokeWidth={1.8} />
              {t("explorer.addFolder")}
            </Button>
          }
        />
        {menu ? <Menu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} /> : null}
      </div>
    );
  }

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
        {rows.map((row, index) => {
          if (hiddenRows.has(row.key)) return null;
          const revealIndex = Math.min(row.index, MOTION.staggerCap);
          const revealStyle = { "--reveal-index": revealIndex } as CSSProperties;
          if (row.type === "loading") {
            // The skeleton must not run the entrance stagger: the real children
            // replace it and run their own reveal, which otherwise reads as a flash.
            const collapse = withinAny(row.rel, collapsing);
            return (
              <div
                key={row.key}
                className={clsx(
                  "explorer-skeleton-row",
                  row.depth > 0 && "explorer-skeleton-row--nested",
                  collapse && "is-collapsing",
                  leavingRows.has(row.key) && "is-leaving",
                )}
                style={revealStyle}
              >
                <span className="explorer-skeleton-bar" style={{ width: skeletonWidth(row.depth) }} />
              </div>
            );
          }
          if (row.type === "error") {
            const reveal = revealing.has(row.rel);
            const collapse = withinAny(row.rel, collapsing);
            return (
              <div
                key={row.key}
                className={clsx(
                  "explorer-row explorer-row--error",
                  reveal && "is-revealing",
                  collapse && "is-collapsing",
                  leavingRows.has(row.key) && "is-leaving",
                )}
                style={revealStyle}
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
            const reveal = revealing.has(row.rel);
            const collapse = withinAny(row.rel, collapsing);
            return (
              <div
                key={row.key}
                className={clsx(
                  "explorer-row explorer-row--empty",
                  reveal && "is-revealing",
                  collapse && "is-collapsing",
                  leavingRows.has(row.key) && "is-leaving",
                )}
                style={revealStyle}
              >
                <span className="explorer-row__chevron" />
                <span className="explorer-row__label">{t("explorer.empty")}</span>
              </div>
            );
          }

          const node = row.node;
          const isDir = node.kind === "dir";
          const expanded = isDir && expandedSet.has(node.relPath);
          // Chevron and folder glyph flip immediately; only children animate out.
          const open = expanded && !collapsing.has(node.relPath);
          const reveal = row.index < REVEAL_ANIMATION_LIMIT && directChildOfAny(node.relPath, revealing);
          const collapse = insideAny(node.relPath, collapsing);
          const fileStatus = statusIndex.files.get(node.relPath);
          const dirStatus = statusIndex.dirs.get(node.relPath);
          const selected = node.path === activePath;
          const compareSelected = !isDir && compareSelection?.path === node.path;
          return (
            <div
              key={row.key}
              id={"explorer-row-" + index}
              data-index={index}
              data-rel={node.relPath}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={isDir ? open : undefined}
              aria-selected={selected}
              title={node.name}
              className={clsx(
                "explorer-row",
                isDir && "is-dir",
                selected && "is-active",
                compareSelected && "is-compare-selected",
                index === focusedIndex && "is-focused",
                node.hidden && "is-hidden-file",
                reveal && "is-revealing",
                collapse && "is-collapsing",
                leavingRows.has(row.key) && "is-leaving",
              )}
              style={revealStyle}
              // preventScroll: focusing a long tree otherwise scrolls it into view
              // between mousedown and contextmenu, which makes a right-click open
              // the menu for a neighbouring row.
              onMouseDown={() => containerRef.current?.focus({ preventScroll: true })}
              onClick={() => {
                setFocusedIndex(index);
                activate(node, false);
              }}
              onDoubleClick={() => {
                // Folders toggle on single click. Handling dblclick as
                // "ensure expanded" made a quick second click cancel the
                // collapse and replay the reveal — perceived as a refresh flash.
                if (!isDir) activate(node, true);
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
              <span className={clsx("explorer-row__chevron", open && "is-open")}>
                {isDir ? <ChevronRight size={12} strokeWidth={2.1} /> : null}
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
              {isDir && expanded && dirs[node.relPath]?.status === "loading" ? (
                <span className="explorer-row__loading" aria-hidden="true" />
              ) : null}
              {node.isSymlink ? (
                <span className="explorer-symlink" title={t("explorer.symlink")}>
                  <Link2 size={10.5} strokeWidth={2} />
                </span>
              ) : null}
              {compareSelected ? (
                <span
                  className="explorer-compare-mark"
                  role="img"
                  aria-label={t("compare.selected")}
                  title={t("compare.selected")}
                >
                  <GitCompareArrows size={11} strokeWidth={1.9} />
                </span>
              ) : null}
              {fileStatus ? (
                <span
                  className={clsx("explorer-badge", GIT_STATUS_CLASS[fileStatus.status])}
                  role="img"
                  aria-label={t(GIT_STATUS_KEY[fileStatus.status])}
                  title={t(GIT_STATUS_KEY[fileStatus.status])}
                >
                  {GIT_STATUS_BADGE[fileStatus.status]}
                </span>
              ) : null}
              {!fileStatus && dirStatus ? (
                <span
                  className={clsx("explorer-dot", GIT_STATUS_CLASS[dirStatus.status])}
                  role="img"
                  aria-label={t("explorer.changeCount", { count: dirStatus.count })}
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