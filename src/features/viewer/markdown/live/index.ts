import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { fileUrl } from "@/lib/ipc";
import { liveBlockMotion, liveBlocks } from "./blocks";
import { liveConfig, type MarkdownLiveOptions } from "./config";
import { liveInline } from "./inline";
import { linkClickHandler } from "./links";
import "./live.css";

export type { MarkdownLiveOptions } from "./config";
export { markdownSyntax } from "./syntax";
export { defaultOpenLink, jumpToAnchor, linkAt } from "./links";
export { toggleTaskAt } from "./widgets";
export * from "./table";

const liveAttributes = EditorView.editorAttributes.of({ class: "cm-md-live" });

/**
 * Obsidian-style live preview for the Markdown editor: markup is hidden and
 * rendered as style away from the cursor and shown raw where the cursor is.
 * Needs markdownSyntax() as the editor language. The document text is never
 * changed by the preview itself; only explicit actions (checkbox clicks) edit.
 * Memoize per filePath/workspacePath: a new instance rebuilds every block.
 */
export function markdownLive(options: MarkdownLiveOptions): Extension {
  return [
    liveConfig.of({
      filePath: options.filePath,
      workspacePath: options.workspacePath,
      toUrl: options.toUrl ?? fileUrl,
      openLink: options.openLink ?? null,
    }),
    liveBlocks,
    liveBlockMotion,
    liveInline,
    linkClickHandler,
    liveAttributes,
  ];
}
