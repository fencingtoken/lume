import { useEffect, useState } from "react";
import { api } from "@/lib/ipc";
import { systemPasteable } from "@/store/pasteSource";

/**
 * Whether the system pasteboard holds files or an image the explorer can
 * paste (Finder ⌘C, a screenshot copied to the clipboard). Read each time a
 * context menu opens, so its Paste item is enabled without Lume's own copy.
 */
export function useSystemPasteable(open: boolean): boolean {
  const [pasteable, setPasteable] = useState(false);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    api
      .osClipboardRead()
      .then((os) => {
        if (alive) setPasteable(systemPasteable(os));
      })
      .catch(() => {
        if (alive) setPasteable(false);
      });
    return () => {
      alive = false;
    };
  }, [open]);
  return pasteable;
}
