import { useLayoutEffect, useMemo, useRef, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import clsx from "clsx";
import { ChevronRight, Minus, Plus, Trash2, Undo2 } from "lucide-react";
import type { GitStatusEntry } from "@/types";
import { useT } from "@/i18n";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { fileDir, STATUS_LABEL_KEY, STATUS_LETTER } from "./diffModel";
import { buildGitTree, filesInNode, type GitTreeDir, type GitTreeFile, type GitTreeNode } from "./gitTree";
import { LineIcon } from "@/ui/icon";
import { useReducedMotion } from "@/hooks/useMotion";
import { captureStaging, playStaging } from "./stagingFlip";

export type GitRowAction = "stage" | "unstage" | "discard";

export type GitSectionId = "staged" | "changes" | "untracked" | "conflicted";

export type GitChangesMode = "tree" | "flat";

interface ChangesSectionProps {
  section: GitSectionId;
  label: string;
  entries: GitStatusEntry[];
  mode: GitChangesMode;
  /** Expansion key (section + ":" + folder path) -> open state. Defaults to open. */
  expanded: Record<string, boolean>;
  busy: boolean;
  onToggleDir: (key: string) => void;
  onOpen: (entry: GitStatusEntry) => void;
  onContextMenu: (event: MouseEvent, entry: GitStatusEntry) => void;
  /** Files is always concrete files (folders are expanded by the caller). */
  onAction: (action: GitRowAction, files: GitTreeFile[]) => void;
  /** Section-wide action on the group header (stage all / unstage all). */
  onSectionStage?: () => void;
  onSectionUnstage?: () => void;
}

interface ActionSpec {
  action: GitRowAction;
  label: string;
  folderLabel: string;
  icon: typeof Plus;
  danger?: boolean;
}

function ActionButton({
  spec,
  folder,
  busy,
  onTrigger,
}: {
  spec: ActionSpec;
  folder: boolean;
  busy: boolean;
  onTrigger: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const Icon = spec.danger ? Trash2 : spec.icon;
  return (
    <button
      type="button"
      className={clsx("git-row__action", spec.danger && "is-danger")}
      data-action={spec.action}
      data-scope={folder ? "folder" : "file"}
      aria-label={folder ? spec.folderLabel : spec.label}
      title={folder ? spec.folderLabel : spec.label}
      disabled={busy}
      onClick={onTrigger}
    >
      <LineIcon icon={Icon} size={12} aria-hidden="true" />
    </button>
  );
}

export function ChangesSection({
  section,
  label,
  entries,
  mode,
  expanded,
  busy,
  onToggleDir,
  onOpen,
  onContextMenu,
  onAction,
  onSectionStage,
  onSectionUnstage,
}: ChangesSectionProps) {
  const t = useT();
  const treeRef = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  // Staging FLIP: positions are captured on intent; the first commit whose rows
  // differ plays one slide for the whole list (see stagingFlip.ts).
  useLayoutEffect(() => playStaging(reduced));
  // Only the active layout is built; both are cheap to rebuild on a toggle.
  const tree = useMemo(() => (mode === "flat" ? [] : buildGitTree(entries)), [entries, mode]);
  const flatEntries = useMemo(
    () =>
      mode === "flat"
        ? [...entries].sort((a, b) => a.relPath.toLowerCase().localeCompare(b.relPath.toLowerCase()))
        : [],
    [entries, mode],
  );

  const actions: ActionSpec[] = useMemo(() => {
    if (section === "staged") {
      return [
        { action: "unstage", label: t("git.unstage"), folderLabel: t("git.unstageFolder"), icon: Minus },
      ];
    }
    if (section === "changes" || section === "untracked") {
      return [
        { action: "stage", label: t("git.stage"), folderLabel: t("git.stageFolder"), icon: Plus },
        {
          action: "discard",
          label: section === "untracked" ? t("git.deleteUntracked") : t("git.discard"),
          folderLabel: section === "untracked" ? t("git.deleteFolder") : t("git.discardFolder"),
          icon: Undo2,
          danger: true,
        },
      ];
    }
    return [];
  }, [section, t]);

  const trigger = (
    event: MouseEvent<HTMLButtonElement>,
    action: GitRowAction,
    files: GitTreeFile[],
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (busy || files.length === 0) return;
    captureStaging(event.currentTarget, reduced);
    onAction(action, files);
  };

  /** The action slot is always laid out (never overlaid) so status, path and
   * folder counts never sit underneath a hover control. */
  const renderActions = (node: GitTreeNode, folder: boolean) => {
    // Folder file lists are collected on click; building them for every folder
    // on every render cost O(files x depth) per keystroke in the composer.
    return (
      <span className={clsx("git-row__actions", actions.length === 0 && "is-empty")}>
        {actions.map((spec) => (
          <ActionButton
            key={spec.action}
            spec={spec}
            folder={folder}
            busy={busy}
            onTrigger={(event) => trigger(event, spec.action, filesInNode(node))}
          />
        ))}
      </span>
    );
  };

  const folderSummary = (dir: GitTreeDir): string => {
    const statuses = dir.statuses.map((status) => t(STATUS_LABEL_KEY[status])).join(" / ");
    return dir.count === 1
      ? t("git.folderStatusOne", { statuses })
      : t("git.folderStatus", { count: dir.count, statuses });
  };

  const renderFileRow = (entry: GitStatusEntry, depth: number) => {
    const name = entry.relPath.slice(entry.relPath.lastIndexOf("/") + 1);
    const dir = fileDir(entry.relPath);
    const statusLabel = t(STATUS_LABEL_KEY[entry.status]);
    return (
      <div
        key={entry.relPath + ":" + entry.staged + ":" + entry.status}
        className="git-row git-tree__file"
        data-git-row
        data-rel-path={entry.relPath}
        data-status={entry.status}
        data-staged={entry.staged ? "true" : "false"}
        role="button"
        tabIndex={0}
        aria-label={entry.relPath + " — " + statusLabel}
        title={entry.relPath + " — " + statusLabel}
        style={{ paddingLeft: 20 + depth * 14 } as CSSProperties}
        onClick={() => onOpen(entry)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          // Enter/Space on a nested stage/discard button must activate that
          // button, not open the diff (preventDefault here cancelled its click).
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          onOpen(entry);
        }}
        onContextMenu={(event) => {
          // The menu's Stage / Unstage runs later; capture where rows are now.
          captureStaging(event.currentTarget, reduced);
          onContextMenu(event, entry);
        }}
      >
        <FileTypeIcon name={name} size={18} className="git-row__icon" />
        <span className="git-row__name">{name}</span>
        <span
          className={"git-status-badge git-status-badge--" + entry.status}
          role="img"
          aria-label={statusLabel}
          title={statusLabel}
        >
          {STATUS_LETTER[entry.status]}
        </span>
        <span className="git-row__path" title={dir || undefined} aria-hidden="true">
          {dir}
        </span>
        {renderActions({ kind: "file", name, relPath: entry.relPath, entry }, false)}
      </div>
    );
  };

  const renderNode = (node: GitTreeNode, depth: number): ReactNode => {
    if (node.kind === "file") return renderFileRow(node.entry, depth);

    const key = section + ":" + node.path;
    const open = expanded[key] ?? true;
    return (
      <div
        className="git-tree__dir"
        key={key}
        data-dir={node.path}
        data-statuses={node.statuses.join(",")}
      >
        <div className="git-tree__dir-row">
          <button
            type="button"
            data-git-row
            data-dir-toggle
            className="git-tree__dir-main"
            aria-expanded={open}
            aria-label={node.name + " — " + folderSummary(node)}
            title={node.path + " — " + folderSummary(node)}
            onClick={() => onToggleDir(key)}
            style={{ paddingLeft: 4 + depth * 14 } as CSSProperties}
          >
            <LineIcon
              icon={ChevronRight}
              size={12}
              className={clsx("git-tree__chevron", open && "is-open")}
              aria-hidden="true"
            />
            <FileTypeIcon name={node.name} isDir expanded={open} size={18} />
            <span className="git-tree__dir-name">{node.name}</span>
            <span className="git-tree__count" aria-hidden="true">
              {node.count}
            </span>
          </button>
          {renderActions(node, true)}
        </div>
        {open ? (
          <div className="git-tree__children" role="group">
            {node.dirs.map((child) => renderNode(child, depth + 1))}
            {node.files.map((child) => renderNode(child, depth + 1))}
          </div>
        ) : null}
      </div>
    );
  };

  const onTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = Array.from(
      treeRef.current?.querySelectorAll<HTMLElement>("[data-git-row]") ?? [],
    );
    const index = rows.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    event.preventDefault();
    const next =
      event.key === "ArrowDown"
        ? Math.min(rows.length - 1, index + 1)
        : Math.max(0, index - 1);
    rows[next]?.focus();
  };

  if (entries.length === 0) return null;

  return (
    <section className="git-group git-section" data-section={section} aria-label={label}>
      <header className="git-group__head git-section__head">
        <span
          className={
            "git-group__dot git-group__dot--" +
            (section === "staged"
              ? "added"
              : section === "changes"
                ? "modified"
                : section === "conflicted"
                  ? "conflicted"
                  : "untracked")
          }
          aria-hidden="true"
        />
        <span className="git-group__label">{label}</span>
        {section === "staged" && onSectionUnstage ? (
          <button
            type="button"
            className="git-group__action"
            data-action="unstage-all"
            disabled={busy}
            title={t("git.unstageAll")}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              captureStaging(event.currentTarget, reduced);
              onSectionUnstage();
            }}
          >
            <LineIcon icon={Minus} size={12} aria-hidden="true" />
            {t("git.unstageAll")}
          </button>
        ) : null}
        {section !== "staged" && section !== "conflicted" && onSectionStage ? (
          <button
            type="button"
            className="git-group__action"
            data-action="stage-all"
            disabled={busy}
            title={t("git.stageAll")}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              captureStaging(event.currentTarget, reduced);
              onSectionStage();
            }}
          >
            <LineIcon icon={Plus} size={12} aria-hidden="true" />
            {t("git.stageAll")}
          </button>
        ) : null}
        <span className="git-group__count">{entries.length}</span>
      </header>
      <div
        ref={treeRef}
        className={clsx("git-group__rows", "git-tree", mode === "flat" && "is-flat")}
        role="tree"
        aria-label={label}
        data-mode={mode}
        onKeyDown={onTreeKeyDown}
        onDragStart={(event) => event.preventDefault()}
      >
        {mode === "flat"
          ? flatEntries.map((entry) => renderFileRow(entry, 0))
          : tree.map((node) => renderNode(node, 0))}
      </div>
    </section>
  );
}
