import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { EditorView } from "@codemirror/view";
import { MOTION, waitForAnimations } from "@/lib/motion";
import { registerHeadingScroll, useOutlineStore } from "./outlineStore";
import { matchAnchor } from "./slug";
import { lineOfHeading, type HeadingLine } from "./split/headingLines";
import { showsEditor, type MarkdownViewMode } from "./split/modes";
import { revealEditorLine } from "./split/scrollSync";

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

/**
 * The element a fragment points at: a heading (tolerating GitHub-style slugs)
 * or, failing that, any element id such as a footnote.
 */
function findAnchorTarget(container: HTMLElement, anchor: string): HTMLElement | null {
  const headings = Array.from(container.querySelectorAll<HTMLElement>("[data-heading]"));
  const id = matchAnchor(anchor, headings.map((heading) => heading.dataset.heading ?? ""));
  if (id !== null) return headings.find((heading) => heading.dataset.heading === id) ?? null;
  return container.querySelector<HTMLElement>('[id="' + cssEscape(anchor) + '"]');
}

/**
 * An outline click or in-document heading link makes its heading active; the
 * scroll tracker would otherwise flash the headings a long jump passes and
 * leave the outline highlight behind while the document animates. The hold
 * ends when the tracker reaches the target, on user scroll input, or after a
 * safety delay.
 */
export interface HeadingJumpHold {
  heading: MutableRefObject<string | null>;
  top: MutableRefObject<number | null>;
  landed: MutableRefObject<boolean>;
  clear: () => void;
}

export interface HeadingNavigationOptions {
  /** Only the focused viewer answers outline clicks. */
  active: boolean;
  reduceMotion: boolean;
  /** Preview mode's scroller. */
  scrollRef: MutableRefObject<HTMLDivElement | null>;
  sourceViewRef: MutableRefObject<EditorView | null>;
  modeRef: MutableRefObject<MarkdownViewMode>;
  headingLinesRef: MutableRefObject<readonly HeadingLine[]>;
  /**
   * Gives the editor the scroll-sync lead before an editor jump. Read through
   * a ref, so a new function per render does not re-create scrollToHeading.
   */
  claimEditor: () => void;
}

/**
 * Heading jumps of one Markdown viewer: outline clicks, heading links and
 * pending anchors. Edit/Split reveal the heading's line in the editor; Preview
 * scrolls to it and holds the outline highlight (see HeadingJumpHold).
 */
