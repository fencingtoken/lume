import DOMPurify from "dompurify";

/**
 * Markdown HTML goes through DOMPurify even though raw HTML is disabled in
 * markdown-it: plugins (texmath, footnote, task lists) and our own renderer
 * rules all contribute markup.
 */

const SAFE_URI = /^(?:(?:https?|mailto|tel|lume|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

const HTML_CONFIG = {
  ADD_TAGS: ["eq", "eqn"],
  ADD_ATTR: ["target", "rel", "loading", "decoding", "align", "colspan", "rowspan", "start"],
  ALLOWED_URI_REGEXP: SAFE_URI,
  FORBID_TAGS: ["script", "iframe", "object", "embed", "form", "link", "meta", "base", "template"],
  KEEP_CONTENT: true,
};

const SVG_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  ADD_TAGS: ["style", "foreignObject"],
  ADD_ATTR: ["dominant-baseline", "text-anchor", "paint-order"],
  // DOMPurify only treats annotation-xml as an HTML integration point by
  // default; Mermaid renders flowchart labels as HTML inside <foreignObject>,
  // so this must be added explicitly or every label is stripped.
  HTML_INTEGRATION_POINTS: { "annotation-xml": true, foreignobject: true },
};

export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, HTML_CONFIG) as unknown as string;
}

export function sanitizeSvg(svg: string): string {
  return DOMPurify.sanitize(svg, SVG_CONFIG) as unknown as string;
}

/** HTML embedded in notebook `text/html` outputs — same policy, no scripts. */
export function sanitizeNotebookHtml(html: string): string {
  return sanitizeHtml(html);
}
