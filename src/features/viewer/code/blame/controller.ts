import { ChangeSet, Compartment, Prec, StateEffect, StateField, Text, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, closeHoverTooltips, showTooltip, type ViewUpdate } from "@codemirror/view";
import type { GitBlame, GitBlameCommit, GitBlameRange, GitBlameState, Language } from "@/types";
import { HOVER_DELAY_MS } from "@/features/codeintel/doc/hoverCard";
import { changeSetFromHunks, diffLineHunks } from "../changeDiff";
import { buildLineMap, mapLineMap, type LineMap } from "./lineMap";
import { blameGutter, setBlameHover, blameHoverField } from "./gutter";
import { renderCommitCard, renderStateCard } from "./card";
import {
  KEY_NONE,
  KEY_UNCOMMITTED,
  KEY_UNSAVED,
  blameData,
  blameField,
  blockAround,
  lineOrigin,
  setBlameData,
  setBlameEnabled,
  setBlameLabels,
  setBlameLoading,
  type BlameData,
  type BlameLabels,
} from "./state";
import {
  AGE_BAR_PX,
  AUTHOR_COVERAGE,
  AUTHOR_MIN_COLS,
  CELL_LEFT_COLS,
  CELL_RIGHT_COLS,
  authorColumnCh,
  blameWidthCh,
  truncateAuthor,
  weightedQuantile,
} from "./model";

/** Where the annotations come from: the saved worktree file or one revision. */
export interface BlameSource {
  workspacePath: string;
  relPath: string;
  rev: string | null;
}

export type BlameStatus =
  | { phase: "off" }
  | { phase: "loading" }
  | { phase: "ready" }
  | { phase: "unavailable"; state: GitBlameState | "error" };

/** What the editor needs from the app; see host.ts for the store-backed one. */
export interface BlameHost {
  source: () => BlameSource | null;
  /** The editor text differs from the saved file. */
  isDirty: () => boolean;
  /** Saved text of the file, for mapping a dirty editor onto the answer. */
  readSaved: () => Promise<string | null>;
  enabled: () => boolean;
  /** Notified when the switch flips or a new version was saved. */
  subscribe: (listener: (change: "enabled" | "saved") => void) => () => void;
  language: () => Language;
  labels: () => BlameLabels;
  fetch: (source: BlameSource, range: GitBlameRange | null) => Promise<GitBlame>;
  openCommit: (commit: GitBlameCommit) => void;
  showBefore: (commit: GitBlameCommit, origPath: string, origLine: number) => void;
  onStatus?: (status: BlameStatus) => void;
}

/** Grace period for moving the pointer from the gutter into the card (as hoverCard.ts). */
const HIDE_GRACE_MS = 220;
/** The annotation column never takes more than this share of the editor… */
const BLAME_MAX_SHARE = 0.3;
/** …nor is capped below this (a date and a few letters of the name). */
const BLAME_MIN_WIDTH_PX = 170;
/** Below this many lines a range request saves nothing. */
const RANGE_MIN_LINES = 400;

/** Measured layout of one file: columns and total gutter width, all in "ch". */
interface BlameLayout {
  dateCh: number;
  authorCh: number;
  widthCh: number;
}

/**
 * Width in "ch" of each text in the cell's own font, measured off-screen.
 * "ch" is the width of "0", so the columns and the CSS text agree exactly
 * (the spacer gets the same font in blame.css).
 */
function cellTextChs(view: EditorView, texts: string[]): { widths: number[]; ch: number } {
  const probe = document.createElement("div");
  probe.className = "cm-blame-cell cm-blame-measure";
  probe.setAttribute("aria-hidden", "true");
  const span = document.createElement("span");
  probe.append(span);
  view.dom.append(probe);
  const widths: number[] = [];
  for (const text of texts) {
    span.textContent = text;
    widths.push(span.getBoundingClientRect().width);
  }
  span.textContent = "0";
  // A cached layer that is currently hidden (display: none) measures 0 for
  // everything. Return the raw width: a zero ch means "not measurable now"
  // and the caller defers the layout until the layer is visible again.
  const ch = span.getBoundingClientRect().width;
  probe.remove();
  return { widths: ch > 0 ? widths.map((width) => width / ch) : widths, ch };
}

/**
 * Column widths of one file, from the real text in the real font: the date
 * column is the widest fixed-format date, the author column the p80 of the
 * names by line coverage (longer names are cut with "…" by CSS). One long
 * name no longer widens every row.
 */
