import { useEffect } from "react";
import { translate } from "@/i18n";
import type { Language } from "@/types";
import { copyText, openExternal } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";
import { scrollToHeading, setPendingAnchor } from "./outlineStore";

/**
 * DOM behaviour for rendered markdown (and notebook markdown cells).
 *
 * The rendered HTML is inserted with dangerouslySetInnerHTML, so links, copy
 * buttons and image fallbacks are handled by one delegated listener instead of
 * one React component per node.
 */

export interface MarkdownDomOptions {
  /** Scroll target for in-document anchors; defaults to the outline bridge. */
  onAnchor?: (anchor: string) => void;
  /** Scroll bridge fallback for cross-document links. */
  onOpenDocument?: (path: string, anchor?: string) => void;
  /** Builds the text copied by a heading's anchor button ("path#slug"). */
  headingLink?: (slug: string) => string;
}

function currentLanguage(): Language {
  return useAppStore.getState().settings.language;
}

function flash(element: HTMLElement, label: string, restore: string): void {
  const previousTip = element.getAttribute("data-tip");
  const previousLabel = element.getAttribute("aria-label");
  element.classList.add("is-copied");
  element.setAttribute("aria-label", label);
  if (previousTip !== null) element.setAttribute("data-tip", label);
  window.setTimeout(() => {
    element.classList.remove("is-copied");
    if (previousLabel !== null) element.setAttribute("aria-label", previousLabel);
    if (previousTip !== null) element.setAttribute("data-tip", restore);
  }, 1500);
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
      if (anchor) setPendingAnchor(anchor);
      useAppStore.getState().openFile(path);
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
        void copyText(code);
        const language = currentLanguage();
        flash(
          copyButton,
          translate(language, "markdown.copied"),
          translate(language, "markdown.copyCode"),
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
        void copyText(url);
        const language = currentLanguage();
        flash(
          anchorButton,
          translate(language, "markdown.linkCopied"),
          translate(language, "markdown.copyLink"),
        );
        return;
      }

      const image = target.closest<HTMLImageElement>("[data-md-image]");
      if (image) {
        event.preventDefault();
        const path = image.getAttribute("data-md-image");
        if (path) useAppStore.getState().openFile(path);
        return;
      }

      const link = target.closest<HTMLAnchorElement>("a[data-md-link]");
      if (!link) return;
      event.preventDefault();
      const kind = link.getAttribute("data-md-link");
      const anchor = link.getAttribute("data-md-anchor") ?? undefined;
      const path = link.getAttribute("data-md-path") ?? undefined;

      if (kind === "external") {
        void openExternal(link.getAttribute("href") ?? "");
        return;
      }
      if (kind === "anchor") {
        if (!anchor) return;
        if (onAnchor) onAnchor(anchor);
        else scrollToHeading(anchor);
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
