import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import {
  EditorView,
  GutterMarker,
  RectangleMarker,
  ViewPlugin,
  gutter,
  layer,
  type LayerMarker,
  type PluginValue,
  type ViewUpdate,
} from "@codemirror/view";
import { MOTION, prefersReducedMotion, waitForAnimations } from "@/lib/motion";
import type { LineHunk } from "./changeDiff";
import { runClasses, runEdges } from "./gutterRuns";
import "./changeMarks.css";

/**
 * External-change marks for a reloaded document:
 * - a soft wash behind the changed lines that fades once (one layer element,
 *   opacity only), static under reduced motion until the next edit or a
 *   scroll of more than a viewport;
 * - a thin gutter bar per changed line, kept until the reader leaves the tab;
 * - ticks on the right edge locating changes in the whole document.
 * The fade starts only while the editor is on screen; leaving it (tab switch,
 * cached layer hidden) after the marks were seen clears everything.
 */

export type ChangeKind = "added" | "modified" | "deleted";

interface ChangeRange {
  from: number;
  /** Start of the last line of the range. */
  to: number;
  kind: ChangeKind;
}

interface ChangeMarksValue {
  gutter: RangeSet<GutterMarker>;
  ranges: ChangeRange[];
  wash: { from: number; to: number }[];
  washId: number;
}

export const setChangeMarks = StateEffect.define<LineHunk[]>();
export const clearChangeWash = StateEffect.define<number>();
export const clearChangeMarks = StateEffect.define<null>();

class ChangeGutterMarker extends GutterMarker {
  constructor(
    readonly kind: ChangeKind,
    readonly up: boolean,
    readonly down: boolean,
  ) {
    super();
    this.elementClass = "cm-change-mark cm-change-mark--" + kind + runClasses(up, down);
  }
  eq(other: GutterMarker): boolean {
    return other instanceof ChangeGutterMarker && other.kind === this.kind && other.up === this.up && other.down === this.down;
  }
}

/** One shared marker per kind and run position. */
const MARKERS = new Map<string, ChangeGutterMarker>();
function markerFor(kind: ChangeKind, up: boolean, down: boolean): ChangeGutterMarker {
  const key = kind + (up ? "^" : "") + (down ? "v" : "");
  let marker = MARKERS.get(key);
  if (!marker) {
    marker = new ChangeGutterMarker(kind, up, down);
    MARKERS.set(key, marker);
  }
  return marker;
}

const EMPTY: ChangeMarksValue = { gutter: RangeSet.empty, ranges: [], wash: [], washId: 0 };

function rangesFor(state: EditorState, hunks: LineHunk[]): ChangeRange[] {
  const doc = state.doc;
  const out: ChangeRange[] = [];
  for (const hunk of hunks) {
    if (hunk.newTo > hunk.newFrom) {
      out.push({
        from: doc.line(hunk.newFrom + 1).from,
        to: doc.line(hunk.newTo).from,
        kind: hunk.oldTo > hunk.oldFrom ? "modified" : "added",
      });
    } else {
      // Pure deletion: mark the line that now sits where the lines were.
      const line = doc.line(Math.min(hunk.newFrom + 1, doc.lines));
      out.push({ from: line.from, to: line.from, kind: "deleted" });
    }
  }
  return out;
}

function gutterFor(state: EditorState, ranges: ChangeRange[]): RangeSet<GutterMarker> {
  const byLine = new Map<number, ChangeKind>();
  for (const range of ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    for (let n = first; n <= last; n += 1) byLine.set(n, range.kind);
  }
  // Consecutive lines of one kind draw one bar (deleted is a wedge).
  const edges = runEdges(byLine, (kind) => kind !== "deleted");
  const marks: Range<GutterMarker>[] = [];
  for (const [n, kind] of [...byLine].sort((a, b) => a[0] - b[0])) {
    const edge = edges.get(n)!;
    marks.push(markerFor(kind, edge.up, edge.down).range(state.doc.line(n).from));
  }
  return RangeSet.of(marks, true);
}

