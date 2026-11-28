let surfaces = 0;

/**
 * A search cancellation channel for one mounted search surface. A search_text
 * call stops every running call on the same channel that has a smaller
 * searchId. Rust keeps channels process-wide, so the name must be unique per
 * surface instance: two windows' panels would otherwise cancel each other, and
 * a reloaded page (whose request ids start again at 1) would see every search
 * superseded by the ids of the page it replaced.
 */
export function createSearchChannel(surface: string): string {
  surfaces += 1;
  const nonce = Math.random().toString(36).slice(2, 10);
  return surface + ":" + Date.now().toString(36) + ":" + surfaces + ":" + nonce;
}
