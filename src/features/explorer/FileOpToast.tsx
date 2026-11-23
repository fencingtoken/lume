import { useEffect } from "react";
import { Check, Trash2 } from "lucide-react";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import type { TKey } from "@/i18n";

const MESSAGE_KEY: Record<string, TKey> = {
  created: "file.created",
  renamed: "file.renamed",
  moved: "file.moved",
  trashed: "file.trashed",
};

/** Sidebar toast for create / rename / move / move-to-trash feedback. */
export function FileOpToast() {
  const t = useT();
  const notice = useAppStore((state) => state.fileOpNotice);
  const dismiss = useAppStore((state) => state.dismissFileOpNotice);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => dismiss(), 2400);
    return () => window.clearTimeout(timer);
  }, [notice, dismiss]);

  if (!notice) return null;
  const trashed = notice.kind === "trashed";
  return (
    <div className="explorer-toast explorer-toast--fileop" role="status">
      {trashed ? (
        <Trash2 size={12} strokeWidth={2.1} aria-hidden="true" />
      ) : (
        <Check size={12} strokeWidth={2.2} aria-hidden="true" />
      )}
      {t(MESSAGE_KEY[notice.kind] ?? "file.created", { name: notice.name })}
    </div>
  );
}
