import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "@/store/appStore";

export type RecheckStatus = "idle" | "checking" | "still-missing";

/**
 * "Check again" for an unavailable folder, file or root. A successful check
 * needs no message: the tree (or the root section) replaces the notice. A
 * failed one says so inline until the next attempt.
 */
export function useRecheck(workspaceId: string | null): { status: RecheckStatus; run: () => void } {
  const recheckWorkspace = useAppStore((state) => state.recheckWorkspace);
  const [status, setStatus] = useState<RecheckStatus>("idle");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    setStatus("idle");
  }, [workspaceId]);

  const run = useCallback(() => {
    if (!workspaceId) return;
    setStatus("checking");
    void recheckWorkspace(workspaceId)
      .then((result) => {
        if (!alive.current) return;
        setStatus(result && result.failed > 0 ? "still-missing" : "idle");
      })
      .catch(() => {
        if (alive.current) setStatus("still-missing");
      });
  }, [recheckWorkspace, workspaceId]);

  return { status, run };
}
