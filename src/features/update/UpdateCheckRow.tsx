import { Download, RotateCw } from "lucide-react";
import { useLanguage, useT } from "@/i18n";
import { formatDateTime } from "@/lib/format";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { percentOf } from "./policy";
import { useUpdateStore } from "./updateStore";
import "./update.css";

/**
 * Settings ▸ Privacy: check for updates, and finish the update from here too.
 * It mirrors the status bar item: offer → "Update to x" → percent + cancel →
 * "Restart to finish". The status bar popover keeps the release notes.
 */
export function UpdateCheckRow({ label }: { label: string }) {
  const t = useT();
  const language = useLanguage();
  const lastCheck = useAppStore((state) => state.settings.lastUpdateCheckAt);
  const checking = useUpdateStore((state) => state.checking);
  const result = useUpdateStore((state) => state.manualResult);
  const phase = useUpdateStore((state) => state.phase);
  const check = useUpdateStore((state) => state.check);
  const install = useUpdateStore((state) => state.install);
  const cancel = useUpdateStore((state) => state.cancel);
  const restart = useUpdateStore((state) => state.restart);

  const busy = phase.kind === "downloading" || phase.kind === "installing";
  let feedback: string | null = null;
  if (phase.kind === "downloading") {
    const percent = percentOf(phase.downloaded, phase.total);
    feedback = percent === null ? t("update.downloadingUnknown", { size: "" }) : t("update.downloading", { percent });
  } else if (phase.kind === "installing") feedback = t("update.installing");
  else if (phase.kind === "ready") feedback = phase.info.version && t("update.ready", { version: phase.info.version });
  else if (phase.kind === "error") {
    const detail = phase.message.replace(/^[A-Z_]+:\s*/, "");
    feedback = phase.error === "other" ? t("update.error.other", { message: detail }) : t(("update.error." + phase.error) as "update.error.network");
  }
  else if (checking) feedback = t("update.checking");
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
          <span
            className="settings-row__hint settings-update__result"
            role="status"
            data-update-result={phase.kind === "idle" ? (result?.kind ?? "checking") : phase.kind}
          >
            {feedback}
          </span>
        ) : null}
      </div>
      <div className="settings-row__control settings-update__actions">
        {phase.kind === "ready" ? (
          <Button size="sm" variant="primary" onClick={() => void restart()}>
            <RotateCw size={12} aria-hidden />
            {t("update.restartButton")}
          </Button>
        ) : phase.kind === "downloading" || phase.kind === "installing" ? (
          <Button size="sm" variant="soft" onClick={() => void cancel()}>
            {t("update.cancel")}
          </Button>
        ) : phase.kind === "available" || phase.kind === "error" ? (
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void install()}>
            <Download size={12} aria-hidden />
            {phase.kind === "error" ? t("update.retry") : t("update.button", { version: phase.info.version })}
          </Button>
        ) : (
          <Button size="sm" variant="soft" disabled={checking} onClick={() => void check("manual")}>
            {t("settings.checkUpdates")}
          </Button>
        )}
      </div>
    </div>
  );
}