export function useHeadingNavigation({
  active,
  reduceMotion,
  scrollRef,
  sourceViewRef,
  modeRef,
  headingLinesRef,
  claimEditor,
}: HeadingNavigationOptions): { scrollToHeading: (id: string) => void; jumpHold: HeadingJumpHold } {
  const claimEditorRef = useRef(claimEditor);
  claimEditorRef.current = claimEditor;
  const jumpHeadingRef = useRef<string | null>(null);
  const jumpTopRef = useRef<number | null>(null);
  const jumpLandedRef = useRef(false);
  const jumpHoldTimerRef = useRef<number | null>(null);

  const clearJumpHold = useCallback(() => {
    jumpHeadingRef.current = null;
    jumpTopRef.current = null;
    jumpLandedRef.current = false;
    if (jumpHoldTimerRef.current !== null) {
      window.clearTimeout(jumpHoldTimerRef.current);
      jumpHoldTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearJumpHold, [clearJumpHold]);

  const scrollToHeading = useCallback(
    (id: string) => {
      // Edit/Split: jump in the editor (Split's preview follows by sync).
      const view = sourceViewRef.current;
      if (showsEditor(modeRef.current) && view) {
        const line = lineOfHeading(headingLinesRef.current, id);
        if (line === null) return;
        claimEditorRef.current();
        revealEditorLine(view, line);
        useOutlineStore.getState().setActiveId(id);
        return;
      }
      const container = scrollRef.current;
      if (!container) return;
      const target = findAnchorTarget(container, id);
      if (!target) return;
      const heading = target.dataset.heading;
      if (heading) {
        jumpHeadingRef.current = heading;
        useOutlineStore.getState().setActiveId(heading);
        if (jumpHoldTimerRef.current !== null) window.clearTimeout(jumpHoldTimerRef.current);
        // Safety net for a jump whose landing scroll event never arrives.
        jumpHoldTimerRef.current = window.setTimeout(clearJumpHold, 3000);
      }
      const top =
        target.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop -
        24;
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const destination = Math.min(Math.max(0, top), maxTop);
      // A far jump (an outline row, a deep heading link) is thousands of pixels:
      // animating it reads as a long blank scroll and walks the highlight
      // through every heading on the way. Jump directly, like a search hit;
      // short hops keep the smooth motion.
      const far = Math.abs(destination - container.scrollTop) > container.clientHeight * 1.5;
      jumpTopRef.current = destination;
      jumpLandedRef.current = false;
      container.scrollTo({
        top: destination,
        behavior: reduceMotion || far ? "auto" : "smooth",
      });
      target.classList.add("is-target");
      // The flash (--motion-heading-target) owns its length; drop the class
      // when it ends. Reduced motion: "none"/instant, so it goes at once.
      void waitForAnimations(target, { timeoutMs: MOTION.fast }).then(() => target.classList.remove("is-target"));
    },
    // The option refs are stable objects; only the motion setting changes the behaviour.
    [reduceMotion, clearJumpHold],
  );

  // Only the focused viewer answers outline clicks; an unfocused split pane
  // must not steal the shared scroll bridge.
  useEffect(() => {
    if (!active) return;
    return registerHeadingScroll(scrollToHeading);
  }, [active, scrollToHeading]);

  const jumpHoldRef = useRef<HeadingJumpHold | null>(null);
  jumpHoldRef.current ??= { heading: jumpHeadingRef, top: jumpTopRef, landed: jumpLandedRef, clear: clearJumpHold };
  return { scrollToHeading, jumpHold: jumpHoldRef.current };
}

export interface ActiveHeadingOptions {
  active: boolean;
  /** The rendered document; a new value re-collects the headings. */
  rendered: unknown;
  mode: MarkdownViewMode;
  scrollRef: MutableRefObject<HTMLDivElement | null>;
  contentNode: HTMLElement | null;
  jumpHold: HeadingJumpHold;
}

/**
 * Preview mode: the outline highlights the heading at the reading position,
 * except while a heading jump holds it (see HeadingJumpHold).
 */
export function useActiveHeadingTracker({
  active,
  rendered,
  mode,
  scrollRef,
  contentNode,
  jumpHold,
}: ActiveHeadingOptions): void {
  const clearJumpHold = jumpHold.clear;
  useEffect(() => {
    if (!active || !rendered || mode !== "rendered") return;
    const container = scrollRef.current;
    const contentElement = contentNode;
    if (!container || !contentElement) return;
    const headings = Array.from(contentElement.querySelectorAll<HTMLElement>("[data-heading]"));
    if (headings.length === 0) return;

    let frame = 0;
    const update = () => {
      frame = 0;
      const line =
        container.getBoundingClientRect().top +
        Math.min(180, Math.max(76, container.clientHeight * 0.22));
      const atBottom =
        container.scrollTop + container.clientHeight >= container.scrollHeight - 4;
      let current = headings[0];
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top <= line) current = heading;
        else break;
      }
      if (atBottom) current = headings[headings.length - 1];
      const id = current?.dataset.heading ?? null;
      if (!id) return;
      // An outline click or heading link owns the highlight until the document
      // lands on that heading; otherwise a long jump flashes every heading it
      // passes and leaves the outline highlight behind.
      const jumpTo = jumpHold.heading.current;
      const jumpLanding = jumpHold.top.current;
      if (jumpTo !== null && jumpLanding !== null) {
        if (!jumpHold.landed.current && Math.abs(container.scrollTop - jumpLanding) <= 2) {
          jumpHold.landed.current = true;
        }
        if (jumpHold.landed.current && Math.abs(container.scrollTop - jumpLanding) > 2) {
          // Moved away after landing (a reader scroll or another jump): the
          // document position owns the highlight again.
          clearJumpHold();
        } else if (!jumpHold.landed.current || id !== jumpTo) {
          // Still travelling, or landed beside the row (rounding): the clicked
          // row keeps the highlight instead of a heading near the viewport top.
          return;
        }
      }
      if (useOutlineStore.getState().activeId !== id) {
        useOutlineStore.getState().setActiveId(id);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const observer = new IntersectionObserver(schedule, {
      root: container,
      rootMargin: "-64px 0px -62% 0px",
      threshold: [0, 1],
    });
    // A reader scrolling inside the document takes the highlight back at once.
    const releaseJump = () => clearJumpHold();
    headings.forEach((heading) => observer.observe(heading));
    container.addEventListener("scroll", schedule, { passive: true });
    container.addEventListener("wheel", releaseJump, { passive: true });
    container.addEventListener("touchstart", releaseJump, { passive: true });
    container.addEventListener("pointerdown", releaseJump);
    container.addEventListener("keydown", releaseJump);
    schedule();
    return () => {
      observer.disconnect();
      container.removeEventListener("scroll", schedule);
      container.removeEventListener("wheel", releaseJump);
      container.removeEventListener("touchstart", releaseJump);
      container.removeEventListener("pointerdown", releaseJump);
      container.removeEventListener("keydown", releaseJump);
      if (frame) cancelAnimationFrame(frame);
    };
    // jumpHold is one stable object per viewer (its refs and clear never change).
  }, [active, rendered, mode, contentNode, clearJumpHold]);
}
