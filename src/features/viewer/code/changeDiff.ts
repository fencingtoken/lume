import { ChangeSet, type ChangeSpec, type Text } from "@codemirror/state";

/**
 * Line-level diff between the text a viewer showed and the text it reloaded
 * from disk. Used to tint what changed on an external reload and to keep the
 * reader's scroll anchor on the same line. Pure and DOM-free.
 */

/** Lines [oldFrom, oldTo) of the old text became [newFrom, newTo) (0-based). */
export interface LineHunk {
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
}

export interface ReloadDiff {
  /** Hunks to mark; null when the change is too large to highlight. */
  hunks: LineHunk[] | null;
  /** Maps old document positions to new ones (scroll anchor); null if unusable. */
  changes: ChangeSet | null;
}

/** Above this many changed lines on either side, nothing is highlighted. */
export const CHANGE_HIGHLIGHT_LINE_CAP = 20_000;
/** Myers work budget (snake steps + diagonals) before a coarse fallback. */
const MYERS_BUDGET = 4_000_000;
/** Lines between the first and last change that we are willing to compare. */
const MIDDLE_CAP = 600_000;

function middleLines(doc: Text, from: number, to: number): string[] {
  const out: string[] = [];
  if (to <= from) return out;
  const iter = doc.iterLines(from + 1, to + 1);
  for (let next = iter.next(); !next.done; next = iter.next()) out.push(next.value);
  return out;
}

interface Budget {
  work: number;
}

/**
 * Myers O(ND) diff over interned line ids for a[aLo, aHi) and b[bLo, bHi).
 * Returns absolute hunks, or null when the shared work budget runs out.
 */
function myers(a: Int32Array, b: Int32Array, aLo: number, bLo: number, n: number, m: number, budget: Budget): LineHunk[] | null {
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
        x += 1;
        y += 1;
      }
      budget.work += 1 + d;
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
    if (budget.work > MYERS_BUDGET) return null;
  }
  // Walk the trace backwards; collect single-line edits in reverse order.
  const edits: { del: boolean; x: number; y: number }[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    const prev = trace[d];
    const at = (k: number) => prev[k + d];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
    }
    edits.push({ del: x !== prevX, x: prevX, y: prevY });
    x = prevX;
    y = prevY;
  }
  const hunks: LineHunk[] = [];
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i];
    let hunk = hunks[hunks.length - 1];
    if (!hunk || hunk.oldTo !== aLo + edit.x || hunk.newTo !== bLo + edit.y) {
      hunk = { oldFrom: aLo + edit.x, oldTo: aLo + edit.x, newFrom: bLo + edit.y, newTo: bLo + edit.y };
      hunks.push(hunk);
    }
    if (edit.del) hunk.oldTo += 1;
    else hunk.newTo += 1;
  }
  return hunks;
}

/** Lines unique on both sides, as (a, b) pairs on a longest increasing run of b. */
function uniqueAnchors(a: Int32Array, b: Int32Array, aLo: number, aHi: number, bLo: number, bHi: number): number[][] {
  const counts = new Map<number, { ca: number; cb: number; ia: number; ib: number }>();
  for (let i = aLo; i < aHi; i += 1) {
    const entry = counts.get(a[i]);
    if (entry) entry.ca += 1;
    else counts.set(a[i], { ca: 1, cb: 0, ia: i, ib: -1 });
  }
  for (let j = bLo; j < bHi; j += 1) {
    const entry = counts.get(b[j]);
    if (entry) {
      entry.cb += 1;
      entry.ib = j;
    }
  }
  const pairs: number[][] = [];
  for (let i = aLo; i < aHi; i += 1) {
    const entry = counts.get(a[i]);
    if (entry && entry.ca === 1 && entry.cb === 1) pairs.push([i, entry.ib]);
  }
  // Patience LIS over the b indices.
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let p = 0; p < pairs.length; p += 1) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const midIndex = (lo + hi) >> 1;
      if (pairs[tails[midIndex]][1] < pairs[p][1]) lo = midIndex + 1;
      else hi = midIndex;
    }
    if (lo > 0) prev[p] = tails[lo - 1];
    tails[lo] = p;
  }
  const out: number[][] = [];
  for (let p = tails.length ? tails[tails.length - 1] : -1; p >= 0; p = prev[p]) out.push(pairs[p]);
  return out.reverse();
}

/** Small ranges go straight to Myers; larger ones split on unique lines first. */
const DIRECT_MYERS = 2_000;

function solve(a: Int32Array, b: Int32Array, aLo: number, aHi: number, bLo: number, bHi: number, budget: Budget, out: LineHunk[]): void {
  while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) {
    aLo += 1;
    bLo += 1;
  }
  while (aHi > aLo && bHi > bLo && a[aHi - 1] === b[bHi - 1]) {
    aHi -= 1;
    bHi -= 1;
  }
  if (aLo === aHi && bLo === bHi) return;
  const coarse = { oldFrom: aLo, oldTo: aHi, newFrom: bLo, newTo: bHi };
  if (aLo === aHi || bLo === bHi) {
    out.push(coarse);
    return;
  }
  const anchors = aHi - aLo + (bHi - bLo) > DIRECT_MYERS ? uniqueAnchors(a, b, aLo, aHi, bLo, bHi) : [];
  if (anchors.length === 0) {
    const hunks = myers(a, b, aLo, bLo, aHi - aLo, bHi - bLo, budget);
    if (hunks) out.push(...hunks);
    else out.push(coarse);
    return;
  }
  let pa = aLo;
  let pb = bLo;
  for (const [ai, bi] of anchors) {
    solve(a, b, pa, ai, pb, bi, budget, out);
    pa = ai + 1;
    pb = bi + 1;
  }
  solve(a, b, pa, aHi, pb, bHi, budget, out);
}

