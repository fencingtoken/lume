import { useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { Spinner } from "@/ui/Spinner";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";
import type { RecheckStatus } from "./useRecheck";

/** "Check again" for an unavailable folder, with a spinner while it runs. */
export function RecheckButton({ status, onClick }: { status: RecheckStatus; onClick: () => void }) {
  const t = useT();
  return (
    <Button variant="soft" size="sm" data-action="recheck" disabled={status === "checking"} onClick={onClick}>
      {status === "checking" ? <Spinner size={13} /> : <LineIcon icon={ACTION_ICON.refresh} size={14} />}
      {t("explorer.recheck")}
    </Button>
  );
}

/** The one-line answer when the folder is still missing after a check. */
export function RecheckNote({ status }: { status: RecheckStatus }) {
  const t = useT();
  if (status !== "still-missing") return null;
  return (
    <div className="explorer-state__note" role="status" data-recheck="still-missing">
      {t("explorer.recheckFailed")}
    </div>
  );
}
