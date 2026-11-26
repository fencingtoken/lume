import { EditorSelection, Prec, StateField, type EditorState, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";

type Tree = ReturnType<typeof syntaxTree>;
import { BlockPreviewWidget, ImagesWidget, type BlockKind, type ImageRef } from "./blockWidgets";
import { liveConfig } from "./config";
import { revealKeepingLine } from "./reveal";

/**
 * Block-level live preview (tables, Mermaid, "$$" math, image thumbnails).
 *
 * Block widgets change vertical layout, so CodeMirror requires them to come
 * from state, not from a view plugin. To keep typing cheap in long documents
 * the block list is maintained incrementally: an edit only re-walks the
 * top-level syntax nodes it touched, and a selection change only rebuilds the
 * decoration set when it enters or leaves a block.
 */

export interface LiveBlock {
  from: number;
  to: number;
  kind: BlockKind;
  source: string;
  lines: number;
}

interface LineImages {
  at: number;
  images: ImageRef[];
}

interface BlockState {
  blocks: LiveBlock[];
  images: LineImages[];
  key: string;
  deco: DecorationSet;
}

function lastLineOf(state: EditorState, from: number, to: number) {
  const doc = state.doc;
  let end = to;
  if (end > from && doc.lineAt(end).from === end) end--;
  return doc.lineAt(end);
}

function unwrapUrl(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1) : trimmed;
}

const DESCEND = new Set(["Document", "BulletList", "OrderedList", "ListItem", "Blockquote", "Paragraph", "Link"]);

/** Collects blocks and images whose syntax nodes overlap [from, to]. */
export function collectBlocks(state: EditorState, from: number, to: number): { blocks: LiveBlock[]; images: LineImages[] } {
  const doc = state.doc;
  const blocks: LiveBlock[] = [];
  const byLine = new Map<number, LineImages>();
  const push = (kind: BlockKind, nodeFrom: number, nodeTo: number) => {
    const first = doc.lineAt(nodeFrom);
    const last = lastLineOf(state, nodeFrom, nodeTo);
    blocks.push({ from: first.from, to: last.to, kind, source: doc.sliceString(first.from, last.to), lines: last.number - first.number });
  };
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      const name = node.name;
      if (DESCEND.has(name)) return true;
      if (name === "Table") push("table", node.from, node.to);
      else if (name === "BlockMath") push("math", node.from, node.to);
      else if (name === "FencedCode") {
        const info = node.node.getChild("CodeInfo");
        if (info && /^mermaid$/i.test(doc.sliceString(info.from, info.to).trim())) push("mermaid", node.from, node.to);
      } else if (name === "Image") {
        const url = node.node.getChild("URL");
        const marks = node.node.getChildren("LinkMark");
        if (url && marks.length >= 2) {
          const line = doc.lineAt(node.from);
          const entry = byLine.get(line.number) ?? { at: line.to, images: [] };
          entry.images.push({ src: unwrapUrl(doc.sliceString(url.from, url.to)), alt: doc.sliceString(marks[0].to, marks[1].from) });
          byLine.set(line.number, entry);
        }
      }
      return false;
    },
  });
  return { blocks, images: Array.from(byLine.values()) };
}

function touchedKey(blocks: readonly LiveBlock[], selection: EditorSelection): string {
  let key = "";
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (selection.ranges.some((range) => range.from <= block.to && range.to >= block.from)) key += i + ",";
  }
  return key;
}

function buildDeco(state: EditorState, blocks: readonly LiveBlock[], images: readonly LineImages[]): DecorationSet {
  const config = state.facet(liveConfig);
  const ranges = [];
  const selection = state.selection;
  for (const block of blocks) {
    if (selection.ranges.some((range) => range.from <= block.to && range.to >= block.from)) continue;
    ranges.push(
      Decoration.replace({ widget: new BlockPreviewWidget(block.kind, block.source, config, block.lines), block: true }).range(block.from, block.to),
    );
  }
  for (const line of images) {
    ranges.push(Decoration.widget({ widget: new ImagesWidget(line.images, config), block: true, side: 1 }).range(line.at));
  }
  return Decoration.set(ranges, true);
}

/** Widens [lo, hi] to the top-level syntax nodes it overlaps. */
function topLevelSpan(tree: Tree, lo: number, hi: number): [number, number] {
  const cursor = tree.topNode.cursor();
  if (!cursor.firstChild()) return [lo, hi];
  do {
    if (cursor.from > hi) break;
    if (cursor.to >= lo) {
      if (cursor.from < lo) lo = cursor.from;
      if (cursor.to > hi) hi = cursor.to;
    }
  } while (cursor.nextSibling());
  return [lo, hi];
}

