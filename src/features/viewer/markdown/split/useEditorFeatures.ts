import { useMemo, useRef } from "react";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { imageInput } from "../images";
import { markdownEditing } from "../toolbar";
import { markdownLive, markdownSyntax, markdownTableKeymap } from "../live";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { blameExtension } from "@/features/viewer/code/blame/controller";
import { blameSourceFor, storeBlameHost } from "@/features/viewer/code/blame/host";
import "@/features/viewer/code/blame/blame.css";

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
  // Git blame belongs to plain text editing only; Preview and Live preview
  // read as prose and never show it.
  const blame = useMemo(() => (style === "plain" ? markdownBlame(filePath) : []), [style, filePath]);

  const extensions = useMemo<Extension>(
    () => [blame, tables, editing, images, live, cursorListener],
    [blame, tables, editing, images, live, cursorListener],
  );

  return { language, extensions };
}

/** Blame for the Markdown file tab at filePath (looked up in the store). */
function markdownBlame(filePath: string): Extension {
  const find = () => {
    const state = useAppStore.getState();
    const tab = state.tabs.find((item) => item.target.kind === "file" && item.target.path === filePath);
    const workspace = tab ? state.workspaces.find((item) => item.id === tab.workspaceId) : undefined;
    return tab && workspace ? { tab, workspace } : null;
  };
  const found = find();
  if (!found) return [];
  return blameExtension(
    storeBlameHost({
      tabId: found.tab.id,
      workspaceId: found.workspace.id,
      path: filePath,
      source: () => {
        const current = find();
        return current ? blameSourceFor(current.tab, current.workspace).source : null;
      },
    }),
  );
}
