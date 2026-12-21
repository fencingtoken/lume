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
  ChevronRight,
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
import { compactHomePath } from "@/lib/path";
import { useLanguage, useT } from "@/i18n";
import type { GitBranch as GitBranchInfo, GitBranches, GitWorktree } from "@/types";
import { rootsOf, useAppStore } from "@/store/appStore";
import { Kbd } from "@/ui/Kbd";
import "./styles/compare.css";
import { LineIcon } from "@/ui/icon";
import {
  RECENT_LIMIT,
  readRecentBranches,
  recentRepoKey,
  rememberSwitch,
} from "./recentBranches";

/**
 * Title-bar branch switcher. The chip is the existing `.ws-branch-chip` button;
 * clicking it opens a portal popover with a search field, Recent / Local /
 * Remote sections and keyboard navigation (ArrowUp/Down, Enter, Escape).
 *
 * Multi-root groups show the branches of their first available git root and
 * say so in the popover — Lume does not merge branches across repositories.
 */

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

type Row =
  | { kind: "branch"; key: string; section: SectionKey; branch: GitBranchInfo }
  | { kind: "worktree"; key: string; worktree: GitWorktree };

const INITIAL_PLACEMENT: Placement = { left: 0, top: 0, ready: false };

type CheckoutProblem =
  | { kind: "dirty" }
  | { kind: "overwrite"; paths: string[] }
  | { kind: "worktree"; message: string }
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
  const addWorkspace = useAppStore((state) => state.addWorkspace);
  // Every git refresh (a watcher batch, a stage/commit, the refresh button)
  // bumps gitVersion; .git metadata changes also bump gitMetadataVersion. A
  // popover left open follows those counters so worktrees added, removed or
  // made dirty by another program appear without closing and reopening it.
  const gitVersion = useAppStore((state) => state.gitVersion);
  const gitMetadataVersion = useAppStore((state) => state.gitMetadataVersion);
  const versionKey = gitVersion + ":" + gitMetadataVersion;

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
  const [busyWorktree, setBusyWorktree] = useState<string | null>(null);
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
  // The version a request was started against. If a newer one arrives while
  // the request is in flight, the refresh effect below sees the difference
  // and fetches once more instead of trusting a payload that may be stale.
  const seenVersionRef = useRef("");

  const load = useCallback(
    async (includeRemote: boolean, options?: { silent?: boolean }) => {
      if (!rootPath) return;
      const silent = options?.silent === true;
      seenVersionRef.current = versionKey;
      const requestId = requestRef.current + 1;
      requestRef.current = requestId;
      if (includeRemote) {
        if (!silent) setRemoteLoading(true);
        setRemoteError(null);
      } else if (!silent) {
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
        setLoadError(null);
        setRecentNames(
          readRecentBranches(recentRepoKey(result.worktrees, rootPath), [
            rootPath,
            ...result.worktrees.map((worktree) => worktree.path),
          ]),
        );
        if (includeRemote) setRemoteLoaded(true);
      } catch (error) {
        if (requestRef.current !== requestId) return;
        if (includeRemote) {
          // Keep the local rows usable; the footer offers a retry. A silent
          // refresh just leaves the last good list in place.
          if (!silent) setRemoteError(errorText(error));
        } else if (!silent) {
          setData(null);
          setLoadError(errorText(error));
        }
      } finally {
        if (requestRef.current === requestId) {
          // A silent refresh can supersede a visible load; clearing both
          // spinners keeps the toggle from sticking busy.
          setLoading(false);
          setRemoteLoading(false);
        }
      }
    },
    [rootPath, versionKey],
  );

  const close = useCallback(() => {
    // Move focus back to the chip before the popover (and its focused row or
    // search field) unmounts, otherwise focus falls to the document body.
    chipRef.current?.focus({ preventScroll: true });
    setOpen(false);
    requestRef.current += 1;
  }, []);

  // Worktrees of this repository: only shown when a linked worktree exists,
  // so a plain single-checkout repo keeps the popover unchanged. A branch
  // checked out in another worktree maps to that worktree, so its row can
  // take the user there instead of failing with git's "already checked out".
  const worktrees = data?.worktrees ?? [];
  const hasWorktrees =
    worktrees.length > 1 || worktrees.some((worktree) => !worktree.isMain);
  const worktreeByBranch = useMemo(() => {
    const map = new Map<string, GitWorktree>();
    for (const worktree of data?.worktrees ?? []) {
      if (worktree.branch && !worktree.isCurrent) map.set(worktree.branch, worktree);
    }
    return map;
  }, [data]);

  // Recent branches belong to the repository, not one checkout: key them by
  // the main worktree path and fold the per-checkout lists older builds wrote.
  const repoKey = useMemo(() => recentRepoKey(data?.worktrees, rootPath), [data, rootPath]);
  const checkoutPaths = useMemo(
    () => [rootPath, ...(data?.worktrees ?? []).map((worktree) => worktree.path)],
    [data, rootPath],
  );

  const choose = useCallback(
    async (branch: GitBranchInfo) => {
      if (!workspace || !rootPath || busyBranch || busyWorktree) return;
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
        setRecentNames(rememberSwitch(repoKey ?? rootPath, previous, result.branch, checkoutPaths));
        setToast(t("branch.switched", { branch: result.branch }));
        close();
      } catch (error) {
        setCheckoutError(checkoutProblem(errorText(error)));
      } finally {
        setBusyBranch(null);
      }
    },
    [
      workspace,
      rootPath,
      busyBranch,
      busyWorktree,
      data,
      displayBranch,
      refreshGit,
      refreshWorkspace,
      t,
      close,
      repoKey,
      checkoutPaths,
    ],
  );

  /** Switch to another worktree: reuse its workspace, or open its folder as one. */
  const switchWorktree = useCallback(
    async (worktree: GitWorktree) => {
      if (busyBranch || busyWorktree) return;
      if (worktree.isCurrent) {
        close();
        return;
      }
      setBusyWorktree(worktree.path);
      setCheckoutError(null);
      try {
        const opened = await addWorkspace(worktree.path);
        if (!opened) {
          setCheckoutError({
            kind: "worktree",
            message: useAppStore.getState().workspaceError ?? "",
          });
          return;
        }
        setToast(t("branch.worktreeSwitched", { name: worktree.name }));
        close();
      } catch (error) {
        setCheckoutError({ kind: "worktree", message: errorText(error) });
      } finally {
        setBusyWorktree(null);
      }
    },
    [busyBranch, busyWorktree, addWorkspace, close, t],
  );

  /** A branch occupied by another worktree opens that worktree instead of
   *  attempting a checkout git would refuse. */
  const activateBranch = useCallback(
    (branch: GitBranchInfo) => {
      const occupied = branch.isRemote ? undefined : worktreeByBranch.get(branch.name);
      if (occupied) return switchWorktree(occupied);
      return choose(branch);
    },
    [worktreeByBranch, switchWorktree, choose],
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
    setRecentNames(readRecentBranches(repoKey ?? rootPath, checkoutPaths));
    setRemoteLoaded(false);
    setRemoteLoading(false);
    setRemoteError(null);
    setOpen(true);
    // Local branches only; remote refs load on demand from the popover footer.
    void load(false);
  }, [load, rootPath, repoKey, checkoutPaths]);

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

  // Worktrees are searchable too: name, branch or path. Kept separate from the
  // branch sections because they are navigation targets, not checkout targets.
  const worktreeRows = useMemo<Row[]>(() => {
    if (!hasWorktrees) return [];
    const needle = query.trim().toLowerCase();
    return worktrees
      .filter(
        (worktree) =>
          !needle ||
          worktree.name.toLowerCase().includes(needle) ||
          worktree.path.toLowerCase().includes(needle) ||
          (worktree.branch
            ? worktree.branch.toLowerCase().includes(needle)
            : t("git.detached").toLowerCase().includes(needle)),
      )
      .map((worktree) => ({
        kind: "worktree" as const,
        key: "worktree:" + worktree.path,
        worktree,
      }));
  }, [hasWorktrees, worktrees, query, t]);

  useEffect(() => {
    // A search that matches no local branch looks in the remote refs once, so
    // a remote-only name is found without hunting for the footer button. A
    // failed load is not retried here; the footer keeps its retry.
    if (!open || !query.trim() || !data || loading) return;
    if (remoteLoaded || remoteLoading || remoteError) return;
    if (data.remoteCount === 0 || localMatchCount > 0 || worktreeRows.length > 0) return;
    void load(true);
  }, [open, query, data, loading, remoteLoaded, remoteLoading, remoteError, localMatchCount, worktreeRows.length, load]);

  const rows = useMemo<Row[]>(
    () => [
      ...worktreeRows,
      ...sections.flatMap((section) =>
        section.branches.map((branch) => ({
          kind: "branch" as const,
          key: section.key + ":" + branch.fullName,
          section: section.key,
          branch,
        })),
      ),
    ],
    [worktreeRows, sections],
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
    setRecentNames(readRecentBranches(rootPath));
  }, [rootPath]);

  useEffect(() => {
    // An open popover follows the repository while it stays open: a worktree
    // added, removed, or given uncommitted changes by another program (the
    // watcher refreshes git) is reflected in place, without closing the
    // popover. The start of a load records the version it answers, so opening
    // the popover (which already loads) and remote-only reloads never fetch
    // twice for the same version.
    if (!open || seenVersionRef.current === versionKey) return;
    // Keep the rows and focus where they are: a background refresh is silent.
    // Remote rows that were already expanded stay expanded; a remote load in
    // flight is restarted as a remote load so its intent is not dropped.
    void load(remoteLoaded || remoteLoading, { silent: true });
  }, [open, versionKey, remoteLoaded, remoteLoading, load]);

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
        if (row.kind === "worktree") {
          void switchWorktree(row.worktree);
        } else if (event.altKey) {
          // ⌥↵ compares instead of switching.
          compareWith(row.branch);
        } else {
          void activateBranch(row.branch);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, rows, activeIndex, switchWorktree, activateBranch, compareWith, close]);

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
                  placeholder={t(hasWorktrees ? "branch.searchWorktrees" : "branch.search")}
                  aria-label={t(hasWorktrees ? "branch.searchWorktrees" : "branch.search")}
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
                  <>
                  {worktreeRows.length > 0 ? (
                    <div
                      className="branch-pop__section"
                      role="group"
                      aria-label={t("branch.worktrees")}
                      data-branch-worktree-section
                    >
                      <div className="branch-pop__section-title">
                        <span>{t("branch.worktrees")}</span>
                        <span className="branch-pop__section-count">{worktreeRows.length}</span>
                      </div>
                      {worktreeRows.map((row, rowIndex) => {
                        if (row.kind !== "worktree") return null;
                        const worktree = row.worktree;
                        const index = rowIndex;
                        return (
                          <div
                            key={row.key}
                            className={clsx("branch-row-wrap", index === activeIndex && "is-active")}
                          >
                            <button
                              id={"branch-row-" + index}
                              type="button"
                              role="option"
                              aria-selected={worktree.isCurrent}
                              data-branch-worktree={worktree.path}
                              data-branch-worktree-name={worktree.name}
                              data-branch-section="worktrees"
                              data-branch-current={worktree.isCurrent ? "true" : undefined}
                              data-branch-worktree-main={worktree.isMain ? "true" : undefined}
                              data-branch-worktree-dirty={worktree.dirty ? "true" : undefined}
                              className={clsx(
                                "branch-row",
                                "branch-row--worktree",
                                worktree.isCurrent && "is-current",
                                index === activeIndex && "is-active",
                                busyWorktree === worktree.path && "is-busy",
                              )}
                              title={worktree.path}
                              disabled={Boolean(busyWorktree)}
                              onMouseEnter={() => setActiveIndex(index)}
                              onClick={() => void switchWorktree(worktree)}
                            >
                              <span className="branch-row__icon" aria-hidden>
                                <LineIcon icon={FolderGit2} size={12} />
                              </span>
                              <span className="branch-row__text">
                                <span className="branch-row__name">
                                  <span className="branch-row__label">{worktree.name}</span>
                                  {worktree.dirty ? (
                                    <span
                                      className="branch-row__dirty"
                                      data-branch-worktree-dirty-dot
                                      title={t("branch.worktreeDirty")}
                                    />
                                  ) : null}
                                  {worktree.isCurrent ? (
                                    <span className="branch-row__current">{t("branch.current")}</span>
                                  ) : null}
                                </span>
                                <span className="branch-row__meta">
                                  {worktree.branch ?? t("git.detached")}
                                  <span aria-hidden>·</span>
                                  <span className="branch-row__path">
                                    {compactHomePath(worktree.path)}
                                  </span>
                                </span>
                              </span>
                              <span className="branch-row__check" aria-hidden>
                                {busyWorktree === worktree.path ? (
                                  <LineIcon icon={LoaderCircle} size={12} className="branch-pop__spinner" />
                                ) : worktree.isCurrent ? (
                                  <LineIcon icon={Check} size={14} />
                                ) : (
                                  <LineIcon icon={ChevronRight} size={12} />
                                )}
                              </span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}{" "}
                  {sections.map((section, sectionIndex) => {
                    // Rows are flattened in section order, so a section's rows
                    // start after all previous sections. Filtering and indexOf
                    // per row was O(n^2) on every hover over large remote lists.
                    const offset =
                      worktreeRows.length +
                      sections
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
                          if (row.kind !== "branch") return null;
                          const index = offset + rowIndex;
                          const branch = row.branch;
                          const occupied = branch.isRemote
                            ? undefined
                            : worktreeByBranch.get(branch.name);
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
                              data-branch-worktree-occupied={
                                occupied ? occupied.name : undefined
                              }
                              className={clsx(
                                "branch-row",
                                branch.isCurrent && "is-current",
                                occupied && "is-worktree-occupied",
                                index === activeIndex && "is-active",
                                busyBranch === branch.name && "is-busy",
                              )}
                              title={
                                occupied
                                  ? t("branch.openWorktreeHint", { path: occupied.path })
                                  : branch.fullName
                              }
                              disabled={Boolean(busyBranch || busyWorktree)}
                              onMouseEnter={() => setActiveIndex(index)}
                              onClick={() => void activateBranch(branch)}
                            >
                              <span className="branch-row__icon" aria-hidden>
                                {branch.isRemote ? (
                                  <LineIcon icon={Cloud} size={12} />
                                ) : occupied ? (
                                  <LineIcon icon={FolderGit2} size={12} />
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
                                  {occupied
                                    ? t("branch.openWorktree", { name: occupied.name })
                                    : branch.isRemote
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
                                ) : occupied ? (
                                  <LineIcon icon={ChevronRight} size={12} />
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
                                disabled={Boolean(busyBranch || busyWorktree)}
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
                  })}
                  </>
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
                    ) : checkoutError.kind === "worktree" ? (
                      t("branch.worktreeFailed") +
                      (checkoutError.message ? " — " + checkoutError.message : "")
                    ) : (
                      t("branch.checkoutFailed") + " — " + checkoutError.message
                    )}
                    {checkoutError.kind === "dirty" || checkoutError.kind === "overwrite" ? (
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
