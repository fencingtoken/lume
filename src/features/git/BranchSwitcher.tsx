import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Cloud,
  FolderGit2,
  GitBranch,
  GitPullRequestArrow,
  LoaderCircle,
  Search,
  TriangleAlert,
} from "lucide-react";
import { api } from "@/lib/ipc";
import { formatTime } from "@/lib/format";
import { useLanguage, useT } from "@/i18n";
import type { GitBranch as GitBranchInfo, GitBranches } from "@/types";
import { rootsOf, useAppStore } from "@/store/appStore";
import { Kbd } from "@/ui/Kbd";
import "./styles/compare.css";
import { LineIcon } from "@/ui/icon";

/**
 * Title-bar branch switcher. The chip is the existing `.ws-branch-chip` button;
 * clicking it opens a portal popover with a search field, Recent / Local /
 * Remote sections and keyboard navigation (ArrowUp/Down, Enter, Escape).
 *
 * Multi-root groups show the branches of their first available git root and
 * say so in the popover — Lume does not merge branches across repositories.
 */

// Per repository: { [repoPath]: branch names, most recent first }. v1 was one
// list shared by every repository and is ignored.
const RECENT_KEY = "lume.git.recentBranches.v2";
const RECENT_LIMIT = 5;
const RECENT_REPOS_LIMIT = 50;
// Paths listed inline when a checkout would overwrite untracked files.
const OVERWRITE_LIST_LIMIT = 4;
const POPOVER_GAP = 6;
const VIEWPORT_MARGIN = 10;

type SectionKey = "recent" | "local" | "remote";

interface Placement {
  left: number;
  top: number;
  ready: boolean;
}

interface Row {
  key: string;
  section: SectionKey;
  branch: GitBranchInfo;
}

const INITIAL_PLACEMENT: Placement = { left: 0, top: 0, ready: false };

type RecentStore = Record<string, string[]>;

function readRecentStore(): RecentStore {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(RECENT_KEY) : null;
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const store: RecentStore = {};
    for (const [repo, names] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(names)) continue;
      store[repo] = names
        .filter((item): item is string => typeof item === "string")
        .slice(0, RECENT_LIMIT + 1);
    }
    return store;
  } catch {
    return {};
  }
}

function readRecentBranches(repo: string | null): string[] {
  return repo ? readRecentStore()[repo] ?? [] : [];
}

/**
 * Remember a switch from `previous` to `next` in this repository. Both are
 * kept so the branch the user just left is one click away (like `git switch -`);
 * the popover hides whichever one is current.
 */
function rememberSwitch(repo: string, previous: string | null, next: string): string[] {
  const head = previous && previous !== next ? [next, previous] : [next];
  const names = [
    ...head,
    ...readRecentBranches(repo).filter((name) => !head.includes(name)),
  ].slice(0, RECENT_LIMIT + 1);
  try {
    const store = readRecentStore();
    delete store[repo];
    // Most recently used repository last; drop the oldest beyond the cap.
    const entries = [...Object.entries(store), [repo, names] as const].slice(-RECENT_REPOS_LIMIT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // A broken storage must never break branch switching.
  }
  return names;
}

type CheckoutProblem =
  | { kind: "dirty" }
  | { kind: "overwrite"; paths: string[] }
  | { kind: "other"; message: string };

/** Map the Rust error tags (DIRTY: / OVERWRITE:) to something the popover can explain. */
function checkoutProblem(message: string): CheckoutProblem {
  if (message.startsWith("DIRTY")) return { kind: "dirty" };
  if (message.startsWith("OVERWRITE:")) {
    const paths = message
      .slice("OVERWRITE:".length)
      .split("\n")
      .map((path) => path.trim())
      .filter(Boolean);
    return { kind: "overwrite", paths };
  }
  return { kind: "other", message };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? "");
}

