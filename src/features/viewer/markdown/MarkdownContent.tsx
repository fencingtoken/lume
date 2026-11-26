import { memo, useCallback, useLayoutEffect, useRef } from "react";

interface MarkdownContentProps {
  /** Sanitized template from renderMarkdown; a clone is inserted. */
  dom: DocumentFragment;
  nodeRef: (node: HTMLDivElement | null) => void;
}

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
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      elementRef.current = node;
      nodeRef(node);
    },
    [nodeRef],
  );
  return <div ref={setRef} className="md-content" />;
});
