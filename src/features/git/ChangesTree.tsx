import {
  createContext,
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import clsx from "clsx";
import { Check, ChevronRight, Circle, CircleCheck, Minus, Plus, Trash2, Undo2 } from "lucide-react";
import type { GitStatusEntry } from "@/types";
import { useT } from "@/i18n";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { fileDir, STATUS_LABEL_KEY, STATUS_LETTER } from "./diffModel";
import { filesInNode, type GitTreeDir, type GitTreeFile, type GitTreeNode } from "./gitTree";
import { cachedGitTree, stabilizeTree } from "./gitTreeReuse";
import { LineIcon } from "@/ui/icon";
import { useReducedMotion } from "@/hooks/useMotion";
import { captureStaging, playStaging } from "./stagingFlip";
import { shortcut } from "@/lib/platform";

export type GitRowAction = "stage" | "unstage" | "discard";

export type GitSectionId = "staged" | "changes" | "untracked" | "conflicted";

export type GitChangesMode = "tree" | "flat";

interface ChangesSectionProps {
  section: GitSectionId;
  label: string;
  entries: GitStatusEntry[];
  /** Repository root the rows belong to; handed back with every action. */
  rootPath: string;
  mode: GitChangesMode;
  /** Expansion key (section + ":" + folder path) -> open state. Defaults to open. */
  expanded: Record<string, boolean>;
  busy: boolean;
  onToggleDir: (key: string) => void;
  onOpen: (entry: GitStatusEntry) => void;
  onContextMenu: (event: MouseEvent, entry: GitStatusEntry) => void;
  /** Files is always concrete files (folders are expanded by the caller). */
  onAction: (action: GitRowAction, files: GitTreeFile[], rootPath: string) => void;
  /** Section-wide action on the group header (stage all / unstage all). */
  onSectionStage?: (entries: GitStatusEntry[], rootPath: string) => void;
  onSectionUnstage?: (entries: GitStatusEntry[], rootPath: string) => void;
  /** Discard every unstaged tracked change or every untracked file of a section. */
  onSectionDiscard?: (section: GitSectionId, entries: GitStatusEntry[], rootPath: string) => void;
  /** Viewed marks of this root (relative path -> mark); see store/slices/review.ts. */
  viewed?: Record<string, unknown>;
  /** Files that changed after they were marked viewed. */
  stale?: Record<string, true>;
  onToggleViewed?: (entry: GitStatusEntry, rootPath: string) => void;
}

interface ActionSpec {
  action: GitRowAction;
  label: string;
  folderLabel: string;
  icon: typeof Plus;
  danger?: boolean;
}

/**
 * Row callbacks shared by every row of a section. The object never changes
 * identity (it reads the latest section props), so memoized rows only render
 * when their own entry, depth or expansion changes.
 */
interface RowApi {
  open: (entry: GitStatusEntry) => void;
  contextMenu: (event: MouseEvent<HTMLElement>, entry: GitStatusEntry) => void;
  toggleDir: (key: string) => void;
  trigger: (event: MouseEvent<HTMLButtonElement>, action: GitRowAction, files: GitTreeFile[]) => void;
  toggleViewed: (entry: GitStatusEntry) => void;
}

/** Viewed state per relative path, read by rows through context (no prop drilling through folders). */
const ReviewContext = createContext<{ viewed?: Record<string, unknown>; stale?: Record<string, true>; enabled: boolean }>({
  enabled: false,
});

/** Layout of the section: tree rows leave the folder out (their parents show it). */
const ModeContext = createContext<GitChangesMode>("tree");

/**
 * The write-busy flag of the section. Row buttons own no disabled prop: the
 * section writes `disabled` on its buttons when busy flips and a new button
 * copies it on mount, so a stage request does not re-render 600 buttons twice.
 */
const BusyContext = createContext<{ readonly current: boolean }>({ current: false });

const ActionButton = memo(function ActionButton({
  spec,
  folder,
  onTrigger,
}: {
  spec: ActionSpec;
  folder: boolean;
  onTrigger: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const busy = useContext(BusyContext);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (buttonRef.current) buttonRef.current.disabled = busy.current;
  }, [busy]);
  const Icon = spec.icon;
  return (
    <button
      ref={buttonRef}
      type="button"
      className={clsx("git-row__action", spec.danger && "is-danger")}
      data-action={spec.action}
      data-scope={folder ? "folder" : "file"}
      aria-label={folder ? spec.folderLabel : spec.label}
      title={folder ? spec.folderLabel : spec.label}
      onClick={onTrigger}
    >
      <LineIcon icon={Icon} size={12} aria-hidden="true" />
    </button>
  );
});

