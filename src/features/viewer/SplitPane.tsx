import { ArrowLeftRight, Focus, GitCommitHorizontal, GitCompareArrows, FileDiff, X } from "lucide-react";
import type { Tab, Workspace } from "@/types";
import { useT, type TFn } from "@/i18n";
import { baseName } from "@/lib/path";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { IconButton } from "@/ui/IconButton";
import { ViewerPane } from "./ViewerPane";
import "./split.css";
import { LineIcon } from "@/ui/icon";

interface SplitPaneProps {
  tab: Tab;
  workspace: Workspace;
  /** True when this pane owns the focused context (outline, save commands). */
  active: boolean;
  onFocus: () => void;
  onSwap: () => void;
  onClose: () => void;
  /**
   * Exposes the body element so the cached-viewer layer for this tab can be
   * mounted inside the pane without React re-parenting (and remounting) it.
   */
  bodyRef?: (node: HTMLDivElement | null) => void;
  /**
   * False when the tab is served from the viewer cache: the cached layer fills
   * the body instead of a freshly rendered ViewerPane.
   */
  showViewer?: boolean;
}

/** Full-path tooltip for the secondary header; a comparison shows both sides. */
function paneTooltip(tab: Tab): string {
  if (tab.target.kind === "file-diff") {
    return tab.target.left.path + " ↔ " + tab.target.right.path;
  }
  if (tab.target.kind === "file" || tab.target.kind === "git-diff") return tab.target.path;
  return tab.title;
}

/** Same label rules as the tab bar, so both surfaces always agree. */
function paneLabel(tab: Tab, t: TFn): string {
  if (tab.target.kind === "git-diff") return t("tabs.diffLabel", { name: tab.title });
  if (tab.target.kind === "commit") return t("tabs.commitLabel", { id: tab.title });
  return tab.title;
}

/**
 * Secondary pane of the split view: a quiet header (icon, title, dirty dot,
 * focus / swap / close controls) above its own viewer. The primary pane has no
 * header on purpose — the tab bar already identifies it.
 */
export function SplitPane({
  tab,
  workspace,
  active,
  onFocus,
  onSwap,
  onClose,
  bodyRef,
  showViewer = true,
}: SplitPaneProps) {
  const t = useT();
  const kind = tab.target.kind;
  return (
    <section
      className={"app-viewer__pane app-viewer__pane--secondary" + (active ? " is-focused" : "")}
      data-pane="secondary"
      data-tab-id={tab.id}
      data-focused={active ? "true" : "false"}
      aria-label={t("split.secondaryPane")}
      onPointerDownCapture={onFocus}
    >
      <header className="split-pane__header" data-focused={active ? "true" : "false"}>
        {kind === "file" ? (
          <FileTypeIcon name={baseName(tab.target.path)} size={15} className="split-pane__icon" />
        ) : kind === "git-diff" ? (
          <LineIcon icon={GitCompareArrows} size={14} className="split-pane__icon" />
        ) : kind === "file-diff" ? (
          <LineIcon icon={FileDiff} size={14} className="split-pane__icon" />
        ) : (
          <LineIcon icon={GitCommitHorizontal} size={14} className="split-pane__icon" />
        )}
        <span className="split-pane__title" title={paneTooltip(tab)}>
          {paneLabel(tab, t)}
        </span>
        {tab.dirty ? (
          <span
            className="split-pane__dirty"
            role="img"
            title={t("edit.unsaved")}
            aria-label={t("edit.unsaved")}
          />
        ) : null}
        <div className="split-pane__actions">
          <IconButton
            icon={Focus}
            label={t("split.focus")}
            size="sm"
            iconSize={14}
            active={active}
            aria-pressed={active}
            tip={false}
            onClick={onFocus}
          />
          <IconButton
            icon={ArrowLeftRight}
            label={t("split.swap")}
            size="sm"
            iconSize={14}
            tip={false}
            onClick={onSwap}
          />
          <IconButton
            icon={X}
            label={t("split.close")}
            size="sm"
            iconSize={14}
            tip={false}
            onClick={onClose}
          />
        </div>
      </header>
      <div className="app-viewer__pane-body split-pane__body" ref={bodyRef}>
        {showViewer ? <ViewerPane tab={tab} workspace={workspace} active={active} /> : null}
      </div>
    </section>
  );
}
