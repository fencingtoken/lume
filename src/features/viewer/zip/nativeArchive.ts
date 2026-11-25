import type { ZipListing } from "@/types";
import type { ZipEntryHandle } from "./tree";

/** A zip_list entry; contents come from zip_read_entry under the raw name. */
export interface NativeEntryHandle extends ZipEntryHandle {
  encrypted: boolean;
}

/** Parses "YYYY-MM-DDTHH:MM:SS" as local time: DOS timestamps carry no zone. */
export function parseZipTimestamp(value: string | null): Date | null {
  const match = value ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(value) : null;
  if (!match) return null;
  const [year, month, day, hours, minutes, seconds] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day, hours, minutes, seconds);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function handlesFromListing(listing: ZipListing): NativeEntryHandle[] {
  return listing.entries.map((entry) => ({
    name: entry.name,
    dir: entry.isDir,
    date: parseZipTimestamp(entry.modified),
    encrypted: entry.encrypted,
    _data: { compressedSize: entry.compressedSize, uncompressedSize: entry.size },
  }));
}

/**
 * True when there are files and every one of them is encrypted: nothing can
 * be previewed, so the viewer shows its "password protected" state as before.
 */
export function onlyEncryptedFiles(handles: readonly NativeEntryHandle[]): boolean {
  let files = 0;
  for (const handle of handles) {
    if (handle.dir) continue;
    if (!handle.encrypted) return false;
    files += 1;
  }
  return files > 0;
}

export type ZipErrorKind = "encrypted" | "unsupported" | "missing" | "tooLarge";

/** The reason prefix the native zip commands put on known failures. */
export function zipErrorKind(message: string): ZipErrorKind | null {
  if (message.startsWith("ENCRYPTED:")) return "encrypted";
  if (message.startsWith("UNSUPPORTED:")) return "unsupported";
  if (message.startsWith("NOT_FOUND:")) return "missing";
  if (message.startsWith("TOO_LARGE:")) return "tooLarge";
  return null;
}

const ENTRY_ERROR_KEYS = {
  encrypted: "office.zip.entryEncrypted",
  unsupported: "office.zip.entryUnsupported",
  missing: "office.zip.entryMissing",
  tooLarge: "office.zip.indexTooLarge",
} as const;

/** zip_list fails for the whole archive; NOT_FOUND only concerns entries. */
const ARCHIVE_ERROR_KEYS = {
  encrypted: "office.zip.encrypted",
  unsupported: "office.zip.archiveUnsupported",
  missing: null,
  tooLarge: "office.zip.indexTooLarge",
} as const;

/**
 * Translation key for a native zip error: `entry` for zip_read_entry on one
 * entry, `archive` for opening or listing the whole archive. null when the
 * message carries no known reason (show it as is).
 */
export function zipErrorKey(message: string, scope: "entry" | "archive") {
  const kind = zipErrorKind(message);
  if (!kind) return null;
  return (scope === "entry" ? ENTRY_ERROR_KEYS : ARCHIVE_ERROR_KEYS)[kind];
}
