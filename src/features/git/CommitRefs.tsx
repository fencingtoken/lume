import clsx from "clsx";
import { Cloud, CloudOff, GitBranch, Tag } from "lucide-react";
import type { GitCommitRef } from "@/types";
import { useT } from "@/i18n";
import { LineIcon } from "@/ui/icon";

interface CommitRefsProps {
  refs?: GitCommitRef[];
  localOnly?: boolean;
  className?: string;
}

/**
 * Branch / remote / tag decorations and the local-only marker shared by commit
 * history rows and the commit detail header.
 */
export function CommitRefs({ refs, localOnly, className }: CommitRefsProps) {
  const t = useT();
  const list = refs ?? [];
  if (list.length === 0 && !localOnly) return null;

  const tooltip = (reference: GitCommitRef) => {
    const kind =
      reference.kind === "remote"
        ? t("git.remote")
        : reference.kind === "tag"
          ? t("git.tag")
          : reference.isHead
            ? t("git.head")
            : t("git.localBranch");
    return `${kind} · ${reference.name}`;
  };

  return (
    <span
      className={clsx("git-commit__refs", className)}
      role="group"
      aria-label={t("git.refs")}
    >
      {list.map((reference) => {
        const Icon =
          reference.kind === "remote" ? Cloud : reference.kind === "tag" ? Tag : GitBranch;
        return (
          <span
            key={`${reference.kind}:${reference.name}`}
            className={clsx(
              "git-ref",
              `git-ref--${reference.kind}`,
              reference.isHead && "is-head",
            )}
            title={tooltip(reference)}
            data-ref-kind={reference.kind}
            data-ref-name={reference.name}
          >
            <LineIcon icon={Icon} size={10} aria-hidden="true" />
            {reference.isHead ? (
              <span className="git-ref__head">{t("git.head")}</span>
            ) : null}
            <span className="git-ref__name">{reference.name}</span>
          </span>
        );
      })}
      {localOnly ? (
        <span
          className="git-ref git-ref--local"
          data-ref-local
          data-tip={t("git.localOnlyHint")}
          data-tip-pos="top"
          aria-label={t("git.localOnlyHint")}
        >
          <LineIcon icon={CloudOff} size={10} aria-hidden="true" />
          <span className="git-ref__name">{t("git.localOnly")}</span>
        </span>
      ) : null}
    </span>
  );
}
