import type { PersistedDraft, Tab } from "@/types";

/**
 * Crash-safe unsaved drafts (task-43).
 *
 * Only pure helpers live here: the store owns the policy (which tabs qualify,
 * which records are stale) and the persisted state file is the transport. The
 * module is framework-free on purpose (see scripts/check-boundaries.mjs).
 */

/** Largest single unsaved draft kept for crash recovery (512 KiB). */
export const DRAFT_MAX_BYTES = 512 * 1024;
/** Largest total draft payload written to the state file (2 MiB). */
export const DRAFT_TOTAL_MAX_BYTES = 2 * 1024 * 1024;

const encoder = typeof TextEncoder === "undefined" ? null : new TextEncoder();

/**
 * UTF-8 byte size of a draft — what the state file actually stores. The editor
 * keeps text as UTF-16 code units, so `text.length` would underestimate CJK and
 * emoji drafts; the byte caps are about the persisted payload.
 */
export function draftByteLength(text: string): number {
  if (encoder) return encoder.encode(text).length;
  // Conservative fallback for environments without TextEncoder.
  return text.length * 2;
}

/** Stable draft identity: workspace + kind + absolute path (never the runtime tab id). */
export function draftKeyFor(workspaceId: string, kind: PersistedDraft["kind"], path: string): string {
  return workspaceId + "\u0000" + kind + "\u0000" + path;
}

/** Draft identity of a tab, or null when the tab can never own a text draft. */
export function tabDraftKey(tab: Pick<Tab, "workspaceId" | "target">): string | null {
  if (tab.target.kind !== "file" || !tab.target.path) return null;
  return draftKeyFor(tab.workspaceId, "file", tab.target.path);
}

/**
 * Validate and de-duplicate records read back from the state file. Malformed
 * entries (hand-edited or written by an older build) are ignored instead of
 * breaking hydration; for duplicate identities the newest `updatedAt` wins.
 */
export function normalizePersistedDrafts(value: unknown): PersistedDraft[] {
  if (!Array.isArray(value)) return [];
  const byKey = new Map<string, PersistedDraft>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Partial<PersistedDraft>;
    if (record.kind !== "file") continue;
    if (typeof record.workspaceId !== "string" || record.workspaceId.length === 0) continue;
    if (typeof record.path !== "string" || record.path.length === 0) continue;
    if (typeof record.text !== "string" || record.text.length === 0) continue;
    const key = draftKeyFor(record.workspaceId, "file", record.path);
    const next: PersistedDraft = {
      key,
      workspaceId: record.workspaceId,
      kind: "file",
      path: record.path,
      tabId: typeof record.tabId === "string" && record.tabId.length > 0 ? record.tabId : "file:" + record.path,
      text: record.text,
      savedMtime:
        typeof record.savedMtime === "number" && Number.isFinite(record.savedMtime)
          ? record.savedMtime
          : undefined,
      updatedAt:
        typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
    };
    const existing = byKey.get(key);
    if (!existing || existing.updatedAt < next.updatedAt) byKey.set(key, next);
  }
  return [...byKey.values()];
}

type DraftFlusher = () => void;

const draftFlushers = new Set<DraftFlusher>();

/**
 * Editors register a synchronous "write your unflushed text into the store"
 * callback here. The app quit path calls every flusher before the forced
 * persist, so a pending debounce cannot lose the last keystrokes.
 */
export function registerDraftFlusher(flush: DraftFlusher): () => void {
  draftFlushers.add(flush);
  return () => {
    draftFlushers.delete(flush);
  };
}

/** Flush every mounted editor's debounced text into the store (best effort). */
export function flushPendingDrafts(): void {
  for (const flush of Array.from(draftFlushers)) {
    try {
      flush();
    } catch {
      // A broken flusher must never block quitting or a reload.
    }
  }
}
