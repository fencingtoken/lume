export interface FuzzyMatch {
  score: number;
  indices: number[];
}

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

const BOUNDARY = /[\\/._\-\s]/;

/**
 * Lower-cases `text` without moving any character. A few characters (Turkish
 * dotted capital I) grow when lower-cased, which would shift every later match
 * index away from the original text and misplace the highlight; those keep
 * their original form instead.
 */
function lowerAligned(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  let aligned = "";
  for (const char of text) {
    const folded = char.toLowerCase();
    aligned += folded.length === char.length ? folded : char;
  }
  return aligned;
}

/** Leftmost subsequence alignment of `needle` in `lower`. */
function alignForward(needle: string, lower: string): number[] | null {
  const indices: number[] = [];
  for (let index = 0; index < lower.length && indices.length < needle.length; index += 1) {
    if (lower[index] === needle[indices.length]) indices.push(index);
  }
  return indices.length === needle.length ? indices : null;
}

/**
 * Rightmost subsequence alignment. A greedy left-to-right scan locks onto the
 * first occurrence (`main` inside `src/domain/main.ts`), so the file name at
 * the end of the path also gets a chance.
 */
function alignBackward(needle: string, lower: string): number[] | null {
  const indices = new Array<number>(needle.length);
  let queryIndex = needle.length - 1;
  for (let index = lower.length - 1; index >= 0 && queryIndex >= 0; index -= 1) {
    if (lower[index] !== needle[queryIndex]) continue;
    indices[queryIndex] = index;
    queryIndex -= 1;
  }
  return queryIndex < 0 ? indices : null;
}

function scoreAlignment(indices: number[], text: string, query: string): number {
  let score = 0;
  let previous = -2;
  for (let queryIndex = 0; queryIndex < indices.length; queryIndex += 1) {
    const index = indices[queryIndex];
    let bonus = 1;
    if (index === previous + 1) bonus += 3.5;
    if (index === 0 || BOUNDARY.test(text[index - 1])) bonus += 4;
    if (text[index] === query[queryIndex]) bonus += 0.5;
    // The tail of a path is the most meaningful part.
    bonus += index / Math.max(1, text.length);
    score += bonus;
    previous = index;
  }
  const span = indices[indices.length - 1] - indices[0] + 1;
  score -= (span - indices.length) * 0.35;
  score -= (text.length - indices.length) * 0.02;
  return score;
}

function sameIndices(a: number[], b: number[]): boolean {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * Lightweight subsequence matcher tuned for file paths. It favours matches that
 * start at a segment boundary, run consecutively, and sit close to the end of the
 * path (where the file name lives).
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  // The case bonus compares against the trimmed query, so leading spaces
  // cannot shift it onto the wrong characters.
  const trimmed = query.trim();
  const needle = lowerAligned(trimmed);
  if (!needle) return { score: 0, indices: [] };
  if (needle.length > text.length) return null;

  const lower = lowerAligned(text);
  const forward = alignForward(needle, lower);
  if (!forward) return null;
  const forwardScore = scoreAlignment(forward, text, trimmed);
  const backward = alignBackward(needle, lower);
  if (!backward || sameIndices(forward, backward)) return { score: forwardScore, indices: forward };
  const backwardScore = scoreAlignment(backward, text, trimmed);
  return backwardScore > forwardScore
    ? { score: backwardScore, indices: backward }
    : { score: forwardScore, indices: forward };
}

export function highlightSegments(text: string, indices: number[]): HighlightSegment[] {
  if (!indices.length) return [{ text, hit: false }];
  const marked = new Set(indices);
  const segments: HighlightSegment[] = [];
  let hit = marked.has(0);
  let buffer = "";
  for (let index = 0; index < text.length; index += 1) {
    const isHit = marked.has(index);
    if (isHit !== hit) {
      if (buffer) segments.push({ text: buffer, hit });
      buffer = "";
      hit = isHit;
    }
    buffer += text[index];
  }
  if (buffer) segments.push({ text: buffer, hit });
  return segments;
}

export interface FuzzyResult {
  path: string;
  match: FuzzyMatch;
}

function compareResults(a: FuzzyResult, b: FuzzyResult): number {
  if (b.match.score !== a.match.score) return b.match.score - a.match.score;
  if (a.path.length !== b.path.length) return a.path.length - b.path.length;
  return a.path.localeCompare(b.path);
}

export function fuzzyRank(query: string, paths: string[], limit: number): FuzzyResult[] {
  if (limit <= 0) return [];
  const results: FuzzyResult[] = [];
  // A one-letter query matches nearly every path, and sorting 20k results
  // costs more than matching them. Trim the working set to the best `limit`
  // now and then; a later match scoring below the current cut-off can never
  // reach the top `limit`, so it is skipped without being stored.
  let floor = -Infinity;
  for (const path of paths) {
    const match = fuzzyMatch(query, path);
    if (!match || match.score < floor) continue;
    results.push({ path, match });
    if (results.length >= limit * 4) {
      results.sort(compareResults);
      results.length = limit;
      floor = results[limit - 1].match.score;
    }
  }
  results.sort(compareResults);
  return results.slice(0, limit);
}
