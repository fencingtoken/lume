import { useLayoutEffect, useRef } from "react";
import { ArrowLeftRight, Focus, GitCommitHorizontal, GitCompareArrows, FileDiff, ScrollText, X } from "lucide-react";
import type { Tab, Workspace } from "@/types";
import { useT, type TFn } from "@/i18n";
import { baseName } from "@/lib/path";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { IconButton } from "@/ui/IconButton";
import { ViewerPane } from "./ViewerPane";
import "./split.css";
import { LineIcon } from "@/ui/icon";
import { useAppStore } from "@/store/appStore";
import { EASE, MOTION, playPresence, prefersReducedMotion, waitForAnimations } from "@/lib/motion";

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

const PRESENCE_ID = "lm-split-presence";
/** The pane and divider travel this far from the right while fading. */
const ENTER_KEYFRAMES: Keyframe[] = [
  { translate: "40px 0px", opacity: 0 },
  { translate: "0px 0px", opacity: 1 },
];
/** Cloning a huge viewer DOM would cost more than the exit is worth. */
const GHOST_NODE_CAP = 4000;
const GHOST_STRIP_ATTRS = ["id", "data-pane", "data-tab-id", "data-focused", "aria-label", "contenteditable", "tabindex", "role", "title"];

/** True between a pane unmount that keeps the split open (swap, retarget,
 *  external reload) and the end of that commit, when the new pane mounts. */
let remounting = false;

function presenceTiming() {
  return { duration: MOTION.splitEnter, exitDuration: MOTION.splitExit, easing: EASE.emphasized, id: PRESENCE_ID };
}

/**
 * A static copy of the closing pane, left in place for its exit. Identity
 * attributes and the --secondary class are dropped so nothing queries it as
 * the pane; media and frames become empty boxes (a cloned iframe would load
 * again); scroll offsets are copied so the text does not jump to the top.
 */
function buildGhost(section: HTMLElement): { ghost: HTMLElement; restoreScroll: () => void } {
  const heavy = section.getElementsByTagName("*").length > GHOST_NODE_CAP;
  const ghost = section.cloneNode(!heavy) as HTMLElement;
  if (heavy) {
    const header = section.querySelector(".split-pane__header");
    if (header) ghost.appendChild(header.cloneNode(true));
    const body = document.createElement("div");
    body.className = "app-viewer__pane-body split-pane__body";
    ghost.appendChild(body);
  }
  const scrolled: Array<[HTMLElement, number, number]> = [];
  if (!heavy) {
    const source = section.querySelectorAll<HTMLElement>("*");
    const copy = ghost.querySelectorAll<HTMLElement>("*");
    source.forEach((node, index) => {
      if ((node.scrollTop || node.scrollLeft) && copy[index]) scrolled.push([copy[index], node.scrollTop, node.scrollLeft]);
    });
  }
  for (const node of Array.from(ghost.querySelectorAll("iframe, video, audio, object, embed, canvas"))) {
    const box = document.createElement("div");
    box.className = node.getAttribute("class") ?? "";
    box.setAttribute("style", node.getAttribute("style") ?? "");
    node.replaceWith(box);
  }
  for (const node of [ghost, ...Array.from(ghost.querySelectorAll("*"))]) {
    for (const attr of GHOST_STRIP_ATTRS) node.removeAttribute(attr);
  }
  ghost.className = "app-viewer__pane split-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  const restoreScroll = () => {
    for (const [node, top, left] of scrolled) {
      node.scrollTop = top;
      node.scrollLeft = left;
    }
  };
  return { ghost, restoreScroll };
}

/**
 * Split open/close motion. Open: the pane and the divider enter from the
 * right (translate + opacity, WAAPI). Close: React has already removed the
 * pane, so a copy leaves to the right. Reopening mid-exit (or closing
 * mid-entrance) continues from the current position. Divider drags never
 * touch this: only mount and unmount animate.
 */
