import type { GitBlameState, Tab, Workspace } from "@/types";
import { api } from "@/lib/ipc";
import { translate, type TKey } from "@/i18n";
import { relativePath } from "@/lib/path";
import { useAppStore } from "@/store/appStore";
import { rootsOf } from "@/store/workspaceRoots";
import type { BlameHost, BlameSource, BlameStatus } from "./controller";
import type { BlameLabels } from "./state";

/** Why a tab cannot show annotations (toolbar tooltip), or null when it can. */
export type BlameReason = GitBlameState | "outside" | "error";

export function blameLabels(language: "zh" | "en"): BlameLabels {
  const t = (key: TKey) => translate(language, key);
  return {
    uncommitted: t("blame.uncommitted"),
    unsaved: t("blame.unsaved"),
    openCommit: t("blame.openCommit"),
    showBefore: t("blame.showBefore"),
    uncommittedCard: t("blame.uncommittedCard"),
    unsavedCard: t("blame.unsavedCard"),
    loading: t("blame.loading"),
    gutterLabel: t("blame.gutter"),
  };
}

export function blameReasonKey(reason: BlameReason): TKey {
  return ("blame.reason." + (reason === "ok" || reason === "cancelled" ? "error" : reason)) as TKey;
}

/** Folder root that owns path, when the workspace has one. */
function rootOf(workspace: Workspace, path: string) {
  let best: ReturnType<typeof rootsOf>[number] | null = null;
  for (const root of rootsOf(workspace)) {
    if (path === root.path || path.startsWith(root.path + "/")) {
      if (!best || root.path.length > best.path.length) best = root;
    }
  }
  return best;
}

/**
 * Source of a tab's annotations, or the reason it has none. Decided from
 * store state only (no IPC), so the toolbar button can be disabled at once.
 */
export function blameSourceFor(
  tab: Tab,
  workspace: Workspace,
): { source: BlameSource; reason: null } | { source: null; reason: BlameReason } {
  const target = tab.target;
  if (target.kind === "file-rev") {
    return { source: { workspacePath: target.rootPath, relPath: target.relPath, rev: target.rev }, reason: null };
  }
  if (target.kind !== "file") return { source: null, reason: "outside" };
  if (tab.external || tab.outside) return { source: null, reason: "outside" };
  // The tab's own workspace owns the file; the viewer's may be another one.
  const state0 = useAppStore.getState();
  const owner = state0.workspaces.find((item) => item.id === tab.workspaceId) ?? workspace;
  const root = rootOf(owner, target.path) ?? rootOf(workspace, target.path);
  if (!root) return { source: null, reason: "outside" };
  if (!root.isGit) return { source: null, reason: "not-repo" };
  const relPath = relativePath(root.path, target.path);
  const state = useAppStore.getState();
  const entries = state.rootGitStatus[root.id] ?? state.gitStatus[owner.id] ?? [];
  if (entries.some((entry) => entry.status === "untracked" && (entry.relPath === relPath || entry.path === target.path))) {
    return { source: null, reason: "untracked" };
  }
  return { source: { workspacePath: root.path, relPath, rev: null }, reason: null };
}

export interface StoreBlameHostOptions {
  tabId: string;
  workspaceId: string;
  /** Absolute worktree path (saved text for dirty editors); empty for revisions. */
  path: string;
  /** Current source; read on every request so renames and status changes apply. */
  source: () => BlameSource | null;
  onStatus?: (status: BlameStatus) => void;
  /** Short notices ("this is the first commit"). */
  notify?: (message: string) => void;
}

/** BlameHost backed by the app store and IPC (code viewer, Markdown editor). */
export function storeBlameHost(options: StoreBlameHostOptions): BlameHost {
  const store = () => useAppStore.getState();
  const language = () => store().settings.language;
  const tab = () => store().tabs.find((item) => item.id === options.tabId);
  return {
    source: options.source,
    isDirty: () => Boolean(tab()?.dirty),
    readSaved: async () => {
      if (!options.path) return null;
      const file = await api.readFile(options.path);
      return typeof file.content === "string" ? file.content : null;
    },
    enabled: () => store().blameOpen,
    subscribe: (listener) =>
      useAppStore.subscribe((state, previous) => {
        if (state.blameOpen !== previous.blameOpen) listener("enabled");
        if (state.tabs === previous.tabs) return;
        const now = state.tabs.find((item) => item.id === options.tabId);
        const before = previous.tabs.find((item) => item.id === options.tabId);
        if (now && before && now.savedMtime !== before.savedMtime && before.savedMtime !== undefined) listener("saved");
      }),
    language,
    labels: () => blameLabels(language()),
    fetch: (source, range) => api.gitBlame(source.workspacePath, source.relPath, source.rev, range),
    openCommit: (commit) => {
      const source = options.source();
      store().openCommit(commit.oid, { workspaceId: options.workspaceId, rootPath: source?.workspacePath });
    },
    showBefore: (commit, origPath, origLine) => {
      const source = options.source();
      if (!source) return;
      void openVersionBefore(source.workspacePath, options.workspaceId, commit.oid, origPath, origLine, options.notify);
    },
    onStatus: options.onStatus,
  };
}

/**
 * "Show the version before this change": the file in the first parent of the
 * commit that last changed the line, opened read-only at the matching line
 * with annotations on, so the reader can keep going back.
 */
export async function openVersionBefore(
  rootPath: string,
  workspaceId: string,
  commit: string,
  relPath: string,
  line: number,
  notify?: (message: string) => void,
): Promise<void> {
  const t = (key: TKey) => translate(useAppStore.getState().settings.language, key);
  try {
    const before = await api.gitLineBefore(rootPath, commit, relPath, line);
    if (before.state !== "ok" || !before.parentId || !before.relPath) {
      notify?.(t(before.state === "root-commit" ? "blame.rootCommit" : "blame.notInParent"));
      return;
    }
    const state = useAppStore.getState();
    state.setBlameOpen(true);
    const target = {
      path: rootPath.replace(/\/+$/, "") + "/" + before.relPath,
      relPath: before.relPath,
      rootPath,
      rev: before.parentId,
      shortRev: before.parentShortId ?? before.parentId.slice(0, 7),
      line: before.line ?? 1,
    };
    state.openFileRevision(target, workspaceId);
    // The commit time is only for the tab tooltip; it must not delay the tab.
    void api
      .gitCommitDetail(rootPath, before.parentId)
      .then((detail) => {
        const current = useAppStore.getState();
        const id = "file-rev:" + target.rev + ":" + rootPath + "/" + target.relPath;
        const open = current.tabs.find((item) => item.id === id);
        // Patch the tooltip time only while the reader is still on that tab:
        // openFileRevision also focuses it.
        if (!open || open.target.kind !== "file-rev" || open.target.time !== undefined) return;
        if (current.activeTabId !== id) return;
        current.openFileRevision({ ...open.target, time: detail.commit.time, line: undefined }, workspaceId);
      })
      .catch(() => {});
  } catch {
    notify?.(t("blame.openFailed"));
  }
}
