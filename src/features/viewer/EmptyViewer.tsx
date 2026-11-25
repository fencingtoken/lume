import { Search, FileSearch, GitBranch, Command } from "lucide-react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { Kbd } from "@/ui/Kbd";
import { Logo } from "@/ui/Logo";
import { LineIcon } from "@/ui/icon";

export function EmptyViewer({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const setQuickOpenOpen = useAppStore((state) => state.setQuickOpenOpen);
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  const setPaletteOpen = useAppStore((state) => state.setPaletteOpen);

  return (
    <div className="empty-viewer">
      <div className="empty-viewer__mark">
        <Logo size={72} />
      </div>
      <h1 className="empty-viewer__title">{workspace.name}</h1>
      <p
        className="empty-viewer__path"
        title={workspace.kind === "workspace" ? workspace.specPath ?? workspace.path : workspace.path}
      >
        {workspace.kind === "workspace"
          ? workspace.specPath ?? workspace.path
          : workspace.path}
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
        <button type="button" className="empty-viewer__action" onClick={() => setSidebarView("git")}>
          <LineIcon icon={GitBranch} size={16} />
          <span>{t("cmd.git")}</span>
          <Kbd keys="mod+shift+g" />
        </button>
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