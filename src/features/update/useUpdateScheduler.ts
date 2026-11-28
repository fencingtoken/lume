import { useEffect } from "react";
import { isTauri } from "@/lib/platform";
import { useAppStore } from "@/store/appStore";
import { checkDue, HEARTBEAT_MS, STARTUP_DELAY_MS } from "./policy";
import { updateClock, useUpdateStore } from "./updateStore";

/**
 * Automatic update checks: once shortly after launch, then whenever 6 hours
 * have passed since the last attempt. A one-minute heartbeat notices both the
 * period and a wake from sleep (timers do not run while the Mac sleeps); a
 * window focus or a page becoming visible checks the same condition at once.
 * Turning "Check for updates automatically" off stops all of it.
 */
export function useUpdateScheduler(hydrated: boolean): void {
  const enabled = useAppStore((state) => state.settings.autoCheckUpdates);

  useEffect(() => {
    if (!hydrated || !enabled) return;
    // The browser preview has no real updater: automatic checks run there only
    // when an e2e suite opts in (manual checks always work against the mock).
    const override = import.meta.env.DEV ? window.__lumeE2eUpdateStartupMs : undefined;
    if (!isTauri && typeof override !== "number") return;
    let launched = useUpdateStore.getState().lastAttemptAt !== null;
    const run = () => {
      if (!useAppStore.getState().settings.autoCheckUpdates) return;
      void useUpdateStore.getState().check("auto");
    };
    const dueCheck = () => {
      // Before the launch check, a focus event must not jump the queue.
      if (!launched) return;
      if (checkDue(updateClock(), useUpdateStore.getState().lastAttemptAt)) run();
    };
    const startup = launched
      ? null
      : window.setTimeout(
          () => {
            launched = true;
            run();
          },
          typeof override === "number" ? override : STARTUP_DELAY_MS,
        );
    const heartbeat = window.setInterval(dueCheck, HEARTBEAT_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") dueCheck();
    };
    window.addEventListener("focus", dueCheck);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (startup !== null) window.clearTimeout(startup);
      window.clearInterval(heartbeat);
      window.removeEventListener("focus", dueCheck);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hydrated, enabled]);
}