/** The action slot is always laid out (never overlaid) so status, path and
 * folder counts never sit underneath a hover control. */
function RowActions({
  node,
  folder,
  actions,
  api,
}: {
  node: GitTreeNode;
  folder: boolean;
  actions: ActionSpec[];
  api: RowApi;
}) {
  // Folder file lists are collected on click; building them for every folder
  // on every render cost O(files x depth) per keystroke in the composer.
  return (
    <span className={clsx("git-row__actions", actions.length === 0 && "is-empty")}>
      {actions.map((spec) => (
        <ActionButton
          key={spec.action}
          spec={spec}
          folder={folder}
          onTrigger={(event) => api.trigger(event, spec.action, filesInNode(node))}
        />
      ))}
    </span>
  );
}

const FileRow = memo(function FileRow({
  entry,
  depth,
  actions,
  api,
}: {
  entry: GitStatusEntry;
  depth: number;
  actions: ActionSpec[];
  api: RowApi;
}) {
  const t = useT();
  const review = useContext(ReviewContext);
  const mode = useContext(ModeContext);
  const viewed = Boolean(review.viewed?.[entry.relPath]);
  const stale = !viewed && Boolean(review.stale?.[entry.relPath]);
  const name = entry.relPath.slice(entry.relPath.lastIndexOf("/") + 1);
  const dir = fileDir(entry.relPath);
  const statusLabel = t(STATUS_LABEL_KEY[entry.status]);
  const reviewLabel = viewed ? t("git.review.unmarkViewed") : t("git.review.markViewed");
  const stateLabel = viewed ? " — " + t("git.review.viewed") : stale ? " — " + t("git.review.changedSince") : "";
  // Absent for binary / large files and long lists (git/status.rs); zeros stay hidden.
  const additions = entry.additions ? t("git.additions", { n: entry.additions }) : "";
  const deletions = entry.deletions ? t("git.deletions", { n: entry.deletions }) : "";
  const countsLabel = additions || deletions ? " " + [additions, deletions].filter(Boolean).join(" ") : "";
  return (
    <div
      className={clsx("git-row git-tree__file", viewed && "is-viewed", stale && "is-stale")}
      data-git-row
      data-rel-path={entry.relPath}
      data-status={entry.status}
      data-staged={entry.staged ? "true" : "false"}
      data-viewed={viewed ? "true" : undefined}
      data-review-stale={stale ? "true" : undefined}
      role="button"
      tabIndex={0}
      aria-label={entry.relPath + " — " + statusLabel + countsLabel + stateLabel}
      title={entry.relPath + " — " + statusLabel + countsLabel + stateLabel}
      style={{ paddingLeft: 20 + depth * 14 } as CSSProperties}
      onClick={() => api.open(entry)}
      onKeyDown={(event) => {
        // ⌥V on a focused row flips its viewed mark (the global ⌥V needs a diff tab).
        if (review.enabled && event.altKey && !event.metaKey && !event.ctrlKey && event.code === "KeyV") {
          event.preventDefault();
          api.toggleViewed(entry);
          return;
        }
        if (event.key !== "Enter" && event.key !== " ") return;
        // Enter/Space on a nested stage/discard button must activate that
        // button, not open the diff (preventDefault here cancelled its click).
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        api.open(entry);
      }}
      onContextMenu={(event) => api.contextMenu(event, entry)}
    >
      {review.enabled ? (
        <button
          type="button"
          className={clsx("git-row__viewed", viewed && "is-checked")}
          role="checkbox"
          aria-checked={viewed}
          aria-label={reviewLabel}
          title={reviewLabel + " · " + shortcut("alt+v")}
          data-action="toggle-viewed"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            api.toggleViewed(entry);
          }}
        >
          <LineIcon icon={viewed ? CircleCheck : Circle} size={14} aria-hidden="true" />
        </button>
      ) : null}
      <FileTypeIcon name={name} size={18} className="git-row__icon" />
      <span className="git-row__name">{name}</span>
      {stale ? (
        <span className="git-row__stale" title={t("git.review.changedSince")}>
          {t("git.review.changedShort")}
        </span>
      ) : null}
      <span
        className={"git-status-badge git-status-badge--" + entry.status}
        role="img"
        aria-label={statusLabel}
        title={statusLabel}
      >
        {STATUS_LETTER[entry.status]}
      </span>
      {/* Kept empty in the tree as the spacer that right-aligns the counts and actions. */}
      <span className="git-row__path" title={mode === "flat" ? dir || undefined : undefined} aria-hidden="true">
        {mode === "flat" ? dir : null}
      </span>
      {countsLabel ? (
        <span className="git-row__stats" aria-hidden="true">
          {additions ? <span className="git-row__add">{additions}</span> : null}
          {deletions ? <span className="git-row__del">{deletions}</span> : null}
        </span>
      ) : null}
      <RowActions
        node={{ kind: "file", name, relPath: entry.relPath, entry, oldPath: entry.oldPath ?? null }}
        folder={false}
        actions={actions}
        api={api}
      />
    </div>
  );
});

