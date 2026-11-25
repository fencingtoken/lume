import { useLayoutEffect, useMemo, useRef } from "react";
import { useAppStore } from "@/store/appStore";
import { sanitizeNotebookHtml } from "@/features/viewer/markdown/sanitize";
import { OUTPUT_SHADOW_CSS } from "./outputShadow";

/**
 * A notebook `text/html` output rendered into its own open shadow root.
 *
 * Outputs keep their <style> elements (pandas Styler colours its cells with
 * them). In the app document those rules would apply to the whole window, and
 * stay active while the viewer is cached hidden; inside the shadow root they
 * only reach the output itself.
 */
export function HtmlOutput({ html }: { html: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const reduceMotion = useAppStore((state) => state.settings.reduceMotion);
  const markup = useMemo(() => sanitizeNotebookHtml(html), [html]);

  // A layout effect, so the content is in place before the first paint.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = OUTPUT_SHADOW_CSS;
    // A wrapper keeps the stylesheet out of the :first-child/:last-child rules.
    const body = document.createElement("div");
    body.className = "nb-out__root";
    body.innerHTML = markup;
    shadow.replaceChildren(style, body);
  }, [markup]);

  return (
    <div
      ref={hostRef}
      className="nb-out__html"
      data-reduce-motion={reduceMotion ? "true" : undefined}
    />
  );
}
