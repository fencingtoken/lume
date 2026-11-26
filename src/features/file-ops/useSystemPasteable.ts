import { useEffect, useState } from "react";
import { api } from "@/lib/ipc";
import { systemPasteable } from "@/store/pasteSource";

/**
 * Whether the system pasteboard holds files or an image the explorer can
 * paste (Finder ⌘C, a screenshot copied to the clipboard). Checked each time a
 * context menu opens, so its Paste item is enabled without Lume's own copy.
 * A peek (declared types, no data) answers most menus; only declared file
 * URLs are resolved, so a missing entry does not enable Paste.
 */
export function useSystemPasteable(open: boolean): boolean {
  const [pasteable, setPasteable] = useState(false);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    api
      .osClipboardPeek()
      .then(async (peek) => {
        if (!peek.files) return peek.image;
        return systemPasteable(await api.osClipboardRead());
      })
      .then((value) => {
        if (alive) setPasteable(value);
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
