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

/** Consume the pending request when it belongs to the tree rooted at `treePath`. */
export function takeExplorerFocus(treePath: string): string | null {
  if (!pending) return null;
  if (Date.now() > pending.expires) {
    pending = null;
    return null;
  }
  if (!(pending.path === treePath || pending.path.startsWith(treePath + "/"))) return null;
  const path = pending.path;
  pending = null;
  return path;
}
