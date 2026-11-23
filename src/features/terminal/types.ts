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
}
