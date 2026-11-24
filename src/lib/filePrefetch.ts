import type { FileContent } from "@/types";
import { api } from "./ipc";

/**
 * One-shot prefetch cache for navigation surfaces (search results, quick open).
 *
 * A search click should not unmount the current reader and then wait for IPC to
 * load the next file, which shows a blank frame. The hit is prefetched first;
 * the viewer consumes the cached payload on mount and renders without waiting.
 */
interface Entry {
  file: FileContent;
  at: number;
}

const TTL_MS = 8000;
const cache = new Map<string, Entry>();
const inFlight = new Map<string, Promise<FileContent>>();

export function prefetchFile(path: string): Promise<FileContent> {
  const cached = cache.get(path);
  if (cached && Date.now() - cached.at < TTL_MS) return Promise.resolve(cached.file);
  const running = inFlight.get(path);
  if (running) return running;
  const request = api
    .readFile(path)
    .then((file) => {
      cache.set(path, { file, at: Date.now() });
      inFlight.delete(path);
      return file;
    })
    .catch((error: unknown) => {
      inFlight.delete(path);
      throw error;
    });
  inFlight.set(path, request);
  return request;
}

/** Consume a prefetched payload once; the viewer then owns it. */
export function takePrefetchedFile(path: string): FileContent | null {
  const entry = cache.get(path);
  cache.delete(path);
  if (!entry || Date.now() - entry.at > TTL_MS) return null;
  return entry.file;
}