function layoutFor(view: EditorView, data: BlameData, labels: BlameLabels): BlameLayout {
  const slots = data.slots;
  const lines = new Array<number>(slots.length).fill(0);
  data.hunks.forEach((hunk, index) => {
    const slot = data.hunkSlot[index];
    if (slot >= 0 && slot < lines.length) lines[slot] += hunk.endLine - hunk.startLine + 1;
  });
  const byAuthor = new Map<string, number>();
  slots.forEach((slot, index) => byAuthor.set(slot.author, (byAuthor.get(slot.author) ?? 0) + lines[index]));
  const authors = [...byAuthor.entries()];
  const dates = [...new Set(slots.map((slot) => slot.date))];
  const names = authors.map(([author]) => author);
  // Each name as it would be cut at AUTHOR_MIN_COLS: the author column never
  // goes below the widest of those, so a normal name reads in full.
  const prefixes = names.map((name) => truncateAuthor(name, AUTHOR_MIN_COLS));
  const { widths, ch } = cellTextChs(view, [
    ...dates,
    ...names,
    labels.uncommitted,
    labels.unsaved,
    ...prefixes,
  ]);
  // Hidden (display: none) layer: nothing can be measured, so the layout is
  // deferred rather than written as zeros (that collapsed the gutter to a
  // sliver until the next reload).
  if (ch <= 0) return { dateCh: 0, authorCh: 0, widthCh: 0 };
  const dateCh = widths.slice(0, dates.length).reduce((max, width) => Math.max(max, width), 0);
  const p80Ch = weightedQuantile(
    authors.map(([, covered], index) => ({ cols: widths[dates.length + index], lines: covered })),
    AUTHOR_COVERAGE,
  );
  const authorCh = authorColumnCh(p80Ch, widths.slice(dates.length + names.length + 2));
  const statusCh = widths
    .slice(dates.length + names.length, dates.length + names.length + 2)
    .reduce((max, width) => Math.max(max, width), 0);
  const leftCh = AGE_BAR_PX / ch + CELL_LEFT_COLS;
  return {
    dateCh,
    authorCh,
    widthCh: blameWidthCh({ dateCh, authorCh, statusCh, leftCh, rightCh: CELL_RIGHT_COLS }),
  };
}

interface ShownCard {
  line: number;
  pos: number;
}

const setCard = StateEffect.define<ShownCard | null>();

export type BlameCommand = "open-commit" | "show-before";

/** The blame editor the reader used last; palette commands act on it. */
let lastActive: BlameController | null = null;

class BlameController {
  view: EditorView;
  host: BlameHost;
  gutterCompartment: Compartment;
  gutterExtension: Extension;
  sequence = 0;
  /** Request in flight: the document it was sent for and edits made since. */
  pending: { doc: Text; changes: ChangeSet } | null = null;
  unsubscribe: () => void;
  restTimer = -1;
  hideTimer = -1;
  restLine = 0;
  inCard = false;
  startFrame = 0;

