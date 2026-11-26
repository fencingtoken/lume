import { useMemo, useRef } from "react";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { imageInput } from "../images";
import { markdownEditing } from "../toolbar";
import { markdownLive, markdownSyntax, markdownTableKeymap } from "../live";
import { useT } from "@/i18n";

export interface EditorFeatureOptions {
  filePath: string;
  workspacePath: string;
  /** Text editing enabled for this file (settings + encoding). */
  editable: boolean;
  style: "live" | "plain";
  /** Cursor line (1-based) after every selection or document change. */
  onCursorLine: (line: number) => void;
}

export interface EditorFeatures {
  /** Goes into the editor's language compartment (null: load by path). */
  language: Extension | null;
  /** Goes into the editor's feature slot; stable while the inputs are. */
  extensions: Extension;
}

/**
 * Assembles the Markdown editing features for MarkdownEditor's slot, in
 * precedence order: table keys, editing commands, image input, live preview,
 * and the viewer's own cursor listener.
 */
export function useEditorFeatures({
  filePath,
  workspacePath,
  editable,
  style,
  onCursorLine,
}: EditorFeatureOptions): EditorFeatures {
  const onCursorLineRef = useRef(onCursorLine);
  onCursorLineRef.current = onCursorLine;

  const cursorListener = useMemo(
    () =>
      EditorView.updateListener.of((update) => {
        if (!update.selectionSet && !update.docChanged) return;
        const head = update.state.selection.main.head;
        onCursorLineRef.current(update.state.doc.lineAt(head).number);
      }),
    [],
  );

  const t = useT();
  const editing = useMemo(() => markdownEditing({ t }), [t]);
  const images = useMemo(() => imageInput({ filePath, enabled: editable }), [filePath, editable]);

  const tables = useMemo(() => markdownTableKeymap(), []);
  const live = useMemo(
    () => (style === "live" ? markdownLive({ filePath, workspacePath }) : []),
    [style, filePath, workspacePath],
  );
  const language = useMemo(() => markdownSyntax(), []);

  const extensions = useMemo<Extension>(
    () => [tables, editing, images, live, cursorListener],
    [tables, editing, images, live, cursorListener],
  );

  return { language, extensions };
}
