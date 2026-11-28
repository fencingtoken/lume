/**
 * Browser-mock updater (src-tauri/src/app/updater.rs). URL parameters pick
 * the scenario; e2e suites can change it later through window.__lumeMockUpdate.
 *
 *   ?update=0.2.0              latest.json announces 0.2.0 (default: no update)
 *   &update_notes=long|empty   release notes variant
 *   &update_error=check|network|signature|notWritable|dmg
 *   &update_hold=42            the download stops at 42 % until __lumeMockUpdate.release()
 */
import { APP_VERSION } from "@/lib/defaults";

export interface MockUpdateConfig {
  version: string | null;
  notes: "short" | "long" | "empty";
  error: string | null;
  hold: number | null;
  /** Update checks answered so far. */
  checks: number;
  /** update_restart calls so far. */
  restarts: number;
  installs: number;
  /** Lets a held download continue. */
  release: () => void;
}

declare global {
  interface Window {
    __lumeMockUpdate?: MockUpdateConfig;
  }
}

const CURRENT = APP_VERSION;
const TOTAL = 18 * 1024 * 1024;
const STEPS = 20;

const SHORT_NOTES = [
  "## What's new",
  "",
  "- **Faster diffs** for large files",
  "- Status bar shows when a new version is out",
  "- Fixed: the outline lost its place after a reload",
  "",
  "<script>window.__lumeMockUpdateXss = true</script>",
  "[Changelog](https://github.com/fencingtoken/lume/releases)",
].join("\n");

const LONG_NOTES = ["## What's new", ""]
  .concat(Array.from({ length: 120 }, (_, index) => "- Change number " + (index + 1) + " with a short description"))
  .join("\n");

let releaseHeld: (() => void) | null = null;
let cancelled = 0;

function createConfig(search: string): MockUpdateConfig {
  const params = new URLSearchParams(search);
  const notes = params.get("update_notes");
  const hold = params.get("update_hold");
  return {
    version: params.get("update"),
    notes: notes === "long" || notes === "empty" ? notes : "short",
    error: params.get("update_error"),
    hold: hold !== null && Number.isFinite(Number(hold)) ? Number(hold) : null,
    checks: 0,
    restarts: 0,
    installs: 0,
    release: () => {
      const resume = releaseHeld;
      releaseHeld = null;
      resume?.();
    },
  };
}

let local: MockUpdateConfig | null = null;

function config(): MockUpdateConfig {
  const host = typeof window !== "undefined" ? window : null;
  if (host?.__lumeMockUpdate) return host.__lumeMockUpdate;
  local ??= createConfig(typeof location !== "undefined" ? location.search : "");
  if (host) host.__lumeMockUpdate = local;
  return local;
}

/** Contract tests and suites: change the scenario after load. */
export function setMockUpdateScenario(patch: Partial<MockUpdateConfig>): void {
  Object.assign(config(), patch);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function mockUpdateCheck() {
  const state = config();
  state.checks += 1;
  await wait(5);
  if (state.error === "check") throw new Error("NETWORK: error sending request for url (latest.json)");
  if (!state.version) return null;
  return {
    version: state.version,
    currentVersion: CURRENT,
    date: "2026-12-01T08:00:00Z",
    notes: state.notes === "empty" ? null : state.notes === "long" ? LONG_NOTES : SHORT_NOTES,
  };
}

export async function mockUpdateDownload(args: Record<string, unknown>) {
  const state = config();
  const onProgress = typeof args.onProgress === "function" ? (args.onProgress as (p: unknown) => void) : () => {};
  if (args.version !== state.version) throw new Error("STALE: no pending update " + String(args.version));
  const generation = ++cancelled;
  for (let step = 1; step <= STEPS; step += 1) {
    await wait(4);
    if (generation !== cancelled) throw new Error("CANCELLED");
    const downloaded = Math.round((TOTAL * step) / STEPS);
    if (state.hold !== null && (downloaded / TOTAL) * 100 >= state.hold) {
      onProgress({ downloaded: Math.round((TOTAL * state.hold) / 100), total: TOTAL });
      await new Promise<void>((resume) => {
        releaseHeld = resume;
      });
      state.hold = null;
      if (generation !== cancelled) throw new Error("CANCELLED");
      continue;
    }
    if (state.error === "network" && step === STEPS / 2) throw new Error("NETWORK: connection reset");
    onProgress({ downloaded, total: TOTAL });
  }
  if (state.error === "signature") throw new Error("SIGNATURE: Signature verification failed");
}

export function mockUpdateCancel() {
  cancelled += 1;
  // A held download wakes up and sees the cancellation.
  config().release();
}

export async function mockUpdateInstall() {
  const state = config();
  await wait(5);
  if (state.error === "notWritable" || state.error === "dmg") throw new Error("NOT_WRITABLE: Read-only file system (os error 30)");
  state.installs += 1;
}

export function mockUpdateRestart() {
  config().restarts += 1;
}

export function mockUpdateLocation() {
  const error = config().error;
  if (error === "dmg") return { writable: false, reason: "dmg" };
  if (error === "notWritable") return { writable: false, reason: "readOnly" };
  return { writable: true, reason: null };
}
