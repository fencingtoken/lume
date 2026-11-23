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
 * Lightweight subsequence matcher tuned for file paths. It favours matches that
 * start at a segment boundary, run consecutively, and sit close to the end of the
 * path (where the file name lives).
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return { score: 0, indices: [] };
  if (needle.length > text.length) return null;

  const lower = text.toLowerCase();
  const indices: number[] = [];
  let queryIndex = 0;
  let score = 0;
  let previous = -2;

  for (let index = 0; index < lower.length && queryIndex < needle.length; index += 1) {
    if (lower[index] !== needle[queryIndex]) continue;
    indices.push(index);
    let bonus = 1;
    if (index === previous + 1) bonus += 3.5;
    if (index === 0 || BOUNDARY.test(text[index - 1])) bonus += 4;
    if (text[index] === query[queryIndex]) bonus += 0.5;
    // The tail of a path is the most meaningful part.
    bonus += index / Math.max(1, text.length);
    score += bonus;
    previous = index;
    queryIndex += 1;
  }

  if (queryIndex < needle.length) return null;

  const span = indices[indices.length - 1] - indices[0] + 1;
  score -= (span - needle.length) * 0.35;
  score -= (text.length - needle.length) * 0.02;
  return { score, indices };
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

export function fuzzyRank(query: string, paths: string[], limit: number): FuzzyResult[] {
  const results: FuzzyResult[] = [];
  for (const path of paths) {
    const match = fuzzyMatch(query, path);
    if (!match) continue;
    results.push({ path, match });
  }
  results.sort((a, b) => {
    if (b.match.score !== a.match.score) return b.match.score - a.match.score;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.localeCompare(b.path);
  });
  return results.slice(0, limit);
}
