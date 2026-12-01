import { useRef, type CSSProperties, type RefObject } from "react";
import { useT } from "@/i18n";
import { TerminalPanel } from "@/features/terminal/TerminalPanel";
import { useDrawerMotion } from "./drawerMotion";

interface TerminalDrawerProps {
  terminalOpen: boolean;
  terminalHeight: number;
  terminalRef: RefObject<HTMLElement | null>;
  setResizingTerminal: (resizing: boolean) => void;
}

/**
 * Terminal resizer and drawer; stays mounted (hidden) once first opened. The
 * drawer slides up from behind the status bar (see drawerMotion.ts); it is
 * mounted on the first open, so that open slides too.
 */
export function TerminalDrawer({
  terminalOpen,
  terminalHeight,
  terminalRef,
  setResizingTerminal,
}: TerminalDrawerProps) {
  const t = useT();
  const sectionRef = useRef<HTMLElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const shown = useDrawerMotion(sectionRef, layerRef, terminalOpen, "y", { placement: "overlay", animateOnMount: true });
  const closing = shown && !terminalOpen;
  return (
    <>
      {shown ? (
        <div
          className={"app-terminal-resizer" + (closing ? " is-closing" : "")}
          role="separator"
          aria-orientation="horizontal"
          title={t("terminal.resizeHint")}
          onPointerDown={(event) => {
            if (closing) return;
            event.preventDefault();
            setResizingTerminal(true);
          }}
        />
      ) : null}
      <section
        className={"app-terminal" + (closing ? " is-closing" : "")}
        ref={(element) => {
          sectionRef.current = element;
          terminalRef.current = element;
        }}
        style={
          {
            height: terminalHeight,
            "--terminal-height": terminalHeight + "px",
            // Hidden, not unmounted: the PTY keeps running, reopening refits.
            display: shown ? undefined : "none",
          } as CSSProperties
        }
        data-hidden={shown ? "false" : "true"}
        aria-hidden={!terminalOpen}
      >
        <div className="app-terminal__layer" ref={layerRef}>
          <TerminalPanel visible={terminalOpen} />
        </div>
      </section>
    </>
  );
}
