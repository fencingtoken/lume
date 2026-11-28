import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { GitHeadText, Tab, Workspace } from "@/types";
import { api } from "@/lib/ipc";
import { rootsOf, useAppStore } from "@/store/appStore";
import { diffLineHunks } from "../changeDiff";
import { buildGitGutterHunks, setGitGutterHunks, type GitGutterHunk } from "../gitGutter";
import {
  baselineBytes,
  createSizedLru,
  HEAD_BASELINE_LIMITS,
  headBaselineKey,
} from "../headBaselineCache";

/** What the gutter diffs against: HEAD text, nothing (new file) or no gutter. */
type Baseline = { kind: "text"; doc: Text } | { kind: "absent" } | { kind: "none" };

/** Shared by every editor: a tab switch or remount reuses the HEAD text. */
const headBaselines = createSizedLru<Baseline>(HEAD_BASELINE_LIMITS);

function toBaseline(answer: GitHeadText): Baseline {
  if (answer.state === "text") {
    return { kind: "text", doc: Text.of(answer.text.replace(/\r\n/g, "\n").split("\n")) };
  }
  if (answer.state === "absent") return { kind: "absent" };
  return { kind: "none" };
}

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
  let rootId: string | null = null;
  if (path && !tab.external && tab.target.kind === "file") {
    for (const root of rootsOf(workspace)) {
      if (root.isGit && (path === root.path || path.startsWith(root.path + "/"))) {
        if (!rootPath || root.path.length > rootPath.length) {
          rootPath = root.path;
          rootId = root.id;
        }
      }
    }
  }
  const gitMetadataVersion = useAppStore((state) => state.gitMetadataVersion);
  const refreshToken = useAppStore((state) => state.refreshToken);
  // The HEAD id from the last Git refresh. It only picks the cache entry to
  // try; entries are filed under the id the native command read the text at.
  const head = useAppStore((state) => (rootId ? (state.rootGitInfo[rootId]?.head ?? "") : ""));
  const refreshTokenRef = useRef(refreshToken);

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

  // Load the HEAD baseline whenever the file, HEAD, the repository metadata
  // (index / refs) or a refresh changes. Index-only changes (stage, unstage)
  // and remounts hit the cache: the baseline is HEAD, not the index.
  useEffect(() => {
    setPopover(null);
    // A manual refresh (or a discard) re-reads HEAD: it is the way out when
    // the watcher missed a change and the store's HEAD id is stale.
    const forced = refreshTokenRef.current !== refreshToken;
    refreshTokenRef.current = refreshToken;
    if (status !== "ready" || !rootPath || !path) {
      headDocRef.current = null;
      untrackedRef.current = false;
      return;
    }
    const relPath = relativeToRoot(rootPath, path);
    const apply = (baseline: Baseline) => {
      headDocRef.current =
        baseline.kind === "text" ? baseline.doc : baseline.kind === "absent" ? Text.empty : null;
      untrackedRef.current = baseline.kind === "absent";
      recompute();
    };
    const key = headBaselineKey(rootPath, head, relPath);
    const cached = !forced && key ? headBaselines.get(key) : undefined;
    if (cached) {
      apply(cached);
      return;
    }
    let cancelled = false;
    const root = rootPath;
    api
      .gitHeadText(root, relPath)
      .then((answer) => {
        const baseline = toBaseline(answer);
        const answerKey = headBaselineKey(root, answer.head, relPath);
        if (answerKey) {
          headBaselines.set(
            answerKey,
            baseline,
            baselineBytes(baseline.kind === "text" ? baseline.doc.length : 0),
          );
        }
        if (cancelled) return;
        apply(baseline);
      })
      .catch(() => {
        if (cancelled) return;
        headDocRef.current = null;
        untrackedRef.current = false;
      });
    return () => {
      cancelled = true;
    };
  }, [status, rootPath, path, docVersion, gitMetadataVersion, head, refreshToken, recompute]);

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
