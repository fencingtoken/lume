import { Search, FileSearch, GitBranch, Command } from "lucide-react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { rootsOf, useAppStore } from "@/store/appStore";
import { compactHomePath } from "@/lib/path";
import { Kbd } from "@/ui/Kbd";
import { Logo } from "@/ui/Logo";
import { LineIcon } from "@/ui/icon";

export function EmptyViewer({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const setQuickOpenOpen = useAppStore((state) => state.setQuickOpenOpen);
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  const setPaletteOpen = useAppStore((state) => state.setPaletteOpen);
  const hasGit = rootsOf(workspace).some((root) => root.isGit);
  const location = workspace.kind === "workspace" ? workspace.specPath ?? workspace.path : workspace.path;

  return (
    <div className="empty-viewer">
      <div className="empty-viewer__mark">
        <Logo size={72} />
      </div>
      <h1 className="empty-viewer__title">{workspace.name}</h1>
      <p className="empty-viewer__path" title={location}>
        {compactHomePath(location)}
      </p>
      <div className="empty-viewer__actions">
        <button type="button" className="empty-viewer__action" onClick={() => setQuickOpenOpen(true)}>
          <LineIcon icon={FileSearch} size={16} />
          <span>{t("cmd.quickOpen")}</span>
          <Kbd keys="mod+p" />
        </button>
        <button type="button" className="empty-viewer__action" onClick={() => setSidebarView("search")}>
          <LineIcon icon={Search} size={16} />
          <span>{t("cmd.search")}</span>
          <Kbd keys="mod+shift+f" />
        </button>
        {/* Changes only exist in a Git repository; without one the entry leads nowhere. */}
        {hasGit ? (
          <button type="button" className="empty-viewer__action" onClick={() => setSidebarView("git")}>
            <LineIcon icon={GitBranch} size={16} />
            <span>{t("cmd.git")}</span>
            <Kbd keys="mod+shift+g" />
          </button>
        ) : null}
        <button type="button" className="empty-viewer__action" onClick={() => setPaletteOpen(true)}>
          <LineIcon icon={Command} size={16} />
          <span>{t("cmd.palette")}</span>
          <Kbd keys="mod+k" />
        </button>
      </div>
      <p className="empty-viewer__hint">{t("welcome.pillReview")}</p>
    </div>
  );
}