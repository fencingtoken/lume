import type { FileClipboard, OsClipboard } from "@/types";

/** Which clipboard a paste into the explorer reads. */
export type PasteSource = "internal" | "system" | null;

/** True when the system pasteboard holds something the tree can paste. */
export function systemPasteable(os: OsClipboard | null): boolean {
  return Boolean(os && (os.files.length > 0 || os.image));
}

/**
 * Lume's own clipboard wins while the system pasteboard has not changed since
 * Lume set it (its changeCount is recorded on Copy/Cut). Once another app
 * copied (Finder ⌘C, a screenshot to the clipboard), the system pasteboard
 * wins, but only when it holds files or an image: plain text cannot become a
 * file in the tree (Finder behaves the same), so copying a snippet in the
 * editor does not discard a pending Lume copy/cut. An unknown count (native
 * call pending, no system pasteboard, mock) keeps Lume's clipboard.
 */
export function choosePasteSource(
  clipboard: FileClipboard | null,
  os: OsClipboard | null,
): PasteSource {
  const system = systemPasteable(os);
  if (clipboard && clipboard.items.length > 0) {
    const recorded = clipboard.pasteboardChange;
    const current = os?.changeCount ?? null;
    const fresh = recorded === undefined || recorded === null || current === null || recorded === current;
    return fresh || !system ? "internal" : "system";
  }
  return system ? "system" : null;
}

/** "Pasted image 2026-11-26 13.20.05.png": unique per second, sorts by time. */
export function pastedImageName(label: string, now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
  const time = pad(now.getHours()) + "." + pad(now.getMinutes()) + "." + pad(now.getSeconds());
  return label + " " + date + " " + time + ".png";
}
