/** Size-bounded reads of ZIP entries for the archive preview. */

/** The slice of JSZip's StreamHelper that bounded reads use. */
export interface EntryStream {
  on(event: "data", listener: (chunk: Uint8Array) => void): EntryStream;
  on(event: "error", listener: (error: unknown) => void): EntryStream;
  on(event: "end", listener: () => void): EntryStream;
  resume(): EntryStream;
  pause(): EntryStream;
}

export interface ReadableEntry {
  async(type: "uint8array"): Promise<Uint8Array>;
  internalStream?(type: "uint8array"): EntryStream;
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Inflates one entry, or resolves null once it grows past `limit` bytes.
 * Entry sizes come from the archive's own directory, so a crafted entry can
 * claim a few bytes and inflate to gigabytes. Streaming stops at the limit
 * instead of exhausting memory, which matters because the first file of an
 * archive is previewed as soon as it opens.
 */
export function readEntryBounded(
  entry: ReadableEntry,
  limit: number,
  /** Aborting (the selection moved on) stops inflation and resolves null. */
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  if (typeof entry.internalStream !== "function") {
    return entry.async("uint8array").then((bytes) => (bytes.byteLength > limit || signal?.aborted ? null : bytes));
  }
  const stream = entry.internalStream("uint8array");
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    const finish = (settle: () => void) => {
      settled = true;
      signal?.removeEventListener("abort", stop);
      settle();
    };
    function stop() {
      if (settled) return;
      chunks.length = 0;
      stream.pause();
      finish(() => resolve(null));
    }
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    signal?.addEventListener("abort", stop);
    stream
      .on("data", (chunk) => {
        if (settled) return;
        total += chunk.byteLength;
        if (total > limit) stop();
        else chunks.push(chunk);
      })
      .on("error", (error) => {
        if (!settled) finish(() => reject(error));
      })
      .on("end", () => {
        if (!settled) finish(() => resolve(concat(chunks, total)));
      })
      .resume();
  });
}
