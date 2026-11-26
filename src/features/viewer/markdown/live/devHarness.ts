import { EditorState } from "@codemirror/state";
import { EditorView, drawSelection, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { codeHighlightExtension, codeTheme } from "@/features/viewer/code/editor";
import { markdownLive, markdownSyntax, markdownTableKeymap } from "./index";

/**
 * Test-only mount used by tests/e2e/e2e-md-live.mjs: a bare editor with the
 * live preview, outside the viewer, so the extension can be exercised before
 * and independently of the MarkdownViewer integration. Not imported by the app.
 */
export function mountLiveHarness(doc: string, options: { live?: boolean; dark?: boolean; openLink?: (href: string) => void } = {}): EditorView {
  document.getElementById("md-live-harness")?.remove();
  const host = document.createElement("div");
  host.id = "md-live-harness";
  host.className = "md-viewer";
  host.style.cssText = "position:fixed;inset:40px 40px 40px 40px;z-index:9999;display:flex;border:1px solid var(--border);background:var(--bg)";
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc,
      extensions: [
        markdownSyntax(),
        markdownTableKeymap(),
        options.live === false ? [] : markdownLive({ filePath: "/demo/docs/guide.md", workspacePath: "/demo", openLink: options.openLink }),
        history(),
        drawSelection(),
        EditorView.lineWrapping,
        codeTheme(options.dark ?? false),
        codeHighlightExtension,
        keymap.of([...historyKeymap, ...defaultKeymap]),
      ],
    }),
  });
  view.dom.style.flex = "1 1 auto";
  view.dom.style.minWidth = "0";
  const w = window as unknown as { __mdLiveView?: EditorView; __mdLiveScrollTo?: (pos: number) => unknown };
  w.__mdLiveView = view;
  w.__mdLiveScrollTo = (pos) => EditorView.scrollIntoView(pos, { y: "center" });
  return view;
}