export const changeMarksField = StateField.define<ChangeMarksValue>({
  create: () => EMPTY,
  update(value, tr) {
    let next = value;
    if (tr.docChanged && (value.ranges.length > 0 || value.wash.length > 0)) {
      const map = (pos: number) => tr.changes.mapPos(pos, 1);
      next = {
        gutter: value.gutter.map(tr.changes),
        ranges: value.ranges.map((range) => ({ ...range, from: map(range.from), to: map(range.to) })),
        // An edit ends the wash: the reader is now changing the text.
        wash: [],
        washId: value.washId,
      };
    }
    for (const effect of tr.effects) {
      if (effect.is(setChangeMarks)) {
        const ranges = rangesFor(tr.state, effect.value);
        const all = [...next.ranges, ...ranges].sort((a, b) => a.from - b.from);
        next = {
          gutter: gutterFor(tr.state, all),
          ranges: all,
          wash: ranges.filter((range) => range.kind !== "deleted").map(({ from, to }) => ({ from, to })),
          washId: next.washId + 1,
        };
      } else if (effect.is(clearChangeWash) && effect.value === next.washId && next.wash.length > 0) {
        next = { ...next, wash: [] };
      } else if (effect.is(clearChangeMarks) && next !== EMPTY) {
        next = { ...EMPTY, washId: next.washId };
      }
    }
    return next;
  },
});

const washLayers = new WeakMap<EditorView, HTMLElement>();

const washLayer = layer({
  above: false,
  class: "cm-change-wash-layer",
  mount: (dom, view) => {
    washLayers.set(view, dom);
  },
  update: (update) =>
    update.startState.field(changeMarksField).wash !== update.state.field(changeMarksField).wash ||
    update.docChanged ||
    update.viewportChanged,
  markers(view): LayerMarker[] {
    const { wash } = view.state.field(changeMarksField);
    if (wash.length === 0) return [];
    const scroller = view.scrollDOM.getBoundingClientRect();
    const content = view.contentDOM.getBoundingClientRect();
    const baseLeft = scroller.left - view.scrollDOM.scrollLeft * view.scaleX;
    const baseTop = scroller.top - view.scrollDOM.scrollTop * view.scaleY;
    const left = (content.left - baseLeft) / view.scaleX;
    const width = Math.max(content.width / view.scaleX, view.scrollDOM.clientWidth - left);
    const offset = (view.documentTop - baseTop) / view.scaleY;
    const { from: viewFrom, to: viewTo } = view.viewport;
    const out: LayerMarker[] = [];
    for (const range of wash) {
      if (range.to < viewFrom || range.from > viewTo) continue;
      const top = view.lineBlockAt(Math.max(range.from, viewFrom)).top;
      const bottom = view.lineBlockAt(Math.min(range.to, viewTo)).bottom;
      out.push(new RectangleMarker("cm-change-wash", left, offset + top, width, bottom - top));
    }
    return out;
  },
});

const changeGutter = gutter({
  class: "cm-change-gutter",
  markers: (view) => view.state.field(changeMarksField).gutter,
});

/** Above this many ticks, neighbours merge (they are a few px apart anyway). */
const TICK_CAP = 240;

class ChangeMarksView implements PluginValue {
  private readonly ticks: HTMLElement;
  private observer: IntersectionObserver | null = null;
  private visible = false;
  private seen = false;
  private startedId = 0;
  private abort: AbortController | null = null;
  private staticFrom: number | null = null;
  private phase = 0;
  private readonly onScroll = () => this.checkStaticScroll();

