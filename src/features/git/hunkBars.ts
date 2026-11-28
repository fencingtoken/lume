import type { DecorationSet } from "@codemirror/view";
import type { Extension, Text } from "@codemirror/state";
import type { GitHunk, GitHunkOp } from "@/types";

type ViewModule = typeof import("@codemirror/view");
type StateModule = typeof import("@codemirror/state");

export interface HunkBarLabels {
  stage: string;
  unstage: string;
  discard: string;
  unstaged: string;
  staged: string;
  lines: (from: number, to: number) => string;
}

export interface HunkBarGroup {
  /** 1-based line of the modified document the bar sits above. */
  line: number;
  hunks: GitHunk[];
}

/** Identity of a hunk list for memo / rebuild checks. */
export function hunkBarsKey(hunks: readonly GitHunk[]): string {
  return hunks.map((hunk) => hunk.id).join("|");
}

/** Context lines git puts above the first real change of a hunk. */
export function leadingContext(body: string): number {
  let count = 0;
  for (const line of body.split("\n")) {
    if (!line.startsWith(" ")) break;
    count += 1;
  }
  return count;
}

/**
 * Hunks grouped by the line their bar goes above: the first changed line
 * (git's anchor plus its leading context), clamped into the document. A
 * staged and an unstaged hunk on the same line share one bar.
 */
export function groupHunks(hunks: readonly GitHunk[], lineCount: number): HunkBarGroup[] {
  const groups = new Map<number, GitHunk[]>();
  const last = Math.max(1, lineCount);
  for (const hunk of hunks) {
    const line = Math.min(last, Math.max(1, hunk.anchorLine + leadingContext(hunk.body)));
    const list = groups.get(line) ?? [];
    list.push(hunk);
    groups.set(line, list);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([line, list]) => ({
      line,
      // Unstaged first: it is what the reviewer acts on next.
      hunks: list.sort((a, b) => (a.side === b.side ? 0 : a.side === "unstaged" ? -1 : 1)),
    }));
}

/** Changed-line span of a hunk on the worktree side, for its label. */
export function hunkLineSpan(hunk: GitHunk, line: number): [number, number] {
  const changed = hunk.body
    .split("\n")
    .filter((text) => text.startsWith("+")).length;
  return [line, line + Math.max(0, changed - 1)];
}

function hunkOps(hunk: GitHunk): GitHunkOp[] {
  return hunk.side === "staged" ? ["unstage"] : ["stage", "discard"];
}

// Lucide glyph paths for the icon-only gap buttons. Discard is an arrow from
// the original (left) into the working copy (right): "put the old text back",
// the same reading as IDE diff gutters.
const OP_GLYPH: Record<GitHunkOp, string> = {
  stage: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  unstage: '<path d="M5 12h14"/>',
  discard: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
};

interface GroupDomOptions {
  labels: HunkBarLabels;
  onAction: (hunk: GitHunk, op: GitHunkOp) => void;
  /** Icon-only buttons stacked in the split view's middle gap. */
  compact: boolean;
}

/** One group's buttons; the same markup serves the unified bar and the split gap. */
function renderGroup(group: HunkBarGroup, { labels, onAction, compact }: GroupDomOptions): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "diff-hunk-bar" + (compact ? " is-compact" : "");
  bar.setAttribute("role", "group");
  bar.dataset.hunkIds = group.hunks.map((hunk) => hunk.id).join(" ");
  bar.dataset.line = String(group.line);
  for (const hunk of group.hunks) {
    const item = document.createElement("span");
    item.className = "diff-hunk-bar__item";
    item.dataset.side = hunk.side;
    const [from, to] = hunkLineSpan(hunk, group.line);
    const sideLabel = (hunk.side === "staged" ? labels.staged : labels.unstaged) + " · " + labels.lines(from, to);
    if (!compact) {
      const label = document.createElement("span");
      label.className = "diff-hunk-bar__label";
      label.textContent = sideLabel;
      item.append(label);
    }
    for (const op of hunkOps(hunk)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "diff-hunk-bar__btn" + (op === "discard" ? " is-danger" : "");
      button.dataset.hunkOp = op;
      button.dataset.hunkId = hunk.id;
      const text = op === "stage" ? labels.stage : op === "unstage" ? labels.unstage : labels.discard;
      if (compact) {
        button.innerHTML =
          '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          OP_GLYPH[op] +
          "</svg>";
        button.title = text + " · " + sideLabel;
      } else {
        button.textContent = text;
      }
      button.setAttribute("aria-label", text + " · " + labels.lines(from, to));
      // Keep CodeMirror / the merge view from turning the press into a selection.
      button.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (button.disabled) return;
        onAction(hunk, op);
      });
      item.append(button);
    }
    bar.append(item);
  }
  bar.setAttribute("aria-label", labels.lines(group.line, group.line));
  return bar;
}

