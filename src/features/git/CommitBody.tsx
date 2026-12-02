import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useT } from "@/i18n";
import { trackPointerDrag } from "@/lib/pointerDrag";
import {
  clampCommitSide,
  COMMIT_SIDE_DEFAULT,
  COMMIT_SIDE_MAX,
  COMMIT_SIDE_MIN,
  readCommitSide,
  writeCommitSide,
} from "./commitSide";

interface CommitBodyProps {
  /** Contents of the file list pane (.commit-side). */
  side: ReactNode;
  /** The diff pane. */
  children: ReactNode;
}

/**
 * The commit view body: a file list, a draggable divider and the diff.
 *
 * The width lives in localStorage and is written to the pane directly during a
 * drag (pointerDrag.ts), so dragging never re-renders the diff: React state and
 * storage only change on release.
 */
export function CommitBody({ side, children }: CommitBodyProps) {
  const t = useT();
  const [width, setWidth] = useState(readCommitSide);
  const [dragging, setDragging] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const sideRef = useRef<HTMLElement | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;

  const bodyWidth = () => bodyRef.current?.clientWidth ?? 0;
  const applyWidth = (value: number) => {
    const next = clampCommitSide(value, bodyWidth());
    if (sideRef.current) sideRef.current.style.width = next + "px";
    return next;
  };

  useEffect(() => {
    if (!dragging) return;
    const start = widthRef.current;
    let live = start;
    const startX = 0;
    return trackPointerDrag({
      cursor: "col-resize",
      onMove: (event) => {
        if (!bodyRef.current) return;
        const rect = bodyRef.current.getBoundingClientRect();
        // The divider follows the pointer: its left edge is the side width.
        live = applyWidth(event.clientX - rect.left);
        void startX;
      },
      onEnd: () => {
        setDragging(false);
        const settled = applyWidth(live);
        setWidth(settled);
        writeCommitSide(settled);
      },
    });
  }, [dragging]);

  const nudge = (delta: number) => {
    const next = applyWidth(widthRef.current + delta);
    setWidth(next);
    writeCommitSide(next);
  };

  return (
    <div className="commit-body" ref={bodyRef} data-commit-resizing={dragging ? "true" : "false"}>
      <aside className="commit-side" ref={sideRef} style={{ width }}>
        {side}
      </aside>
      <div
        className={clsx("commit-splitter", dragging && "is-dragging")}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("git.commitSideResize")}
        aria-valuemin={COMMIT_SIDE_MIN}
        aria-valuemax={COMMIT_SIDE_MAX}
        aria-valuenow={width}
        title={t("git.commitSideResize")}
        tabIndex={0}
        data-commit-splitter
        onPointerDown={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDoubleClick={() => {
          const next = applyWidth(COMMIT_SIDE_DEFAULT);
          setWidth(next);
          writeCommitSide(next);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          nudge(event.key === "ArrowRight" ? 16 : -16);
        }}
      />
      {children}
    </div>
  );
}
