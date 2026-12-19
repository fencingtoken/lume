import type { TerminalForeground } from "@/types";
import type { FindMatcherOptions } from "@/features/viewer/shared/domFind";
import type { TerminalMatch } from "./terminalSearch";

export type TerminalSessionStatus = "loading" | "running" | "exited" | "error";

/** Lifecycle metadata for one terminal session; safe to keep in React state. */
export interface TerminalSessionMeta {
  key: string;
  ordinal: number;
  status: TerminalSessionStatus;
  shell: string;
  cwd: string;
  exitCode: number | null;
  error: string | null;
}

/** Imperative actions the drawer header can invoke on the active session. */
export interface TerminalSessionHandle {
  restart: () => void;
  clear: () => void;
  focus: () => void;
  selection: () => string;
  search: (query: string, options: FindMatcherOptions) => { matches: TerminalMatch[]; capped: boolean; invalid: boolean };
  revealMatch: (match: TerminalMatch) => void;
  /** Highlight a match without scrolling; used when the buffer changed under an open find. */
  selectMatch: (match: TerminalMatch) => void;
  clearSelection: () => void;
  /** Notifies after the buffer changed (output parsed, clear, reset, resize). Returns an unsubscribe. */
  onBufferChange: (listener: () => void) => () => void;
  /** What owns the PTY right now; idle when the shell has ended or is at its prompt. */
  foreground: () => Promise<TerminalForeground>;
}
