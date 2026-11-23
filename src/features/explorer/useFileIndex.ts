import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Workspace } from "@/types";
import { api } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";

export type FileIndexStatus = "idle" | "loading" | "ready" | "error";

export interface FileIndexState {
  status: FileIndexStatus;
  paths: string[];
  error: string | null;
}

interface CacheEntry {
  token: number;
  paths: string[];
}

const cache = new Map<string, CacheEntry>();
const IDLE: FileIndexState = { status: "idle", paths: [], error: null };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Lazily builds (and caches) the flat file index used by the explorer filter.
 * The cache is keyed by workspace + ignore rules and invalidated by the store's
 * refresh token, so refreshing the workspace rebuilds it on the next open.
 */
export function useFileIndex(workspace: Workspace | null, enabled: boolean): FileIndexState & { reload: () => void } {
  const ignorePatterns = useAppStore((state) => state.settings.ignorePatterns);
  const refreshToken = useAppStore((state) => state.refreshToken);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<FileIndexState>(IDLE);
  const alive = useRef(true);

  const ignore = useMemo(
    () => (workspace ? [...ignorePatterns, ...workspace.ignore] : ignorePatterns),
    [ignorePatterns, workspace],
  );

  const key = workspace ? workspace.id + "\u0000" + ignore.join("\u0001") : "";

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled || !workspace) return;
    const cached = cache.get(key);
    if (cached && cached.token === refreshToken) {
      setState({ status: "ready", paths: cached.paths, error: null });
      return;
    }
    let cancelled = false;
    setState((current) => (current.status === "ready" ? current : { status: "loading", paths: [], error: null }));
    api
      .fileIndex(workspace.path, ignore, 20000)
      .then((paths) => {
        cache.set(key, { token: refreshToken, paths });
        if (!cancelled && alive.current) setState({ status: "ready", paths, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled && alive.current) setState({ status: "error", paths: [], error: messageOf(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, workspace, key, refreshToken, ignore, attempt]);

  const reload = useCallback(() => {
    cache.delete(key);
    setState({ status: "loading", paths: [], error: null });
    setAttempt((current) => current + 1);
  }, [key]);

  return { ...state, reload };
}
