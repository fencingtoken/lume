import { useEffect, useState, type RefObject } from "react";
import type { Options } from "docx-preview";
import { LUME_SCHEME_TYPES } from "@/lib/lumeScheme";
import { hardenDocxNodes } from "./docxSafety";

export type DocxRenderState =
  | { kind: "idle" }
  | { kind: "parsing" }
  | { kind: "layout" }
  | { kind: "ready"; pages: number }
  | { kind: "error"; message: string };

const DOCX_MIME = LUME_SCHEME_TYPES.docx.mime;

const RENDER_OPTIONS: Partial<Options> = {
  className: "docx",
  inWrapper: true,
  breakPages: true,
  ignoreWidth: false,
  ignoreHeight: false,
  ignoreFonts: false,
  renderHeaders: true,
  renderFooters: true,
  renderFootnotes: true,
  renderEndnotes: true,
  renderChanges: false,
  renderComments: false,
  // Inline images as data URLs: no blob URLs to revoke, no network.
  useBase64URL: true,
  trimXmlDeclaration: true,
  ignoreLastRenderedPageBreak: false,
  hideWrapperOnPrint: false,
  experimental: false,
};

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string" && error.trim()) return error;
  return "Unknown error";
}

/**
 * Renders a .docx into a detached body element with docx-preview, lazily
 * importing the library. Styles are appended to a sibling style host so the
 * document body stays easy to clear on retry or unmount.
 */
export function useDocxRender(
  bytes: Uint8Array | null,
  bodyRef: RefObject<HTMLDivElement | null>,
  styleRef: RefObject<HTMLDivElement | null>,
) {
  const [state, setState] = useState<DocxRenderState>({ kind: "idle" });

  useEffect(() => {
    const body = bodyRef.current;
    const styleHost = styleRef.current;
    if (!bytes) {
      setState({ kind: "idle" });
      return;
    }
    if (!body || !styleHost) return;

    let disposed = false;
    body.replaceChildren();
    styleHost.replaceChildren();
    setState({ kind: "parsing" });

    void (async () => {
      try {
        const docx = await import("docx-preview");
        if (disposed) return;
        const blob = new Blob([bytes as unknown as BlobPart], { type: DOCX_MIME });
        const wordDocument = await docx.parseAsync(blob, RENDER_OPTIONS);
        if (disposed) return;
        setState({ kind: "layout" });
        const nodes = await docx.renderDocument(wordDocument, RENDER_OPTIONS);
        if (disposed) return;
        // Before attaching: altChunk iframes navigate to their srcdoc on insertion.
        hardenDocxNodes(nodes);

        body.replaceChildren();
        styleHost.replaceChildren();
        for (const node of nodes) {
          if (node.nodeName === "STYLE") styleHost.appendChild(node);
          else body.appendChild(node);
        }
        const pages = body.querySelectorAll("section.docx").length;
        setState({ kind: "ready", pages: Math.max(1, pages) });
      } catch (error) {
        if (disposed) return;
        body.replaceChildren();
        styleHost.replaceChildren();
        setState({ kind: "error", message: describeError(error) });
      }
    })();

    return () => {
      disposed = true;
    };
  }, [bytes, bodyRef, styleRef]);

  return state;
}
