/** State of the 1-byte ranged probe sent to the lume:// stream. */
export type StreamProbe = "pending" | "ok" | "failed";

/** MediaError.MEDIA_ERR_NETWORK: fetching the source broke off. */
const MEDIA_ERR_NETWORK = 2;

/**
 * Whether a playback error on the lume:// stream should retry through a Blob
 * read. Only a failing source qualifies: the probe failed, or the element saw a
 * network error. Decode and unsupported-format errors (3, 4) would fail again
 * on the Blob, after reading up to the whole file into memory; a format WebKit
 * cannot play (mkv) reports exactly those. A 4 that arrives while the probe is
 * pending is decided when the probe settles.
 */
export function shouldFallBackToBlob(code: number, probe: StreamProbe): boolean {
  return probe === "failed" || code === MEDIA_ERR_NETWORK;
}
