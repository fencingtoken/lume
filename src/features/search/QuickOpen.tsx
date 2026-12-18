import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { AlertTriangle, AtSign, FileSearch, FolderSearch, Hash, Search } from "lucide-react";
import { api } from "@/lib/ipc";
import { baseName, joinPath } from "@/lib/path";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { useT } from "@/i18n";
import { focusedTabIdOf, rootsOf, useAppStore } from "@/store/appStore";
import { mruOrder } from "@/store/tabHistory";
import { prefetchFile } from "@/lib/filePrefetch";
import { codeCursorOf, recordJumpOrigin } from "@/features/navigation/navigation";
import { scrollToHeading, useOutlineStore } from "@/features/viewer/markdown/outlineStore";
import { parseQuickQuery, symbolScore } from "./quickOpenQuery";
import {
  buildWorkspaceSymbolRegex,
  currentSymbolRows,
  parseWorkspaceSymbolHit,
  type WorkspaceSymbolEntry,
} from "./workspaceSymbols";
import { createSearchChannel } from "./searchChannel";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { Kbd } from "@/ui/Kbd";
import { Spinner } from "@/ui/Spinner";
import "./search.css";
import { LineIcon } from "@/ui/icon";
import { useSlidingHighlight } from "@/features/command/slidingHighlight";

const FILE_INDEX_LIMIT = 20_000;
const MAX_VISIBLE_RESULTS = 50;
const MAX_RECENT = 8;

interface QuickFile {
  path: string;
  /** Display path: root-prefixed for multi-root groups, plain relPath otherwise. */
  relPath: string;
  name: string;
  dir: string;
  /** Workspace that owns the tab when this entry is opened. */
  workspaceId: string;
}

interface QuickEntry extends QuickFile {
  score: number;
  nameIndices: number[];
  dirIndices: number[];
}

interface QuickSection {
  key: string;
  title: string;
  entries: QuickEntry[];
}

interface IndexCacheEntry {
  /** `refreshToken:fsRevision` — the index is stale after either changes. */
  token: string;
  files: QuickFile[];
}

const indexCache = new Map<string, IndexCacheEntry>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const previous = text[index - 1] ?? "";
  if (previous === "/" || previous === "\\" || previous === "-" || previous === "_" || previous === "." || previous === " ") {
    return true;
  }
  const current = text[index] ?? "";
  const isUpper = current !== current.toLowerCase() && current === current.toUpperCase();
  const previousIsLower = previous === previous.toLowerCase();
  return isUpper && previousIsLower;
}

interface MatchResult {
  indices: number[];
  score: number;
}

/**
 * Greedy, boundary-aware subsequence match. Cheap enough to run over the whole
 * file index on every keystroke, and it prefers word starts, camelCase and
 * contiguous runs so short queries land on the file the reader meant.
 */
/** True when the remaining needle is still a subsequence of the haystack. */
function canMatchFrom(needle: string, queryIndex: number, haystack: string, cursor: number): boolean {
  let position = cursor;
  for (let index = queryIndex; index < needle.length; index += 1) {
    const found = haystack.indexOf(needle[index] ?? "", position);
    if (found < 0) return false;
    position = found + 1;
  }
  return true;
}

function fuzzyMatch(query: string, target: string): MatchResult | null {
  if (!query) return { indices: [], score: 0 };
  const needle = query.toLowerCase();
  const haystack = target.toLowerCase();
  if (needle.length > haystack.length) return null;
  const indices: number[] = [];
  let cursor = 0;
  let score = 0;
  for (let queryIndex = 0; queryIndex < needle.length; queryIndex += 1) {
    const wanted = needle[queryIndex] ?? "";
    let found = haystack.indexOf(wanted, cursor);
    if (found < 0) return null;
    // Prefer a nearby boundary hit over the first mid-word hit, but only when the
    // rest of the query still matches from there. Blindly jumping to a boundary
    // dead-ended common names like "readme" (the m jumps into ".md").
    if (!isBoundary(target, found)) {
      let probe = found + 1;
      while (probe < haystack.length && probe - found <= 8) {
        if (
          haystack[probe] === wanted &&
          isBoundary(target, probe) &&
          canMatchFrom(needle, queryIndex + 1, haystack, probe + 1)
        ) {
          found = probe;
          break;
        }
        probe += 1;
      }
    }
    indices.push(found);
    cursor = found + 1;

    score += 10;
    if (found === 0) score += 26;
    else if (isBoundary(target, found)) score += 18;
    const previous = indices[indices.length - 2];
    if (previous !== undefined) {
      score += found === previous + 1 ? 22 : Math.max(0, 7 - (found - previous - 1));
    }
    if (target[found] === query[queryIndex]) score += 3;
  }
  return { indices, score };
}