/** Line hunks between two documents; [] when equal. coarse: too big to mark. */
export function diffLineHunks(oldDoc: Text, newDoc: Text): { hunks: LineHunk[]; coarse: boolean } {
  if (oldDoc.eq(newDoc)) return { hunks: [], coarse: false };
  const oldN = oldDoc.lines;
  const newN = newDoc.lines;
  let start = 0;
  const limit = Math.min(oldN, newN);
  {
    const a = oldDoc.iterLines();
    const b = newDoc.iterLines();
    while (start < limit) {
      const left = a.next();
      const right = b.next();
      if (left.done || right.done || left.value !== right.value) break;
      start += 1;
    }
  }
  let end = 0;
  while (end < limit - start && oldDoc.line(oldN - end).text === newDoc.line(newN - end).text) end += 1;
  const whole: LineHunk = { oldFrom: start, oldTo: oldN - end, newFrom: start, newTo: newN - end };
  if (whole.oldTo === whole.oldFrom || whole.newTo === whole.newFrom) {
    const size = Math.max(whole.oldTo - whole.oldFrom, whole.newTo - whole.newFrom);
    return { hunks: [whole], coarse: size > CHANGE_HIGHLIGHT_LINE_CAP };
  }
  if (whole.oldTo - whole.oldFrom + (whole.newTo - whole.newFrom) > MIDDLE_CAP) return { hunks: [whole], coarse: true };
  const ids = new Map<string, number>();
  const intern = (lines: string[]) => {
    const out = new Int32Array(lines.length);
    for (let i = 0; i < lines.length; i += 1) {
      let id = ids.get(lines[i]);
      if (id === undefined) {
        id = ids.size;
        ids.set(lines[i], id);
      }
      out[i] = id;
    }
    return out;
  };
  const a = intern(middleLines(oldDoc, whole.oldFrom, whole.oldTo));
  const b = intern(middleLines(newDoc, whole.newFrom, whole.newTo));
  const inner: LineHunk[] = [];
  solve(a, b, 0, a.length, 0, b.length, { work: 0 }, inner);
  let changed = 0;
  const hunks = inner.map((hunk) => {
    changed += Math.max(hunk.oldTo - hunk.oldFrom, hunk.newTo - hunk.newFrom);
    return {
      oldFrom: hunk.oldFrom + start,
      oldTo: hunk.oldTo + start,
      newFrom: hunk.newFrom + start,
      newTo: hunk.newTo + start,
    };
  });
  return { hunks, coarse: changed > CHANGE_HIGHLIGHT_LINE_CAP };
}

/** A ChangeSet that turns oldDoc into newDoc along the given line hunks. */
export function changeSetFromHunks(oldDoc: Text, newDoc: Text, hunks: LineHunk[]): ChangeSet {
  const specs: ChangeSpec[] = [];
  const slice = (from: number, to: number) => newDoc.sliceString(newDoc.line(from + 1).from, newDoc.line(to).to);
  for (const hunk of hunks) {
    const hasOld = hunk.oldTo > hunk.oldFrom;
    const hasNew = hunk.newTo > hunk.newFrom;
    if (hasOld && hasNew) {
      specs.push({
        from: oldDoc.line(hunk.oldFrom + 1).from,
        to: oldDoc.line(hunk.oldTo).to,
        insert: slice(hunk.newFrom, hunk.newTo),
      });
    } else if (hasNew) {
      const text = slice(hunk.newFrom, hunk.newTo);
      if (hunk.oldFrom < oldDoc.lines) specs.push({ from: oldDoc.line(hunk.oldFrom + 1).from, insert: text + "\n" });
      else specs.push({ from: oldDoc.length, insert: "\n" + text });
    } else if (hasOld) {
      if (hunk.oldTo < oldDoc.lines) {
        specs.push({ from: oldDoc.line(hunk.oldFrom + 1).from, to: oldDoc.line(hunk.oldTo + 1).from });
      } else {
        specs.push({ from: oldDoc.line(hunk.oldFrom).to, to: oldDoc.length });
      }
    }
  }
  return ChangeSet.of(specs, oldDoc.length);
}

/** Diff for an external reload, or null when the texts are equal. */
export function reloadDiff(oldDoc: Text, newDoc: Text): ReloadDiff | null {
  const { hunks, coarse } = diffLineHunks(oldDoc, newDoc);
  if (hunks.length === 0) return null;
  const changes = changeSetFromHunks(oldDoc, newDoc, hunks);
  return { hunks: coarse ? null : hunks, changes: changes.newLength === newDoc.length ? changes : null };
}
