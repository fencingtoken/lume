import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, gutter, type BlockInfo } from "@codemirror/view";
import {
  KEY_NONE,
  KEY_UNCOMMITTED,
  KEY_UNSAVED,
  blameField,
  lineKey,
  type BlameData,
  type BlameValue,
} from "./state";

/** Lines of the block under the pointer (or the card), highlighted in the gutter. */
export const setBlameHover = StateEffect.define<{ from: number; to: number } | null>();

export const blameHoverField = StateField.define<{ from: number; to: number } | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setBlameHover)) return effect.value;
    return value && transaction.docChanged ? null : value;
  },
});

type CellKind = "commit" | "uncommitted" | "unsaved" | "placeholder";

/**
 * One gutter cell. Equal cells compare equal, so CodeMirror keeps their DOM
 * while scrolling; only the first line of a block carries text.
 */
class BlameCell extends GutterMarker {
  constructor(
    readonly kind: CellKind,
    readonly first: boolean,
    readonly tier: number,
    readonly date: string,
    readonly author: string,
    readonly hover: boolean,
  ) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return (
      other instanceof BlameCell &&
      other.kind === this.kind &&
      other.first === this.first &&
      other.tier === this.tier &&
      other.date === this.date &&
      other.author === this.author &&
      other.hover === this.hover
    );
  }

  toDOM(): Node {
    const cell = document.createElement("div");
    cell.className =
      "cm-blame-cell cm-blame-cell--" +
      this.kind +
      (this.kind === "commit" ? " cm-blame-tier-" + this.tier : "") +
      (this.first ? " is-first" : "") +
      (this.hover ? " is-hover" : "");
    if (this.first && this.kind !== "placeholder") {
      if (this.date) {
        const date = document.createElement("span");
        date.className = "cm-blame-date";
        date.textContent = this.date;
        cell.append(date);
      }
      const author = document.createElement("span");
      author.className = "cm-blame-author";
      author.textContent = this.author;
      cell.append(author);
    }
    return cell;
  }
}

class BlameSpacer extends GutterMarker {
  constructor(readonly widthCh: number) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return other instanceof BlameSpacer && other.widthCh === this.widthCh;
  }

  toDOM(): Node {
    const spacer = document.createElement("div");
    spacer.className = "cm-blame-spacer";
    spacer.style.width = this.widthCh + "ch";
    return spacer;
  }
}

/** No column at all when a file has nothing to show (not a repo, untracked…). */
function spacerWidth(value: BlameValue): number {
  return value.enabled && (value.data !== null || value.loading) ? value.widthCh : 0;
}

const PLACEHOLDER = new BlameCell("placeholder", false, 0, "", "", false);

/** Cells are shared per data object: (slot, first, hover) -> marker. */
const cellCache = new WeakMap<BlameData, Map<string, BlameCell>>();

function cellFor(value: BlameValue, key: number, first: boolean, hover: boolean): BlameCell {
  const data = value.data as BlameData;
  let cache = cellCache.get(data);
  if (!cache) {
    cache = new Map();
    cellCache.set(data, cache);
  }
  const id = key + (first ? ":f" : ":c") + (hover ? ":h" : "");
  let cell = cache.get(id);
  if (!cell) {
    if (key === KEY_UNCOMMITTED) cell = new BlameCell("uncommitted", first, 0, "", first ? value.labels.uncommitted : "", hover);
    else if (key === KEY_UNSAVED) cell = new BlameCell("unsaved", first, 0, "", first ? value.labels.unsaved : "", hover);
    else {
      const slot = data.slots[key];
      // Continuation cells carry no text, so cells of one tier compare equal
      // across commits and CodeMirror reuses their DOM while scrolling.
      cell = first
        ? new BlameCell("commit", true, slot.tier, slot.date, slot.author, hover)
        : new BlameCell("commit", false, slot.tier, "", "", hover);
    }
    cache.set(id, cell);
  }
  return cell;
}

function markerAt(view: EditorView, block: BlockInfo): GutterMarker | null {
  const value = view.state.field(blameField);
  if (!value.enabled) return null;
  const line = view.state.doc.lineAt(block.from).number;
  const key = lineKey(value, line);
  if (key === KEY_NONE) return value.loading ? PLACEHOLDER : null;
  const first = line === 1 || lineKey(value, line - 1) !== key;
  const hover = view.state.field(blameHoverField, false) ?? null;
  const inHover = hover !== null && line >= hover.from && line <= hover.to;
  return cellFor(value, key, first, inHover);
}

export interface BlameGutterEvents {
  /** Pointer over a line of the gutter (null when it left the gutter). */
  hover: (view: EditorView, line: number | null, event: MouseEvent) => void;
  click: (view: EditorView, line: number, event: MouseEvent) => boolean;
}

/** Line a left button went down on, per editor. */
const pressed = new WeakMap<EditorView, number>();

/** The annotation gutter itself; sits left of the line numbers. */
export function blameGutter(events: BlameGutterEvents): Extension {
  return [
    gutter({
      class: "cm-blame-gutter",
      lineMarker: markerAt,
      lineMarkerChange: (update) =>
        update.startState.field(blameField) !== update.state.field(blameField) ||
        update.startState.field(blameHoverField, false) !== update.state.field(blameHoverField, false),
      initialSpacer: (view) => new BlameSpacer(spacerWidth(view.state.field(blameField))),
      updateSpacer: (_spacer, update) => new BlameSpacer(spacerWidth(update.state.field(blameField))),
      domEventHandlers: {
        mousemove: (view, block, event) => {
          events.hover(view, view.state.doc.lineAt(block.from).number, event as MouseEvent);
          return false;
        },
        // Press and release on one line opens its commit. Not "click": the
        // press closes the card, which re-renders the cell under the pointer,
        // and a click never fires on a replaced node.
        mousedown: (view, block, event) => {
          const press = event as MouseEvent;
          if (press.button !== 0) return false;
          pressed.set(view, view.state.doc.lineAt(block.from).number);
          return true;
        },
        mouseup: (view, block, event) => {
          const line = view.state.doc.lineAt(block.from).number;
          const down = pressed.get(view);
          pressed.delete(view);
          if ((event as MouseEvent).button !== 0 || down !== line) return false;
          return events.click(view, line, event as MouseEvent);
        },
      },
    }),
  ];
}