function scoreFile(query: string, file: QuickFile): QuickEntry | null {
  const needle = query.toLowerCase();
  let best: { score: number; nameIndices: number[]; dirIndices: number[] } | null = null;

  const nameMatch = fuzzyMatch(query, file.name);
  if (nameMatch) {
    let score = nameMatch.score + 90 - Math.min(file.name.length, 48) * 0.4;
    if (file.name.toLowerCase() === needle) score += 140;
    else if (file.name.toLowerCase().startsWith(needle)) score += 45;
    best = { score, nameIndices: nameMatch.indices, dirIndices: [] };
  }

  const pathMatch = fuzzyMatch(query, file.relPath);
  if (pathMatch) {
    const nameStart = file.relPath.length - file.name.length;
    const nameIndices = pathMatch.indices
      .filter((index) => index >= nameStart)
      .map((index) => index - nameStart);
    const dirIndices = pathMatch.indices.filter((index) => index < Math.max(0, nameStart - 1));
    let score = pathMatch.score - 45 - Math.min(file.relPath.length, 120) * 0.2;
    if (nameIndices.length === query.length) score += 65;
    if (!best || score > best.score) {
      best = { score, nameIndices, dirIndices };
    }
  }

  if (!best) return null;
  return { ...file, score: best.score, nameIndices: best.nameIndices, dirIndices: best.dirIndices };
}

function renderMarked(text: string, indices: number[], markClass: string): ReactNode {
  if (indices.length === 0) return text;
  const matched = new Set(indices);
  const parts: ReactNode[] = [];
  let buffer = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (matched.has(index)) {
      if (buffer) {
        parts.push(<span key={"t" + index}>{buffer}</span>);
        buffer = "";
      }
      parts.push(
        <mark key={"m" + index} className={markClass}>
          {character}
        </mark>,
      );
    } else {
      buffer += character;
    }
  }
  if (buffer) parts.push(<span key={"t" + text.length}>{buffer}</span>);
  return parts;
}

function toEntry(file: QuickFile): QuickEntry {
  return { ...file, score: 0, nameIndices: [], dirIndices: [] };
}

/** A place in the current file: a ":line" target, a symbol or a Markdown heading. */
interface LocationEntry {
  key: string;
  label: string;
  detail?: string;
  line?: number;
  column?: number;
  headingId?: string;
}

const MAX_SYMBOL_RESULTS = 200;

function revealLocation(path: string, entry: LocationEntry): void {
  if (entry.headingId) {
    scrollToHeading(entry.headingId);
    return;
  }
  if (entry.line !== undefined) useAppStore.getState().openFile(path, { line: entry.line, column: entry.column });
}

