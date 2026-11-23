import { useAppStore } from "@/store/appStore";
import { Explorer } from "@/features/explorer/Explorer";
import { GitPanel } from "@/features/git/GitPanel";
import { SearchPanel } from "@/features/search/SearchPanel";

export function Sidebar() {
  const view = useAppStore((state) => state.sidebarView);
  return (
    <div className="sidebar-stack">
      <div className="sidebar-pane" hidden={view !== "files"}>
        <Explorer />
      </div>
      <div className="sidebar-pane" hidden={view !== "git"}>
        <GitPanel />
      </div>
      <div className="sidebar-pane" hidden={view !== "search"}>
        <SearchPanel />
      </div>
    </div>
  );
}
