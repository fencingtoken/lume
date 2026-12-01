import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Range, type Text } from "@codemirror/state";
import { EditorView, GutterMarker, gutter } from "@codemirror/view";
import type { LineHunk } from "./changeDiff";
import { runClasses, runEdges } from "./gutterRuns";
import "./gitGutter.css";

export type GitGutterKind = "added" | "modified" | "deleted";

export interface GitGutterHunk extends LineHunk {
  kind: GitGutterKind;
  oldLines: string[];
  newLines: string[];
}

export interface GitGutterPayload {
  hunks: GitGutterHunk[];
}

export const setGitGutterHunks = StateEffect.define<GitGutterPayload>();

class GitLineMarker extends GutterMarker {
  constructor(
    readonly kind: GitGutterKind,
    readonly up: boolean,
    readonly down: boolean,
  ) {
    super();
    this.elementClass = "cm-git-mark cm-git-mark--" + kind + runClasses(up, down);
  }
  eq(other: GutterMarker): boolean {
    return other instanceof GitLineMarker && other.kind === this.kind && other.up === this.up && other.down === this.down;
  }
}

/** One shared marker per kind and run position. */
const MARKERS = new Map<string, GitLineMarker>();
function markerFor(kind: GitGutterKind, up: boolean, down: boolean): GitLineMarker {
  const key = kind + (up ? "^" : "") + (down ? "v" : "");
  let marker = MARKERS.get(key);
  if (!marker) {
    marker = new GitLineMarker(kind, up, down);
    MARKERS.set(key, marker);
  }
  return marker;
}

interface GitGutterState {
  markers: RangeSet<GutterMarker>;
  hunks: GitGutterHunk[];
}

const EMPTY_STATE: GitGutterState = { markers: RangeSet.empty, hunks: [] };

export function buildGitGutterHunks(headDoc: Text, liveDoc: Text, rawHunks: readonly LineHunk[]): GitGutterHunk[] {
  const sliceLines = (doc: Text, from: number, to: number): string[] => {
    const out: string[] = [];
    const cappedTo = Math.min(to, from + 24);
    for (let i = from; i < cappedTo && i < doc.lines; i += 1) {
      out.push(doc.line(i + 1).text);
    }
    return out;
  };
  return rawHunks.map((h) => {
    const hasOld = h.oldTo > h.oldFrom;
    const hasNew = h.newTo > h.newFrom;
    const kind: GitGutterKind = hasOld && hasNew ? "modified" : hasNew ? "added" : "deleted";
    return {
      ...h,
      kind,
      oldLines: hasOld ? sliceLines(headDoc, h.oldFrom, h.oldTo) : [],
      newLines: hasNew ? sliceLines(liveDoc, h.newFrom, h.newTo) : [],
    };
  });
}

function buildMarkerSet(state: EditorState, hunks: readonly GitGutterHunk[]): RangeSet<GutterMarker> {
  if (hunks.length === 0 || state.doc.lines === 0) return RangeSet.empty;
  const byLine = new Map<number, GitGutterKind>();
  for (const hunk of hunks) {
    if (hunk.newTo > hunk.newFrom) {
      const startLine = Math.max(1, hunk.newFrom + 1);
      const endLine = Math.min(state.doc.lines, hunk.newTo);
      for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
        byLine.set(lineNo, hunk.kind);
      }
    } else {
      const lineNo = Math.min(Math.max(1, hunk.newFrom + 1), state.doc.lines);
      if (!byLine.has(lineNo)) byLine.set(lineNo, "deleted");
    }
  }
  const ranges: Range<GutterMarker>[] = [];
  const sorted = Array.from(byLine.entries()).sort((a, b) => a[0] - b[0]);
  // Consecutive lines of one kind draw one bar (the deleted marker is a
  // wedge, not a bar).
  const edges = runEdges(byLine, (kind) => kind !== "deleted");
  for (const [lineNo, kind] of sorted) {
    const edge = edges.get(lineNo)!;
    ranges.push(markerFor(kind, edge.up, edge.down).range(state.doc.line(lineNo).from));
  }
  return RangeSet.of(ranges, true);
}

export const gitGutterField = StateField.define<GitGutterState>({
  create: () => EMPTY_STATE,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setGitGutterHunks)) {
        const hunks = effect.value.hunks;
        if (hunks.length === 0) return EMPTY_STATE;
        return { markers: buildMarkerSet(tr.state, hunks), hunks };
      }
    }
    if (tr.docChanged && value.markers.size > 0) {
      return { ...value, markers: value.markers.map(tr.changes) };
    }
    return value;
  },
});

export function gitGutterExtension(
  onClickHunk?: (hunk: GitGutterHunk, rect: { x: number; y: number }) => void,
): Extension {
  return [
    gitGutterField,
    gutter({
      class: "cm-git-gutter",
      markers: (view) => view.state.field(gitGutterField).markers,
      domEventHandlers: onClickHunk
        ? {
            mousedown(view, line, event) {
              const mouse = event as MouseEvent;
              if (mouse.button !== 0) return false;
              const lineNo = view.state.doc.lineAt(line.from).number;
              const field = view.state.field(gitGutterField);
              const hit = field.hunks.find((h) =>
                h.newTo > h.newFrom
                  ? lineNo >= h.newFrom + 1 && lineNo <= h.newTo
                  : Math.min(Math.max(1, h.newFrom + 1), view.state.doc.lines) === lineNo,
              );
              if (!hit) return false;
              mouse.preventDefault();
              onClickHunk(hit, { x: mouse.clientX + 8, y: mouse.clientY + 4 });
              return true;
            },
          }
        : undefined,
    }),
  ];
}
