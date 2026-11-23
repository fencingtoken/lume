import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import {
  AlertTriangle,
  Ban,
  CaseSensitive,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FolderSearch,
  ListFilter,
  Regex,
  Search,
  SearchX,
  WholeWord,
  X,
} from "lucide-react";
import type { SearchHit, SearchResult } from "@/types";
import { api } from "@/lib/ipc";
import { baseName, dirName } from "@/lib/path";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { useT } from "@/i18n";
import { rootsOf, useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { Spinner } from "@/ui/Spinner";
import { TextField } from "@/ui/TextField";
import "./search.css";

const SEARCH_DEBOUNCE_MS = 220;
const MAX_RESULTS = 200;
const SUGGESTIONS = ["TODO", "FIXME", "function"];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A merged multi-root result is truncated when any root truncated or the cap hit. */
function satisfiedTruncated(results: SearchResult[], totalHits: number): boolean {
  return results.some((result) => result.truncated) || totalHits > MAX_RESULTS;
}

interface HitGroup {
  /** Group identity: the absolute path for multi-root, the relPath otherwise. */
  key: string;
  relPath: string;
  /** Root that produced the hits (multi-root groups only). */
  rootName: string;
  hits: SearchHit[];
}

export function SearchPanel() {
  const t = useT();
  const workspace = useAppStore(
    (state) => state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );
  // Full-text search fans out over every available root of a multi-root group
  // and merges the results; a single folder is the one-root fast path.
  const roots = useMemo(() => {
    if (!workspace) return [] as { id: string; path: string; name: string }[];
    return rootsOf(workspace)
      .filter((root) => root.available !== false)
      .map((root) => ({ id: root.id, path: root.path, name: root.name }));
  }, [workspace]);
  const rootsKey = useMemo(() => roots.map((root) => root.path).join("\u0000"), [roots]);
  const isGroup = workspace?.kind === "workspace";
  const ignorePatterns = useAppStore((state) => state.settings.ignorePatterns);
  const refreshToken = useAppStore((state) => state.refreshToken);
  const searchFocusToken = useAppStore((state) => state.searchFocusToken);

  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [include, setInclude] = useState("");
  const [exclude, setExclude] = useState("");
  const [includeOpen, setIncludeOpen] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef(0);

  const ignoreKey = useMemo(() => {
    const workspaceIgnore = workspace?.ignore ?? [];
    return [...ignorePatterns, ...workspaceIgnore].join("\u0000");
  }, [ignorePatterns, workspace?.ignore]);

  const ignore = useMemo(
    () => [...ignorePatterns, ...(workspace?.ignore ?? [])],
    [ignorePatterns, workspace?.ignore],
  );

  // Focus the field whenever the lead opens the search view (or re-triggers it).
  useEffect(() => {
    const handle = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(handle);
  }, [searchFocusToken]);

  // Debounced content search across the workspace roots.
  useEffect(() => {
    if (!workspace || roots.length === 0) {
      requestRef.current += 1;
      setResult(null);
      setError(null);
      setPending(false);
      return;
    }
    const text = query;
    if (!text.trim()) {
      requestRef.current += 1;
      setResult(null);
      setError(null);
      setPending(false);
      return;
    }
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    setPending(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const perRoot = Math.max(1, Math.ceil(MAX_RESULTS / Math.max(1, roots.length)));
          const settled = await Promise.allSettled(
            roots.map((root) =>
              api.searchText({
                workspacePath: root.path,
                query: text,
                regex,
                caseSensitive,
                wholeWord,
                include: include.trim() ? include.trim() : null,
                exclude: exclude.trim() ? exclude.trim() : null,
                ignore,
                maxResults: roots.length > 1 ? perRoot : MAX_RESULTS,
              }),
            ),
          );
          if (requestRef.current !== requestId) return;
          const fulfilled = settled.filter(
            (item): item is PromiseFulfilledResult<SearchResult> => item.status === "fulfilled",
          );
          if (fulfilled.length === 0) {
            const failed = settled.find(
              (item): item is PromiseRejectedResult => item.status === "rejected",
            );
            throw failed?.reason ?? new Error("Search failed");
          }
          const allHits = fulfilled.flatMap((item) => item.value.hits);
          const hits = allHits.slice(0, MAX_RESULTS);
          setResult({
            hits,
            truncated: satisfiedTruncated(fulfilled.map((item) => item.value), allHits.length),
            filesScanned: fulfilled.reduce((total, item) => total + item.value.filesScanned, 0),
          });
          setError(null);
          setActiveIndex(0);
        } catch (failure) {
          if (requestRef.current !== requestId) return;
          setError(errorMessage(failure));
          setResult(null);
        } finally {
          if (requestRef.current === requestId) setPending(false);
        }
      })();
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, regex, caseSensitive, wholeWord, include, workspace?.path, rootsKey, ignoreKey, refreshToken, retryToken]);

  const groups = useMemo<HitGroup[]>(() => {
    const multiRoot = workspace?.kind === "workspace";
    const findRoot = (path: string) =>
      roots.find((root) => path === root.path || path.startsWith(root.path + "/")) ?? null;
    const map = new Map<string, { relPath: string; rootName: string; hits: SearchHit[] }>();
    for (const hit of result?.hits ?? []) {
      // Absolute paths key multi-root groups so equal relPaths in two roots do
      // not collapse into one file group.
      const key = multiRoot ? hit.path : hit.relPath;
      const root = multiRoot ? findRoot(hit.path) : null;
      const bucket = map.get(key);
      if (bucket) bucket.hits.push(hit);
      else map.set(key, { relPath: hit.relPath, rootName: root?.name ?? "", hits: [hit] });
    }
    const list = Array.from(map, ([key, value]) => ({
      key,
      relPath: value.relPath,
      rootName: value.rootName,
      hits: value.hits.slice().sort((a, b) => a.line - b.line || a.column - b.column),
    }));
    list.sort(
      (a, b) => a.rootName.localeCompare(b.rootName) || a.relPath.localeCompare(b.relPath),
    );
    return list;
  }, [result, roots, workspace]);

  const groupKeyForHit = useCallback(
    (hit: SearchHit) => (workspace?.kind === "workspace" ? hit.path : hit.relPath),
    [workspace],
  );

  const flatHits = useMemo(() => groups.flatMap((group) => group.hits), [groups]);

  // A primitive key for the collapsed set keeps effect dependencies stable
  // (same length, comparable values) across every render.
  const collapsedKey = useMemo(() => Array.from(collapsed).sort().join("\u0000"), [collapsed]);

  const groupStarts = useMemo(() => {
    let offset = 0;
    return groups.map((group) => {
      const start = offset;
      offset += group.hits.length;
      return start;
    });
  }, [groups]);

  const openHit = useCallback(
    (hit: SearchHit) => {
      useAppStore.getState().openFile(hit.path, {
        line: hit.line,
        workspaceId: useAppStore.getState().activeWorkspaceId ?? undefined,
      });
      const active = document.activeElement;
      if (active instanceof HTMLElement) active.blur();
    },
    [],
  );

  const expandGroup = useCallback((key: string) => {
    setCollapsed((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }, []);

  const moveActive = useCallback(
    (delta: number) => {
      if (flatHits.length === 0) return;
      const next = Math.min(flatHits.length - 1, Math.max(0, activeIndex + delta));
      setActiveIndex(next);
      const hit = flatHits[next];
      if (hit) expandGroup(groupKeyForHit(hit));
    },
    [activeIndex, expandGroup, flatHits, groupKeyForHit],
  );

  const clearQuery = useCallback(() => {
    setQuery("");
    setResult(null);
    setError(null);
    setPending(false);
    inputRef.current?.focus();
  }, []);

  const resetOptions = useCallback(() => {
    setCaseSensitive(false);
    setWholeWord(false);
    setRegex(false);
    setInclude("");
    setExclude("");
  }, []);

  const handleEscape = useCallback(() => {
    if (query) {
      clearQuery();
      return;
    }
    if (includeOpen || include || exclude) {
      setInclude("");
      setExclude("");
      setIncludeOpen(false);
      return;
    }
    useAppStore.getState().toggleSidebar();
  }, [query, includeOpen, include, exclude, clearQuery]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleEscape();
        return;
      }
      if (event.key === "Enter") {
        const hit = flatHits[activeIndex] ?? flatHits[0];
        if (hit) {
          event.preventDefault();
          openHit(hit);
        }
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveActive(1);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        moveActive(-1);
      }
    },
    [activeIndex, flatHits, handleEscape, moveActive, openHit],
  );

  const allGroupsCollapsed = groups.length > 0 && groups.every((group) => collapsed.has(group.key));
  const toggleAllGroups = () => {
    setCollapsed(allGroupsCollapsed ? new Set() : new Set(groups.map((group) => group.key)));
  };

  const toggleCollapsed = useCallback((key: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // Keep the keyboard cursor on a visible row: collapse moves it to the first
  // visible row instead of leaving it parked inside a hidden group.
  useEffect(() => {
    if (!result || flatHits.length === 0) return;
    const index = Math.min(activeIndex, flatHits.length - 1);
    const hit = flatHits[index];
    if (hit && collapsed.has(groupKeyForHit(hit))) {
      const firstVisible = flatHits.findIndex(
        (item) => !collapsed.has(groupKeyForHit(item)),
      );
      if (firstVisible >= 0) setActiveIndex(firstVisible);
      return;
    }
    const node = bodyRef.current?.querySelector<HTMLElement>('[data-hit-index="' + index + '"]');
    node?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, collapsedKey, flatHits, groupKeyForHit, result]);

  const filtersActive = caseSensitive || wholeWord || regex || Boolean(include.trim()) || Boolean(exclude.trim());
  const isRegexError = Boolean(error && error.toLowerCase().startsWith("invalid regular expression"));
  const hasResult = result !== null && result.hits.length > 0;
  const searching = Boolean(workspace) && Boolean(query.trim()) && !error && (pending || result === null);

  const renderPreview = (hit: SearchHit) => {
    const length = hit.preview.length;
    const start = Math.max(0, Math.min(length, hit.matchStart));
    const end = Math.max(start, Math.min(length, hit.matchEnd));
    if (end <= start) return <span>{hit.preview}</span>;
    return (
      <span>
        {hit.preview.slice(0, start)}
        <mark className="search-mark">{hit.preview.slice(start, end)}</mark>
        {hit.preview.slice(end)}
      </span>
    );
  };

  let body: ReactNode;
  if (!workspace) {
    body = (
      <EmptyState
        icon={FolderSearch}
        title={t("search.emptyWorkspace")}
        description={t("search.noWorkspaceHint")}
        action={
          <Button size="sm" variant="soft" onClick={() => void useAppStore.getState().addWorkspaceInteractive()}>
            {t("workspace.addFolder")}
          </Button>
        }
      />
    );
  } else if (!query.trim()) {
    body = (
      <div className="search-intro">
        <span className="search-intro__icon">
          <Search size={19} strokeWidth={1.6} />
        </span>
        <p className="search-intro__title">{t("search.hint")}</p>
        <p className="search-intro__desc">{t("search.noQueryHint")}</p>
        <div className="search-intro__suggestions">
          <span className="search-intro__label">{t("search.suggestions")}</span>
          {SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              className="search-suggestion"
              onClick={() => {
                setQuery(suggestion);
                inputRef.current?.focus();
              }}
            >
              {suggestion}
            </button>
          ))}
        </div>
      </div>
    );
  } else if (error) {
    body = (
      <EmptyState
        icon={AlertTriangle}
        title={isRegexError ? t("search.regexInvalid") : t("search.error")}
        description={<span className="search-error-detail">{error}</span>}
        action={
          <Button size="sm" variant="soft" onClick={() => setRetryToken((token) => token + 1)}>
            {t("common.retry")}
          </Button>
        }
      />
    );
  } else if (searching) {
    body = (
      <div className="search-loading" role="status" aria-live="polite">
        <Spinner size={16} />
        <span>{t("search.searching")}</span>
      </div>
    );
  } else if (result && result.hits.length === 0) {
    body = <EmptyState icon={SearchX} title={t("search.noResults")} description={t("search.noResultsHint")} />;
  } else if (result) {
    body = (
      <div className="search-results" aria-busy={pending}>
        <div className="search-summary-row" role="status" aria-live="polite">
          <span className="search-summary-count">{t("search.results", { n: result.hits.length, m: groups.length })}</span>
          <span className="search-summary-scanned">{t("search.filesScanned", { n: result.filesScanned })}</span>
          <IconButton
            size="sm"
            className="search-collapse-all"
            icon={allGroupsCollapsed ? ChevronsUpDown : ChevronsDownUp}
            label={allGroupsCollapsed ? t("search.expandAll") : t("search.collapseAll")}
            onClick={toggleAllGroups}
          />
        </div>
        {result.truncated ? (
          <div className="search-notice" role="status">
            <AlertTriangle size={12} strokeWidth={1.8} />
            <span>{t("search.truncated", { n: result.hits.length })}</span>
          </div>
        ) : null}
        <div className={clsx("search-groups", pending && "is-pending")}>
          {groups.map((group, groupIndex) => {
            const isCollapsed = collapsed.has(group.key);
            const dir = dirName(group.relPath);
            const showDir = dir !== group.relPath && dir !== "." && dir !== "";
            return (
              <section className="search-group" key={group.key}>
                <button
                  type="button"
                  className="search-group-head"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleCollapsed(group.key)}
                >
                  <span className="search-chevron">
                    {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  </span>
                  <FileTypeIcon
                    name={baseName(group.relPath)}
                    size={15}
                    className="search-file-icon"
                  />
                  <span className="search-file-name">{baseName(group.relPath)}</span>
                  {group.rootName ? (
                    <span className="search-file-root" title={group.rootName}>
                      {group.rootName}
                    </span>
                  ) : null}
                  {showDir ? <span className="search-file-dir">{dir}</span> : null}
                  <span className="search-file-count">{group.hits.length}</span>
                </button>
                {isCollapsed ? null : (
                  <div className="search-group-hits">
                    {group.hits.map((hit, hitIndex) => {
                      const flatIndex = groupStarts[groupIndex] + hitIndex;
                      return (
                        <button
                          key={hit.line + ":" + hit.column}
                          type="button"
                          data-hit-index={flatIndex}
                          className={clsx("search-hit", flatIndex === activeIndex && "is-active")}
                          title={t("search.openAtLine", { n: hit.line })}
                          onClick={() => openHit(hit)}
                          onMouseMove={() => setActiveIndex(flatIndex)}
                        >
                          <span className="search-hit-line">{hit.line}</span>
                          <span className="search-hit-text">{renderPreview(hit)}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    );
  } else {
    body = (
      <div className="search-loading" role="status" aria-live="polite">
        <Spinner size={16} />
        <span>{t("search.searching")}</span>
      </div>
    );
  }

  return (
    <aside className="search-panel" aria-label={t("search.title")}>
      <div className="search-head">
        <TextField
          ref={inputRef}
          className="search-input"
          icon={<Search size={14} />}
          placeholder={t("search.placeholder")}
          aria-label={t("search.placeholder")}
          value={query}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
          trailing={
            <>
              {pending ? <Spinner size={12} /> : null}
              {query ? (
                <IconButton
                  size="sm"
                  icon={X}
                  label={t("search.clear")}
                  onClick={clearQuery}
                />
              ) : null}
            </>
          }
        />
        <div className="search-toolbar">
          <IconButton
            size="sm"
            icon={CaseSensitive}
            label={t("search.caseSensitive")}
            active={caseSensitive}
            onClick={() => setCaseSensitive((value) => !value)}
          />
          <IconButton
            size="sm"
            icon={WholeWord}
            label={t("search.wholeWord")}
            active={wholeWord}
            onClick={() => setWholeWord((value) => !value)}
          />
          <IconButton
            size="sm"
            icon={Regex}
            label={t("search.regex")}
            active={regex}
            onClick={() => setRegex((value) => !value)}
          />
          <span className="search-toolbar-divider" aria-hidden="true" />
          <IconButton
            size="sm"
            icon={ListFilter}
            label={t("search.include")}
            active={includeOpen || Boolean(include.trim())}
            onClick={() => setIncludeOpen((value) => !value)}
          />
          {filtersActive ? (
            <button type="button" className="search-reset" onClick={resetOptions}>
              {t("search.clearFilters")}
            </button>
          ) : null}
        </div>
        {includeOpen ? (
          <>
            <TextField
              inputSize="sm"
              className="search-include"
              icon={<FolderSearch size={13} />}
              placeholder={t("search.includePlaceholder")}
              aria-label={t("search.include")}
              value={include}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setInclude(event.target.value)}
              onKeyDown={handleKeyDown}
              trailing={
                include ? (
                  <IconButton
                    size="sm"
                    icon={X}
                    label={t("search.clearInclude")}
                    onClick={() => {
                      setInclude("");
                      inputRef.current?.focus();
                    }}
                  />
                ) : null
              }
            />
            <TextField
              inputSize="sm"
              className="search-include search-exclude"
              icon={<Ban size={13} />}
              placeholder={t("search.excludePlaceholder")}
              aria-label={t("search.exclude")}
              value={exclude}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setExclude(event.target.value)}
              onKeyDown={handleKeyDown}
              trailing={
                exclude ? (
                  <IconButton
                    size="sm"
                    icon={X}
                    label={t("search.clearExclude")}
                    onClick={() => {
                      setExclude("");
                      inputRef.current?.focus();
                    }}
                  />
                ) : null
              }
            />
          </>
        ) : null}
        {workspace ? (
          <div className="search-scope" title={roots.map((root) => root.path).join(" | ") || workspace.path}>
            <FolderSearch size={11} strokeWidth={1.8} />
            <span className="search-scope-name">
              {isGroup
                ? t("search.scopeAllRoots", { count: roots.length })
                : t("search.scope", { name: workspace.name })}
            </span>
            {isGroup ? (
              <span className="search-scope-count">
                {t("workspace.foldersCount", { count: roots.length })}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="search-body" ref={bodyRef}>
        {body}
      </div>
      {hasResult ? (
        <div className="search-foot">
          <span className="search-foot-item">
            <Kbd keys="up" />
            <Kbd keys="down" />
            <span>{t("search.hintNavigate")}</span>
          </span>
          <span className="search-foot-item">
            <Kbd keys="enter" />
            <span>{t("search.hintOpen")}</span>
          </span>
          <span className="search-foot-item">
            <Kbd keys="escape" />
            <span>{t("search.hintClose")}</span>
          </span>
        </div>
      ) : null}
    </aside>
  );
}
