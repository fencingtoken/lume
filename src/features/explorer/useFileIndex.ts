import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Workspace } from "@/types";
import { api } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";
import { indexTargets, type IndexTarget } from "./indexTargets";

export { resolveIndexPath, type IndexTarget } from "./indexTargets";

export type FileIndexStatus = "idle" | "loading" | "ready" | "error";

export interface FileIndexState {
  status: FileIndexStatus;
  paths: string[];
  error: string | null;
}

interface CacheEntry {
  token: string;
  paths: string[];
}

/** The index state plus the cache key it was built for. */
interface KeyedState extends FileIndexState {
  key: string;
}

const INDEX_LIMIT = 20000;
/** Indexes kept for recently filtered workspaces; each holds up to 20k paths. */
const CACHE_LIMIT = 4;
const cache = new Map<string, CacheEntry>();
const IDLE: FileIndexState = { status: "idle", paths: [], error: null };
const LOADING: FileIndexState = { status: "loading", paths: [], error: null };

function remember(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Lazily builds (and caches) the flat file index used by the explorer filter.
 * The cache is keyed by workspace + ignore rules and invalidated by the store's
 * refresh token and, like quick open, by external changes, so files created or
 * deleted outside the app show up. Changes are only tracked while the filter is
 * open, bursts settle into one walk, and only one walk runs at a time.
 */
export function useFileIndex(
  workspace: Workspace | null,
  enabled: boolean,
): FileIndexState & { reload: () => void; targets: IndexTarget[] } {
  const ignorePatterns = useAppStore((state) => state.settings.ignorePatterns);
  const refreshToken = useAppStore((state) => state.refreshToken);
  // The store replaces the workspace object on every git refresh; depend on
  // the fields the index is built from, not on the object.
  const workspaceId = workspace?.id ?? null;
  const targetsKey = indexTargets(workspace)
    .map((target) => target.prefix + "\u0002" + target.path)
    .join("\u0003");
  // Keyed by content so a git refresh (new workspace object) keeps the identity.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- targetsKey is the content of the workspace's targets
  const targets = useMemo(() => indexTargets(workspace), [targetsKey]);
  const workspaceIgnore = workspace?.ignore;
  const liveRevision = useAppStore((state) =>
    enabled && workspaceId ? (state.fsRevision[workspaceId] ?? 0) : null,
  );
  const [settledRevision, setSettledRevision] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<KeyedState>({ ...IDLE, key: "" });
  const alive = useRef(true);
  const running = useRef(false);

  const ignore = useMemo(
    () => (workspaceIgnore ? [...ignorePatterns, ...workspaceIgnore] : ignorePatterns),
    [ignorePatterns, workspaceIgnore],
  );
  const key = workspaceId && targets.length > 0
    ? workspaceId + "\u0000" + targetsKey + "\u0000" + ignore.join("\u0001")
    : "";
  const token = refreshToken + ":" + (settledRevision ?? 0);
  // What the next walk should build; read when a walk starts and when it ends.
  const request = useRef({ key, token, targets, ignore, enabled });
  request.current = { key, token, targets, ignore, enabled };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Opening the filter checks the current revision at once; while it stays
  // open, a burst of external changes settles into one walk.
  useEffect(() => {
    if (liveRevision === null) {
      setSettledRevision(null);
      return;
    }
    if (settledRevision === null) {
      setSettledRevision(liveRevision);
      return;
    }
    if (settledRevision === liveRevision) return;
    const timer = window.setTimeout(() => setSettledRevision(liveRevision), 200);
    return () => window.clearTimeout(timer);
  }, [liveRevision, settledRevision]);

  const walk = useCallback(() => {
    if (running.current) return;
    const { key: walkKey, token: walkToken, targets: walkTargets, ignore: walkIgnore } = request.current;
    if (walkTargets.length === 0) return;
    running.current = true;
    // Every root is walked; one failing root does not hide the others' files.
    let firstError: unknown = null;
    Promise.all(
      walkTargets.map((target) =>
        api.fileIndex(target.path, walkIgnore, INDEX_LIMIT).then(
          (found) => (target.prefix ? found.map((path) => target.prefix + path) : found),
          (error: unknown) => {
            firstError ??= error;
            return null;
          },
        ),
      ),
    )
      .then((lists) => {
        if (lists.every((list) => list === null)) throw firstError;
        return lists.flatMap((list) => list ?? []);
      })
      .then((paths) => {
        remember(walkKey, { token: walkToken, paths });
        if (alive.current && request.current.key === walkKey) {
          setState({ key: walkKey, status: "ready", paths, error: null });
        }
      })
      .catch((error: unknown) => {
        if (alive.current && request.current.key === walkKey) {
          setState({ key: walkKey, status: "error", paths: [], error: messageOf(error) });
        }
      })
      .finally(() => {
        running.current = false;
        // The walk in flight answered an older request: build the latest one.
        const latest = request.current;
        if (alive.current && latest.enabled && (latest.key !== walkKey || latest.token !== walkToken)) walk();
      });
  }, []);

  useEffect(() => {
    if (!enabled || !key || settledRevision === null) return;
    const cached = cache.get(key);
    if (cached && cached.token === token) {
      setState((current) =>
        current.key === key && current.status === "ready" && current.paths === cached.paths
          ? current
          : { key, status: "ready", paths: cached.paths, error: null },
      );
      return;
    }
    // A refetch keeps showing this key's previous index until the walk lands.
    setState((current) =>
      current.key === key && current.status === "ready" ? current : { ...LOADING, key },
    );
    walk();
  }, [enabled, key, token, settledRevision, attempt, walk]);

  const reload = useCallback(() => {
    cache.delete(key);
    setState({ ...LOADING, key });
    setAttempt((current) => current + 1);
  }, [key]);

  // An index built for another workspace or other ignore rules is never shown.
  const visible: FileIndexState = state.key === key ? state : enabled ? LOADING : IDLE;
  return { status: visible.status, paths: visible.paths, error: visible.error, reload, targets };
}