  constructor(private readonly view: EditorView) {
    this.ticks = view.dom.appendChild(document.createElement("div"));
    this.ticks.className = "cm-change-ticks";
    this.ticks.setAttribute("aria-hidden", "true");
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    if (typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (entry) this.setVisible(entry.isIntersecting);
      });
      this.observer.observe(view.dom);
    } else {
      this.visible = true;
    }
  }

  update(update: ViewUpdate): void {
    const before = update.startState.field(changeMarksField);
    const after = update.state.field(changeMarksField);
    if (before.ranges !== after.ranges || (update.geometryChanged && after.ranges.length > 0)) this.measureTicks();
    if (before.wash !== after.wash) {
      if (after.wash.length === 0) this.stopWash();
      else this.maybeStart();
    }
  }

  private setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    if (visible) {
      this.maybeStart();
      return;
    }
    // Leaving the tab after the marks were on screen ends them.
    if (this.seen && this.view.state.field(changeMarksField).ranges.length > 0) {
      this.seen = false;
      this.view.dispatch({ effects: clearChangeMarks.of(null) });
    }
  }

  private maybeStart(): void {
    const value = this.view.state.field(changeMarksField);
    if (value.ranges.length > 0 && this.visible) this.seen = true;
    if (!this.visible || value.wash.length === 0 || this.startedId === value.washId) return;
    const dom = washLayers.get(this.view);
    if (!dom) return;
    this.stopWash();
    this.startedId = value.washId;
    const id = value.washId;
    if (prefersReducedMotion()) {
      dom.classList.add("is-static");
      this.staticFrom = this.view.scrollDOM.scrollTop;
      return;
    }
    // Two identical keyframe names: switching restarts a fade mid-flight.
    this.phase = 1 - this.phase;
    dom.classList.add(this.phase ? "is-fading-a" : "is-fading-b");
    const abort = new AbortController();
    this.abort = abort;
    void waitForAnimations(dom, { timeoutMs: MOTION.changeWash, signal: abort.signal }).then((result) => {
      if (result === "aborted" || this.abort !== abort) return;
      this.view.dispatch({ effects: clearChangeWash.of(id) });
    });
  }

  private stopWash(): void {
    this.abort?.abort();
    this.abort = null;
    this.staticFrom = null;
    this.startedId = this.view.state.field(changeMarksField).wash.length === 0 ? 0 : this.startedId;
    washLayers.get(this.view)?.classList.remove("is-fading-a", "is-fading-b", "is-static");
  }

  private checkStaticScroll(): void {
    if (this.staticFrom === null) return;
    const scroller = this.view.scrollDOM;
    if (Math.abs(scroller.scrollTop - this.staticFrom) <= scroller.clientHeight) return;
    this.staticFrom = null;
    this.view.dispatch({ effects: clearChangeWash.of(this.view.state.field(changeMarksField).washId) });
  }

  private measureTicks(): void {
    this.view.requestMeasure({
      key: this,
      read: (view) => {
        const { ranges } = view.state.field(changeMarksField);
        const height = view.contentHeight;
        if (ranges.length === 0 || height <= 0) return [];
        const out: { top: number; bottom: number; kind: ChangeKind }[] = [];
        const gap = height / TICK_CAP;
        for (const range of ranges) {
          const top = view.lineBlockAt(range.from).top / height;
          const bottom = view.lineBlockAt(range.to).bottom / height;
          const last = out[out.length - 1];
          if (last && (top - last.bottom) * height < gap) {
            last.bottom = Math.max(last.bottom, bottom);
            if (last.kind !== range.kind) last.kind = "modified";
          } else {
            out.push({ top, bottom, kind: range.kind });
          }
        }
        return out;
      },
      write: (ticks) => {
        const fragment = document.createDocumentFragment();
        for (const tick of ticks) {
          const element = document.createElement("div");
          element.className = "cm-change-tick cm-change-tick--" + tick.kind;
          element.style.top = (tick.top * 100).toFixed(3) + "%";
          element.style.height = ((tick.bottom - tick.top) * 100).toFixed(3) + "%";
          fragment.appendChild(element);
        }
        this.ticks.replaceChildren(fragment);
      },
    });
  }

  destroy(): void {
    this.abort?.abort();
    this.observer?.disconnect();
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.ticks.remove();
  }
}

/** Field, gutter, wash layer and ticks; place it right after line numbers. */
export function changeMarksExtension(): Extension {
  return [changeMarksField, changeGutter, washLayer, ViewPlugin.define((view) => new ChangeMarksView(view))];
}

/** Line numbers (1-based) currently carrying a change mark, for tests and tools. */
export function changedLineNumbers(state: EditorState): number[] {
  const out: number[] = [];
  const cursor = state.field(changeMarksField, false)?.gutter.iter();
  if (!cursor) return out;
  for (; cursor.value; cursor.next()) out.push(state.doc.lineAt(cursor.from).number);
  return out;
}
