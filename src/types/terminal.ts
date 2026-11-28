// Payloads of the terminal_* commands.
// Re-exported by src/types.ts; import from "@/types".

export interface TerminalInfo {
  id: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
}

/** Whether a program other than the shell owns the session's foreground. */
export interface TerminalForeground {
  busy: boolean;
  name: string | null;
}
