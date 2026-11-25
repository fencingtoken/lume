import { useEffect } from "react";
import { Check, CircleAlert, Trash2 } from "lucide-react";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import type { TKey } from "@/i18n";
import { LineIcon } from "@/ui/icon";

const MESSAGE_KEY: Record<string, TKey> = {
  created: "file.created",
  renamed: "file.renamed",
  moved: "file.moved",
  trashed: "file.trashed",
  copied: "file.copied",
  cut: "file.cutDone",
  pasted: "file.pasted",
  duplicated: "file.duplicated",
};

/**
 * Sidebar toast for create / rename / move / trash / clipboard feedback.
 * Clipboard failures ("file.copyIntoSelf", "file.exists", native errors) use the
 * error row and stay up a little longer so the message can be read.
 */
export function FileOpToast() {
  const t = useT();
  const notice = useAppStore((state) => state.fileOpNotice);
  const dismiss = useAppStore((state) => state.dismissFileOpNotice);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => dismiss(), notice.kind === "error" ? 4200 : 2400);
    return () => window.clearTimeout(timer);
  }, [notice, dismiss]);

  if (!notice) return null;
  if (notice.kind === "error") {
    return (
      <div className="explorer-toast explorer-toast--fileop is-error" role="alert">
        <LineIcon icon={CircleAlert} size={12} aria-hidden="true" />
        <span className="explorer-toast__text">{notice.message ?? t("common.error")}</span>
      </div>
    );
  }
  const trashed = notice.kind === "trashed";
  return (
    <div className="explorer-toast explorer-toast--fileop" role="status">
      {trashed ? (
        <LineIcon icon={Trash2} size={12} aria-hidden="true" />
      ) : (
        <LineIcon icon={Check} size={12} aria-hidden="true" />
      )}
      {t(MESSAGE_KEY[notice.kind] ?? "file.created", { name: notice.name })}
    </div>
  );
}
