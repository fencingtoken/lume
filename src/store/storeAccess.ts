import type { StoreApi } from "zustand";
import type { AppState } from "@/store/appState";

let boundStore: StoreApi<AppState> | null = null;

/** Called once by appStore.ts right after the store is created. */
export function bindAppStore(store: StoreApi<AppState>): void {
  boundStore = store;
}

/**
 * The composed store, for module-level helpers that run outside a slice's
 * set/get (debounced persistence, draft toasts, the discard confirmation).
 * Importing useAppStore there would create an import cycle with appStore.ts.
 * Only valid once appStore.ts has been evaluated.
 */
export function appStore(): StoreApi<AppState> {
  return boundStore!;
}
