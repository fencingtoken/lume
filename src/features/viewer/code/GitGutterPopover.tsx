import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { FileDiff, X } from "lucide-react";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { LineIcon } from "@/ui/icon";
import type { GitPopoverState } from "./hooks/useGitGutter";

interface GitGutterPopoverProps {
  state: GitPopoverState;
  workspaceId: string;
  onClose: () => void;
}

export function GitGutterPopover({ state, workspaceId, onClose }: GitGutterPopoverProps) {
  const t = useT();
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  const { hunk } = state;
  const label =
    hunk.kind === "added"
      ? t("code.gitGutter.added")
      : hunk.kind === "deleted"
        ? t("code.gitGutter.deleted")
        : t("code.gitGutter.modified");

  return createPortal(
    <div
      ref={boxRef}
      className="code-git-popover"
      style={{ left: state.x, top: state.y }}
      role="dialog"
      aria-label={label}
      data-git-popover={hunk.kind}
    >
      <div className="code-git-popover__head">
        <span className={clsx("code-git-popover__badge", "is-" + hunk.kind)}>{label}</span>
        <div className="code-git-popover__actions">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onClose();
              useAppStore.getState().openDiff(state.absolutePath, "modified", undefined, workspaceId);
            }}
          >
            <LineIcon icon={FileDiff} size={12} />
            {t("code.gitGutter.openDiff")}
          </Button>
          <IconButton icon={X} size="sm" label={t("common.close")} onClick={onClose} />
        </div>
      </div>
      <pre className="code-git-popover__body">
        {hunk.oldLines.map((line: string, i: number) => (
          <span key={"d" + i} className="code-git-popover__del">
            {"- " + line + "\n"}
          </span>
        ))}
        {hunk.newLines.map((line: string, i: number) => (
          <span key={"a" + i} className="code-git-popover__add">
            {"+ " + line + "\n"}
          </span>
        ))}
      </pre>
    </div>,
    document.body,
  );
}
