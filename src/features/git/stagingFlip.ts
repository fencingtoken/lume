/**
 * Staging motion for the Changes list (docs/MOTION.md, "Git staging").
 *
 * Staging is async (IPC, then a status refresh), so the "first" positions are
 * captured at intent time (row action, header action, context menu) and the
 * FLIP plays in the first commit whose rows differ from that snapshot. Rows
 * are matched by section + path; a path that left its old section and now
 * appears in another one slides across sections from where it was. Rows that
 * stay in their section slide to close or open gaps; new rows fade in; rows
 * that disappear go at once. Only rows on screen animate (start or end inside
 * the scroller), and their start is clamped to the scroller so a row coming
 * from far away enters at the edge. Everything moves with one duration and no
 * stagger, so Stage All reads as one group. Transform/opacity only; the store
 * and keyboard never wait.
 */
import { EASE, MOTION } from "@/lib/motion";

// Same beat as the file-tree slide, so both lists move alike.
const SLIDE_MS = MOTION.treeSlide;
const ENTER_MS = MOTION.treeEnter;
const SNAPSHOT_TTL = 8000;
const MAX_ANIMATED = 120;

interface Snapshot {
  at: number;
  scroller: HTMLElement;
  /** id -> top in scroller content coordinates (visual, includes running slides) */
  tops: Map<string, number>;
  /** path key -> sections that held it */
  sections: Map<string, Set<string>>;
}

let pending: Snapshot | null = null;
const running = new Set<Animation>();

function rowsOf(scroller: HTMLElement): { id: string; key: string; section: string; el: HTMLElement }[] {
  const out: { id: string; key: string; section: string; el: HTMLElement }[] = [];
  for (const sectionEl of Array.from(scroller.querySelectorAll<HTMLElement>(".git-section[data-section]"))) {
    const section = sectionEl.dataset.section ?? "";
    // Scope ids by repository root when several roots render the same section.
    const scope = (sectionEl.closest<HTMLElement>("[data-git-root]")?.dataset.gitRoot ?? "") + "|";
    const head = sectionEl.querySelector<HTMLElement>(".git-section__head");
    if (head) out.push({ id: scope + section + "#head", key: scope + section + "#head", section, el: head });
    for (const row of Array.from(sectionEl.querySelectorAll<HTMLElement>("[data-git-row]"))) {
      if (row.dataset.relPath) {
        const key = scope + row.dataset.relPath;
        out.push({ id: section + ":" + key, key, section, el: row });
      } else {
        const dir = row.closest<HTMLElement>(".git-tree__dir");
        const line = row.closest<HTMLElement>(".git-tree__dir-row");
        if (!dir || !line) continue;
        const key = scope + "dir:" + (dir.dataset.dir ?? "");
        out.push({ id: section + ":" + key, key, section, el: line });
      }
    }
  }
  return out;
}

function scrollerOf(from: Element | null): HTMLElement | null {
  return from?.closest<HTMLElement>(".git-body") ?? null;
}

/** Record where every row is now; call right before a stage/unstage request. */
export function captureStaging(from: Element | null, reduced: boolean): void {
  const scroller = scrollerOf(from);
  if (!scroller || reduced) {
    pending = null;
    return;
  }
  const base = scroller.getBoundingClientRect().top - scroller.scrollTop;
  const tops = new Map<string, number>();
  const sections = new Map<string, Set<string>>();
  for (const row of rowsOf(scroller)) {
    tops.set(row.id, row.el.getBoundingClientRect().top - base);
    let held = sections.get(row.key);
    if (!held) sections.set(row.key, (held = new Set()));
    held.add(row.section);
  }
  pending = { at: performance.now(), scroller, tops, sections };
}

/**
 * Called from each section's layout effect. Plays the FLIP once, for the whole
 * list, in the first commit whose rows differ from the snapshot.
 */
export function playStaging(reduced: boolean): void {
  const snap = pending;
  if (!snap) return;
  if (reduced || !snap.scroller.isConnected || performance.now() - snap.at > SNAPSHOT_TTL) {
    pending = null;
    return;
  }
  const rows = rowsOf(snap.scroller);
  const ids = new Set(rows.map((row) => row.id));
  let changed = ids.size !== snap.tops.size;
  if (!changed) for (const id of ids) if (!snap.tops.has(id)) { changed = true; break; }
  if (!changed) return; // e.g. the busy flag re-rendered before the refresh
  pending = null;

  // Last positions without our own transforms; first positions already include them.
  for (const animation of running) animation.cancel();
  running.clear();
  const box = snap.scroller.getBoundingClientRect();
  const base = box.top - snap.scroller.scrollTop;
  const viewTop = box.top;
  const viewBottom = box.bottom;
  const plans: { el: HTMLElement; from: number | null; top: number; height: number }[] = [];
  for (const row of rows) {
    const rect = row.el.getBoundingClientRect();
    let first = snap.tops.get(row.id);
    if (first === undefined) {
      // Moved across sections: its old section no longer holds this path.
      const held = snap.sections.get(row.key);
      if (held) {
        for (const section of held) {
          if (section === row.section || ids.has(section + ":" + row.key)) continue;
          first = snap.tops.get(section + ":" + row.key);
          if (first !== undefined) break;
        }
      }
    }
    plans.push({ el: row.el, from: first === undefined ? null : first + base, top: rect.top, height: rect.height });
  }
  let budget = MAX_ANIMATED;
  for (const plan of plans) {
    if (budget <= 0) break;
    const endsOnScreen = plan.top + plan.height > viewTop && plan.top < viewBottom;
    if (plan.from === null) {
      if (!endsOnScreen) continue;
      budget -= 1;
      track(plan.el.animate(
        [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }],
        { duration: ENTER_MS, easing: EASE.emphasized, fill: "backwards" },
      ));
      continue;
    }
    const startsOnScreen = plan.from + plan.height > viewTop && plan.from < viewBottom;
    if (!endsOnScreen && !startsOnScreen) continue;
    // A row that arrives from off screen fades in from the edge; one that leaves
    // the viewport fades out on its way, so rows crossing each other (Stage All
    // pushes the old staged rows down past the moving group) stay quiet.
    const fade = !startsOnScreen ? [0, 1] : !endsOnScreen ? [1, 0] : null;
    // Enter at the viewport edge instead of flying in from far away.
    const from = Math.min(Math.max(plan.from, viewTop - plan.height), viewBottom);
    const to = Math.min(Math.max(plan.top, viewTop - plan.height), viewBottom);
    const delta = from - plan.top;
    if (Math.abs(delta) < 0.5) continue;
    budget -= 1;
    track(plan.el.animate(
      fade
        ? [
            { transform: "translateY(" + delta + "px)", opacity: fade[0] },
            { transform: "translateY(" + (to - plan.top) + "px)", opacity: fade[1] },
          ]
        : [{ transform: "translateY(" + delta + "px)" }, { transform: "translateY(" + (to - plan.top) + "px)" }],
      { duration: SLIDE_MS, easing: EASE.emphasized },
    ));
  }
}

function track(animation: Animation): void {
  running.add(animation);
  const done = () => running.delete(animation);
  animation.addEventListener("finish", done);
  animation.addEventListener("cancel", done);
}
