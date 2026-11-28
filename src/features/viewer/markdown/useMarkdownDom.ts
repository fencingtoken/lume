import { useEffect } from "react";
import { translate } from "@/i18n";
import type { Language } from "@/types";
import { copyText, openExternal } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";
import { findInPath } from "./eventPath";
import { openMediaLightbox } from "./MediaLightbox";
import { scrollToHeading, setPendingAnchor } from "./outlineStore";
import { isExternalUrl, splitHref } from "./paths";

/**
 * DOM behaviour for rendered markdown (and notebook markdown cells).
 *
 * The rendered HTML is inserted outside React (a sanitized fragment in the
 * viewer, dangerouslySetInnerHTML in notebooks), so links, copy buttons and
 * image fallbacks are handled by one delegated listener instead of one React
 * component per node. `revision` changes whenever that content is replaced.
 */

export interface MarkdownDomOptions {
  /** Scroll target for in-document anchors; defaults to the outline bridge. */
  onAnchor?: (anchor: string) => void;
  /** Scroll bridge fallback for cross-document links. */
  onOpenDocument?: (path: string, anchor?: string) => void;
  /** Builds the text copied by a heading's anchor button ("path#slug"). */
  headingLink?: (slug: string) => string;
}

const XLINK_NS = "http://www.w3.org/1999/xlink";
const LINK_SELECTOR = "a[href], area[href], a[*|href]";

function currentLanguage(): Language {
  return useAppStore.getState().settings.language;
}

function flash(element: HTMLElement, label: string, restore: string, ok = true): void {
  const previousTip = element.getAttribute("data-tip");
  const previousLabel = element.getAttribute("aria-label");
  // The check mark only appears when the copy really happened.
  if (ok) element.classList.add("is-copied");
  element.setAttribute("aria-label", label);
  if (previousTip !== null) element.setAttribute("data-tip", label);
  window.setTimeout(() => {
    element.classList.remove("is-copied");
    if (previousLabel !== null) element.setAttribute("aria-label", previousLabel);
    if (previousTip !== null) element.setAttribute("data-tip", restore);
  }, 1500);
}

function openExternalHref(href: string): void {
  // Protocol-relative links ("//host/page") are not valid URLs for the OS.
  const url = href.startsWith("//") ? "https:" + href : href;
  if (!url) return;
  void openExternal(url).catch(() => undefined);
}

function markImageBroken(image: HTMLImageElement): void {
  const figure = image.closest<HTMLElement>(".md-figure");
  if (figure) figure.classList.add("is-broken");
}

function scanImages(root: HTMLElement): void {
  for (const image of Array.from(root.querySelectorAll<HTMLImageElement>(".md-figure img"))) {
    if (image.complete && image.naturalWidth === 0) markImageBroken(image);
  }
}