function fileKey(entry: GitStatusEntry): string {
  return entry.relPath + ":" + entry.staged + ":" + entry.status;
}

const DirRow = memo(function DirRow({
  node,
  depth,
  section,
  expanded,
  actions,
  api,
}: {
  node: GitTreeDir;
  depth: number;
  section: GitSectionId;
  expanded: Record<string, boolean>;
  actions: ActionSpec[];
  api: RowApi;
}) {
  const t = useT();
  const key = section + ":" + node.path;
  const open = expanded[key] ?? true;
  const statuses = node.statuses.map((status) => t(STATUS_LABEL_KEY[status])).join(" / ");
  const summary =
    node.count === 1
      ? t("git.folderStatusOne", { statuses })
      : t("git.folderStatus", { count: node.count, statuses });
  return (
    <div className="git-tree__dir" data-dir={node.path} data-statuses={node.statuses.join(",")}>
      <div className="git-tree__dir-row">
        <button
          type="button"
          data-git-row
          data-dir-toggle
          className="git-tree__dir-main"
          aria-expanded={open}
          aria-label={node.name + " — " + summary}
          title={node.path + " — " + summary}
          onClick={() => api.toggleDir(key)}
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
        <RowActions node={node} folder actions={actions} api={api} />
      </div>
      {open ? (
        <div className="git-tree__children" role="group">
          {node.dirs.map((child) => (
            <DirRow
              key={section + ":" + child.path}
              node={child}
              depth={depth + 1}
              section={section}
              expanded={expanded}
              actions={actions}
              api={api}
            />
          ))}
          {node.files.map((child) => (
            <FileRow key={fileKey(child.entry)} entry={child.entry} depth={depth + 1} actions={actions} api={api} />
          ))}
        </div>
      ) : null}
    </div>
  );
});

