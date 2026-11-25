import { GitBranch, Search } from "lucide-react";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import type { SidebarView } from "@/types";

/**
 * A standalone file workspace has no folder tree, search index or git status.
 * Instead of faking those panes, show one calm, actionable empty state.
 */
export function FileWorkspacePane({ view }: { view: Exclude<SidebarView, "files"> }) {
  const t = useT();
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  return (
    <div className="explorer">
      <div className="explorer-body">
        <div className="explorer-body__center">
          <EmptyState
            icon={view === "git" ? GitBranch : Search}
            title={t("open.paneUnavailableTitle")}
            description={t("open.paneUnavailableDesc")}
            action={
              <Button variant="soft" size="sm" onClick={() => setSidebarView("files")}>
                {t("open.paneShowFiles")}
              </Button>
            }
          />
        </div>
      </div>
    </div>
  );
}