export function useMarkdownDom(
  root: HTMLElement | null,
  revision: unknown,
  options: MarkdownDomOptions = {},
): void {
  const { onAnchor, onOpenDocument, headingLink } = options;

  useEffect(() => {
    if (!root) return;

    const openDocument = (path: string, anchor?: string) => {
      if (onOpenDocument) {
        onOpenDocument(path, anchor);
        return;
      }
      if (anchor) setPendingAnchor(anchor, path);
      useAppStore.getState().openFile(path);
    };

    const scrollToAnchor = (anchor: string) => {
      if (onAnchor) onAnchor(anchor);
      else scrollToHeading(anchor);
    };

    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const copyButton = target.closest<HTMLElement>("[data-copy-code]");
      if (copyButton) {
        event.preventDefault();
        const block = copyButton.closest("[data-code-block]");
        const code = block?.querySelector("code")?.textContent ?? "";
        if (!code) return;
        const language = currentLanguage();
        void copyText(code).then((ok) =>
          flash(
            copyButton,
            translate(language, ok ? "markdown.copied" : "common.copyFailed"),
            translate(language, "markdown.copyCode"),
            ok,
          ),
        );
        return;
      }

      const anchorButton = target.closest<HTMLElement>("[data-heading-anchor]");
      if (anchorButton) {
        event.preventDefault();
        const slug = anchorButton.getAttribute("data-heading-anchor") ?? "";
        const url = headingLink
          ? headingLink(slug)
          : window.location.origin + window.location.pathname + window.location.search + "#" + slug;
        const language = currentLanguage();
        void copyText(url).then((ok) =>
          flash(
            anchorButton,
            translate(language, ok ? "markdown.linkCopied" : "common.copyFailed"),
            translate(language, "markdown.copyLink"),
            ok,
          ),
        );
        return;
      }

      const mermaidExpand = target.closest<HTMLElement>("[data-mermaid-expand]");
      if (mermaidExpand) {
        event.preventDefault();
        const block = mermaidExpand.closest<HTMLElement>("[data-mermaid]");
        const svgNode = block?.querySelector<SVGElement>(".md-mermaid__svg svg");
        const source = block?.querySelector<HTMLElement>(".md-mermaid__src")?.textContent ?? "";
        if (svgNode) {
          openMediaLightbox({
            kind: "mermaid",
            svg: svgNode.outerHTML,
            source,
            title: translate(currentLanguage(), "markdown.diagram"),
          });
        }
        return;
      }

      const mermaidCopy = target.closest<HTMLElement>("[data-mermaid-copy]");
      if (mermaidCopy) {
        event.preventDefault();
        const block = mermaidCopy.closest<HTMLElement>("[data-mermaid]");
        const svgNode = block?.querySelector<SVGElement>(".md-mermaid__svg svg");
        if (!svgNode) return;
        const language = currentLanguage();
        void copyText(svgNode.outerHTML).then((ok) =>
          flash(
            mermaidCopy,
            translate(language, ok ? "markdown.copied" : "common.copyFailed"),
            translate(language, "markdown.mermaid.copySvg"),
            ok,
          ),
        );
        return;
      }

      const mermaidSource = target.closest<HTMLElement>("[data-mermaid-source]");
      if (mermaidSource) {
        event.preventDefault();
        const block = mermaidSource.closest<HTMLElement>("[data-mermaid]");
        const srcPre = block?.querySelector<HTMLElement>(".md-mermaid__src");
        if (!block || !srcPre) return;
        const next = block.dataset.showSource !== "true";
        if (next) {
          block.dataset.showSource = "true";
          srcPre.removeAttribute("hidden");
          srcPre.removeAttribute("aria-hidden");
        } else {
          delete block.dataset.showSource;
          srcPre.setAttribute("hidden", "");
          srcPre.setAttribute("aria-hidden", "true");
        }
        mermaidSource.setAttribute("aria-pressed", String(next));
        return;
      }

      const image = target.closest<HTMLImageElement>(".md-figure__img");
      if (image && !image.closest("a[href]")) {
        const figure = image.closest<HTMLElement>(".md-figure");
        if (figure?.classList.contains("is-broken")) return;
        event.preventDefault();
        const filePath = image.getAttribute("data-md-image") ?? undefined;
        // Cmd/Ctrl+Click opens the image directly as its own tab; plain click opens the in-place lightbox.
        if ((event.metaKey || event.ctrlKey) && filePath) {
          useAppStore.getState().openFile(filePath, { preview: false });
          return;
        }
        openMediaLightbox({
          kind: "image",
          src: image.currentSrc || image.getAttribute("src") || "",
          alt: image.getAttribute("alt") ?? "",
          filePath,
        });
        return;
      }

      const link = target.closest<HTMLAnchorElement>("a[data-md-link]");
      if (!link || !root.contains(link)) {
        // Footnote references, Mermaid `click` links (SVG xlink:href) and links
        // inside notebook HTML outputs carry no data-md-link. Their default
        // action would navigate the app WebView, or jump to the first element
        // with that id, which can sit in another (possibly hidden) cached viewer.
        // Outputs live in shadow roots, which closest() cannot see into.
        const other = findInPath<Element>(event.composedPath(), root, LINK_SELECTOR);
        if (!other) return;
        event.preventDefault();
        const href = (other.getAttribute("href") ?? other.getAttributeNS(XLINK_NS, "href") ?? "").trim();
        if (href.startsWith("#")) {
          const fragment = splitHref(href).anchor;
          if (fragment) scrollToAnchor(fragment);
        } else if (isExternalUrl(href)) {
          openExternalHref(href);
        }
        return;
      }
      event.preventDefault();
      const kind = link.getAttribute("data-md-link");
      const anchor = link.getAttribute("data-md-anchor") ?? undefined;
      const path = link.getAttribute("data-md-path") ?? undefined;

      if (kind === "external") {
        openExternalHref(link.getAttribute("href") ?? "");
        return;
      }
      if (kind === "anchor") {
        if (anchor) scrollToAnchor(anchor);
        return;
      }
      if (kind === "doc" && path) {
        // "file.md#L42" opens the document at a line; other anchors scroll.
        const lineMatch = anchor ? /^L(\d+)$/.exec(anchor) : null;
        if (lineMatch) {
          useAppStore.getState().openFile(path, { line: Number(lineMatch[1]) });
          return;
        }
        openDocument(path, anchor);
        return;
      }
      if (kind === "file" && path) {
        useAppStore.getState().openFile(path);
        return;
      }
    };

    const onError = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLImageElement) markImageBroken(target);
    };

    let frame = 0;
    const onLoad = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        scanImages(root);
      });
    };

    root.addEventListener("click", onClick);
    root.addEventListener("error", onError, true);
    root.addEventListener("load", onLoad, true);
    scanImages(root);

    return () => {
      root.removeEventListener("click", onClick);
      root.removeEventListener("error", onError, true);
      root.removeEventListener("load", onLoad, true);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [root, onAnchor, onOpenDocument, headingLink]);

  useEffect(() => {
    if (!root) return;
    const frame = requestAnimationFrame(() => scanImages(root));
    return () => cancelAnimationFrame(frame);
  }, [root, revision]);
}