function full(state: EditorState): BlockState {
  const { blocks, images } = collectBlocks(state, 0, state.doc.length);
  return { blocks, images, key: touchedKey(blocks, state.selection), deco: buildDeco(state, blocks, images) };
}

function rewalk(state: EditorState, blocks: LiveBlock[], images: LineImages[], lo: number, hi: number) {
  const fresh = collectBlocks(state, lo, hi);
  const keptBlocks = blocks.filter((block) => block.to < lo || block.from > hi);
  const keptImages = images.filter((line) => line.at < lo || line.at > hi);
  return {
    blocks: keptBlocks.concat(fresh.blocks).sort((a, b) => a.from - b.from),
    images: keptImages.concat(fresh.images).sort((a, b) => a.at - b.at),
  };
}

function update(value: BlockState, tr: Transaction): BlockState {
  const state = tr.state;
  const tree = syntaxTree(state);
  const oldTree = syntaxTree(tr.startState);
  if (tr.startState.facet(liveConfig) !== state.facet(liveConfig)) return full(state);
  let { blocks, images } = value;
  if (tr.docChanged) {
    const changes = tr.changes;
    blocks = blocks.map((block) => ({ ...block, from: changes.mapPos(block.from, 1), to: changes.mapPos(block.to, -1) }));
    images = images.map((line) => ({ at: changes.mapPos(line.at, 1), images: line.images }));
    let lo = Infinity;
    let hi = -Infinity;
    let oldLo = Infinity;
    let oldHi = -Infinity;
    changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      lo = Math.min(lo, fromB);
      hi = Math.max(hi, toB);
      oldLo = Math.min(oldLo, fromA);
      oldHi = Math.max(oldHi, toA);
    });
    // The old nodes matter too: closing a fence turns its former (long) code
    // block back into tables and diagrams.
    const [newLo, newHi] = topLevelSpan(tree, lo, hi);
    const [wasLo, wasHi] = topLevelSpan(oldTree, oldLo, oldHi);
    lo = Math.min(newLo, changes.mapPos(wasLo, -1));
    hi = Math.max(newHi, changes.mapPos(wasHi, 1));
    ({ blocks, images } = rewalk(state, blocks, images, lo, hi));
  } else if (tree !== oldTree) {
    if (tree.length > oldTree.length) {
      const [lo] = topLevelSpan(tree, Math.max(0, oldTree.length - 1), oldTree.length);
      ({ blocks, images } = rewalk(state, blocks, images, lo, tree.length));
    } else {
      return full(state);
    }
  } else if (!tr.selection) {
    return value;
  }
  const key = touchedKey(blocks, state.selection);
  if (blocks === value.blocks && images === value.images && key === value.key) return value;
  return { blocks, images, key, deco: buildDeco(state, blocks, images) };
}

export const liveBlocks = StateField.define<BlockState>({
  create: full,
  update,
  provide: (field) => EditorView.decorations.from(field, (value) => value.deco),
});

/** Whether pos lies inside a block that is currently shown rendered. */
export function renderedBlockAt(state: EditorState, pos: number): LiveBlock | null {
  const value = state.field(liveBlocks, false);
  if (!value) return null;
  for (const block of value.blocks) {
    if (block.from > pos) break;
    if (pos <= block.to && !state.selection.ranges.some((r) => r.from <= block.to && r.to >= block.from)) return block;
  }
  return null;
}

function shownBlocks(state: EditorState): LiveBlock[] {
  const value = state.field(liveBlocks, false);
  if (!value) return [];
  return value.blocks.filter((block) => !state.selection.ranges.some((r) => r.from <= block.to && r.to >= block.from));
}

/**
 * ArrowUp/ArrowDown would jump over a rendered block (it is one widget);
 * instead the cursor enters the block's first or last source line, keeping
 * its column, and the line it came from stays put on screen.
 */
function enterBlock(forward: boolean) {
  return (view: EditorView): boolean => {
    const state = view.state;
    const range = state.selection.main;
    if (!range.empty || state.selection.ranges.length > 1) return false;
    const target = view.moveVertically(range, forward);
    const head = range.head;
    const block = forward
      ? shownBlocks(state).find((b) => b.from > head && target.head >= b.from)
      : shownBlocks(state).reverse().find((b) => b.to < head && target.head <= b.to);
    if (!block) return false;
    const doc = state.doc;
    const column = head - doc.lineAt(head).from;
    const line = forward ? doc.lineAt(block.from) : doc.lineAt(block.to);
    const pos = line.from + Math.min(column, line.length);
    revealKeepingLine(view, doc.lineAt(head).from, EditorSelection.single(pos));
    return true;
  };
}

export const liveBlockMotion = Prec.high(
  keymap.of([
    { key: "ArrowDown", run: enterBlock(true) },
    { key: "ArrowUp", run: enterBlock(false) },
  ]),
);
