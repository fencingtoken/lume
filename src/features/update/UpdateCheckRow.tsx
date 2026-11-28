import { useLanguage, useT } from "@/i18n";
import { formatDateTime } from "@/lib/format";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { useUpdateStore } from "./updateStore";
import "./update.css";

/** Settings ▸ Privacy: "Check for updates" with the last check time and the manual result. */
export function UpdateCheckRow({ label }: { label: string }) {
  const t = useT();
  const language = useLanguage();
  const lastCheck = useAppStore((state) => state.settings.lastUpdateCheckAt);
  const checking = useUpdateStore((state) => state.checking);
  const result = useUpdateStore((state) => state.manualResult);
  const check = useUpdateStore((state) => state.check);

  let feedback: string | null = null;
  if (checking) feedback = t("update.checking");
  else if (result?.kind === "upToDate") feedback = t("update.upToDate", { version: result.version });
  else if (result?.kind === "found") feedback = t("update.found", { version: result.version });
  else if (result?.kind === "failed") feedback = t("update.checkFailed");

  return (
    <div className="settings-row">
      <div className="settings-row__text">
        <span className="settings-row__label">{label}</span>
        <span className="settings-row__hint" data-update-last-check={lastCheck || undefined}>
          {lastCheck > 0 ? t("settings.lastCheck", { time: formatDateTime(lastCheck, language) }) : t("settings.lastCheckNever")}
        </span>
        {feedback ? (
          <span className="settings-row__hint settings-update__result" role="status" data-update-result={result?.kind ?? "checking"}>
            {feedback}
          </span>
        ) : null}
      </div>
      <div className="settings-row__control">
        <Button size="sm" variant="soft" disabled={checking} onClick={() => void check("manual")}>
          {t("settings.checkUpdates")}
        </Button>
      </div>
    </div>
  );
}
