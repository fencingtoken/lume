import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import type { MdCommand } from "./context";

/** A Markdown state from text with "‸" as the cursor or "«…»" around the selection. */
export function stateOf(spec: string, extra: Extension = [], readOnly = false): EditorState {
  let text = spec;
  let anchor: number;
  let head: number;
  const open = text.indexOf("«");
  if (open >= 0) {
    text = text.replace("«", "");
    const close = text.indexOf("»");
    text = text.replace("»", "");
    anchor = open;
    head = close;
  } else {
    const at = text.indexOf("‸");
    text = text.replace("‸", "");
    anchor = head = at < 0 ? text.length : at;
  }
  const state = EditorState.create({
    doc: text,
    selection: EditorSelection.single(anchor, head),
    extensions: [markdown({ base: markdownLanguage }), EditorState.readOnly.of(readOnly), extra],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state;
}

/** Text with the selection written back as « » (or ‸ for a cursor). */
export function show(state: EditorState): string {
  const { from, to, empty } = state.selection.main;
  const doc = state.doc.toString();
  if (empty) return doc.slice(0, from) + "‸" + doc.slice(from);
  return doc.slice(0, from) + "«" + doc.slice(from, to) + "»" + doc.slice(to);
}

/** Run a command; returns the shown result, or null when it declined. */
export function run(cmd: MdCommand, spec: string | EditorState): string | null {
  let state = typeof spec === "string" ? stateOf(spec) : spec;
  const ok = cmd({ state, dispatch: (tr) => (state = tr.state) });
  if (!ok) return null;
  ensureSyntaxTree(state, state.doc.length, 5000);
  return show(state);
}
