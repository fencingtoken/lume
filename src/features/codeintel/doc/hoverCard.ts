import { StateEffect, StateField, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, closeHoverTooltips, showTooltip } from "@codemirror/view";
import { isMac } from "@/lib/platform";
import { parseDocBlocks, type DocBlock } from "./hoverDoc";

/**
 * Symbol card for Cmd (macOS) / Ctrl + hover, the gesture that already
 * underlines a definition target. Plain hovering while reading never shows
 * anything. The resolver call is injected so this module stays free of IPC.
 */

export interface HoverCard {
  /** Declaration text, shown in monospace and wrapped. */
  signature: string;
  /** Doc comment without comment markers. */
  doc?: string;
  /** Location line in the footer ("net/http · client.go:590"). */
  detail?: string;
  /** The card describes the best of several same-name candidates. */
  approximate?: boolean;
  /** Opens the definition; makes the footer clickable. */
  onOpen?: () => void;
}

export interface HoverLabels {
  openDefinition: string;
  approximate: string;
}

export interface SymbolHoverConfig {
  /** Identifier range under `pos`, or null where no card belongs. */
  range: (view: EditorView, pos: number) => { from: number; to: number } | null;
  /** Resolve the card for an offset inside the identifier. */
  load: (view: EditorView, offset: number) => Promise<HoverCard | null>;
  /** True while something else owns the pointer (menus, dialogs). */
  blocked: () => boolean;
  labels: () => HoverLabels;
}

/** Rest time with the modifier held before the card is looked up. */
export const HOVER_DELAY_MS = 350;

interface CachedCard {
  doc: Text;
  from: number;
  to: number;
  card: Promise<HoverCard | null>;
}

interface ShownCard {
  from: number;
  to: number;
  card: HoverCard;
}

/** Grace period for moving the pointer from the identifier into the card. */
const HIDE_GRACE_MS = 220;

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderBlock(block: DocBlock): HTMLElement {
  if (block.kind === "heading") return element("h4", "code-hover__heading", block.text);
  if (block.kind === "code") return element("pre", "code-hover__code", block.text);
  if (block.kind === "list") {
    const list = element("ul", "code-hover__list");
    for (const item of block.items) list.append(element("li", "", item));
    return list;
  }
  return element("p", "code-hover__paragraph", block.text);
}

/** Card DOM built with textContent only: doc text comes from arbitrary files. */
function renderCard(card: HoverCard, labels: HoverLabels, dismiss: () => void): HTMLElement {
  const root = element("div", "code-hover");
  root.append(element("pre", "code-hover__signature", card.signature));
  const blocks = card.doc ? parseDocBlocks(card.doc) : [];
  if (blocks.length > 0) {
    const doc = element("div", "code-hover__doc");
    for (const block of blocks) doc.append(renderBlock(block));
    root.append(doc);
  }
  if (card.detail || card.approximate) {
    const footer = element(card.onOpen ? "button" : "div", "code-hover__footer");
    if (footer instanceof HTMLButtonElement) {
      footer.type = "button";
      footer.title = labels.openDefinition;
      const open = card.onOpen;
      footer.addEventListener("click", (event) => {
        event.preventDefault();
        dismiss();
        open?.();
      });
    }
    if (card.detail) footer.append(element("span", "code-hover__detail", card.detail));
    if (card.approximate) footer.append(element("span", "code-hover__badge", labels.approximate));
    root.append(footer);
  }
  return root;
}

function modifierHeld(event: MouseEvent | KeyboardEvent): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}

const MODIFIER_KEY = isMac ? "Meta" : "Control";

function isInCard(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".code-hover") !== null;
}

/**
 * Cmd / Ctrl + hover symbol card: appears after the pointer rests on an
 * identifier with the modifier held, follows the identifier, and hides when
 * the modifier is released (unless the pointer is inside the card, so a long
 * doc can be scrolled), on any click outside it, a key press or an edit.
 */
