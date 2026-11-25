import type { EditorView } from "@codemirror/view";
import type { FileContent } from "@/types";
import type { DefinitionLocation } from "@/features/codeintel/provider/definitionProvider";
import {
  lineTextAt,
  offsetToCodePointColumn,
  resolveColumnOffset,
} from "@/features/codeintel/jumpTarget";

export interface DefinitionCandidate {
  path: string;
  line: number;
  /** 1-based code point column of the declared name, when known. */
  column?: number;
  /** Declared identifier; keeps the cursor on it when the column is off. */
  name?: string;
  /** Primary menu text: the signature, or the declaring source line. */
  label: string;
  /** Secondary menu text: package or relative path, and line. */
  detail?: string;
  kind?: string;
  external: boolean;
}

/** Line and code point column of a document position. */
export function placeOf(view: EditorView, pos: number): { line: number; column: number } {
  const line = view.state.doc.lineAt(pos);
  return { line: line.number, column: offsetToCodePointColumn(line.text, pos - line.from) };
}

/**
 * Column of the declared name in a file read for the jump. Text search hits
 * report where the declaration match starts ("func", "export"…), and a tab
 * target carries no name, so the column is settled before the tab opens.
 */
export function refineColumn(file: FileContent | null, candidate: DefinitionCandidate): number | undefined {
  if (!candidate.name || file?.kind !== "text" || typeof file.content !== "string") return candidate.column;
  const text = lineTextAt(file.content, candidate.line);
  const offset = resolveColumnOffset(text, candidate.column, candidate.name);
  return offset === null ? candidate.column : offsetToCodePointColumn(text, offset);
}

/** Menu label from a declaring source line: trimmed and kept to one line. */
export function previewLabel(preview: string, fallback: string): string {
  const text = preview.trim().replace(/\s+/g, " ");
  return text.length > 0 ? text : fallback;
}

/** Candidate from a language provider location (Go, Python resolvers). */
export function locationCandidate(location: DefinitionLocation): DefinitionCandidate {
  return {
    path: location.path,
    line: location.line,
    column: location.column,
    name: location.name,
    label: location.signature?.trim() || location.name,
    detail: location.detail,
    kind: location.kind,
    external: location.external,
  };
}
