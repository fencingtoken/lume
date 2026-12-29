import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Binary,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Columns2,
  FileDiff,
  RefreshCw,
  Rows2,
} from "lucide-react";
import type { CompareFileRef, DiffStats, FileContent, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { api } from "@/lib/ipc";
import { EmptyState } from "@/ui/EmptyState";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { DiffSurface, type DiffNavState, type DiffSurfaceHandle } from "./DiffSurface";
import { fileDir, readDiffMode, writeDiffMode, type DiffMode } from "./diffModel";
import "./git.css";
import "./file-compare.css";
import { LineIcon } from "@/ui/icon";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; file: FileContent }
  | { status: "error"; message: string };

/** Why a file cannot be diffed as text. */
type Blocked = "binary" | "large";

function blockedReason(file: FileContent): Blocked | null {
  if (file.kind !== "text" || typeof file.content !== "string") return "binary";
  if (file.truncated) return "large";
  return null;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function SideChip({ side, label }: { side: CompareFileRef; label: string }) {
  const dir = fileDir(side.relPath);
  return (
    <div className="file-compare__file" title={side.path} data-side-label={label}>
      <FileTypeIcon name={side.name} size={15} className="file-compare__icon" />
      <span className="file-compare__name">{side.name}</span>
      {dir ? <span className="file-compare__dir">{dir}</span> : null}
    </div>
  );
}

/**
 * Read-only comparison of two arbitrary files (VS Code's "Compare with
 * Selected"). Both sides are read through `fs_read_file` and rendered with the
 * same CodeMirror merge surface Git diffs use, so split/unified mode, change
 * navigation and the persisted split ratio are shared.
 *
 * There is no dirty/editable behaviour: a comparison tab only ever reads.
 */
export function FileCompareViewer({ tab }: ViewerProps) {
  const t = useT();
  const target = tab.target.kind === "file-diff" ? tab.target : null;
  const leftPath = target?.left.path ?? "";
  const rightPath = target?.right.path ?? "";
  const reloadToken = tab.reloadToken ?? 0;

  const [leftState, setLeftState] = useState<LoadState>({ status: "loading" });
  const [rightState, setRightState] = useState<LoadState>({ status: "loading" });
  const [reload, setReload] = useState(0);
  const [mode, setMode] = useState<DiffMode>(readDiffMode);
  const [swapped, setSwapped] = useState(false);
  const [nav, setNav] = useState<DiffNavState>({ index: -1, count: 0 });
  const [stats, setStats] = useState<DiffStats>({ additions: 0, deletions: 0 });
  const surfaceRef = useRef<DiffSurfaceHandle>(null);

  useEffect(() => {
    if (!leftPath || !rightPath) return;
    let cancelled = false;
    setLeftState({ status: "loading" });
    setRightState({ status: "loading" });
    setNav({ index: -1, count: 0 });

    const read = async (path: string): Promise<LoadState> => {
      try {
        return { status: "ready", file: await api.readFile(path) };
      } catch (error: unknown) {
        return { status: "error", message: errorText(error) };
      }
    };

    // Both reads run in parallel; one missing side still renders the header and
    // a precise error instead of blanking the whole tab.
    Promise.all([read(leftPath), read(rightPath)]).then(([left, right]) => {
      if (cancelled) return;
      setLeftState(left);
      setRightState(right);
    });
    return () => {
      cancelled = true;
    };
  }, [leftPath, rightPath, reloadToken, reload]);

  // Line stats come from Rust (fs_diff_stats) so neither file's text is sent
  // back over IPC just to be counted; the command re-reads both files under
  // the same scope and size rules as fs_read_file.
  useEffect(() => {
    if (!leftPath || !rightPath) {
      setStats({ additions: 0, deletions: 0 });
      return;
    }
    let cancelled = false;
    setStats({ additions: 0, deletions: 0 });
    api
      .fsDiffStats(leftPath, rightPath)
      .then((next) => {
        if (!cancelled) setStats(next);
      })
      .catch(() => {
        if (!cancelled) setStats({ additions: 0, deletions: 0 });
      });
    return () => {
      cancelled = true;
    };
  }, [leftPath, rightPath, reloadToken, reload]);

  const leftFile = leftState.status === "ready" ? leftState.file : null;
  const rightFile = rightState.status === "ready" ? rightState.file : null;
  // Swapping only flips presentation; the tab target and its persisted identity
  // stay stable so re-running "Compare with…" focuses the same tab.
  const displayLeft = swapped ? rightFile : leftFile;
  const displayRight = swapped ? leftFile : rightFile;
  const headerLeft = target ? (swapped ? target.right : target.left) : null;
  const headerRight = target ? (swapped ? target.left : target.right) : null;

  const loading = leftState.status === "loading" || rightState.status === "loading";
  const readError =
    leftState.status === "error"
      ? { name: target?.left.name ?? "", message: leftState.message }
      : rightState.status === "error"
        ? { name: target?.right.name ?? "", message: rightState.message }
        : null;
  const blocked: { kind: Blocked; name: string } | null =
    displayLeft && blockedReason(displayLeft)
      ? { kind: blockedReason(displayLeft) as Blocked, name: displayLeft.name }
      : displayRight && blockedReason(displayRight)
        ? { kind: blockedReason(displayRight) as Blocked, name: displayRight.name }
        : null;
  const bothReady = Boolean(displayLeft && displayRight);
  const identical =
    bothReady && !blocked && displayLeft!.content === displayRight!.content;
  const canDiff = bothReady && !blocked && !identical;

  // Swapping only flips presentation, so the native left->right counts swap too.
  const displayStats = swapped
    ? { additions: stats.deletions, deletions: stats.additions }
    : stats;

  const changeMode = (next: DiffMode) => {
    setMode(next);
    writeDiffMode(next);
  };

  const hasChanges = nav.count > 0;

  if (!target || !headerLeft || !headerRight) {
    return <EmptyState icon={FileDiff} title={t("compare.title")} />;
  }

  return (
    <div className="diff-root file-compare" data-loading={loading ? "true" : "false"}>
      <header className="diff-head file-compare__head">
        <div className="file-compare__sides">
          <SideChip side={headerLeft} label={t("compare.left")} />
          <IconButton
            className="file-compare__swap"
            size="sm"
            icon={ArrowLeftRight}
            label={t("compare.swap")}
            onClick={() => setSwapped((value) => !value)}
          />
          <SideChip side={headerRight} label={t("compare.right")} />
        </div>
        <div className="diff-head__actions">
          {canDiff && (displayStats.additions > 0 || displayStats.deletions > 0) ? (
            <span
              className="diff-stats"
              aria-label={t("git.changedFiles", { n: displayStats.additions + displayStats.deletions })}
            >
              <span className="diff-stats__add">{t("git.additions", { n: displayStats.additions })}</span>
              <span className="diff-stats__del">{t("git.deletions", { n: displayStats.deletions })}</span>
            </span>
          ) : null}
          <div
            className="diff-nav"
            role="group"
            aria-label={t("git.changeCount", {
              current: Math.max(0, nav.index + 1),
              total: nav.count,
            })}
          >
            <IconButton
              icon={ChevronUp}
              size="sm"
              label={t("git.prevChange")}
              onClick={() => surfaceRef.current?.prevChange()}
              disabled={!canDiff || !hasChanges || nav.index <= 0}
            />
            <span className="diff-nav__count" aria-live="polite">
              {t("git.changeCount", { current: Math.max(0, nav.index + 1), total: nav.count })}
            </span>
            <IconButton
              icon={ChevronDown}
              size="sm"
              label={t("git.nextChange")}
              onClick={() => surfaceRef.current?.nextChange()}
              disabled={!canDiff || !hasChanges || nav.index >= nav.count - 1}
            />
          </div>
          <Segmented
            size="sm"
            value={mode}
            onChange={changeMode}
            options={[
              { value: "split", label: t("git.diffSplit"), icon: Columns2 },
              { value: "unified", label: t("git.diffUnified"), icon: Rows2 },
            ]}
          />
          <IconButton
            icon={RefreshCw}
            size="sm"
            label={t("common.refresh")}
            onClick={() => setReload((value) => value + 1)}
            className={loading ? "is-busy" : undefined}
          />
        </div>
      </header>

      <div className="diff-body">
        {loading ? (
          <div className="diff-state">
            <Spinner size={16} />
            <span>{t("common.loading")}</span>
          </div>
        ) : readError ? (
          <div className="diff-state diff-state--error">
            <LineIcon icon={CircleAlert} size={20} />
            <div className="diff-state__title">{t("compare.loadError")}</div>
            <p className="diff-state__detail">
              {t("compare.loadErrorDesc", { name: readError.name, message: readError.message })}
            </p>
            <button
              type="button"
              className="lm-btn lm-btn--soft lm-btn--sm"
              onClick={() => setReload((value) => value + 1)}
            >
              {t("common.retry")}
            </button>
          </div>
        ) : blocked?.kind === "binary" ? (
          <EmptyState
            icon={Binary}
            title={t("compare.binaryTitle")}
            description={t("compare.binaryDesc", { name: blocked.name })}
          />
        ) : blocked?.kind === "large" ? (
          <EmptyState
            icon={FileDiff}
            title={t("compare.tooLargeTitle")}
            description={t("compare.tooLargeDesc", { name: blocked.name })}
          />
        ) : identical ? (
          <EmptyState
            icon={FileDiff}
            title={t("compare.identical")}
            description={t("compare.identicalDesc", {
              left: headerLeft.name,
              right: headerRight.name,
            })}
          />
        ) : displayLeft && displayRight ? (
          <DiffSurface
            ref={surfaceRef}
            original={displayLeft.content ?? ""}
            modified={displayRight.content ?? ""}
            path={displayRight.path}
            mode={mode}
            onNavChange={setNav}
          />
        ) : null}
      </div>
    </div>
  );
}
