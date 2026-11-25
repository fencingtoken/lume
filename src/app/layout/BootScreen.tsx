import { useT } from "@/i18n";
import { Logo } from "@/ui/Logo";

/** Splash shown until the store has hydrated. */
export function BootScreen() {
  return (
    <div className="boot-screen">
      <Logo size={54} />
      <div className="boot-screen__name">Lume</div>
      <div className="boot-screen__hint">…</div>
    </div>
  );
}

/** Boot failure with a reload action. */
export function BootErrorScreen({ message }: { message: string }) {
  const t = useT();
  return (
    <div className="boot-screen">
      <Logo size={48} />
      <div className="boot-screen__name">Lume</div>
      <p className="boot-screen__error">{message}</p>
      <button className="lm-btn lm-btn--soft" type="button" onClick={() => window.location.reload()}>
        {t("common.reload")}
      </button>
    </div>
  );
}
