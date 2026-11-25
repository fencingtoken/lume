/**
 * docx-preview copies untrusted document data straight into the app DOM:
 * hyperlink targets become <a href> values of any scheme (javascript:
 * included), and altChunk parts become <iframe srcdoc> pages that share the
 * app origin. The app CSP allows inline script, so either would run with full
 * IPC access. Rendered nodes go through hardenDocxNodes before they are
 * attached, and link clicks are resolved with classifyDocxHref.
 */

export type DocxLinkTarget =
  | { kind: "anchor"; id: string }
  | { kind: "external"; url: string }
  | { kind: "blocked" };

/** Same set the Markdown viewer hands to the OS. */
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/** Classifies a rendered hyperlink's raw href attribute. */
export function classifyDocxHref(raw: string | null): DocxLinkTarget {
  if (raw === null) return { kind: "blocked" };
  // URL parsing drops tabs and newlines anywhere and trims C0 controls and
  // spaces, so "java\tscript:" must be judged after the same normalization.
  const value = raw.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (value.startsWith("#")) {
    const id = decodeFragment(value.slice(1));
    return id ? { kind: "anchor", id } : { kind: "blocked" };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // Relative and empty targets would navigate (or reload) the app itself.
    return { kind: "blocked" };
  }
  return EXTERNAL_PROTOCOLS.has(url.protocol) ? { kind: "external", url: url.href } : { kind: "blocked" };
}

/** The DOM surface hardenDocxNodes needs; real elements satisfy it. */
interface ElementLike {
  matches(selector: string): boolean;
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

function isElementLike(node: unknown): node is ElementLike {
  return (
    typeof node === "object" &&
    node !== null &&
    typeof (node as ElementLike).matches === "function" &&
    typeof (node as ElementLike).querySelectorAll === "function"
  );
}

function selectAll(root: ElementLike, selector: string): ElementLike[] {
  const found = Array.from(root.querySelectorAll(selector));
  return root.matches(selector) ? [root, ...found] : found;
}

/**
 * Neutralizes docx-preview output in place. Call it before the nodes are
 * attached: an iframe navigates to its srcdoc on insertion, and the sandbox
 * flags only apply to navigations that start after they are set.
 */
export function hardenDocxNodes(nodes: Iterable<unknown>): void {
  for (const node of nodes) {
    if (!isElementLike(node)) continue;
    for (const frame of selectAll(node, "iframe")) {
      // An empty sandbox: no script, an opaque origin, no forms or popups.
      frame.setAttribute("sandbox", "");
    }
    for (const link of selectAll(node, "a[href]")) {
      if (classifyDocxHref(link.getAttribute("href")).kind === "blocked") link.removeAttribute("href");
    }
  }
}