export function symbolCardExtension(config: SymbolHoverConfig) {
  const setCard = StateEffect.define<ShownCard | null>();

  const cardField = StateField.define<ShownCard | null>({
    create: () => null,
    update(value, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setCard)) return effect.value;
        // The viewer closes tooltips on clicks, menus and Escape with this
        // shared effect instance.
        if (effect === closeHoverTooltips) return null;
      }
      return value && transaction.docChanged ? null : value;
    },
    provide: (field) =>
      showTooltip.compute([field], (state) => {
        const shown = state.field(field);
        if (!shown) return null;
        return {
          pos: shown.from,
          end: shown.to,
          above: true,
          create: (view: EditorView) => ({
            dom: renderCard(shown.card, config.labels(), () =>
              view.dispatch({ effects: setCard.of(null) }),
            ),
          }),
        };
      }),
  });

  const plugin = ViewPlugin.fromClass(
    class {
      view: EditorView;
      pointer: { x: number; y: number } | null = null;
      pointerInside = false;
      inCard = false;
      modifierDown = false;
      restTimer = -1;
      hideTimer = -1;
      sequence = 0;
      cached: CachedCard | null = null;

      constructor(view: EditorView) {
        this.view = view;
        view.dom.addEventListener("mousemove", this.onMove);
        view.dom.addEventListener("mouseleave", this.onLeave);
        view.dom.addEventListener("mousedown", this.onDown, true);
        window.addEventListener("keydown", this.onKeyDown, true);
        window.addEventListener("keyup", this.onKeyUp, true);
        window.addEventListener("blur", this.onBlur);
      }

      destroy() {
        this.view.dom.removeEventListener("mousemove", this.onMove);
        this.view.dom.removeEventListener("mouseleave", this.onLeave);
        this.view.dom.removeEventListener("mousedown", this.onDown, true);
        window.removeEventListener("keydown", this.onKeyDown, true);
        window.removeEventListener("keyup", this.onKeyUp, true);
        window.removeEventListener("blur", this.onBlur);
        window.clearTimeout(this.restTimer);
        window.clearTimeout(this.hideTimer);
        // A lookup still in flight must not dispatch into the destroyed view.
        this.sequence += 1;
      }

      shown(): ShownCard | null {
        return this.view.state.field(cardField);
      }

      rangeAtPointer(): { from: number; to: number } | null {
        if (!this.pointer) return null;
        const pos = this.view.posAtCoords(this.pointer);
        return pos == null ? null : config.range(this.view, pos);
      }

      hide() {
        window.clearTimeout(this.hideTimer);
        this.hideTimer = -1;
        if (this.shown()) this.view.dispatch({ effects: setCard.of(null) });
      }

      scheduleHide() {
        if (this.hideTimer >= 0) return;
        this.hideTimer = window.setTimeout(() => {
          this.hideTimer = -1;
          if (!this.inCard) this.hide();
        }, HIDE_GRACE_MS);
      }

      cancelHide() {
        window.clearTimeout(this.hideTimer);
        this.hideTimer = -1;
      }

      scheduleRest() {
        window.clearTimeout(this.restTimer);
        this.restTimer = window.setTimeout(() => {
          this.restTimer = -1;
          this.check();
        }, HOVER_DELAY_MS);
      }

      clearRest() {
        window.clearTimeout(this.restTimer);
        this.restTimer = -1;
        // A lookup still in flight must not surface after the gesture ended.
        this.sequence += 1;
      }

      cardFor(doc: Text, range: { from: number; to: number }): Promise<HoverCard | null> {
        const cached = this.cached;
        if (cached && cached.doc === doc && cached.from === range.from && cached.to === range.to) {
          return cached.card;
        }
        const card = config.load(this.view, range.from).catch(() => null);
        this.cached = { doc, from: range.from, to: range.to, card };
        return card;
      }

      check() {
        if (!this.modifierDown || !this.pointerInside || this.inCard || config.blocked()) return;
        const range = this.rangeAtPointer();
        if (!range) return;
        const shown = this.shown();
        if (shown && shown.from === range.from && shown.to === range.to) return;
        const doc = this.view.state.doc;
        const sequence = ++this.sequence;
        void this.cardFor(doc, range).then((card) => {
          if (sequence !== this.sequence || !card || this.view.state.doc !== doc) return;
          if (!this.modifierDown || config.blocked()) return;
          // The pointer may have moved on while the lookup ran.
          const now = this.rangeAtPointer();
          if (!now || now.from !== range.from || now.to !== range.to) return;
          this.cancelHide();
          this.view.dispatch({ effects: setCard.of({ from: range.from, to: range.to, card }) });
        });
      }

      onMove = (event: MouseEvent) => {
        this.pointer = { x: event.clientX, y: event.clientY };
        this.pointerInside = true;
        this.modifierDown = modifierHeld(event);
        this.inCard = isInCard(event.target);
        if (this.inCard) {
          this.cancelHide();
          return;
        }
        const shown = this.shown();
        if (shown) {
          const range = this.rangeAtPointer();
          if (range && range.from === shown.from && range.to === shown.to) this.cancelHide();
          else this.scheduleHide();
        }
        if (event.buttons !== 0 || !this.modifierDown) {
          this.clearRest();
          return;
        }
        this.scheduleRest();
      };

      onLeave = () => {
        this.pointerInside = false;
        this.inCard = false;
        this.clearRest();
        this.scheduleHide();
      };

      onDown = (event: MouseEvent) => {
        if (isInCard(event.target)) return;
        this.clearRest();
        this.hide();
      };

      onKeyDown = (event: KeyboardEvent) => {
        if (event.key === MODIFIER_KEY) {
          this.modifierDown = true;
          // Ctrl auto-repeats on Windows and Linux; restarting the rest timer
          // on every repeat would keep the card from ever appearing.
          if (!event.repeat && this.pointerInside && !this.inCard) this.scheduleRest();
          return;
        }
        // Any other key (Cmd+C, Cmd+F…) is a different intent.
        this.clearRest();
        this.hide();
      };

      onKeyUp = (event: KeyboardEvent) => {
        if (event.key !== MODIFIER_KEY) return;
        this.modifierDown = false;
        this.clearRest();
        if (!this.inCard) this.hide();
      };

      onBlur = () => {
        this.modifierDown = false;
        this.clearRest();
        this.hide();
      };
    },
  );

  return [cardField, plugin];
}
