import { Search, FileSearch, GitBranch, Command } from "lucide-react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { Kbd } from "@/ui/Kbd";
import { Logo } from "@/ui/Logo";

export function EmptyViewer({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const setQuickOpenOpen = useAppStore((state) => state.setQuickOpenOpen);
  const setSidebarView = useAppStore((state) => state.setSidebarView);
  const setPaletteOpen = useAppStore((state) => state.setPaletteOpen);

  return (
    <div className="empty-viewer">
      <div className="empty-viewer__mark">
        <Logo size={54} />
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
          <FileSearch size={17} />
          <span>{t("cmd.quickOpen")}</span>
          <Kbd keys="mod+p" />
        </button>
        <button type="button" className="empty-viewer__action" onClick={() => setSidebarView("search")}>
          <Search size={17} />
          <span>{t("cmd.search")}</span>
          <Kbd keys="mod+shift+f" />
        </button>
        <button type="button" className="empty-viewer__action" onClick={() => setSidebarView("git")}>
          <GitBranch size={17} />
          <span>{t("cmd.git")}</span>
          <Kbd keys="mod+shift+g" />
        </button>
        <button type="button" className="empty-viewer__action" onClick={() => setPaletteOpen(true)}>
          <Command size={17} />
          <span>{t("cmd.palette")}</span>
          <Kbd keys="mod+k" />
        </button>
      </div>
      <p className="empty-viewer__hint">{t("welcome.pillReview")}</p>
    </div>
  );
}