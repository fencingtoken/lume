import { useEffect, useRef } from "react";
import clsx from "clsx";
import { useAppStore } from "@/store/appStore";
import { Explorer } from "@/features/explorer/Explorer";
import { GitPanel } from "@/features/git/GitPanel";
import { SearchPanel } from "@/features/search/SearchPanel";

/** Rail order; drives the direction of the pane crossfade. */
const VIEW_ORDER = { files: 0, git: 1, search: 2 } as const;

export function Sidebar() {
  const view = useAppStore((state) => state.sidebarView);
  const previous = useRef(view);

  // Compare against the previous committed view during render so the entering
  // pane already has the right direction class on its first painted frame.
  const direction = VIEW_ORDER[view] >= VIEW_ORDER[previous.current] ? "forward" : "back";

  useEffect(() => {
    previous.current = view;
  }, [view]);

  const paneClass = (pane: keyof typeof VIEW_ORDER) =>
    clsx("sidebar-pane", pane === view && "is-enter-" + direction);

  return (
    <div className="sidebar-stack">
      <div className={paneClass("files")} hidden={view !== "files"}>
        <Explorer />
      </div>
      <div className={paneClass("git")} hidden={view !== "git"}>
        <GitPanel />
      </div>
      <div className={paneClass("search")} hidden={view !== "search"}>
        <SearchPanel />
      </div>
    </div>
  );
}
