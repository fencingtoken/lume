import { api } from "@/lib/ipc";
import { base64ToBytes } from "../shared/utils";
import { readEntryBounded, type ReadableEntry } from "./entryRead";
import { handlesFromListing, onlyEncryptedFiles } from "./nativeArchive";
import { MAX_ARCHIVE_ENTRIES, buildArchiveTree, type ArchiveTree, type ZipEntryHandle } from "./tree";

/** Bytes of one entry, at most `limit` of them; null when the entry is larger. */
export type EntryReader = (entryPath: string, limit: number, signal: AbortSignal) => Promise<Uint8Array | null>;

export interface OpenedArchive {
  tree: ArchiveTree;
  read: EntryReader;
  /** Every file is password protected, so nothing can be previewed. */
  locked: boolean;
}

/**
 * In the app: the listing comes from the central directory (zip_list) and
 * each preview from zip_read_entry, whose output the native side caps, so a
 * zip bomb costs at most `limit` bytes. Nothing is extracted to disk.
 */
export async function openNativeArchive(path: string): Promise<OpenedArchive> {
  const listing = await api.zipList(path, MAX_ARCHIVE_ENTRIES);
  const handles = handlesFromListing(listing);
  const tree = buildArchiveTree(handles, MAX_ARCHIVE_ENTRIES);
  if (listing.truncated) tree.truncated = true;
  const read: EntryReader = async (entryPath, limit) => {
    const handle = tree.handles.get(entryPath);
    if (!handle) return null;
    // The raw stored name (it may contain "../"), not the cleaned display path.
    const data = await api.zipReadEntry(path, handle.name, limit);
    return data.truncated ? null : base64ToBytes(data.dataBase64);
  };
  return { tree, read, locked: onlyEncryptedFiles(handles) };
}

/** The browser mock has no zip commands: JSZip over the bytes read through IPC. */
export async function openJsZipArchive(bytes: Uint8Array): Promise<OpenedArchive> {
  const { default: JSZip } = await import("jszip");
  // JSZip only reads its input and keeps views into it for every entry, so a
  // private copy would keep a second archive-sized buffer alive.
  const zip = await JSZip.loadAsync(bytes);
  const tree = buildArchiveTree(Object.values(zip.files) as unknown as ZipEntryHandle[], MAX_ARCHIVE_ENTRIES);
  const read: EntryReader = (entryPath, limit, signal) => {
    const handle = tree.handles.get(entryPath) as ReadableEntry | undefined;
    return handle ? readEntryBounded(handle, limit, signal) : Promise.resolve(null);
  };
  return { tree, read, locked: false };
}
