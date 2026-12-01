import { memo, useCallback, useLayoutEffect, useRef } from "react";
import { fitTables } from "./tableFitDom";

interface MarkdownContentProps {
  /** Sanitized template from renderMarkdown; a clone is inserted. */
  dom: DocumentFragment;
  nodeRef: (node: HTMLDivElement | null) => void;
}

/** Width changes closer together than this are a drag: refit when it stops. */
const REFIT_DELAY_MS = 120;

/**
 * The rendered Markdown body. React owns the element, not its children: the
 * sanitized tree is cloned in before any parent layout effect runs, so code
 * that reads the content (scroll restore, outline, change marks) sees it
 * exactly as it saw dangerouslySetInnerHTML before, without the HTML being
 * serialized and parsed a second time.
 */
export const MarkdownContent = memo(function MarkdownContent({ dom, nodeRef }: MarkdownContentProps) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const insertedRef = useRef<DocumentFragment | null>(null);
  useLayoutEffect(() => {
    const element = elementRef.current;
    // StrictMode re-runs this effect on mount; the content is already there.
    if (!element || insertedRef.current === dom) return;
    insertedRef.current = dom;
    element.replaceChildren(dom.cloneNode(true));
  }, [dom]);

  // Wrapping tables get the column widths that make them shortest
  // (tableFitDom.ts), before the first paint. Its own effect, without the
  // insertion guard above: StrictMode's mount, cleanup, mount must end fitted.
  // Refit when the pane width settles and when the wrap toggle flips.
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    let cleanup = fitTables(element);
    const refit = () => {
      cleanup();
      cleanup = fitTables(element);
    };
    let width = element.clientWidth;
    let timer = 0;
    let lastChange = -Infinity;
    const resize = new ResizeObserver(() => {
      const next = element.clientWidth;
      if (next === width) return;
      width = next;
      const now = performance.now();
      const settled = now - lastChange > REFIT_DELAY_MS;
      lastChange = now;
      window.clearTimeout(timer);
      // A single change (a tab shown again, a scrollbar coming or going) refits
      // right away, before paint. A run of changes (a pane drag) refits once
      // it stops, so the drag itself stays smooth.
      if (settled) refit();
      else timer = window.setTimeout(refit, REFIT_DELAY_MS);
    });
    // Watch the scroller, not the content: a refit changes the content's
    // height inside this callback, and an observed target that resizes again
    // at the same depth is an undelivered notification ("ResizeObserver loop
    // completed"). The scroller's box follows the pane and its scrollbar, not
    // the content height.
    resize.observe(element.closest<HTMLElement>(".md-scroll") ?? element);
    const viewer = element.closest<HTMLElement>(".md-viewer");
    const wrapToggle = new MutationObserver(refit);
    if (viewer) wrapToggle.observe(viewer, { attributes: true, attributeFilter: ["data-table-wrap"] });
    return () => {
      window.clearTimeout(timer);
      wrapToggle.disconnect();
      resize.disconnect();
      cleanup();
    };
  }, [dom]);

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      elementRef.current = node;
      nodeRef(node);
    },
    [nodeRef],
  );
  return <div ref={setRef} className="md-content" />;
});