export const ChangesSection = memo(function ChangesSection({
  section,
  label,
  entries,
  rootPath,
  mode,
  expanded,
  busy,
  onToggleDir,
  onOpen,
  onContextMenu,
  onAction,
  onSectionStage,
  onSectionUnstage,
  onSectionDiscard,
  viewed,
  stale,
  onToggleViewed,
}: ChangesSectionProps) {
  const t = useT();
  const treeRef = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  // Staging FLIP: positions are captured on intent; the first commit whose rows
  // differ plays one slide for the whole list (see stagingFlip.ts).
  useLayoutEffect(() => playStaging(reduced));

  // Rows read the latest props through one stable object (see RowApi).
  const latest = useRef({ busy, reduced, rootPath, onToggleDir, onOpen, onContextMenu, onAction, onToggleViewed });
  useLayoutEffect(() => {
    latest.current = { busy, reduced, rootPath, onToggleDir, onOpen, onContextMenu, onAction, onToggleViewed };
  });
  const reviewValue = useMemo(
    () => ({ viewed, stale, enabled: Boolean(onToggleViewed) }),
    [viewed, stale, onToggleViewed],
  );
  // See BusyContext: one DOM pass instead of a render of every row button.
  const busyRef = useRef(busy);
  useLayoutEffect(() => {
    busyRef.current = busy;
    const buttons = treeRef.current?.querySelectorAll<HTMLButtonElement>(".git-row__action") ?? [];
    for (const button of Array.from(buttons)) button.disabled = busy;
  }, [busy]);
  const [api] = useState<RowApi>(() => ({
    open: (entry) => latest.current.onOpen(entry),
    contextMenu: (event, entry) => {
      // The menu's Stage / Unstage runs later; capture where rows are now.
      captureStaging(event.currentTarget, latest.current.reduced);
      latest.current.onContextMenu(event, entry);
    },
    toggleDir: (key) => latest.current.onToggleDir(key),
    toggleViewed: (entry) => latest.current.onToggleViewed?.(entry, latest.current.rootPath),
    trigger: (event, action, files) => {
      event.preventDefault();
      event.stopPropagation();
      const current = latest.current;
      if (current.busy || files.length === 0) return;
      captureStaging(event.currentTarget, current.reduced);
      current.onAction(action, files, current.rootPath);
    },
  }));

  // Only the active layout is built. Unchanged folders and files keep their
  // node objects across status refreshes so their rows skip rendering.
  const previousTree = useRef<GitTreeNode[]>([]);
  const tree = useMemo(() => {
    if (mode === "flat") return [];
    const next = stabilizeTree(previousTree.current, cachedGitTree(entries));
    previousTree.current = next;
    return next;
  }, [entries, mode]);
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
          // Undo for edits that go back to the index, Trash for files that leave.
          icon: section === "untracked" ? Trash2 : Undo2,
          danger: true,
        },
      ];
    }
    // Staging a conflicted file is how git marks it resolved.
    return [
      {
        action: "stage",
        label: t("git.markResolved"),
        folderLabel: t("git.markResolvedFolder"),
        icon: Check,
      },
    ];
  }, [section, t]);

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

  // Only Unstaged and Untracked can be discarded as a whole; Staged entries
  // are not discardable and conflicted files must be resolved explicitly.
  const discardable =
    (section === "changes" || section === "untracked") &&
    entries.some((entry) => !entry.staged && entry.status !== "conflicted");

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
              onSectionUnstage(entries, rootPath);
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
              onSectionStage(entries, rootPath);
            }}
          >
            <LineIcon icon={Plus} size={12} aria-hidden="true" />
            {t("git.stageAll")}
          </button>
        ) : null}
        {discardable && onSectionDiscard ? (
          <button
            type="button"
            className="git-group__action"
            data-action="discard-all"
            disabled={busy}
            aria-label={section === "untracked" ? t("git.deleteAllTitle") : t("git.discardAllTitle")}
            title={section === "untracked" ? t("git.deleteAllTitle") : t("git.discardAllTitle")}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onSectionDiscard(section, entries, rootPath);
            }}
          >
            <LineIcon icon={section === "untracked" ? Trash2 : Undo2} size={12} aria-hidden="true" />
            {t("git.discardAll")}
          </button>
        ) : null}
        <span className="git-group__count">{entries.length}</span>
      </header>
      {section === "conflicted" ? (
        <div className="git-root-empty" data-conflict-hint>
          {t("git.conflictHint")}
        </div>
      ) : null}
      <div
        ref={treeRef}
        className={clsx("git-group__rows", "git-tree", mode === "flat" && "is-flat")}
        role="tree"
        aria-label={label}
        data-mode={mode}
        onKeyDown={onTreeKeyDown}
        onDragStart={(event) => event.preventDefault()}
      >
        <ModeContext.Provider value={mode}>
        <ReviewContext.Provider value={reviewValue}>
        <BusyContext.Provider value={busyRef}>
          {mode === "flat"
            ? flatEntries.map((entry) => (
                <FileRow key={fileKey(entry)} entry={entry} depth={0} actions={actions} api={api} />
              ))
            : tree.map((node) =>
                node.kind === "file" ? (
                  <FileRow key={fileKey(node.entry)} entry={node.entry} depth={0} actions={actions} api={api} />
                ) : (
                  <DirRow
                    key={section + ":" + node.path}
                    node={node}
                    depth={0}
                    section={section}
                    expanded={expanded}
                    actions={actions}
                    api={api}
                  />
                ),
              )}
        </BusyContext.Provider>
        </ReviewContext.Provider>
        </ModeContext.Provider>
      </div>
    </section>
  );
});
