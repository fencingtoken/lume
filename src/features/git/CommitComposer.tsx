import { memo, useMemo, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { Check, CircleAlert, GitCommitHorizontal, Minus, Plus } from "lucide-react";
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
  busy: boolean;
  error: string | null;
  onCommit: () => void;
  /** Multi-root groups commit into one repository at a time. */
  roots?: CommitRootOption[];
  activeRootPath?: string | null;
  onSelectRoot?: (path: string) => void;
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
  busy,
  error,
  onCommit,
  roots,
  activeRootPath,
  onSelectRoot,
}: CommitComposerProps) {
  const t = useT();
  const [collapsed, setCollapsed] = useState(true);
  const canCommit = message.trim().length > 0 && stagedCount > 0 && !busy;
  const multiRoot = (roots?.length ?? 0) > 1;

  const hint = useMemo(() => {
    if (stagedCount === 0) return t("git.commitNoStaged");
    if (message.trim().length === 0) return t("git.commitEmpty");
    return t("git.commitShortcut");
  }, [stagedCount, message, t]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || (!event.metaKey && !event.ctrlKey)) return;
    event.preventDefault();
    if (canCommit) onCommit();
  };

  return (
    <div
      className={clsx("git-commit-box", collapsed && "is-collapsed")}
      data-commit-box
      data-commit-collapsed={collapsed ? "true" : "false"}
    >
      <div className="git-commit-box__head">
        <span className="git-commit-box__title">
          <LineIcon icon={GitCommitHorizontal} size={14} aria-hidden="true" />
          {t("git.commitTitle")}
        </span>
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
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? <LineIcon icon={Plus} size={12} /> : <LineIcon icon={Minus} size={12} />}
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
          variant="primary"
          size="sm"
          className="git-commit-box__button"
          data-action="commit"
          disabled={!canCommit}
          onClick={onCommit}
        >
          {busy ? <Spinner size={12} /> : null}
          {t("git.commit")}
        </Button>
      </div>
      )}
    </div>
  );
});