/** The parts of a MergeView the gap needs (kept structural for tests). */
export interface HunkGapHost {
  dom: HTMLElement;
  b: {
    state: { doc: Text };
    documentTop: number;
    lineBlockAt(pos: number): { top: number };
  };
}

/**
 * Split view: per-hunk buttons in a narrow column between the two editors,
 * aligned with the first changed line (IDE-style), instead of a bar that
 * pushes the code apart. Call `schedule()` when the editor geometry changes.
 */
export function mountHunkGap(
  view: HunkGapHost,
  hunks: readonly GitHunk[],
  options: { labels: HunkBarLabels; onAction: (hunk: GitHunk, op: GitHunkOp) => void },
): { schedule: () => void; destroy: () => void } {
  const editors = view.dom.querySelector<HTMLElement>(".cm-mergeViewEditors");
  if (!editors || !editors.firstElementChild) return { schedule: () => {}, destroy: () => {} };
  const gap = document.createElement("div");
  gap.className = "diff-hunk-gap";
  editors.insertBefore(gap, editors.firstElementChild.nextSibling);
  const groups = groupHunks(hunks, view.b.state.doc.lines);
  const nodes = groups.map((group) => {
    const node = renderGroup(group, { ...options, compact: true });
    gap.append(node);
    return node;
  });
  let frame = -1;
  const place = () => {
    frame = -1;
    const offset = view.b.documentTop - gap.getBoundingClientRect().top;
    groups.forEach((group, index) => {
      const pos = view.b.state.doc.line(Math.min(group.line, view.b.state.doc.lines)).from;
      const top = Math.round(view.b.lineBlockAt(pos).top + offset);
      const node = nodes[index];
      if (node.style.top !== top + "px") node.style.top = top + "px";
    });
  };
  const schedule = () => {
    if (frame < 0) frame = requestAnimationFrame(place);
  };
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
  resize?.observe(view.dom);
  schedule();
  return {
    schedule,
    destroy: () => {
      if (frame >= 0) cancelAnimationFrame(frame);
      resize?.disconnect();
      gap.remove();
    },
  };
}

/**
 * Block widgets with per-hunk buttons above each hunk on the modified side.
 * The buttons are real <button>s inside the read-only editor, so Tab reaches
 * them and Enter / Space activate them.
 */
export function buildHunkBars(
  viewModule: ViewModule,
  stateModule: StateModule,
  hunks: readonly GitHunk[],
  options: { labels: HunkBarLabels; onAction: (hunk: GitHunk, op: GitHunkOp) => void },
): Extension {
  const { Decoration, EditorView, WidgetType } = viewModule;
  const { StateField } = stateModule;
  const { labels, onAction } = options;

  class HunkBarWidget extends WidgetType {
    readonly group: HunkBarGroup;

    constructor(group: HunkBarGroup) {
      super();
      this.group = group;
    }

    eq(other: HunkBarWidget): boolean {
      return hunkBarsKey(other.group.hunks) === hunkBarsKey(this.group.hunks);
    }

    toDOM(): HTMLElement {
      return renderGroup(this.group, { labels, onAction, compact: false });
    }

    ignoreEvent(): boolean {
      return true;
    }
  }

  const build = (doc: Text): DecorationSet =>
    Decoration.set(
      groupHunks(hunks, doc.lines).map((group) =>
        Decoration.widget({ widget: new HunkBarWidget(group), block: true, side: -10 }).range(
          doc.line(group.line).from,
        ),
      ),
      true,
    );

  return StateField.define<DecorationSet>({
    create: (state) => build(state.doc),
    update: (value, transaction) => (transaction.docChanged ? build(transaction.state.doc) : value),
    provide: (field) => EditorView.decorations.from(field),
  });
}
