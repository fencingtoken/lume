import type { CSSProperties, RefObject } from "react";
import { useT } from "@/i18n";
import { TerminalPanel } from "@/features/terminal/TerminalPanel";

interface TerminalDrawerProps {
  terminal: { mounted: boolean; closing: boolean };
  terminalOpen: boolean;
  terminalHeight: number;
  terminalRef: RefObject<HTMLElement | null>;
  setResizingTerminal: (resizing: boolean) => void;
}

/** Terminal resizer and drawer; stays mounted (hidden) once first opened. */
export function TerminalDrawer({
  terminal,
  terminalOpen,
  terminalHeight,
  terminalRef,
  setResizingTerminal,
}: TerminalDrawerProps) {
  const t = useT();
  return (
    <>
      {terminal.mounted ? (
        <div
          className={"app-terminal-resizer" + (terminal.closing ? " is-closing" : "")}
          role="separator"
          aria-orientation="horizontal"
          title={t("terminal.resizeHint")}
          onPointerDown={(event) => {
            if (terminal.closing) return;
            event.preventDefault();
            setResizingTerminal(true);
          }}
        />
      ) : null}
      <section
        className={"app-terminal" + (terminal.closing ? " is-closing" : "")}
        ref={terminalRef}
        style={
          {
            height: terminalHeight,
            "--terminal-height": terminalHeight + "px",
            // Hidden, not unmounted: the PTY keeps running, reopening refits.
            display: terminal.mounted ? undefined : "none",
          } as CSSProperties
        }
        data-hidden={terminal.mounted ? "false" : "true"}
        aria-hidden={!terminalOpen}
      >
        <TerminalPanel visible={terminalOpen} />
      </section>
    </>
  );
}