function useSplitPresence(sectionRef: { current: HTMLElement | null }, workspaceId: string): void {
  useLayoutEffect(() => {
    const section = sectionRef.current;
    const parent = section?.parentElement;
    if (!section || !parent) return;
    const previous = section.previousElementSibling;
    const splitter = previous instanceof HTMLElement && previous.classList.contains("app-splitter") ? previous : null;
    const reduced = prefersReducedMotion() || document.visibilityState !== "visible";
    let resumeAt: number | null = null;
    for (const ghost of Array.from(parent.querySelectorAll<HTMLElement>(":scope > .split-ghost"))) {
      const exit = ghost.getAnimations().find((animation) => animation.id === PRESENCE_ID);
      if (exit && resumeAt === null) resumeAt = Number(exit.currentTime ?? 0);
      ghost.remove();
    }
    if (!remounting && !reduced) {
      section.dataset.entering = "true";
      for (const element of splitter ? [section, splitter] : [section]) {
        const animation = playPresence(element, ENTER_KEYFRAMES, true, presenceTiming());
        if (animation && resumeAt !== null) animation.currentTime = resumeAt;
      }
      void waitForAnimations(section, { timeoutMs: MOTION.splitEnter }).then(() => {
        delete section.dataset.entering;
      });
    }

    return () => {
      const state = useAppStore.getState();
      if (state.secondaryTabId !== null && state.activeWorkspaceId === workspaceId && !state.welcomeOpen) {
        // Same split, new pane (swap, another tab to the side): no exit.
        remounting = true;
        queueMicrotask(() => {
          remounting = false;
        });
        return;
      }
      // Workspace switches and the welcome screen replace the stage: no exit.
      if (state.activeWorkspaceId !== workspaceId || state.welcomeOpen) return;
      if (prefersReducedMotion() || document.visibilityState !== "visible" || !section.isConnected) return;
      const entrance = section.getAnimations().find((animation) => animation.id === PRESENCE_ID);
      const progress = entrance ? Number(entrance.currentTime ?? MOTION.splitEnter) : MOTION.splitEnter;
      entrance?.cancel();
      const box = section.getBoundingClientRect();
      const frame = parent.getBoundingClientRect();
      const { ghost, restoreScroll } = buildGhost(section);
      Object.assign(ghost.style, {
        left: box.left - frame.left + "px",
        top: box.top - frame.top + "px",
        width: box.width + "px",
        height: box.height + "px",
      });
      parent.appendChild(ghost);
      restoreScroll();
      const exit = playPresence(ghost, ENTER_KEYFRAMES, false, presenceTiming());
      if (exit) exit.currentTime = Math.min(progress, MOTION.splitEnter);
      void waitForAnimations(ghost, { timeoutMs: MOTION.splitExit }).then(() => ghost.remove());
    };
  }, [sectionRef, workspaceId]);
}

/** Full-path tooltip for the secondary header; a comparison shows both sides. */
function paneTooltip(tab: Tab): string {
  if (tab.target.kind === "file-diff") {
    return tab.target.left.path + " ↔ " + tab.target.right.path;
  }
  if (tab.target.kind === "file" || tab.target.kind === "git-diff") return tab.target.path;
  if (tab.target.kind === "file-rev") return tab.target.path + " @ " + tab.target.shortRev;
  if (tab.target.kind === "git-range" || tab.target.kind === "git-story") return tab.target.rootPath;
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
  const sectionRef = useRef<HTMLElement>(null);
  useSplitPresence(sectionRef, workspace.id);
  return (
    <section
      ref={sectionRef}
      className={"app-viewer__pane app-viewer__pane--secondary" + (active ? " is-focused" : "")}
      data-pane="secondary"
      data-tab-id={tab.id}
      data-focused={active ? "true" : "false"}
      aria-label={t("split.secondaryPane")}
      onPointerDownCapture={onFocus}
    >
      <header className="split-pane__header" data-focused={active ? "true" : "false"}>
        {kind === "file" || kind === "file-rev" ? (
          <FileTypeIcon name={baseName(tab.target.path)} size={15} className="split-pane__icon" />
        ) : kind === "git-diff" ? (
          <LineIcon icon={GitCompareArrows} size={14} className="split-pane__icon" />
        ) : kind === "file-diff" ? (
          <LineIcon icon={FileDiff} size={14} className="split-pane__icon" />
        ) : kind === "git-story" ? (
          <LineIcon icon={ScrollText} size={14} className="split-pane__icon" />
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