export function BranchSwitcher() {
  const t = useT();
  const language = useLanguage();

  const workspace = useAppStore(
    (state) =>
      state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );
  const gitInfo = useAppStore((state) =>
    state.activeWorkspaceId ? state.gitInfo[state.activeWorkspaceId] ?? null : null,
  );
  const rootGitInfo = useAppStore((state) => state.rootGitInfo);
  const refreshGit = useAppStore((state) => state.refreshGit);
  const refreshWorkspace = useAppStore((state) => state.refreshWorkspace);
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  const openRangeCompare = useAppStore((state) => state.openRangeCompare);

  const roots = useMemo(() => (workspace ? rootsOf(workspace) : []), [workspace]);
  const primaryRoot = useMemo(
    () => roots.find((root) => root.isGit && root.available !== false) ?? null,
    [roots],
  );
  const primaryRootInfo = primaryRoot ? rootGitInfo[primaryRoot.id] ?? null : null;
  const info = gitInfo ?? primaryRootInfo;
  const displayBranch =
    info?.branch ?? primaryRoot?.gitBranch ?? workspace?.gitBranch ?? null;
  const ahead = info?.ahead ?? 0;
  const behind = info?.behind ?? 0;
  const rootPath = primaryRoot?.path ?? null;
  const multiRoot = roots.length > 1;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [data, setData] = useState<GitBranches | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Remote refs are lazy: the popover opens with local branches only and loads
  // the remote rows only when the user asks for them.
  const [remoteLoaded, setRemoteLoaded] = useState(false);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [checkoutError, setCheckoutError] = useState<CheckoutProblem | null>(null);
  const [busyBranch, setBusyBranch] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [placement, setPlacement] = useState<Placement>(INITIAL_PLACEMENT);
  const [recentNames, setRecentNames] = useState<string[]>(() => readRecentBranches(rootPath));
  const [toast, setToast] = useState<string | null>(null);

  const chipRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const requestRef = useRef(0);
  const keyboardNavRef = useRef(false);

  const load = useCallback(
    async (includeRemote: boolean) => {
      if (!rootPath) return;
      const requestId = requestRef.current + 1;
      requestRef.current = requestId;
      if (includeRemote) {
        setRemoteLoading(true);
        setRemoteError(null);
      } else {
        // A fresh local-only payload must not keep rendering stale remote rows.
        setLoading(true);
        setLoadError(null);
        setRemoteLoaded(false);
        setRemoteLoading(false);
        setRemoteError(null);
      }
      try {
        const result = await api.gitBranches(rootPath, includeRemote);
        if (requestRef.current !== requestId) return;
        setData(result);
        if (includeRemote) setRemoteLoaded(true);
      } catch (error) {
        if (requestRef.current !== requestId) return;
        if (includeRemote) {
          // Keep the local rows usable; the footer offers a retry.
          setRemoteError(errorText(error));
        } else {
          setData(null);
          setLoadError(errorText(error));
        }
      } finally {
        if (requestRef.current === requestId) {
          if (includeRemote) setRemoteLoading(false);
          else setLoading(false);
        }
      }
    },
    [rootPath],
  );

  const close = useCallback(() => {
    // Move focus back to the chip before the popover (and its focused row or
    // search field) unmounts, otherwise focus falls to the document body.
    chipRef.current?.focus({ preventScroll: true });
    setOpen(false);
    requestRef.current += 1;
  }, []);

  const choose = useCallback(
    async (branch: GitBranchInfo) => {
      if (!workspace || !rootPath || busyBranch) return;
      if (branch.isCurrent) {
        close();
        return;
      }
      setBusyBranch(branch.name);
      setCheckoutError(null);
      try {
        const previous = data?.current ?? displayBranch;
        const result = await api.gitCheckout(rootPath, branch.name);
        await refreshGit(workspace.id);
        refreshWorkspace();
        setRecentNames(rememberSwitch(rootPath, previous, result.branch));
        setToast(t("branch.switched", { branch: result.branch }));
        close();
      } catch (error) {
        setCheckoutError(checkoutProblem(errorText(error)));
      } finally {
        setBusyBranch(null);
      }
    },
    [workspace, rootPath, busyBranch, data, displayBranch, refreshGit, refreshWorkspace, t, close],
  );

  /**
   * "What does my branch change relative to that one": base = the chosen
   * branch, head = the current branch, merge-base mode (git diff base...HEAD).
   */
  const compareWith = useCallback(
    (branch: GitBranchInfo) => {
      if (!workspace || !rootPath || branch.isCurrent) return;
      const current = data?.current ?? displayBranch;
      close();
      openRangeCompare({
        workspaceId: workspace.id,
        rootPath,
        base: branch.name,
        head: current ?? "HEAD",
        mode: "mergeBase",
      });
    },
    [workspace, rootPath, data, displayBranch, close, openRangeCompare],
  );

  /** The way out of a refused checkout: show the changes in the Git panel. */
  const reviewChanges = useCallback(() => {
    close();
    setSidebarView("git");
  }, [close, setSidebarView]);

  const openPopover = useCallback(() => {
    setQuery("");
    setCheckoutError(null);
    setActiveIndex(0);
    setPlacement(INITIAL_PLACEMENT);
    setRecentNames(readRecentBranches(rootPath));
    setRemoteLoaded(false);
    setRemoteLoading(false);
    setRemoteError(null);
    setOpen(true);
    // Local branches only; remote refs load on demand from the popover footer.
    void load(false);
  }, [load, rootPath]);

  const toggle = useCallback(() => {
    if (open) close();
    else openPopover();
  }, [open, close, openPopover]);

  /** Group the branch list into the three popover sections (search aware). */
  const sections = useMemo(() => {
    const branches = data?.branches ?? [];
    const needle = query.trim().toLowerCase();
    const matches = (branch: GitBranchInfo): boolean =>
      !needle ||
      branch.name.toLowerCase().includes(needle) ||
      (branch.upstream ?? "").toLowerCase().includes(needle);
    const byRecency = (a: GitBranchInfo, b: GitBranchInfo): number =>
      Number(b.isCurrent) - Number(a.isCurrent) ||
      b.lastCommitTime - a.lastCommitTime ||
      a.name.localeCompare(b.name);

    const local = branches.filter((branch) => !branch.isRemote && matches(branch)).sort(byRecency);
    // Only render remote rows once they have actually been requested; the
    // cached list may still hold them while a new local-only payload arrives.
    const remote = remoteLoaded
      ? branches.filter((branch) => branch.isRemote && matches(branch)).sort(byRecency)
      : [];

    // Only branches this repository was really switched to or from, minus the
    // current one. No made-up fallback: on a first run the section is absent
    // instead of repeating the top of Local. While searching, Local already
    // holds every match, so Recent would only list them twice.
    const recent: GitBranchInfo[] = [];
    if (!needle) {
      for (const name of recentNames) {
        // displayBranch tracks HEAD right after a switch, while the reopened
        // popover may still render the previous payload for a moment.
        if (name === displayBranch) continue;
        const found = local.find((branch) => branch.name === name && !branch.isCurrent);
        if (found && !recent.some((branch) => branch.name === found.name)) recent.push(found);
        if (recent.length >= RECENT_LIMIT) break;
      }
    }

    return [
      { key: "recent" as const, label: t("branch.recent"), branches: recent },
      { key: "local" as const, label: t("branch.local"), branches: local },
      { key: "remote" as const, label: t("branch.remote"), branches: remote },
    ].filter((section) => section.branches.length > 0);
  }, [data, query, recentNames, remoteLoaded, displayBranch, t]);

  const localMatchCount = sections.find((section) => section.key === "local")?.branches.length ?? 0;

  useEffect(() => {
    // A search that matches no local branch looks in the remote refs once, so
    // a remote-only name is found without hunting for the footer button. A
    // failed load is not retried here; the footer keeps its retry.
    if (!open || !query.trim() || !data || loading) return;
    if (remoteLoaded || remoteLoading || remoteError) return;
    if (data.remoteCount === 0 || localMatchCount > 0) return;
    void load(true);
  }, [open, query, data, loading, remoteLoaded, remoteLoading, remoteError, localMatchCount, load]);

  const rows = useMemo<Row[]>(
    () =>
      sections.flatMap((section) =>
        section.branches.map((branch) => ({
          key: section.key + ":" + branch.fullName,
          section: section.key,
          branch,
        })),
      ),
    [sections],
  );

  useEffect(() => {
    if (activeIndex >= rows.length) setActiveIndex(Math.max(0, rows.length - 1));
  }, [rows.length, activeIndex]);

  useEffect(() => {
    // Keep the keyboard-selected row visible while arrowing through a long
    // list. Hover also moves the active row, but must not scroll under the mouse.
    if (!open || !keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    listRef.current
      ?.querySelector<HTMLElement>("#branch-row-" + activeIndex)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  useEffect(() => {
    // Branches belong to one repository: after a workspace switch the cached
    // rows (and a pending reply) must not be offered for checkout in another.
    requestRef.current += 1;
    setData(null);
    setLoading(false);
    setRemoteLoading(false);
    setOpen(false);
  }, [rootPath]);

  const measure = useCallback(() => {
    const chip = chipRef.current;
    const popover = popRef.current;
    if (!chip || !popover) return;
    const chipRect = chip.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(chipRect.left, window.innerWidth - popRect.width - VIEWPORT_MARGIN),
    );
    let top = chipRect.bottom + POPOVER_GAP;
    if (top + popRect.height > window.innerHeight - VIEWPORT_MARGIN) {
      top = Math.max(VIEWPORT_MARGIN, chipRect.top - popRect.height - POPOVER_GAP);
    }
    setPlacement({ left, top, ready: true });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(INITIAL_PLACEMENT);
      return;
    }
    measure();
  }, [open, measure, rows.length, loading, loadError, remoteLoading, remoteLoaded, remoteError]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, measure]);

  useLayoutEffect(() => {
    // The popover is visibility:hidden until it has been measured; focusing a
    // hidden input is a no-op, so wait for the first placement pass.
    if (!open || !placement.ready) return;
    searchRef.current?.focus({ preventScroll: true });
  }, [open, placement.ready]);

  useEffect(() => {
    // The footer toggle unmounts once the remote rows exist; hand keyboard
    // focus back to the search field instead of dropping it on the body.
    if (!open || !remoteLoaded) return;
    const active = document.activeElement;
    if (!popRef.current?.contains(active) || active === document.body) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [open, remoteLoaded]);

  useEffect(() => {
    // After a lazy load, bring the freshly revealed Remote section into view
    // instead of leaving the list at its previous scroll offset.
    if (!open || !remoteLoaded) return;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [open, remoteLoaded]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (popRef.current?.contains(target) || chipRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onBlur = () => setOpen(false);
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      // Let the lazy-remote footer button and the "review changes" action
      // handle their own Enter/Space.
      if (
        (event.target as HTMLElement | null)?.closest(
          "[data-branch-remote-toggle], [data-branch-review-changes], [data-branch-compare]",
        )
      ) {
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (rows.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        keyboardNavRef.current = true;
        setActiveIndex((index) => (index + delta + rows.length) % rows.length);
        return;
      }
      if (event.key === "Enter") {
        const row = rows[activeIndex];
        if (!row) return;
        event.preventDefault();
        event.stopPropagation();
        // ⌥↵ compares instead of switching.
        if (event.altKey) compareWith(row.branch);
        else void choose(row.branch);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, rows, activeIndex, choose, compareWith, close]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(timer);
  }, [toast]);

  if (!displayBranch) return null;

  return (
    <>
      <button
        ref={chipRef}
        type="button"
        className={clsx("ws-branch-chip", open && "is-open")}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("branch.switch")}
        title={displayBranch + " · " + t("branch.switch")}
        onClick={toggle}
      >
        <LineIcon icon={GitBranch} size={12} />
        <span className="ws-branch-chip__name">{displayBranch}</span>
        {ahead > 0 ? (
          <span className="ws-branch-chip__count" title={t("git.ahead", { n: ahead })}>
            <LineIcon icon={ArrowUp} size={10} />
            {ahead}
          </span>
        ) : null}
        {behind > 0 ? (
          <span className="ws-branch-chip__count" title={t("git.behind", { n: behind })}>
            <LineIcon icon={ArrowDown} size={10} />
            {behind}
          </span>
        ) : null}
        <LineIcon icon={ChevronDown} size={10} className="ws-branch-chip__chevron" />
      </button>

      {open
        ? createPortal(
            <div
              ref={popRef}
              className="branch-pop"
              role="dialog"
              aria-modal="false"
              aria-label={t("branch.switch")}
              style={{
                left: placement.left,
                top: placement.top,
                visibility: placement.ready ? undefined : "hidden",
              }}
            >
              <div className={clsx("branch-pop__search", loading && "is-loading")}>
                <LineIcon icon={Search} size={14} />
                <input
                  ref={searchRef}
                  className="branch-pop__input"
                  role="combobox"
                  aria-expanded={true}
                  aria-controls="branch-pop-list"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    rows[activeIndex] ? "branch-row-" + activeIndex : undefined
                  }
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIndex(0);
                  }}
                  placeholder={t("branch.search")}
                  aria-label={t("branch.search")}
                  spellCheck={false}
                  autoComplete="off"
                />
                {loading ? (
                  <LineIcon icon={LoaderCircle} size={14} className="branch-pop__spinner" aria-hidden />
                ) : null}
              </div>

              {multiRoot && primaryRoot ? (
                <div className="branch-pop__root" title={primaryRoot.path}>
                  <LineIcon icon={FolderGit2} size={10} />
                  <span>{t("branch.rootHint", { root: primaryRoot.name })}</span>
                </div>
              ) : null}

              <div
                ref={listRef}
                id="branch-pop-list"
                className="branch-pop__list"
                role="listbox"
                aria-label={t("branch.local") + " / " + t("branch.remote")}
              >
                {loadError ? (
                  <div className="branch-pop__state branch-pop__state--error" role="alert">
                    <LineIcon icon={TriangleAlert} size={14} />
                    <span>{t("branch.loadFailed")}</span>
                    <button
                      type="button"
                      className="branch-pop__retry"
                      onClick={() => void load(false)}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                ) : loading && !data ? (
                  <div className="branch-pop__state">{t("common.loading")}</div>
                ) : rows.length === 0 ? (
                  <div className="branch-pop__state" data-branch-empty>
                    {!query.trim()
                      ? t("branch.none")
                      : remoteLoading
                        ? t("branch.searchingRemote")
                        : t("branch.noMatches")}
                  </div>
                ) : (
                  sections.map((section, sectionIndex) => {
                    // Rows are flattened in section order, so a section's rows
                    // start after all previous sections. Filtering and indexOf
                    // per row was O(n^2) on every hover over large remote lists.
                    const offset = sections
                      .slice(0, sectionIndex)
                      .reduce((total, previous) => total + previous.branches.length, 0);
                    const sectionRows = rows.slice(offset, offset + section.branches.length);
                    return (
                      <div
                        key={section.key}
                        className="branch-pop__section"
                        role="group"
                        aria-label={section.label}
                      >
                        <div className="branch-pop__section-title">
                          <span>{section.label}</span>
                          <span className="branch-pop__section-count">
                            {section.branches.length}
                          </span>
                        </div>
                        {sectionRows.map((row, rowIndex) => {
                          const index = offset + rowIndex;
                          const branch = row.branch;
                          return (
                            <div
                              key={row.key}
                              className={clsx("branch-row-wrap", index === activeIndex && "is-active")}
                            >
                            <button
                              id={"branch-row-" + index}
                              type="button"
                              role="option"
                              aria-selected={branch.isCurrent}
                              data-branch-name={branch.name}
                              data-branch-section={section.key}
                              data-branch-remote={branch.isRemote ? "true" : undefined}
                              data-branch-current={branch.isCurrent ? "true" : undefined}
                              className={clsx(
                                "branch-row",
                                branch.isCurrent && "is-current",
                                index === activeIndex && "is-active",
                                busyBranch === branch.name && "is-busy",
                              )}
                              title={branch.fullName}
                              disabled={Boolean(busyBranch)}
                              onMouseEnter={() => setActiveIndex(index)}
                              onClick={() => void choose(branch)}
                            >
                              <span className="branch-row__icon" aria-hidden>
                                {branch.isRemote ? (
                                  <LineIcon icon={Cloud} size={12} />
                                ) : (
                                  <LineIcon icon={GitBranch} size={12} />
                                )}
                              </span>
                              <span className="branch-row__text">
                                <span className="branch-row__name">
                                  <span className="branch-row__label">{branch.name}</span>
                                  {branch.isCurrent ? (
                                    <span className="branch-row__current">
                                      {t("branch.current")}
                                    </span>
                                  ) : null}
                                </span>
                                <span className="branch-row__meta">
                                  {branch.isRemote
                                    ? t("branch.remote")
                                    : branch.upstream ?? t("branch.noUpstream")}
                                  <span aria-hidden>·</span>
                                  <span className="branch-row__time">
                                    {formatTime(branch.lastCommitTime, language)}
                                  </span>
                                </span>
                              </span>
                              <span className="branch-row__counts" aria-hidden>
                                {branch.ahead > 0 ? (
                                  <span className="branch-row__count">
                                    <LineIcon icon={ArrowUp} size={10} />
                                    {branch.ahead}
                                  </span>
                                ) : null}
                                {branch.behind > 0 ? (
                                  <span className="branch-row__count">
                                    <LineIcon icon={ArrowDown} size={10} />
                                    {branch.behind}
                                  </span>
                                ) : null}
                              </span>
                              <span className="branch-row__check" aria-hidden>
                                {busyBranch === branch.name ? (
                                  <LineIcon icon={LoaderCircle} size={12} className="branch-pop__spinner" />
                                ) : branch.isCurrent ? (
                                  <LineIcon icon={Check} size={14} />
                                ) : null}
                              </span>
                            </button>
                            {branch.isCurrent ? null : (
                              <button
                                type="button"
                                className="branch-row__compare"
                                data-branch-compare={branch.name}
                                aria-label={t("git.range.compareWithCurrent") + " · " + branch.name}
                                title={t("git.range.compareWithCurrentHint", {
                                  current: data?.current ?? displayBranch ?? "HEAD",
                                  branch: branch.name,
                                })}
                                disabled={Boolean(busyBranch)}
                                onMouseEnter={() => setActiveIndex(index)}
                                onClick={() => compareWith(branch)}
                              >
                                <LineIcon icon={GitPullRequestArrow} size={12} />
                              </button>
                            )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })
                )}
              </div>

              {!loadError && !remoteLoaded && (data?.remoteCount ?? 0) > 0 ? (
                <>
                  <button
                    type="button"
                    className={clsx("branch-pop__remote", remoteError && "is-error")}
                    data-branch-remote-toggle
                    data-branch-remote-count={data?.remoteCount ?? 0}
                    data-branch-remote-loading={remoteLoading ? "true" : undefined}
                    disabled={remoteLoading}
                    aria-label={t("branch.remoteBranches", { n: data?.remoteCount ?? 0 })}
                    onClick={() => void load(true)}
                  >
                    {remoteLoading ? (
                      <LineIcon icon={LoaderCircle} size={14} className="branch-pop__spinner" aria-hidden />
                    ) : (
                      <LineIcon icon={Cloud} size={14} aria-hidden />
                    )}
                    <span className="branch-pop__remote-label">
                      {t("branch.remoteBranches", { n: data?.remoteCount ?? 0 })}
                    </span>
                  </button>
                  {remoteError ? (
                    <div className="branch-pop__error" role="alert" data-branch-remote-error>
                      <LineIcon icon={TriangleAlert} size={12} />
                      <span>{t("branch.loadFailed")}</span>
                    </div>
                  ) : null}
                </>
              ) : null}

              {checkoutError ? (
                <div
                  className="branch-pop__error"
                  role="alert"
                  data-branch-error={checkoutError.kind}
                >
                  <LineIcon icon={TriangleAlert} size={12} />
                  <span className="branch-pop__error-text">
                    {checkoutError.kind === "dirty" ? (
                      t("branch.dirty")
                    ) : checkoutError.kind === "overwrite" ? (
                      <>
                        {t("branch.overwrite", { n: checkoutError.paths.length })}
                        <span className="branch-pop__error-paths" data-branch-error-paths>
                          {checkoutError.paths
                            .slice(0, OVERWRITE_LIST_LIMIT)
                            .join(language === "zh" ? "、" : ", ")}
                          {checkoutError.paths.length > OVERWRITE_LIST_LIMIT
                            ? " " + t("branch.overwriteMore", {
                                n: checkoutError.paths.length - OVERWRITE_LIST_LIMIT,
                              })
                            : null}
                        </span>
                      </>
                    ) : (
                      t("branch.checkoutFailed") + " — " + checkoutError.message
                    )}
                    {checkoutError.kind !== "other" ? (
                      <button
                        type="button"
                        className="branch-pop__error-action"
                        data-branch-review-changes
                        onClick={reviewChanges}
                      >
                        {t("branch.reviewChanges")}
                      </button>
                    ) : null}
                  </span>
                </div>
              ) : null}

              <div className="branch-pop__hint">
                <span className="branch-pop__hint-item">
                  <Kbd keys="up" />
                  <Kbd keys="down" />
                  {t("branch.navHint")}
                </span>
                <span className="branch-pop__hint-item">
                  <Kbd keys="enter" />
                  {t("branch.openHint")}
                </span>
                <span className="branch-pop__hint-item">
                  <Kbd keys="alt+enter" />
                  {t("branch.compareHint")}
                </span>
                <span className="branch-pop__hint-item">
                  <Kbd keys="escape" />
                  {t("common.close")}
                </span>
              </div>
            </div>,
            document.body,
          )
        : null}

      {toast
        ? createPortal(
            <div className="branch-toast" role="status" data-branch-toast>
              <LineIcon icon={Check} size={14} />
              <span>{toast}</span>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
