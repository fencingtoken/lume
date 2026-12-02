import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { Check, ChevronDown, ChevronUp, CircleAlert, GitCommitHorizontal, Pencil } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { Spinner } from "@/ui/Spinner";
import { LineIcon } from "@/ui/icon";

export interface CommitRootOption {
  path: string;
  name: string;
  staged: number;
}

interface CommitComposerProps {
  message: string;
  onMessageChange: (value: string) => void;
  stagedCount: number;
  /** The next commit replaces HEAD instead of adding one. */
  amend: boolean;
  onAmendChange: (value: boolean) => void;
  /** False when the repository has no commit to amend. */
  amendable: boolean;
  busy: boolean;
  error: string | null;
  onCommit: () => void;
  /** Multi-root groups commit into one repository at a time. */
  roots?: CommitRootOption[];
  activeRootPath?: string | null;
  onSelectRoot?: (path: string) => void;
}

const COLLAPSE_KEY = "lume.git.commitBox";

/** The user's last explicit choice, or null when they never toggled the box. */
function readCollapsePref(): boolean | null {
  try {
    const value = window.localStorage.getItem(COLLAPSE_KEY);
    return value === "closed" ? true : value === "open" ? false : null;
  } catch {
    return null;
  }
}

function writeCollapsePref(collapsed: boolean) {
  try {
    window.localStorage.setItem(COLLAPSE_KEY, collapsed ? "closed" : "open");
  } catch {
    // Private mode or a full quota: the choice just lasts for this session.
  }
}

/**
 * Commit composer pinned below the Changes tree. The button is disabled until
 * there is both a message and a staged change; Cmd/Ctrl+Enter commits.
 * Memoized: the panel passes stable callbacks, so it only renders when its
 * own message, count or busy state changes.
 */
export const CommitComposer = memo(function CommitComposer({
  message,
  onMessageChange,
  stagedCount,
  amend,
  onAmendChange,
  amendable,
  busy,
  error,
  onCommit,
  roots,
  activeRootPath,
  onSelectRoot,
}: CommitComposerProps) {
  const t = useT();
  // Without a remembered choice the box opens as soon as something is staged.
  const [collapsed, setCollapsed] = useState(() => readCollapsePref() ?? stagedCount === 0);
  const previousStaged = useRef(stagedCount);
  useEffect(() => {
    const before = previousStaged.current;
    previousStaged.current = stagedCount;
    // Staging the first change is the moment to write the message: open the
    // box, unless the user explicitly asked to keep it closed.
    if (before === 0 && stagedCount > 0 && readCollapsePref() === null) setCollapsed(false);
  }, [stagedCount]);
  const toggle = () => {
    const next = !collapsed;
    writeCollapsePref(next);
    setCollapsed(next);
  };
  // An amend may replace only the message, so it does not need a staged change;
  // a plain commit always does.
  const canCommit =
    message.trim().length > 0 && (amend || stagedCount > 0) && !busy;
  const multiRoot = (roots?.length ?? 0) > 1;

  const hint = useMemo(() => {
    if (message.trim().length === 0) return t("git.commitEmpty");
    if (amend) return stagedCount > 0 ? t("git.amendHint") : t("git.amendHintReword");
    if (stagedCount === 0) return t("git.commitNoStaged");
    return t("git.commitShortcut");
  }, [amend, stagedCount, message, t]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || (!event.metaKey && !event.ctrlKey)) return;
    event.preventDefault();
    if (canCommit) onCommit();
  };

  return (
    <div
      className={clsx("git-commit-box", collapsed && "is-collapsed", amend && "is-amend")}
      data-commit-box
      data-commit-collapsed={collapsed ? "true" : "false"}
    >
      {/* The whole header toggles the box; the chevron stays as the labelled control. */}
      <div className="git-commit-box__head" onClick={toggle}>
        <span className="git-commit-box__title">
          <LineIcon icon={GitCommitHorizontal} size={14} aria-hidden="true" />
          {t("git.commitTitle")}
        </span>
        {amend ? (
          <span className="git-commit-box__amend-chip" data-amend-chip>
            {t("git.amend")}
          </span>
        ) : null}
        <span
          className={clsx("git-commit-box__count", stagedCount > 0 && "has-staged")}
          data-staged-count={stagedCount}
        >
          <LineIcon icon={Check} size={12} aria-hidden="true" />
          {t("git.commitStaged", { n: stagedCount })}
        </span>
        <button
          type="button"
          className="git-commit-box__collapse"
          aria-label={collapsed ? t("git.commitExpand") : t("git.commitMinimize")}
          title={collapsed ? t("git.commitExpand") : t("git.commitMinimize")}
          aria-expanded={!collapsed}
          onClick={(event) => {
            event.stopPropagation();
            toggle();
          }}
        >
          {collapsed ? <LineIcon icon={ChevronUp} size={12} /> : <LineIcon icon={ChevronDown} size={12} />}
        </button>
      </div>
      {collapsed ? null : multiRoot ? (
        <div className="git-commit-box__roots" role="tablist" aria-label={t("git.commitRoot")}>
          {roots?.map((root) => (
            <button
              key={root.path}
              type="button"
              role="tab"
              aria-selected={root.path === activeRootPath}
              className={clsx("git-root-chip", root.path === activeRootPath && "is-active")}
              title={root.path}
              data-root-path={root.path}
              onClick={() => onSelectRoot?.(root.path)}
            >
              <span className="git-root-chip__name">{root.name}</span>
              {root.staged > 0 ? <span className="git-root-chip__count">{root.staged}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {collapsed ? null : (
      <textarea
        className="git-commit-box__input"
        rows={3}
        spellCheck={false}
        placeholder={t("git.commitPlaceholder")}
        aria-label={t("git.commitPlaceholder")}
        value={message}
        onChange={(event) => onMessageChange(event.target.value)}
        onKeyDown={onKeyDown}
        disabled={busy}
      />
      )}
      {collapsed ? null : error ? (
        <div className="git-commit-box__error" role="alert">
          <LineIcon icon={CircleAlert} size={12} aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}
      {collapsed ? null : (
      <div className="git-commit-box__foot">
        <span className="git-commit-box__hint">{hint}</span>
        <Button
          variant="ghost"
          size="sm"
          className="git-commit-box__amend"
          data-action="amend"
          aria-pressed={amend}
          title={t("git.amend")}
          disabled={!amendable || busy}
          onClick={() => onAmendChange(!amend)}
        >
          <LineIcon icon={Pencil} size={12} aria-hidden="true" />
          {t("git.amend")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          className="git-commit-box__button"
          data-action="commit"
          disabled={!canCommit}
          onClick={onCommit}
        >
          {busy ? <Spinner size={12} /> : null}
          {amend ? t("git.amendCommit") : t("git.commit")}
        </Button>
      </div>
      )}
    </div>
  );
});
