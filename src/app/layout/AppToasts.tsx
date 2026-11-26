import { useLayoutEffect, useRef } from "react";
import { useT } from "@/i18n";
import { useReducedMotion } from "@/hooks/useMotion";
import { flip, MOTION, waitForAnimations, type FlipSnapshot } from "@/lib/motion";
import { formatBytes } from "@/lib/format";
import type { DraftNotice, WorkspaceNotice } from "@/types";

interface AppToastsProps {
  workspaceError: string | null;
  setWorkspaceError: (message: string | null) => void;
  notice: WorkspaceNotice | null;
  dismissNotice: () => void;
  fsNotice: number | null;
  dismissFsNotice: () => void;
  draftNotice: DraftNotice | null;
  dismissDraftNotice: () => void;
}

/** Leaving copies get these names, so selectors for live toasts never match them. */
function toGhost(node: HTMLElement): HTMLElement {
  const ghost = node.cloneNode(true) as HTMLElement;
  for (const element of [ghost, ...Array.from(ghost.querySelectorAll<HTMLElement>("[class]"))]) {
    element.className = element.className.replace(/\bapp-toast/g, "lm-toast-ghost");
  }
  ghost.removeAttribute("role");
  ghost.removeAttribute("aria-live");
  ghost.removeAttribute("data-toast");
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  return ghost;
}

/**
 * Stack motion (docs/MOTION.md, "Toasts"): one bottom-anchored stack. Before a
 * commit that adds or removes a toast, the current boxes are recorded; after
 * it, the toasts that stayed FLIP to their new slots, a new one pops in, and a
 * dismissed one leaves as a copy that fades out where it was (the store has
 * already dropped it, so nothing waits). Reduced motion: instant.
 */
function useToastStackMotion(keys: string) {
  const reduced = useReducedMotion();
  const stackRef = useRef<HTMLDivElement>(null);
  const ghostsRef = useRef<HTMLDivElement>(null);
  const last = useRef<{ keys: string; nodes: Map<string, HTMLElement> }>({ keys, nodes: new Map() });
  const before = useRef<{ rects: FlipSnapshot; nodes: Map<string, HTMLElement>; boxes: Map<string, DOMRect> } | null>(null);

  // First: measure in render, while the DOM still shows the previous toasts.
  if (keys !== last.current.keys && !reduced && stackRef.current) {
    const rects: FlipSnapshot = new Map();
    const boxes = new Map<string, DOMRect>();
    for (const [key, node] of last.current.nodes) {
      if (!node.isConnected) continue;
      const box = node.getBoundingClientRect();
      rects.set(node, box);
      boxes.set(key, box);
    }
    before.current = { rects, nodes: new Map(last.current.nodes), boxes };
  }

  useLayoutEffect(() => {
    const stack = stackRef.current;
    const nodes = new Map<string, HTMLElement>();
    for (const node of Array.from(stack?.querySelectorAll<HTMLElement>("[data-toast]") ?? [])) {
      nodes.set(node.dataset.toast ?? "", node);
    }
    const snapshot = before.current;
    before.current = null;
    last.current = { keys, nodes };
    if (!snapshot || reduced) return;
    flip(nodes.values(), snapshot.rects, { duration: MOTION.base });
    const layer = ghostsRef.current;
    if (!layer) return;
    for (const [key, node] of snapshot.nodes) {
      const box = snapshot.boxes.get(key);
      if (nodes.has(key) || !box) continue;
      const ghost = toGhost(node);
      ghost.style.left = box.left + "px";
      ghost.style.top = box.top + "px";
      ghost.style.width = box.width + "px";
      layer.appendChild(ghost);
      void waitForAnimations(ghost, { timeoutMs: MOTION.fast }).then(() => ghost.remove());
    }
  }, [keys, reduced]);

  return { stackRef, ghostsRef };
}

/** Bottom-edge toasts: workspace error, open result, watcher update, drafts. */
export function AppToasts({
  workspaceError,
  setWorkspaceError,
  notice,
  dismissNotice,
  fsNotice,
  dismissFsNotice,
  draftNotice,
  dismissDraftNotice,
}: AppToastsProps) {
  const t = useT();
  const keys = [
    workspaceError ? "error" : "",
    notice ? "notice" : "",
    fsNotice !== null ? "fs" : "",
    draftNotice ? "draft" : "",
  ].join(",");
  const { stackRef, ghostsRef } = useToastStackMotion(keys);
  // DOM order is bottom-up (column-reverse): an error stays nearest the edge.
  return (
    <>
    <div className="app-toasts" ref={stackRef}>
    {workspaceError ? (
      <div className="app-toast" data-toast="error" role="alert">
        <span className="app-toast__text">{workspaceError}</span>
        <button type="button" className="app-toast__close" onClick={() => setWorkspaceError(null)} aria-label={t("common.close")}>
          ×
        </button>
      </div>
    ) : null}
    {notice ? (
      <div className="app-toast" data-toast="notice" role="status" aria-live="polite">
        <span className="app-toast__text">
          {notice.kind === "workspace-opened"
            ? notice.skipped > 0
              ? t("open.openedWorkspaceSkipped", { count: notice.count, skipped: notice.skipped })
              : t("open.openedWorkspace", { count: notice.count })
            : notice.skipped > 0
              ? t("open.openedFoldersSkipped", { count: notice.count, skipped: notice.skipped })
              : t("open.openedFolders", { count: notice.count })}
        </span>
        <button
          type="button"
          className="app-toast__close"
          onClick={() => dismissNotice()}
          aria-label={t("common.close")}
        >
          ×
        </button>
      </div>
    ) : null}
    {fsNotice !== null ? (
      <div
        className="app-toast"
        data-toast="fs"
        role="status"
        aria-live="polite"
        title={t("watch.updatedHint")}
      >
        <span className="app-toast__text">{t("watch.updated")}</span>
        <button
          type="button"
          className="app-toast__close"
          onClick={() => dismissFsNotice()}
          aria-label={t("common.close")}
        >
          ×
        </button>
      </div>
    ) : null}
    {draftNotice ? (
      <div
        className="app-toast app-toast--draft"
        data-toast="draft"
        role="status"
        aria-live="polite"
      >
        <span className="app-toast__text">
          {draftNotice.kind === "restored"
            ? t("edit.draftRestoredCount", { count: draftNotice.count })
            : draftNotice.kind === "size"
              ? t("edit.draftTooLarge", {
                  count: draftNotice.count,
                  size: formatBytes(draftNotice.limit),
                })
              : t("edit.draftTooMuch", {
                  count: draftNotice.count,
                  size: formatBytes(draftNotice.limit),
                })}
        </span>
        <button
          type="button"
          className="app-toast__close"
          onClick={() => dismissDraftNotice()}
          aria-label={t("common.close")}
        >
          ×
        </button>
      </div>
    ) : null}
    </div>
    <div className="app-toasts__ghosts" ref={ghostsRef} aria-hidden="true" />
    </>
  );
}