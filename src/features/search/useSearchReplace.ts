import { useCallback, useEffect, useRef, useState } from "react";
import type { FileContent, SearchHit } from "@/types";
import { api } from "@/lib/ipc";
import { baseName, normalizeSlashes } from "@/lib/path";
import { useAppStore } from "@/store/appStore";
import { useT, type TFn } from "@/i18n";
import {
  applyFileReplacements,
  buildReplacePattern,
  groupHitsByFile,
  replaceErrorMessage,
} from "./replace";

export interface ReplaceToast {
  kind: "success" | "warning" | "error";
  message: string;
  detail?: string;
}

export interface ReplaceDirtyFile {
  path: string;
  name: string;
}

export interface ReplacePlan {
  files: { path: string; lines: number[] }[];
  dirty: ReplaceDirtyFile[];
}

interface ReplaceOptions {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** Every hit currently shown; Replace All follows the same cap as search. */
  hits: SearchHit[];
}

interface ReplaceSummary {
  files: number;
  replacements: number;
  skipped: number;
  failed: number;
  skippedNames: string[];
  failedNames: string[];
  conflict: string | null;
}

const READ_ONLY_ERROR = /permission|denied|eacces|read-only|readonly|只读|权限/i;

/** Unsaved tabs whose path is about to be written: never overwrite silently. */
function dirtyFilesFor(paths: string[]): ReplaceDirtyFile[] {
  const wanted = new Set(paths.map(normalizeSlashes));
  const seen = new Set<string>();
  const out: ReplaceDirtyFile[] = [];
  for (const tab of useAppStore.getState().tabs) {
    if (!tab.dirty || tab.target.kind !== "file") continue;
    const path = normalizeSlashes(tab.target.path);
    if (!wanted.has(path) || seen.has(path)) continue;
    seen.add(path);
    out.push({ path, name: baseName(path) });
  }
  return out;
}

/**
 * Bump reloadToken/savedMtime on open, clean tabs that were just written.
 * Dirty tabs are skipped by design; a remount re-reads the saved file, which
 * keeps the editor and the disk in sync without touching unsaved drafts.
 */
function syncOpenTabs(mtimes: Map<string, number>) {
  if (mtimes.size === 0) return;
  useAppStore.setState((state) => {
    let changed = false;
    const tabs = state.tabs.map((tab) => {
      if (tab.target.kind !== "file" || tab.dirty) return tab;
      const mtime = mtimes.get(normalizeSlashes(tab.target.path));
      if (mtime === undefined) return tab;
      changed = true;
      return {
        ...tab,
        reloadToken: (tab.reloadToken ?? 0) + 1,
        savedMtime: mtime,
        externalChange: false,
      };
    });
    return changed ? { tabs } : {};
  });
}

function detailFor(t: TFn, summary: ReplaceSummary): string | undefined {
  const names = [...summary.skippedNames, ...summary.failedNames];
  if (names.length === 0) return undefined;
  const shown = names.slice(0, 3).join(", ");
  const rest = names.length > 3 ? " +" + (names.length - 3) : "";
  return t("search.replaceSkippedNames", { names: shown + rest });
}

function buildToast(t: TFn, summary: ReplaceSummary): ReplaceToast {
  if (summary.conflict) {
    return {
      kind: "error",
      message: t("search.replaceConflict", { name: baseName(summary.conflict) }),
      detail: detailFor(t, summary),
    };
  }
  if (summary.replacements === 0) {
    if (summary.failed > 0) {
      return {
        kind: "error",
        message: t("search.replaceFailed", { n: summary.failed }),
        detail: detailFor(t, summary),
      };
    }
    return {
      kind: "warning",
      message: t("search.replaceNone"),
      detail: detailFor(t, summary),
    };
  }
  const message =
    summary.skipped > 0 || summary.failed > 0
      ? t("search.replaceDonePartial", {
          n: summary.replacements,
          m: summary.files,
          skipped: summary.skipped,
          failed: summary.failed,
        })
      : t("search.replaceDone", { n: summary.replacements, m: summary.files });
  return {
    kind: summary.skipped > 0 || summary.failed > 0 ? "warning" : "success",
    message,
    detail: detailFor(t, summary),
  };
}

/**
 * Drives workspace replace: reads each hit's file, computes replacements from
 * the original content, writes atomically with the expected mtime, then asks
 * the shell to refresh search/tree/git. Conflicts stop the batch and report
 * which file changed on disk; dirty tabs are confirmed and skipped.
 */