  constructor(view: EditorView, host: BlameHost, gutterCompartment: Compartment, gutterExtension: Extension) {
    this.view = view;
    this.host = host;
    this.gutterCompartment = gutterCompartment;
    this.gutterExtension = gutterExtension;
    this.unsubscribe = host.subscribe((change) => this.onHostChange(change));
    view.dom.addEventListener("mousemove", this.onMove);
    view.dom.addEventListener("mouseleave", this.onLeave);
    view.dom.addEventListener("mousedown", this.onDown, true);
    view.dom.addEventListener("focusin", this.onFocus);
    // A cached viewer layer is hidden with display: none while another tab is
    // shown. Its annotations still load, and their column can only be measured
    // once the layer has a width again: flush the deferred layout the moment it
    // comes back (the callback only changes the editor's content, so observing
    // the editor cannot loop on itself).
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.pendingHidden || this.flushFrame || view.dom.clientWidth <= 0) return;
        // Flush in an animation frame rather than inside the observer callback:
        // the layout changes the editor's content, which must not feed back into
        // the same observation ("ResizeObserver loop completed").
        this.flushFrame = window.requestAnimationFrame(() => {
          this.flushFrame = 0;
          this.flushHidden();
        });
      });
      this.resizeObserver.observe(view.dom);
    }
    window.addEventListener("keydown", this.onKey, true);
    window.addEventListener("lume:blame-command", this.onCommand);
    if (lastActive === null) lastActive = this;
    // Requests start after the first paint, so opening a file with the
    // annotations on costs the switch nothing.
    if (view.state.field(blameField).enabled) {
      this.startFrame = window.requestAnimationFrame(() => {
        this.startFrame = 0;
        void this.load();
      });
    } else {
      host.onStatus?.({ phase: "off" });
    }
  }

  destroy() {
    this.sequence += 1;
    this.unsubscribe();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.flushFrame) window.cancelAnimationFrame(this.flushFrame);
    this.flushFrame = 0;
    this.pendingHidden = null;
    if (this.startFrame) window.cancelAnimationFrame(this.startFrame);
    window.clearTimeout(this.restTimer);
    window.clearTimeout(this.hideTimer);
    this.view.dom.removeEventListener("mousemove", this.onMove);
    this.view.dom.removeEventListener("mouseleave", this.onLeave);
    this.view.dom.removeEventListener("mousedown", this.onDown, true);
    this.view.dom.removeEventListener("focusin", this.onFocus);
    window.removeEventListener("keydown", this.onKey, true);
    window.removeEventListener("lume:blame-command", this.onCommand);
    if (lastActive === this) lastActive = null;
  }

  /** Last value written to the editor's CSS variables (cells read it). */
  lineHeight = 0;

  maxWidth = 0;

  /**
   * A finished answer whose column layout could not be measured because the
   * layer was hidden (display: none): nothing there has a width. It is laid
   * out when the layer becomes visible again, never written as zeros.
   */
  pendingHidden: { data: BlameData; map: LineMap; labels: BlameLabels } | null = null;

  resizeObserver: ResizeObserver | null = null;

  /** Pending animation frame that flushes pendingHidden (0 when none). */
  flushFrame = 0;

  /**
   * One code line's height (cell text sits on the first visual line of a
   * wrapped line) and the column's cap: about a third of the editor, so a
   * narrow pane keeps most of its width for code. Neither moves on scroll.
   */
  syncLineHeight() {
    // Read in CodeMirror's measure phase: reading layout from update() would
    // force a synchronous layout on every scroll step.
    this.view.requestMeasure({
      key: this.measureKey,
      read: (view) => ({ height: view.defaultLineHeight, width: view.dom.clientWidth }),
      write: ({ height, width }, view) => {
        if (height > 0 && Math.abs(height - this.lineHeight) > 0.01) {
          this.lineHeight = height;
          view.dom.style.setProperty("--blame-line-h", height + "px");
        }
        const cap = width > 0 ? Math.max(BLAME_MIN_WIDTH_PX, Math.round(width * BLAME_MAX_SHARE)) : 0;
        if (cap > 0 && cap !== this.maxWidth) {
          this.maxWidth = cap;
          view.dom.style.setProperty("--blame-max-w", cap + "px");
        }
      },
    });
  }

  measureKey = {};

  update(update: ViewUpdate) {
    if (update.geometryChanged) this.syncLineHeight();
    if (update.docChanged && this.pending) {
      this.pending = { doc: this.pending.doc, changes: this.pending.changes.compose(update.changes) };
    }
  }

  onHostChange(change: "enabled" | "saved") {
    const enabled = this.host.enabled();
    const value = this.view.state.field(blameField);
    if (change === "enabled" && enabled !== value.enabled) {
      this.hideCard();
      this.view.dispatch({
        effects: [
          setBlameEnabled.of(enabled),
          setBlameLabels.of(this.host.labels()),
          this.gutterCompartment.reconfigure(enabled ? this.gutterExtension : []),
        ],
      });
      if (enabled) void this.load();
      else {
        this.sequence += 1;
        this.pending = null;
        this.pendingHidden = null;
        this.host.onStatus?.({ phase: "off" });
      }
      return;
    }
    if (change === "saved" && enabled) void this.load();
  }

  visibleRange(): GitBlameRange {
    const { from, to } = this.view.viewport;
    const doc = this.view.state.doc;
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(to).number;
    const screen = last - first + 1;
    return { startLine: Math.max(1, first - screen), endLine: Math.min(doc.lines, last + screen) };
  }

  /** Range first (long files without annotations yet), then the whole file. */
  async load(): Promise<void> {
    const sequence = ++this.sequence;
    const source = this.host.source();
    if (!source) {
      this.unavailable("not-repo");
      return;
    }
    const view = this.view;
    const hadData = view.state.field(blameField).data !== null;
    view.dispatch({ effects: [setBlameLoading.of(true), setBlameLabels.of(this.host.labels())] });
    if (!hadData) this.host.onStatus?.({ phase: "loading" });
    const doc = view.state.doc;
    this.pending = { doc, changes: ChangeSet.empty(doc.length) };
    const saved = this.host.isDirty() ? this.host.readSaved().catch(() => null) : Promise.resolve(null);
    try {
      if (!hadData && doc.lines >= RANGE_MIN_LINES) {
        const first = await this.host.fetch(source, this.visibleRange());
        const savedText = await saved;
        if (sequence !== this.sequence || first.state === "cancelled") return;
        if (first.state !== "ok") {
          this.unavailable(first.state);
          return;
        }
        // A cached full answer comes back for a range request: done.
        if (!first.partial) {
          this.apply(first, savedText, false);
          this.pending = null;
          this.host.onStatus?.({ phase: "ready" });
          return;
        }
        this.apply(first, savedText, true);
      }
      const full = await this.host.fetch(source, null);
      const savedText = await saved;
      if (sequence !== this.sequence || full.state === "cancelled") return;
      if (full.state !== "ok") {
        this.unavailable(full.state);
        return;
      }
      this.apply(full, savedText, false);
      this.pending = null;
      this.host.onStatus?.({ phase: "ready" });
    } catch {
      if (sequence === this.sequence) this.unavailable("error");
    }
  }

  apply(result: GitBlame, savedText: string | null, partial: boolean) {
    const pending = this.pending;
    if (!pending) return;
    const view = this.view;
    const savedDoc = savedText !== null ? Text.of(savedText.split(/\r\n?|\n/)) : pending.doc;
    let map: LineMap = buildLineMap(result.hunks, savedDoc.lines);
    if (savedText !== null && savedDoc !== pending.doc) {
      const { hunks } = diffLineHunks(savedDoc, pending.doc);
      map = mapLineMap(map, changeSetFromHunks(savedDoc, pending.doc, hunks), savedDoc, pending.doc);
    }
    map = mapLineMap(map, pending.changes, pending.doc, view.state.doc);
    const labels = this.host.labels();
    const data = blameData(
      result.hunks,
      result.commits,
      { partial: partial || result.partial, relPath: result.relPath, rev: result.rev },
      this.host.language(),
    );
    // Columns come from the whole file. A range answer would size them once for
    // the range and once more for the file (a visible resize), so the
    // placeholder width stays until the full answer is in; then columns,
    // spacer and cells change in the same dispatch.
    if (data.partial) {
      view.dispatch({
        effects: [setBlameLabels.of(labels), setBlameData.of({ data, map }), setBlameLoading.of(true)],
      });
      return;
    }
    this.commitLayout(data, map, labels);
  }

  /**
   * Writes the measured column layout and the data it belongs to. Returns
   * false when the layer has no layout to measure (hidden): the answer is kept
   * and flushed by flushHidden() once the layer is visible.
   */
  commitLayout(data: BlameData, map: LineMap, labels: BlameLabels): boolean {
    const view = this.view;
    const layout = layoutFor(view, data, labels);
    if (layout.widthCh <= 0) {
      this.pendingHidden = { data, map, labels };
      return false;
    }
    this.pendingHidden = null;
    view.dom.style.setProperty("--blame-date-w", layout.dateCh + "ch");
    view.dom.style.setProperty("--blame-author-w", layout.authorCh + "ch");
    view.dispatch({
      effects: [
        setBlameLabels.of(labels),
        setBlameData.of({ data, map, widthCh: layout.widthCh }),
        setBlameLoading.of(false),
      ],
    });
    this.syncLineHeight();
    return true;
  }

  /** The layer is visible again: lay out the answer that arrived while hidden. */
  flushHidden(): void {
    const pending = this.pendingHidden;
    if (!pending) return;
    // Keep the answer until a layout is actually written; a resize that still
    // reports zero width must not drop it.
    this.commitLayout(pending.data, pending.map, pending.labels);
  }

  unavailable(state: GitBlameState | "error") {
    this.pending = null;
    this.pendingHidden = null;
    this.view.dispatch({ effects: [setBlameData.of({ data: null, map: null }), setBlameLoading.of(false)] });
    this.host.onStatus?.({ phase: "unavailable", state });
  }

  /* ---------------- hover card ---------------- */

  shownCard(): ShownCard | null {
    return this.view.state.field(this.cardField, false) ?? null;
  }

  cardField!: StateField<ShownCard | null>;

  onGutterHover(line: number) {
    this.inCard = false;
    const value = this.view.state.field(blameField);
    const block = blockAround(value, this.view.state.doc, line);
    const shown = this.shownCard();
    if (block.key === KEY_NONE) {
      this.clearRest();
      if (shown) this.scheduleHide();
      return;
    }
    if (shown && shown.line >= block.from && shown.line <= block.to) {
      this.cancelHide();
      return;
    }
    if (shown) this.scheduleHide();
    if (this.restTimer >= 0 && this.restLine >= block.from && this.restLine <= block.to) return;
    this.clearRest();
    this.restLine = line;
    this.restTimer = window.setTimeout(() => {
      this.restTimer = -1;
      this.showCard(this.restLine);
    }, HOVER_DELAY_MS);
  }

  onGutterClick(line: number): boolean {
    const origin = lineOrigin(this.view.state.field(blameField), line);
    if (!origin) return false;
    this.clearRest();
    this.hideCard();
    this.host.openCommit(origin.commit);
    return true;
  }

  showCard(line: number) {
    const value = this.view.state.field(blameField);
    if (!value.enabled || line < 1 || line > this.view.state.doc.lines) return;
    const block = blockAround(value, this.view.state.doc, line);
    if (block.key === KEY_NONE) return;
    this.cancelHide();
    this.view.dispatch({
      effects: [
        setCard.of({ line, pos: this.view.state.doc.line(line).from }),
        setBlameHover.of({ from: block.from, to: block.to }),
      ],
    });
  }

  hideCard() {
    window.clearTimeout(this.hideTimer);
    this.hideTimer = -1;
    const hover = this.view.state.field(blameHoverField, false) ?? null;
    if (this.shownCard() || hover) this.view.dispatch({ effects: [setCard.of(null), setBlameHover.of(null)] });
  }

  scheduleHide() {
    if (this.hideTimer >= 0) return;
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = -1;
      if (!this.inCard) this.hideCard();
    }, HIDE_GRACE_MS);
  }

  cancelHide() {
    window.clearTimeout(this.hideTimer);
    this.hideTimer = -1;
  }

  clearRest() {
    window.clearTimeout(this.restTimer);
    this.restTimer = -1;
  }

  cardDom(line: number): HTMLElement {
    const value = this.view.state.field(blameField);
    const key = blockAround(value, this.view.state.doc, line).key;
    const origin = lineOrigin(value, line);
    if (!origin) {
      const text = key === KEY_UNSAVED ? value.labels.unsavedCard : key === KEY_UNCOMMITTED ? value.labels.uncommittedCard : "";
      return renderStateCard(text);
    }
    const { commit, origPath, origLine } = origin;
    return renderCommitCard(commit, value.labels, this.host.language(), {
      openCommit: () => {
        this.hideCard();
        this.host.openCommit(commit);
      },
      showBefore:
        commit.parents.length > 0
          ? () => {
              this.hideCard();
              this.host.showBefore(commit, origPath, origLine);
            }
          : null,
    });
  }

  onMove = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".cm-blame-gutter")) return;
    if (target?.closest(".blame-card")) {
      // Inside the card: stay on it, even if the way in crossed another block.
      this.inCard = true;
      this.cancelHide();
      this.clearRest();
      return;
    }
    this.inCard = false;
    this.clearRest();
    if (this.shownCard()) this.scheduleHide();
  };

  onLeave = () => {
    this.inCard = false;
    this.clearRest();
    if (this.shownCard()) this.scheduleHide();
  };

  onDown = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest(".blame-card")) return;
    this.clearRest();
    if (this.shownCard()) this.hideCard();
  };

  onKey = (event: KeyboardEvent) => {
    if (!this.shownCard()) return;
    if (event.target instanceof Element && event.target.closest(".blame-card") && event.key !== "Escape") return;
    this.clearRest();
    this.hideCard();
  };

  onFocus = () => {
    lastActive = this;
  };

  /* ---------------- keyboard / menu commands ---------------- */

  /** Actions for an editor line, or null when it has no committed annotation. */
  actionsAt(line: number): { openCommit: () => void; showBefore: (() => void) | null } | null {
    const value = this.view.state.field(blameField);
    if (!value.enabled) return null;
    const origin = lineOrigin(value, line);
    if (!origin) return null;
    const { commit, origPath, origLine } = origin;
    return {
      openCommit: () => this.host.openCommit(commit),
      showBefore: commit.parents.length > 0 ? () => this.host.showBefore(commit, origPath, origLine) : null,
    };
  }

  onCommand = (event: Event) => {
    if (lastActive !== this || !this.view.dom.isConnected) return;
    const command = (event as CustomEvent<BlameCommand>).detail;
    const line = this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
    const actions = this.actionsAt(line);
    if (!actions) return;
    if (command === "open-commit") actions.openCommit();
    else if (command === "show-before") actions.showBefore?.();
  };
}

