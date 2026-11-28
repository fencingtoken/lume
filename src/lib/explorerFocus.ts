/**
 * One-slot channel for "reveal and focus this row" requests issued after a file
 * operation. The explorer tree remounts when the store bumps its refresh token,
 * so the request is consumed by whichever tree renders the path within the
 * expiry window instead of being passed down through props from a stale tree.
 */
interface FocusRequest {
  path: string;
  expires: number;
  /** Paint the keyboard focus ring. Off for passive "follow the active file". */
  keyboard: boolean;
}

let pending: FocusRequest | null = null;
const listeners = new Set<() => void>();
let version = 0;

/**
 * A passive request (keyboard: false, the tree following the active file)
 * never replaces a live explicit one: a file operation's new row, or Reveal in
 * File Tree, keeps the cursor and the ring it asked for.
 */
export function requestExplorerFocus(path: string, options: { keyboard?: boolean } = {}): void {
  const keyboard = options.keyboard ?? true;
  if (!keyboard && pending?.keyboard && Date.now() <= pending.expires) return;
  pending = { path, expires: Date.now() + 4000, keyboard };
  version += 1;
  for (const listener of listeners) listener();
}

/**
 * Trees re-check the channel when a request arrives, not only when their rows
 * change. A request for a row that is already listed (a click opened that
 * very file) is consumed at once instead of lingering until the next folder
 * toggle, which used to pull the cursor back to that row.
 */
export function subscribeExplorerFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Changes with every request; the snapshot for useSyncExternalStore. */
export function explorerFocusVersion(): number {
  return version;
}

/**
 * Consume the pending request once a tree renders its row; `hasRow` answers
 * for the calling tree. A request whose row is not listed yet stays pending
 * with its original expiry: re-arming it on every re-render would keep a
 * request for a row that never appears (an ignored folder) alive forever and
 * yank the keyboard to it much later. Asking for the row itself also keeps
 * nested multi-root trees from claiming each other's rows.
 */
export function takeExplorerFocusRequest(
  hasRow: (path: string) => boolean,
): { path: string; keyboard: boolean } | null {
  if (!pending) return null;
  if (Date.now() > pending.expires) {
    pending = null;
    return null;
  }
  if (!hasRow(pending.path)) return null;
  const { path, keyboard } = pending;
  pending = null;
  return { path, keyboard };
}

/** `takeExplorerFocusRequest` when only the path matters. */
export function takeExplorerFocus(hasRow: (path: string) => boolean): string | null {
  return takeExplorerFocusRequest(hasRow)?.path ?? null;
}