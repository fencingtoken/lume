/**
 * In-app update: the pure parts (timing, version rules, the state machine).
 * updateStore.ts runs them against the IPC commands in src-tauri/src/app/updater.rs.
 */

/** Periodic check interval while Lume runs (and the catch-up threshold after sleep). */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** The launch check waits this long so it never competes with restoring the session. */
export const STARTUP_DELAY_MS = 10_000;
/** How often the scheduler looks at the clock; cheap, and it notices a wake from sleep. */
export const HEARTBEAT_MS = 60_000;
/** Release notes longer than this are cut (at a line break) and link to GitHub. */
export const NOTES_MAX_CHARS = 1200;

export const RELEASES_URL = "https://github.com/fencingtoken/lume/releases";

export const releaseUrl = (version: string): string => RELEASES_URL + "/tag/v" + version.replace(/^v/, "");

export interface UpdateInfo {
  version: string;
  currentVersion: string;
  date?: string | null;
  notes?: string | null;
}

export type UpdateErrorKind = "network" | "signature" | "notWritable" | "notWritableDmg" | "other";

export type UpdatePhase =
  /** Nothing to offer: the status bar shows the plain version. */
  | { kind: "idle" }
  /** An update is offered; hidden after "Later" until the next check. */
  | { kind: "available"; info: UpdateInfo; hidden: boolean }
  | { kind: "downloading"; info: UpdateInfo; downloaded: number; total: number | null }
  /** Downloaded and verified; macOS has installed it already, Windows installs on restart. */
  | { kind: "installing"; info: UpdateInfo }
  | { kind: "ready"; info: UpdateInfo; restartCancelled: boolean }
  | { kind: "error"; info: UpdateInfo; error: UpdateErrorKind; message: string };

export type UpdateEvent =
  | { type: "checked"; info: UpdateInfo | null; skipped: string; manual: boolean }
  | { type: "later" }
  | { type: "skip" }
  | { type: "start" }
  | { type: "progress"; downloaded: number; total: number | null }
  | { type: "downloaded" }
  | { type: "installed" }
  | { type: "failed"; error: UpdateErrorKind; message: string }
  | { type: "cancel" }
  | { type: "restartCancelled" };

/** Numeric x.y.z comparison; a pre-release sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const [core, pre = ""] = value.trim().replace(/^v/, "").split("-", 2);
    const parts = core.split(".").map((part) => Number.parseInt(part, 10) || 0);
    while (parts.length < 3) parts.push(0);
    return { parts, pre };
  };
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = left.parts[index] - right.parts[index];
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

/**
 * Whether a found version is worth showing: newer than the running one and not
 * the version the user skipped. A manual check shows a skipped version too,
 * since the user asked explicitly.
 */
export function shouldOffer(info: UpdateInfo | null, skipped: string, manual: boolean): info is UpdateInfo {
  if (!info) return false;
  if (compareVersions(info.version, info.currentVersion) <= 0) return false;
  if (!manual && skipped && compareVersions(info.version, skipped) === 0) return false;
  return true;
}

/**
 * Whether an automatic check is due. A failed attempt counts like a success,
 * so an offline machine waits for the next period instead of retrying. A clock
 * that went backwards (lastAttempt in the future) makes a check due.
 */
export function checkDue(now: number, lastAttempt: number | null, interval = CHECK_INTERVAL_MS): boolean {
  if (lastAttempt === null) return true;
  return now - lastAttempt >= interval || now < lastAttempt;
}

/** Cut long Markdown notes at the last line break before the limit. */
export function truncateNotes(notes: string, max = NOTES_MAX_CHARS): { text: string; truncated: boolean } {
  const text = notes.trim();
  if (text.length <= max) return { text, truncated: false };
  const cut = text.lastIndexOf("\n", max);
  const end = cut > max / 2 ? cut : max;
  // Do not leave an unclosed code fence behind the cut.
  let head = text.slice(0, end).trimEnd();
  if ((head.match(/^\s*(```|~~~)/gm) ?? []).length % 2 === 1) head += "\n```";
  return { text: head + "\n\n…", truncated: true };
}

/** Map a tagged command error ("NETWORK: …", see updater.rs) to what the popover explains. */
export function errorKind(message: string, locationReason?: string | null): UpdateErrorKind {
  const tag = /^([A-Z_]+)(?::|$)/.exec(message)?.[1];
  if (tag === "NETWORK") return "network";
  if (tag === "SIGNATURE") return "signature";
  if (tag === "NOT_WRITABLE") return locationReason === "dmg" ? "notWritableDmg" : "notWritable";
  return "other";
}

/** Whole download percent, or null when the size is unknown. */
export function percentOf(downloaded: number, total: number | null): number | null {
  if (!total || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((downloaded / total) * 100)));
}

/** Infos of a phase, when it has one. */
export function phaseInfo(phase: UpdatePhase): UpdateInfo | null {
  return phase.kind === "idle" ? null : phase.info;
}

/** Whether the status bar shows the update button instead of the plain version. */
export function buttonVisible(phase: UpdatePhase): boolean {
  if (phase.kind === "idle") return false;
  if (phase.kind === "available") return !phase.hidden;
  return true;
}

/** Whether an automatic or manual check may replace the current phase. */
export function checkAllowed(phase: UpdatePhase): boolean {
  return phase.kind === "idle" || phase.kind === "available" || phase.kind === "error";
}

export function reduceUpdate(phase: UpdatePhase, event: UpdateEvent): UpdatePhase {
  switch (event.type) {
    case "checked": {
      if (!checkAllowed(phase)) return phase;
      if (!shouldOffer(event.info, event.skipped, event.manual)) return { kind: "idle" };
      return { kind: "available", info: event.info, hidden: false };
    }
    case "later":
      return phase.kind === "available" || phase.kind === "error"
        ? { kind: "available", info: phase.info, hidden: true }
        : phase;
    case "skip":
      return phase.kind === "available" || phase.kind === "error" ? { kind: "idle" } : phase;
    case "start":
      return phase.kind === "available" || phase.kind === "error"
        ? { kind: "downloading", info: phase.info, downloaded: 0, total: null }
        : phase;
    case "progress":
      return phase.kind === "downloading" ? { ...phase, downloaded: event.downloaded, total: event.total } : phase;
    case "downloaded":
      return phase.kind === "downloading" ? { kind: "installing", info: phase.info } : phase;
    case "installed":
      return phase.kind === "installing" ? { kind: "ready", info: phase.info, restartCancelled: false } : phase;
    case "failed":
      return phase.kind === "idle" ? phase : { kind: "error", info: phase.info, error: event.error, message: event.message };
    case "cancel":
      return phase.kind === "downloading" ? { kind: "available", info: phase.info, hidden: false } : phase;
    case "restartCancelled":
      return phase.kind === "ready" ? { ...phase, restartCancelled: true } : phase;
  }
}