export function useSearchReplace({ query, regex, caseSensitive, wholeWord, hits }: ReplaceOptions) {
  const t = useT();
  const [replacing, setReplacing] = useState(false);
  const [toast, setToast] = useState<ReplaceToast | null>(null);
  const [confirm, setConfirm] = useState<ReplacePlan | null>(null);
  const busyRef = useRef(false);

  const dismissToast = useCallback(() => setToast(null), []);
  const cancelConfirm = useCallback(() => setConfirm(null), []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.kind === "error" ? 6000 : 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const run = useCallback(
    async (
      plan: ReplacePlan,
      mode: "current" | "all",
      replacement: string,
      target?: { line: number; column: number },
    ) => {
      if (busyRef.current || plan.files.length === 0) return;
      busyRef.current = true;
      setReplacing(true);
      setConfirm(null);

      let pattern: RegExp;
      try {
        pattern = buildReplacePattern({ query, regex, caseSensitive, wholeWord });
      } catch (error) {
        busyRef.current = false;
        setReplacing(false);
        setToast({
          kind: "error",
          message: t("search.replaceError"),
          detail: replaceErrorMessage(error),
        });
        return;
      }

      const summary: ReplaceSummary = {
        files: 0,
        replacements: 0,
        skipped: 0,
        failed: 0,
        skippedNames: [],
        failedNames: [],
        conflict: null,
      };
      const dirtyPaths = new Set(dirtyFilesFor(plan.files.map((file) => file.path)).map((file) => file.path));
      const mtimes = new Map<string, number>();
      const pushName = (path: string) => baseName(path);

      for (const file of plan.files) {
        if (dirtyPaths.has(file.path)) {
          summary.skipped += 1;
          summary.skippedNames.push(pushName(file.path));
          continue;
        }
        let content: FileContent;
        try {
          content = await api.readFile(file.path);
        } catch {
          summary.failed += 1;
          summary.failedNames.push(pushName(file.path));
          continue;
        }
        if (content.kind !== "text" || typeof content.content !== "string") {
          summary.skipped += 1;
          summary.skippedNames.push(pushName(file.path));
          continue;
        }
        // Native reads are capped at 2 MB (the same limit search uses), so a
        // clipped file means it grew between search and replace. Replacing the
        // visible prefix would corrupt the tail: skip and report it instead.
        if (content.truncated) {
          summary.skipped += 1;
          summary.skippedNames.push(pushName(file.path));
          continue;
        }
        const result = applyFileReplacements(content.content, file.lines, pattern, replacement, {
          expand: regex,
          target: mode === "current" ? target : undefined,
        });
        if (result.missed || result.replacements === 0) {
          summary.skipped += 1;
          summary.skippedNames.push(pushName(file.path));
          continue;
        }
        try {
          const written = await api.writeFile(content.path, result.content, content.mtime);
          summary.files += 1;
          summary.replacements += result.replacements;
          mtimes.set(normalizeSlashes(content.path), written.mtime);
        } catch (error) {
          const message = replaceErrorMessage(error);
          if (message.startsWith("CONFLICT:")) {
            // The first conflict stops the batch: the remaining search results
            // are stale and must be re-run before another replace.
            summary.conflict = content.path;
            break;
          }
          if (READ_ONLY_ERROR.test(message)) {
            summary.skipped += 1;
            summary.skippedNames.push(pushName(content.path));
            continue;
          }
          summary.failed += 1;
          summary.failedNames.push(pushName(content.path));
        }
      }

      if (mtimes.size > 0) {
        syncOpenTabs(mtimes);
        useAppStore.getState().refreshWorkspace();
      }
      busyRef.current = false;
      setReplacing(false);
      setToast(buildToast(t, summary));
    },
    [caseSensitive, query, regex, t, wholeWord],
  );

  const replaceCurrent = useCallback(
    (hit: SearchHit | undefined, replacement: string) => {
      if (!hit || busyRef.current) return;
      const dirty = dirtyFilesFor([hit.path]);
      if (dirty.length > 0) {
        setToast({
          kind: "warning",
          message: t("search.replaceDirtySkipped", { name: dirty[0].name }),
        });
        return;
      }
      void run(
        { files: [{ path: hit.path, lines: [hit.line] }], dirty: [] },
        "current",
        replacement,
        { line: hit.line, column: hit.column },
      );
    },
    [run, t],
  );

  const replaceAll = useCallback(
    (replacement: string) => {
      if (busyRef.current) return;
      const files = groupHitsByFile(hits);
      if (files.length === 0) return;
      const dirty = dirtyFilesFor(files.map((file) => file.path));
      if (dirty.length > 0) {
        setConfirm({ files, dirty });
        return;
      }
      void run({ files, dirty: [] }, "all", replacement);
    },
    [hits, run],
  );

  const confirmReplace = useCallback(
    (replacement: string) => {
      if (!confirm || busyRef.current) return;
      const plan = confirm;
      setConfirm(null);
      void run(plan, "all", replacement);
    },
    [confirm, run],
  );

  return {
    replacing,
    toast,
    confirm,
    dismissToast,
    replaceCurrent,
    replaceAll,
    confirmReplace,
    cancelConfirm,
  };
}
