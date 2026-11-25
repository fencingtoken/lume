import { memo, useDeferredValue, useEffect, useRef } from "react";
import clsx from "clsx";
import { useAppStore } from "@/store/appStore";
import { Explorer } from "@/features/explorer/Explorer";
import { GitPanel } from "@/features/git/GitPanel";
import { SearchPanel } from "@/features/search/SearchPanel";

/** Rail order; drives the direction of the pane crossfade. */
const VIEW_ORDER = { files: 0, git: 1, search: 2 } as const;

// Memoized: the three panes subscribe to the store themselves, and the shell
// re-renders on every tab, notice or layout change.
export const Sidebar = memo(function Sidebar() {
  const view = useAppStore((state) => state.sidebarView);
  // Switching to Git can spend a frame laying out a large changes tree. Keep
  // the rail responsive and let React interrupt that render: the old pane
  // stays visible until the new one is ready instead of freezing the click.
  const deferredView = useDeferredValue(view);
  const previous = useRef(deferredView);

  // Compare against the previous committed view during render so the entering
  // pane already has the right direction class on its first painted frame.
  const direction =
    VIEW_ORDER[deferredView] >= VIEW_ORDER[previous.current] ? "forward" : "back";

  useEffect(() => {
    previous.current = deferredView;
  }, [deferredView]);

  const paneClass = (pane: keyof typeof VIEW_ORDER) =>
    clsx("sidebar-pane", pane === deferredView && "is-enter-" + direction);

  return (
    <div className="sidebar-stack">
      <div className={paneClass("files")} hidden={deferredView !== "files"}>
        <Explorer />
      </div>
      <div className={paneClass("git")} hidden={deferredView !== "git"}>
        <GitPanel />
      </div>
      <div className={paneClass("search")} hidden={deferredView !== "search"}>
        <SearchPanel />
      </div>
    </div>
  );
});