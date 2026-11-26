import { StateEffect, StateField } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";


/**
 * Ranges of in-flight and finished asset inserts, mapped through every edit.
 * An insert reserves its target range before the async file work starts (so a
 * paste lands where the user pasted even if they keep typing), and the Undo
 * toast later finds the inserted text where it moved to.
 */
interface Tracked {
  from: number;
  to: number;
}

const track = StateEffect.define<{ id: number } & Tracked>();
const untrack = StateEffect.define<number>();

const trackedField = StateField.define<ReadonlyMap<number, Tracked>>({
  create: () => new Map(),
  update(value, tr) {
    let next = value;
    if (tr.docChanged && value.size > 0) {
      const mapped = new Map<number, Tracked>();
      for (const [id, range] of value) {
        const from = tr.changes.mapPos(range.from, 1);
        mapped.set(id, { from, to: Math.max(from, tr.changes.mapPos(range.to, -1)) });
      }
      next = mapped;
    }
    for (const effect of tr.effects) {
      if (effect.is(track)) {
        if (next === value) next = new Map(value);
        (next as Map<number, Tracked>).set(effect.value.id, { from: effect.value.from, to: effect.value.to });
      } else if (effect.is(untrack) && next.has(effect.value)) {
        if (next === value) next = new Map(value);
        (next as Map<number, Tracked>).delete(effect.value);
      }
    }
    return next;
  },
});

export const assetTracking = trackedField;

let nextId = 1;

function hasField(view: EditorView): boolean {
  return view.state.field(trackedField, false) !== undefined;
}

/** Reserve [from, to) for an insert; returns its id (0 without the field). */
export function reserveRange(view: EditorView, from: number, to: number): number {
  if (!hasField(view)) return 0;
  const id = nextId++;
  view.dispatch({ effects: track.of({ id, from, to }) });
  return id;
}

export function trackedRange(view: EditorView, id: number): Tracked | null {
  return view.state.field(trackedField, false)?.get(id) ?? null;
}

export function releaseRange(view: EditorView, id: number): void {
  if (trackedRange(view, id)) view.dispatch({ effects: untrack.of(id) });
}

/** Replace the reserved range with text; the range then covers the text. */
export function fillRange(view: EditorView, id: number, text: string, userEvent: string): boolean {
  const range = trackedRange(view, id);
  if (!range) return false;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: text },
    selection: { anchor: range.from + text.length },
    effects: track.of({ id, from: range.from, to: range.from + text.length }),
    userEvent,
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

/** Undo of an insert: delete its text if it is still exactly what was inserted. */
export function removeInserted(view: EditorView, id: number, text: string): boolean {
  const range = trackedRange(view, id);
  if (!range) return false;
  const intact = view.state.sliceDoc(range.from, range.to) === text;
  view.dispatch({
    changes: intact ? { from: range.from, to: range.to } : undefined,
    effects: untrack.of(id),
    userEvent: "delete",
  });
  return intact;
}
