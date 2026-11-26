import { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { openExternal } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";
import { classifyHref } from "@/features/viewer/markdown/paths";
import { setPendingAnchor } from "@/features/viewer/markdown/outlineStore";
import { createSlugger, matchAnchor } from "@/features/viewer/markdown/slug";
import { liveConfig } from "./config";

/**
 * Cmd+click on a link in the editor. Routing matches the preview
 * (useMarkdownDom): in-document anchors jump inside the editor, Markdown files
 * open in Lume (with "#L42" line anchors), other local files open as tabs and
 * web links go to the OS.
 */

function unwrap(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1) : trimmed;
}

/** href of the link, autolink, bare URL or image at pos, if any. */
export function linkAt(state: EditorState, pos: number): string | null {
  for (const side of [1, -1] as const) {
    for (let node: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(pos, side); node; node = node.parent) {
      if (node.name === "URL") {
        const parent = node.parent?.name;
        if (parent !== "Link" && parent !== "Image" && parent !== "Autolink") return unwrap(state.sliceDoc(node.from, node.to));
      }
      if (node.name === "Link" || node.name === "Image" || node.name === "Autolink") {
        const url = node.getChild("URL");
        return url ? unwrap(state.sliceDoc(url.from, url.to)) : null;
      }
    }
  }
  return null;
}

function headingText(raw: string): string {
  return raw.replace(/^\s{0,3}#{1,6}\s*/, "").replace(/\s+#+\s*$/, "").trim();
}

/** Moves the cursor to the heading an anchor names; false if none matches. */
export function jumpToAnchor(view: EditorView, anchor: string): boolean {
  const state = view.state;
  const slug = createSlugger();
  const ids: string[] = [];
  const starts: number[] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (/^(ATX|Setext)Heading\d$/.test(node.name)) {
        const text = node.name.startsWith("Setext")
          ? state.doc.lineAt(node.from).text
          : headingText(state.sliceDoc(node.from, node.to));
        ids.push(slug(text));
        starts.push(node.from);
        return false;
      }
      return node.name === "Document" || node.name === "Blockquote" || node.name === "ListItem" || node.name.endsWith("List");
    },
  });
  const id = matchAnchor(anchor, ids);
  if (id === null) return false;
  const pos = starts[ids.indexOf(id)];
  view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 28 }) });
  view.focus();
  return true;
}

export function defaultOpenLink(href: string, view: EditorView): void {
  const config = view.state.facet(liveConfig);
  const resolved = classifyHref(href, config.filePath, config.workspacePath);
  const store = useAppStore.getState();
  if (resolved.kind === "external") {
    const url = resolved.href.startsWith("//") ? "https:" + resolved.href : resolved.href;
    void openExternal(url).catch(() => undefined);
  } else if (resolved.kind === "anchor") {
    if (resolved.anchor) jumpToAnchor(view, resolved.anchor);
  } else if (resolved.kind === "doc" && resolved.path) {
    const line = resolved.anchor ? /^L(\d+)$/.exec(resolved.anchor) : null;
    if (line) store.openFile(resolved.path, { line: Number(line[1]) });
    else {
      if (resolved.anchor) setPendingAnchor(resolved.anchor, resolved.path);
      store.openFile(resolved.path);
    }
  } else if (resolved.kind === "file" && resolved.path) {
    store.openFile(resolved.path);
  }
}

/** Cmd+click (Ctrl+click elsewhere) opens the link under the pointer. */
export const linkClickHandler = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey)) return false;
    const marked = (event.target as Element | null)?.closest?.("[data-href]");
    let href = marked?.getAttribute("data-href") ?? null;
    if (!href) {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      href = linkAt(view.state, pos);
    }
    if (!href) return false;
    event.preventDefault();
    const config = view.state.facet(liveConfig);
    (config.openLink ?? defaultOpenLink)(href, view);
    return true;
  },
});
