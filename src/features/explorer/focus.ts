/**
 * One-slot channel for "reveal and focus this row" requests issued after a file
 * operation. The explorer tree remounts when the store bumps its refresh token,
 * so the request is consumed by whichever tree renders the path within the
 * expiry window instead of being passed down through props from a stale tree.
 */
interface FocusRequest {
  path: string;
  expires: number;
}

let pending: FocusRequest | null = null;

export function requestExplorerFocus(path: string): void {
  pending = { path, expires: Date.now() + 4000 };
}

/**
 * Consume the pending request once a tree renders its row; `hasRow` answers
 * for the calling tree. A request whose row is not listed yet stays pending
 * with its original expiry: re-arming it on every re-render would keep a
 * request for a row that never appears (an ignored folder) alive forever and
 * yank the keyboard to it much later. Asking for the row itself also keeps
 * nested multi-root trees from claiming each other's rows.
 */
export function takeExplorerFocus(hasRow: (path: string) => boolean): string | null {
  if (!pending) return null;
  if (Date.now() > pending.expires) {
    pending = null;
    return null;
  }
  if (!hasRow(pending.path)) return null;
  const path = pending.path;
  pending = null;
  return path;
}
