import { useCallback, useMemo, useRef, useState } from "react";
import type { Extension } from "@codemirror/state";
import type { Tab, Workspace } from "@/types";
import { useAppStore } from "@/store/appStore";
import { blameExtension, type BlameStatus } from "./controller";
import { blameSourceFor, storeBlameHost, type BlameReason } from "./host";
import "./blame.css";

export interface CodeBlame {
  /** Extension for a new editor; reads the latest source on every request. */
  createExtension: () => Extension;
  /** Why this tab cannot be annotated (button disabled), or null. */
  reason: BlameReason | null;
  /** The global switch. */
  open: boolean;
  toggle: () => void;
}

/** Git blame wiring of one code viewer tab. */
export function useCodeBlame(tab: Tab, workspace: Workspace, notify: (message: string) => void): CodeBlame {
  const open = useAppStore((state) => state.blameOpen);
  const rootGitStatus = useAppStore((state) => state.rootGitStatus);
  const gitStatus = useAppStore((state) => state.gitStatus);
  const resolved = useMemo(
    () => blameSourceFor(tab, workspace),
    // Status maps are inputs of the untracked check.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab.target, tab.external, tab.outside, workspace, rootGitStatus, gitStatus],
  );
  const sourceRef = useRef(resolved.source);
  sourceRef.current = resolved.source;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const [status, setStatus] = useState<BlameStatus>({ phase: "off" });
  const path = tab.target.kind === "file" || tab.target.kind === "file-rev" ? tab.target.path : "";
  const revision = tab.target.kind === "file-rev";

  const createExtension = useCallback(
    () =>
      blameExtension(
        storeBlameHost({
          tabId: tab.id,
          workspaceId: workspace.id,
          path: revision ? "" : path,
          source: () => sourceRef.current,
          onStatus: setStatus,
          notify: (message) => notifyRef.current(message),
        }),
      ),
    [tab.id, workspace.id, path, revision],
  );

  const reason: BlameReason | null =
    resolved.reason ?? (status.phase === "unavailable" ? status.state : null);
  const toggle = useCallback(() => useAppStore.getState().toggleBlame(), []);
  return { createExtension, reason, open, toggle };
}
