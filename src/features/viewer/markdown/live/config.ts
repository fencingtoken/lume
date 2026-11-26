import { Facet } from "@codemirror/state";

export interface MarkdownLiveOptions {
  /** Absolute path of the Markdown file (images and links resolve against it). */
  filePath: string;
  /** Absolute workspace root (for "/"-rooted links). */
  workspacePath: string;
  /** Local absolute path -> loadable URL; defaults to fileUrl (lume://). */
  toUrl?: (absolutePath: string) => string;
  /** Opens a link target; defaults to the preview's link behaviour. */
  openLink?: (href: string, view: import("@codemirror/view").EditorView) => void;
}

export interface LiveConfig {
  filePath: string;
  workspacePath: string;
  toUrl: (absolutePath: string) => string;
  openLink: ((href: string, view: import("@codemirror/view").EditorView) => void) | null;
}

const fallback: LiveConfig = { filePath: "", workspacePath: "", toUrl: (path) => path, openLink: null };

export const liveConfig = Facet.define<LiveConfig, LiveConfig>({
  combine: (values) => values[values.length - 1] ?? fallback,
});