const controllers = new WeakMap<EditorView, BlameController>();

/** Distance from the gutters' right edge back to the annotation column (less a little). */
function cardShift(view: EditorView): number {
  const gutters = view.dom.querySelector(".cm-gutters");
  const blame = view.dom.querySelector(".cm-blame-gutter");
  if (!gutters || !blame) return 0;
  return Math.max(0, gutters.getBoundingClientRect().right - blame.getBoundingClientRect().left - 8);
}

/**
 * Narrows the card to the pane: the code pane clips overflow, so a card wider
 * than a narrow pane would be cut at its right edge.
 */
function fitCard(view: EditorView, dom: HTMLElement): HTMLElement {
  const gutters = view.dom.querySelector(".cm-gutters");
  const left =
    (gutters ? gutters.getBoundingClientRect().right : view.scrollDOM.getBoundingClientRect().left) - cardShift(view);
  const room = Math.floor(view.scrollDOM.getBoundingClientRect().right - left - 14);
  if (room > 0) dom.style.maxWidth = Math.min(460, Math.max(220, room)) + "px";
  return dom;
}

/** Blame actions for a line of an editor (context menu); null when none apply. */
export function blameActionsAt(view: EditorView, line: number) {
  return controllers.get(view)?.actionsAt(line) ?? null;
}

