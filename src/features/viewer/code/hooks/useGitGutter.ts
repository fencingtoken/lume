import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Tab, Workspace } from "@/types";
import { api } from "@/lib/ipc";
import { rootsOf, useAppStore } from "@/store/appStore";
import { diffLineHunks } from "../changeDiff";
import { buildGitGutterHunks, setGitGutterHunks, type GitGutterHunk } from "../gitGutter";

export interface GitPopoverState {
  hunk: GitGutterHunk;
  x: number;
  y: number;
  rootPath: string;
  relPath: string;
  absolutePath: string;
}

function relativeToRoot(rootPath: string, fullPath: string): string {
  const r = rootPath.replace(/\/+$/, "");
  if (fullPath.startsWith(r + "/")) return fullPath.slice(r.length + 1);
  return fullPath;
}

export function useGitGutter(
  tab: Tab,
  workspace: Workspace,
  status: "loading" | "ready" | "error",
  docVersion: number,
  viewRef: MutableRefObject<EditorView | null>,
) {
  const path = tab.target.kind === "file" ? tab.target.path : "";
  let rootPath: string | null = null;
  if (path && !tab.external && tab.target.kind === "file") {
    for (const root of rootsOf(workspace)) {
      if (root.isGit && (path === root.path || path.startsWith(root.path + "/"))) {
        if (!rootPath || root.path.length > rootPath.length) rootPath = root.path;
      }
    }
  }
  const gitMetadataVersion = useAppStore((state) => state.gitMetadataVersion);
  const refreshToken = useAppStore((state) => state.refreshToken);

  const headDocRef = useRef<Text | null>(null);
  const untrackedRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const [popover, setPopover] = useState<GitPopoverState | null>(null);

  const recompute = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!rootPath) {
      view.dispatch({ effects: setGitGutterHunks.of({ hunks: [] }) });
      return;
    }
    const liveDoc = view.state.doc;
    if (untrackedRef.current) {
      if (liveDoc.length === 0) {
        view.dispatch({ effects: setGitGutterHunks.of({ hunks: [] }) });
        return;
      }
      const empty = Text.empty;
      const hunks = buildGitGutterHunks(empty, liveDoc, [
        { oldFrom: 0, oldTo: 0, newFrom: 0, newTo: liveDoc.lines },
      ]);
      view.dispatch({ effects: setGitGutterHunks.of({ hunks }) });
      return;
    }
    const headDoc = headDocRef.current;
    if (!headDoc) {
      view.dispatch({ effects: setGitGutterHunks.of({ hunks: [] }) });
      return;
    }
    const { hunks: raw, coarse } = diffLineHunks(headDoc, liveDoc);
    if (coarse || raw.length === 0) {
      view.dispatch({ effects: setGitGutterHunks.of({ hunks: [] }) });
      return;
    }
    view.dispatch({
      effects: setGitGutterHunks.of({ hunks: buildGitGutterHunks(headDoc, liveDoc, raw) }),
    });
  }, [rootPath, viewRef]);

  const scheduleUpdate = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      recompute();
    }, 180);
  }, [recompute]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  // Load HEAD baseline whenever file, repo commit/stage state, or refresh changes.
  useEffect(() => {
    setPopover(null);
    if (status !== "ready" || !rootPath || !path) {
      headDocRef.current = null;
      untrackedRef.current = false;
      return;
    }
    const relPath = relativeToRoot(rootPath, path);
    let cancelled = false;
    api
      .gitWorktreeDiff(rootPath, relPath)
      .then((diff) => {
        if (cancelled) return;
        if (diff.binary) {
          headDocRef.current = null;
          untrackedRef.current = false;
        } else if (diff.status === "untracked" || diff.status === "added") {
          headDocRef.current = Text.empty;
          untrackedRef.current = diff.original.length === 0;
        } else {
          headDocRef.current = Text.of(diff.original.replace(/\r\n/g, "\n").split("\n"));
          untrackedRef.current = false;
        }
        recompute();
      })
      .catch(() => {
        if (cancelled) return;
        headDocRef.current = null;
        untrackedRef.current = false;
      });
    return () => {
      cancelled = true;
    };
  }, [status, rootPath, path, docVersion, gitMetadataVersion, refreshToken, recompute]);

  const onClickHunk = useCallback(
    (hunk: GitGutterHunk, rect: { x: number; y: number }) => {
      if (!rootPath || !path) return;
      setPopover({
        hunk,
        x: Math.min(window.innerWidth - 540, Math.max(12, rect.x)),
        y: Math.min(window.innerHeight - 290, Math.max(48, rect.y)),
        rootPath,
        relPath: relativeToRoot(rootPath, path),
        absolutePath: path,
      });
    },
    [rootPath, path],
  );

  return {
    popover,
    closePopover: useCallback(() => setPopover(null), []),
    onClickHunk,
    scheduleUpdate,
  };
}
