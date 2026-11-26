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

const HTML_FRAGMENT_CONFIG = { ...HTML_CONFIG, RETURN_DOM_FRAGMENT: true as const };

/**
 * The same policy as sanitizeHtml, returning DOMPurify's cleaned tree instead
 * of a string. Inserting it (a clone of it) skips the serialization and the
 * second HTML parse that dangerouslySetInnerHTML costs: on a 200 KB document
 * about a fifth of the sanitize-and-insert time. The nodes belong to
 * DOMPurify's inert document and are adopted on insertion; nothing is
 * re-parsed, so the inserted tree is exactly the one that was checked.
 */
export function sanitizeHtmlFragment(html: string): DocumentFragment {
  return DOMPurify.sanitize(html, HTML_FRAGMENT_CONFIG);
}

/** Markup of a sanitized fragment; equals sanitizeHtml() of the same input. */
export function fragmentHtml(fragment: DocumentFragment): string {
  const box = document.createElement("div");
  box.append(fragment.cloneNode(true));
  return box.innerHTML;
}

export function sanitizeSvg(svg: string): string {
  return DOMPurify.sanitize(svg, SVG_CONFIG) as unknown as string;
}

// Notebook outputs are untrusted HTML rendered inside the same delegated click
// handler as Markdown, so they must not carry the data attributes that drive
// it: a forged data-md-path would open any file on a click.
const NOTEBOOK_HTML_CONFIG = {
  ...HTML_CONFIG,
  FORBID_ATTR: [
    "data-md-link",
    "data-md-path",
    "data-md-anchor",
    "data-md-image",
    "data-md-figure",
    "data-copy-code",
    "data-code-block",
    "data-heading",
    "data-heading-anchor",
    "data-mermaid",
  ],
};

/** HTML embedded in notebook `text/html` outputs — same policy, no scripts. */
export function sanitizeNotebookHtml(html: string): string {
  return DOMPurify.sanitize(html, NOTEBOOK_HTML_CONFIG) as unknown as string;
}