/** Runs a blame command on the cursor line of the editor the reader used last. */
export function runBlameCommand(command: BlameCommand): void {
  window.dispatchEvent(new CustomEvent<BlameCommand>("lume:blame-command", { detail: command }));
}

/**
 * Git blame for one editor: the state field, the gutter (inside a
 * compartment the global switch toggles), the commit card and the loader.
 * The gutter has high precedence so it sits left of the line numbers.
 */
export function blameExtension(host: BlameHost): Extension {
  const compartment = new Compartment();
  const enabled = host.enabled();
  const cardField = StateField.define<ShownCard | null>({
    create: () => null,
    update(value, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setCard)) return effect.value;
        if (effect === closeHoverTooltips) return null;
      }
      return value && transaction.docChanged ? null : value;
    },
    provide: (field) =>
      showTooltip.compute([field], (state) => {
        const shown = state.field(field);
        if (!shown) return null;
        return {
          pos: shown.pos,
          above: false,
          create: (view: EditorView) => ({
            dom: fitCard(view, controllers.get(view)?.cardDom(shown.line) ?? renderStateCard("")),
            // Shift the card left over the annotation column, so a narrow
            // pane still has room for it (the anchor must stay right of the
            // gutters or CodeMirror hides the card).
            get offset() {
              return { x: -cardShift(view), y: 0 };
            },
            // Anchored at the annotation column, not at the line's text: a
            // horizontally scrolled line would otherwise hide the card.
            getCoords: (pos: number) => {
              const block = view.lineBlockAt(pos);
              const top = view.documentTop + block.top;
              // Just right of the (sticky) gutters: CodeMirror hides tooltips
              // whose anchor lies under them.
              const gutters = view.dom.querySelector(".cm-gutters");
              const left = (gutters ? gutters.getBoundingClientRect().right : view.scrollDOM.getBoundingClientRect().left) + 2;
              return { left, right: left + 1, top, bottom: top + block.height };
            },
          }),
        };
      }),
  });
  const gutterExtension = blameGutter({
    hover: (view, line) => {
      if (line !== null) controllers.get(view)?.onGutterHover(line);
    },
    click: (view, line) => controllers.get(view)?.onGutterClick(line) ?? false,
  });
  const plugin = ViewPlugin.define((view) => {
    const controller = new BlameController(view, host, compartment, gutterExtension);
    controller.cardField = cardField;
    controllers.set(view, controller);
    return controller;
  });
  return [
    blameField.init(() => ({
      enabled,
      loading: enabled,
      data: null,
      map: null,
      widthCh: 20,
      labels: host.labels(),
    })),
    blameHoverField,
    cardField,
    Prec.high(compartment.of(enabled ? gutterExtension : [])),
    plugin,
  ];
}