export function QuickOpen() {
  const t = useT();
  const open = useAppStore((state) => state.quickOpenOpen);
  const setQuickOpenOpen = useAppStore((state) => state.setQuickOpenOpen);
  const workspace = useAppStore(
    (state) => state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );
  // A multi-root group indexes every root and prefixes hits with the root name
  // so the user can tell two identically named files apart.
  const roots = useMemo<{ id: string; path: string; name: string }[]>(() => {
    if (!workspace) return [];
    if (workspace.kind === "file") {
      return [{ id: workspace.id, path: workspace.path, name: workspace.name }];
    }
    return rootsOf(workspace)
      .filter((root) => root.available !== false)
      .map((root) => ({ id: root.id, path: root.path, name: root.name }));
  }, [workspace]);
  const rootsKey = useMemo(() => roots.map((root) => root.path).join("\u0000"), [roots]);
  const isGroup = workspace?.kind === "workspace";
  const ignorePatterns = useAppStore((state) => state.settings.ignorePatterns);
  const refreshToken = useAppStore((state) => state.refreshToken);
  // External filesystem changes bump this per workspace; refetch the index so
  // created/deleted files show up in quick open.
  const fsRevision = useAppStore((state) => (workspace ? (state.fsRevision[workspace.id] ?? 0) : 0));
  const tabs = useAppStore((state) => state.tabs);
  const tabMru = useAppStore((state) => state.tabMru);
  const activeTabId = useAppStore((state) => state.activeTabId);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);

  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  // Debounce the revision so a burst of saves triggers one index walk, not many.
  const [settledRevision, setSettledRevision] = useState(fsRevision);
  useEffect(() => {
    if (settledRevision === fsRevision) return;
    const timer = window.setTimeout(() => setSettledRevision(fsRevision), 200);
    return () => window.clearTimeout(timer);
  }, [fsRevision, settledRevision]);
  const indexToken = refreshToken + ":" + settledRevision;
  const [files, setFiles] = useState<QuickFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const ignore = useMemo(
    () => [...ignorePatterns, ...(workspace?.ignore ?? [])],
    [ignorePatterns, workspace?.ignore],
  );
  const ignoreKey = useMemo(() => ignore.join("\u0000"), [ignore]);

  const cacheKey = workspace ? workspace.id + "|" + rootsKey : "";

  // Reset on close, not on open: the open effect is passive and can run after
  // the first keystroke already reached the input (Cmd+P, then typing right
  // away). Clearing the query then emptied what was typed, and Enter opened
  // the top recent file instead.
  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
      return;
    }
    const handle = window.setTimeout(() => inputRef.current?.focus(), 16);
    return () => window.clearTimeout(handle);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (!workspace) {
      setFiles([]);
      setLoading(false);
      setLoadError(null);
      return;
    }
    const cached = indexCache.get(cacheKey);
    if (cached && cached.token === indexToken) {
      setFiles(cached.files);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void (async () => {
      try {
        // One index per root, merged into one searchable list. A single failing
        // root must not hide the other roots' files.
        const results = await Promise.all(
          roots.map((root) =>
            api.fileIndex(root.path, ignore, FILE_INDEX_LIMIT).then(
              (list) => ({ root, list, error: null as unknown }),
              (error: unknown) => ({ root, list: [] as string[], error }),
            ),
          ),
        );
        if (cancelled) return;
        if (results.length > 0 && results.every((result) => result.error)) {
          throw results[0]?.error;
        }
        const group = workspace.kind === "workspace";
        const seen = new Set<string>();
        const models: QuickFile[] = [];
        for (const result of results) {
          const prefix = group ? result.root.name + "/" : "";
          for (const relPath of result.list) {
            if (!relPath || relPath.endsWith("/")) continue;
            const absolute = joinPath(result.root.path, relPath);
            if (seen.has(absolute)) continue;
            seen.add(absolute);
            const name = baseName(relPath);
            models.push({
              path: absolute,
              relPath: prefix + relPath,
              name,
              dir: prefix + relPath.slice(0, relPath.length - name.length),
              workspaceId: workspace.id,
            });
          }
        }
        models.sort((a, b) => a.relPath.localeCompare(b.relPath));
        indexCache.set(cacheKey, { token: indexToken, files: models });
        setFiles(models);
        setLoading(false);
      } catch (failure) {
        if (cancelled) return;
        setLoadError(errorMessage(failure));
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, cacheKey, ignoreKey, indexToken, retryToken, roots, workspace]);

  const fileModels = files;

  const recent = useMemo<QuickEntry[]>(() => {
    if (!activeWorkspaceId) return [];
    const inWorkspace = tabs.filter((tab) => tab.workspaceId === activeWorkspaceId && tab.target.kind === "file");
    // Most recently used first (the focused tab leads); tabs never visited
    // follow newest-opened first, since tabs are appended as they open.
    const ordered = mruOrder([...inWorkspace].reverse(), tabMru);
    const sequence = [
      ...ordered.filter((tab) => tab.id === activeTabId),
      ...ordered.filter((tab) => tab.id !== activeTabId),
    ];
    const seen = new Set<string>();
    const entries: QuickEntry[] = [];
    const group = workspace?.kind === "workspace";
    const findRoot = (path: string) =>
      roots.find((root) => path === root.path || path.startsWith(root.path + "/")) ?? null;
    for (const tab of sequence) {
      if (tab.target.kind !== "file") continue;
      const path = tab.target.path;
      if (!path || seen.has(path)) continue;
      seen.add(path);
      const root = group ? findRoot(path) : null;
      const relPath = root ? root.name + "/" + tab.target.relPath : tab.target.relPath;
      if (!relPath) continue;
      const name = baseName(relPath);
      entries.push(
        toEntry({
          path,
          relPath,
          name,
          dir: relPath.slice(0, relPath.length - name.length),
          workspaceId: activeWorkspaceId,
        }),
      );
      if (entries.length >= MAX_RECENT) break;
    }
    return entries;
  }, [tabs, tabMru, activeTabId, activeWorkspaceId, roots, workspace]);

  const parsed = useMemo(() => parseQuickQuery(deferredQuery), [deferredQuery]);
  const trimmedQuery = parsed.kind === "file" ? parsed.query : "";
  const workspaceSymbolMode = parsed.kind === "workspaceSymbol";
  const locationMode = parsed.kind === "line" || parsed.kind === "symbol";

  // Rows carry the query they were searched for. A new query clears them
  // immediately and a late answer for an older query is never shown or
  // committed: pressing Enter while the new scan is in flight used to open a
  // symbol from the previous list.
  const [wsSymbols, setWsSymbols] = useState<{ query: string; entries: WorkspaceSymbolEntry[] }>({
    query: "",
    entries: [],
  });
  const [wsSymbolsLoading, setWsSymbolsLoading] = useState(false);
  // Each #query stops the workspace scans of the previous one in Rust instead
  // of letting every keystroke's scan run to the end (see searchChannel).
  const [symbolChannel] = useState(() => createSearchChannel("quick-open-symbols"));
  const symbolRequestRef = useRef(0);

  useEffect(() => {
    if (!open || parsed.kind !== "workspaceSymbol" || !workspace) {
      setWsSymbols({ query: "", entries: [] });
      setWsSymbolsLoading(false);
      return;
    }
    const q = parsed.query.trim();
    if (!q) {
      setWsSymbols({ query: "", entries: [] });
      setWsSymbolsLoading(false);
      return;
    }
    let cancelled = false;
    setWsSymbols({ query: q, entries: [] });
    setWsSymbolsLoading(true);
    const timer = window.setTimeout(() => {
      const pattern = buildWorkspaceSymbolRegex(q);
      const group = workspace.kind === "workspace";
      symbolRequestRef.current += 1;
      const searchId = symbolRequestRef.current;
      void Promise.all(
        roots.map((root) =>
          api
            .searchText({
              workspacePath: root.path,
              query: pattern,
              regex: true,
              caseSensitive: false,
              wholeWord: false,
              ignore,
              maxResults: 160,
              searchChannel: symbolChannel,
              searchId,
            })
            .then(
              (res) => ({ root, hits: res.hits }),
              () => ({ root, hits: [] }),
            ),
        ),
      ).then((batches) => {
        if (cancelled) return;
        const entries: WorkspaceSymbolEntry[] = [];
        for (const batch of batches) {
          const prefix = group ? batch.root.name + "/" : "";
          for (const hit of batch.hits) {
            const entry = parseWorkspaceSymbolHit(hit, q, workspace.id, prefix);
            if (entry) entries.push(entry);
          }
        }
        entries.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath) || a.line - b.line);
        setWsSymbols({ query: q, entries: entries.slice(0, MAX_SYMBOL_RESULTS) });
        setWsSymbolsLoading(false);
      });
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, parsed, workspace, roots, ignoreKey]);

  // The file ":line" and "@symbol" act on: the focused pane's file tab.
  const currentTab = useAppStore((state) => {
    const id = focusedTabIdOf(state);
    const tab = id ? state.tabs.find((item) => item.id === id) : undefined;
    return tab && tab.target.kind === "file" ? tab : null;
  });
  const codeSymbols = useOutlineStore((state) => (currentTab ? state.codeSymbols[currentTab.id] : undefined));
  const headings = useOutlineStore((state) => state.headings);

  const locations = useMemo<LocationEntry[]>(() => {
    if (!currentTab) return [];
    if (parsed.kind === "line") {
      if (!parsed.line) return [];
      const label =
        parsed.column !== undefined
          ? t("search.quickLineColumn", { line: parsed.line, column: parsed.column })
          : t("search.quickLine", { line: parsed.line });
      return [{ key: "line", label, detail: currentTab.title, line: parsed.line, column: parsed.column }];
    }
    if (parsed.kind !== "symbol") return [];
    const isMarkdown = /\.(md|markdown|mdx)$/i.test(currentTab.title);
    const source: LocationEntry[] =
      codeSymbols && codeSymbols.length > 0
        ? codeSymbols.map((symbol) => ({
            key: symbol.id,
            label: symbol.name,
            detail: symbol.detail ?? symbol.kind,
            line: symbol.line,
            column: symbol.column,
          }))
        : isMarkdown
          ? headings.map((heading) => ({
              key: heading.id,
              label: heading.text,
              detail: "H" + heading.level,
              headingId: heading.id,
            }))
          : [];
    if (!parsed.query) return source.slice(0, MAX_SYMBOL_RESULTS);
    const scored: { entry: LocationEntry; score: number }[] = [];
    for (const entry of source) {
      const score = symbolScore(parsed.query, entry.label);
      if (score !== null) scored.push({ entry, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, MAX_SYMBOL_RESULTS).map((item) => item.entry);
  }, [currentTab, parsed, codeSymbols, headings, t]);

  const results = useMemo<QuickEntry[]>(() => {
    if (!trimmedQuery) return [];
    const matches: QuickEntry[] = [];
    for (const file of fileModels) {
      const entry = scoreFile(trimmedQuery, file);
      if (entry) matches.push(entry);
    }
    matches.sort(
      (a, b) =>
        b.score - a.score ||
        a.name.length - b.name.length ||
        a.relPath.localeCompare(b.relPath),
    );
    return matches.slice(0, MAX_VISIBLE_RESULTS);
  }, [trimmedQuery, fileModels]);

  const sections = useMemo<QuickSection[]>(() => {
    if (trimmedQuery) {
      return results.length ? [{ key: "results", title: "", entries: results }] : [];
    }
    const next: QuickSection[] = [];
    if (recent.length) next.push({ key: "recent", title: t("search.recentFiles"), entries: recent });
    const recentPaths = new Set(recent.map((entry) => entry.relPath));
    const all = fileModels
      .filter((file) => !recentPaths.has(file.relPath))
      .slice(0, MAX_VISIBLE_RESULTS)
      .map(toEntry);
    if (all.length) next.push({ key: "all", title: t("search.allFiles"), entries: all });
    return next;
  }, [trimmedQuery, results, recent, fileModels, t]);

  const flat = useMemo(() => sections.flatMap((section) => section.entries), [sections]);
  const sectionStarts = useMemo(() => {
    let offset = 0;
    return sections.map((section) => {
      const start = offset;
      offset += section.entries.length;
      return start;
    });
  }, [sections]);

  const wsEntries = wsSymbols.entries;
  const itemCount = workspaceSymbolMode ? wsEntries.length : locationMode ? locations.length : flat.length;
  useEffect(() => {
    if (itemCount === 0) {
      if (activeIndex !== 0) setActiveIndex(0);
      return;
    }
    if (activeIndex > itemCount - 1) setActiveIndex(itemCount - 1);
  }, [activeIndex, itemCount]);

  useEffect(() => {
    if (!open) return;
    const node = listRef.current?.querySelector<HTMLElement>('[data-quick-index="' + activeIndex + '"]');
    node?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open, itemCount]);

  // Results stay instant; one highlight slides between rows on navigation.
  // A new result list (query, index refresh) places it without a slide.
  const highlightRef = useSlidingHighlight(
    listRef,
    open && itemCount > 0 ? '[data-quick-index="' + activeIndex + '"]' : null,
    workspaceSymbolMode ? wsEntries : locationMode ? locations : flat,
  );

  // Preview the highlighted entry: a file is read ahead so Enter opens it
  // without a blank frame; a line or symbol is shown in the current file as
  // the selection moves (VS Code), and Escape returns to where the reader was.
  const previewOrigin = useRef<{ tabId: string; path: string; line?: number; column?: number } | null>(null);
  const previewedRef = useRef(false);
  useEffect(() => {
    if (!open) return;
    previewedRef.current = false;
    const tab = currentTab;
    if (!tab || tab.target.kind !== "file") {
      previewOrigin.current = null;
      return;
    }
    const cursor = codeCursorOf(tab.id);
    previewOrigin.current = { tabId: tab.id, path: tab.target.path, line: cursor?.line, column: cursor?.column };
    // Only the opening snapshot matters; later tab changes come from the preview itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const activeLocation = locationMode ? locations[activeIndex] : undefined;
  const activeFile = locationMode || workspaceSymbolMode ? undefined : flat[activeIndex];
  useEffect(() => {
    if (!open || !activeFile) return;
    const timer = window.setTimeout(() => void prefetchFile(activeFile.path).catch(() => undefined), 60);
    return () => window.clearTimeout(timer);
  }, [open, activeFile]);
  useEffect(() => {
    if (!open || !activeLocation || !currentTab || currentTab.target.kind !== "file") return;
    const path = currentTab.target.path;
    const timer = window.setTimeout(() => {
      previewedRef.current = true;
      revealLocation(path, activeLocation);
    }, 80);
    return () => window.clearTimeout(timer);
    // currentTab changes when the preview moves its line target; the entry decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeLocation]);

  const close = () => setQuickOpenOpen(false);

  /** Escape after a live preview puts the reader back on the original line. */
  const cancel = () => {
    const origin = previewOrigin.current;
    if (previewedRef.current && origin?.line !== undefined) {
      useAppStore.getState().openFile(origin.path, { line: origin.line, column: origin.column });
    }
    previewedRef.current = false;
    close();
  };

  const openLocation = (entry: LocationEntry) => {
    const origin = previewOrigin.current;
    const state = useAppStore.getState();
    const tab = origin ? state.tabs.find((item) => item.id === origin.tabId) : undefined;
    if (origin && tab && origin.line !== undefined) {
      // ⌃- returns to where the reader was before the jump.
      recordJumpOrigin({
        workspaceId: tab.workspaceId,
        path: origin.path,
        line: origin.line,
        column: origin.column,
        external: tab.external || undefined,
      });
    }
    if (origin) revealLocation(origin.path, entry);
    previewedRef.current = false;
    close();
  };

  const openWorkspaceSymbol = (entry: WorkspaceSymbolEntry, preview: boolean) => {
    const store = useAppStore.getState();
    store.openFile(entry.path, {
      preview,
      workspaceId: entry.workspaceId,
      line: entry.line,
      column: entry.column,
    });
    store.setQuickOpenOpen(false);
  };

  const openEntry = (entry: QuickEntry, preview: boolean) => {
    const store = useAppStore.getState();
    // The explicit workspace id keeps multi-root hits in the group's unified
    // tab set even when another workspace could also own the path.
    // "name:12:5" opens the file at that line and column.
    const at = parsed.kind === "file" && parsed.line ? { line: parsed.line, column: parsed.column } : {};
    store.openFile(entry.path, { preview, workspaceId: entry.workspaceId, ...at });
    store.setQuickOpenOpen(false);
  };

  // Enter / Tab act on what was typed. The list renders from the deferred
  // query, which can still hold the previous text when Enter follows the
  // last keystroke (or a paste) at once; acting then would open the previous
  // list's top row, often the file already in front. The key is replayed
  // once the list has caught up with the input.
  const pendingCommitRef = useRef<"Enter" | "Tab" | null>(null);
  useEffect(() => {
    if (!open) pendingCommitRef.current = null;
  }, [open]);
  useEffect(() => {
    const key = pendingCommitRef.current;
    if (!key || query !== deferredQuery) return;
    pendingCommitRef.current = null;
    commit(key);
  });

  /** Enter or Tab on the current list; true when the key was used. */
  const commit = (key: "Enter" | "Tab"): boolean => {
    if (workspaceSymbolMode) {
      // Only rows searched for this exact query are committable; the new
      // query's scan may still be running.
      const current = currentSymbolRows(wsSymbols, parsed.query);
      const entry = current[activeIndex] ?? current[0];
      if (!entry) return false;
      openWorkspaceSymbol(entry, key === "Tab");
      return true;
    }
    if (locationMode) {
      if (key !== "Enter") return false;
      const entry = locations[activeIndex] ?? locations[0];
      if (entry) openLocation(entry);
      return true;
    }
    const entry = flat[activeIndex] ?? flat[0];
    if (!entry) return false;
    openEntry(entry, key === "Tab");
    return true;
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancel();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (itemCount) setActiveIndex((current) => Math.min(itemCount - 1, current + 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (itemCount) setActiveIndex((current) => Math.max(0, current - 1));
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      if (itemCount) setActiveIndex(itemCount - 1);
      return;
    }
    if (event.key !== "Enter" && event.key !== "Tab") return;
    if (query !== deferredQuery) {
      event.preventDefault();
      pendingCommitRef.current = event.key;
      return;
    }
    if (commit(event.key)) event.preventDefault();
  };

  if (!open) return null;

  let body: ReactNode;
  if (workspaceSymbolMode) {
    const hasQuery = parsed.kind === "workspaceSymbol" && parsed.query.length > 0;
    body = !hasQuery ? (
      <EmptyState compact icon={Hash} title={t("search.quickWorkspaceSymbolHint")} />
    ) : wsSymbolsLoading && wsEntries.length === 0 ? (
      <div className="quickopen-status" role="status" aria-live="polite">
        <Spinner size={15} />
        <span>{t("search.searching")}</span>
      </div>
    ) : wsEntries.length === 0 ? (
      <EmptyState compact icon={Hash} title={t("search.quickWorkspaceNoSymbols")} />
    ) : (
      <section className="quickopen-section">
        {wsEntries.map((entry, index) => (
          <button
            key={entry.key}
            id={"quickopen-option-" + index}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            data-quick-index={index}
            data-quick-ws-symbol={entry.name}
            className={clsx("quickopen-item", "quickopen-item--location", index === activeIndex && "is-active")}
            onMouseMove={() => setActiveIndex(index)}
            onClick={() => openWorkspaceSymbol(entry, false)}
          >
            <LineIcon icon={Hash} size={14} className="quickopen-item-icon" />
            <span className="quickopen-item-name">{entry.name}</span>
            <span className="quickopen-item-dir">
              {entry.kindLabel + " · " + entry.relPath + ":" + entry.line}
            </span>
          </button>
        ))}
      </section>
    );
  } else if (locationMode) {
    const symbolMode = parsed.kind === "symbol";
    body =
      locations.length === 0 ? (
        <EmptyState
          compact
          icon={symbolMode ? AtSign : Hash}
          title={
            !currentTab
              ? t("search.quickNoFile")
              : symbolMode
                ? t("search.quickNoSymbols")
                : t("search.quickLineHint")
          }
        />
      ) : (
        <section className="quickopen-section">
          {locations.map((entry, index) => (
            <button
              key={entry.key}
              id={"quickopen-option-" + index}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              data-quick-index={index}
              data-quick-location={entry.line ?? entry.headingId ?? ""}
              className={clsx("quickopen-item", "quickopen-item--location", index === activeIndex && "is-active")}
              onMouseMove={() => setActiveIndex(index)}
              onClick={() => openLocation(entry)}
            >
              <LineIcon icon={symbolMode ? AtSign : Hash} size={14} className="quickopen-item-icon" />
              <span className="quickopen-item-name">{entry.label}</span>
              {entry.detail || entry.line !== undefined ? (
                <span className="quickopen-item-dir">
                  {[entry.detail, symbolMode && entry.line !== undefined ? ":" + entry.line : ""]
                    .filter(Boolean)
                    .join(" ")}
                </span>
              ) : null}
            </button>
          ))}
        </section>
      );
  } else if (!workspace) {
    body = (
      <EmptyState
        compact
        icon={FolderSearch}
        title={t("search.emptyWorkspace")}
        description={t("search.noWorkspaceHint")}
        action={
          <Button
            size="sm"
            variant="soft"
            onClick={() => {
              void useAppStore
                .getState()
                .addWorkspaceInteractive()
                .then(() => useAppStore.getState().setQuickOpenOpen(false));
            }}
          >
            {t("workspace.addFolder")}
          </Button>
        }
      />
    );
  } else if (loading && fileModels.length === 0) {
    body = (
      <div className="quickopen-status" role="status" aria-live="polite">
        <Spinner size={15} />
        <span>{t("search.indexing")}</span>
      </div>
    );
  } else if (loadError) {
    body = (
      <EmptyState
        compact
        icon={AlertTriangle}
        title={t("search.indexError")}
        description={errorMessage(loadError)}
        action={
          <Button size="sm" variant="soft" onClick={() => setRetryToken((token) => token + 1)}>
            {t("common.retry")}
          </Button>
        }
      />
    );
  } else if (flat.length === 0) {
    body = (
      <EmptyState
        compact
        icon={FileSearch}
        title={t("search.noFiles")}
        description={trimmedQuery ? t("search.quickNoFilesHint") : t("search.quickIntroHint")}
      />
    );
  } else {
    body = (
      <>
        {sections.map((section, sectionIndex) => (
          <section className="quickopen-section" key={section.key}>
            {section.title ? <div className="quickopen-section-title">{section.title}</div> : null}
            {section.entries.map((entry, entryIndex) => {
              const flatIndex = sectionStarts[sectionIndex] + entryIndex;
              return (
                <button
                  key={section.key + ":" + entry.path}
                  id={"quickopen-option-" + flatIndex}
                  type="button"
                  role="option"
                  aria-selected={flatIndex === activeIndex}
                  data-quick-index={flatIndex}
                  className={clsx("quickopen-item", flatIndex === activeIndex && "is-active")}
                  onMouseMove={() => setActiveIndex(flatIndex)}
                  onClick={() => openEntry(entry, false)}
                >
                  <FileTypeIcon name={entry.name} size={15} className="quickopen-item-icon" />
                  <span className="quickopen-item-name">
                    {renderMarked(entry.name, entry.nameIndices, "quickopen-mark")}
                  </span>
                  {entry.dir ? (
                    <span className="quickopen-item-dir">
                      {renderMarked(entry.dir.replace(/\/+$/, ""), entry.dirIndices, "quickopen-mark quickopen-mark-dir")}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </section>
        ))}
      </>
    );
  }

  return createPortal(
    <div className="quickopen-layer" onMouseDown={cancel} role="presentation">
      <div
        className="quickopen lm-slide-up"
        role="dialog"
        aria-modal="true"
        aria-label={t("search.fileNameTitle")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="quickopen-field">
          <LineIcon icon={Search} size={16} className="quickopen-field-icon" />
          <input
            ref={inputRef}
            className="quickopen-input"
            placeholder={t("search.fileNamePlaceholder")}
            aria-label={t("search.fileNameTitle")}
            role="combobox"
            aria-expanded="true"
            aria-controls="quickopen-listbox"
            aria-autocomplete="list"
            aria-activedescendant={activeIndex < itemCount ? "quickopen-option-" + activeIndex : undefined}
            value={query}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
          />
          {loading ? <Spinner size={13} /> : null}
          {!loading && fileModels.length > 0 ? (
            <span className="quickopen-count">{t("search.fileCount", { n: fileModels.length })}</span>
          ) : null}
          <Kbd keys="mod+p" className="quickopen-kbd" />
        </div>
        <div className="quickopen-body" id="quickopen-listbox" ref={listRef} role="listbox" aria-label={t("search.fileNameTitle")}>
          <div className="quickopen-highlight" ref={highlightRef} aria-hidden="true" />
          {body}
        </div>
        <div className="quickopen-foot">
          <span className="quickopen-hints">
            <span className="quickopen-hint">
              <Kbd keys="up" />
              <Kbd keys="down" />
              {t("search.hintNavigate")}
            </span>
            <span className="quickopen-hint">
              <Kbd keys="enter" />
              {t("search.hintOpen")}
            </span>
            <span className="quickopen-hint">
              <Kbd keys="tab" />
              {t("search.hintPreview")}
            </span>
            <span className="quickopen-hint">
              <Kbd keys="escape" />
              {t("search.hintClose")}
            </span>
          </span>
          <span className="quickopen-scope">
            {workspace ? workspace.name : ""}
            {isGroup ? " · " + t("workspace.foldersCount", { count: roots.length }) : ""}
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
