// Scoring of one site against its gopls truth, and aggregation.
//
// definition: exact  = first location is a truth location and not flagged approximate
//             approx = a truth location is among the results (not first, or flagged approximate)
//             wrong  = results, none of them right;  miss = no result
// implementation / references (sets of file:line, _test.go files and the
// query site itself ignored): exact = same set; approx = precision and
// recall >= 0.5; wrong = other non-empty answer; miss = empty answer.
// unsupported = the adapter has no such query (counted apart, not as miss).
// Locations compare by file and line; column agreement is reported apart.
import fs from "node:fs";

const realCache = new Map();
function real(file) {
  if (!realCache.has(file)) {
    let value = file;
    try {
      value = fs.realpathSync(file);
    } catch {}
    realCache.set(file, value);
  }
  return realCache.get(file);
}

const sameLine = (loc, truth) => loc.line === truth.line && real(loc.path) === real(truth.path);
const sameCol = (loc, truth) => loc.column >= truth.col && loc.column < (truth.endCol ?? truth.col + 1);

export function scoreDefinition(result, truth) {
  const locations = result?.locations ?? [];
  if (locations.length === 0) return { outcome: "miss" };
  const first = locations[0];
  const firstHit = truth.find((t) => sameLine(first, t));
  if (firstHit && !result.approximate) return { outcome: "exact", column: sameCol(first, firstHit) };
  if (firstHit || locations.some((loc) => truth.some((t) => sameLine(loc, t)))) return { outcome: "approx" };
  return { outcome: "wrong" };
}

export function scoreSet(result, truth, site) {
  const key = (loc) => `${real(loc.path)}:${loc.line}`;
  const keep = (loc) => !loc.path.endsWith("_test.go") && !(real(loc.path) === real(site.path) && loc.line === site.line);
  const want = new Set(truth.filter(keep).map(key));
  const got = new Set((result?.locations ?? []).filter(keep).map(key));
  const tp = [...got].filter((k) => want.has(k)).length;
  const precision = got.size ? tp / got.size : want.size ? 0 : 1;
  const recall = want.size ? tp / want.size : 1;
  let outcome;
  if (got.size === 0) outcome = want.size === 0 ? "exact" : "miss";
  else if (tp === want.size && tp === got.size) outcome = "exact";
  else if (precision >= 0.5 && recall >= 0.5) outcome = "approx";
  else outcome = "wrong";
  return { outcome, precision, recall, want: want.size, got: got.size };
}

/**
 * Loose normal form of a hover signature: first line, no comment, no leading
 * keyword (param/result/receiver count as var), no package qualifiers, no
 * const values or untyped kinds, struct/interface bodies cut, gopls'
 * import-path suffix of packages dropped, whitespace collapsed.
 */
export const squash = (text) =>
  expandGroups((text ?? "")
    .split("\n")[0]
    .replace(/\s*\/\/.*$/, "")
    .replace(/^type parameter\s+/, "")
    .replace(/^(field|var|const|type|func|package|param|result|receiver)\s+/, "")
    .replace(/\)\.(?=\w)/, ") "))
    .replace(/\s*\("[^"]*"\)$/, "")
    .replace(/\b[A-Za-z_]\w*\.(?=[A-Za-z_*\[])/g, "")
    .replace(/\s*=.*$/, "")
    .replace(/\s*untyped \w+/, "")
    .replace(/\b(struct|interface)\s*\{.*$/, "$1")
    .replace(/\s+/g, " ")
    .trim();

/** "(a, b string)" -> "(a string, b string)" in every parenthesized list. */
function expandGroups(text) {
  return text.replace(/\(([^()]*)\)/g, (whole, inner) => {
    const items = inner.split(",").map((s) => s.trim());
    if (!items.some((s) => /^\w+ \S/.test(s))) return whole;
    for (let i = items.length - 2; i >= 0; i--) {
      const next = /^\w+ (.+)$/.exec(items[i + 1]);
      if (/^\w+$/.test(items[i]) && next) items[i] = items[i] + " " + next[1];
    }
    return "(" + items.join(", ") + ")";
  });
}

/** Hover: "exact" when the signatures agree in squash() form; "approx" when they differ. */
export function scoreHover(result, truthHover) {
  if (!result?.signature) return { outcome: "miss" };
  if (!truthHover) return { outcome: "approx" };
  return { outcome: squash(result.signature) === squash(truthHover) ? "exact" : "approx" };
}

const OUTCOMES = ["exact", "approx", "miss", "wrong", "unsupported", "error"];

export function aggregate(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, { n: 0, ms: [], col: 0, ...Object.fromEntries(OUTCOMES.map((o) => [o, 0])) });
    const g = groups.get(key);
    g.n++;
    g[row.outcome]++;
    if (row.column) g.col++;
    if (row.ms !== undefined) g.ms.push(row.ms);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, g]) => ({ key, ...summarize(g) }));
}

function summarize(g) {
  const ms = g.ms.sort((a, b) => a - b);
  const pct = (q) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] : 0);
  const scored = g.n - g.unsupported;
  const rate = (v) => (scored ? Math.round((1000 * v) / scored) / 10 : 0);
  return {
    n: g.n, exact: g.exact, approx: g.approx, miss: g.miss, wrong: g.wrong, unsupported: g.unsupported, error: g.error,
    exactPct: rate(g.exact), hitPct: rate(g.exact + g.approx), colExact: g.col,
    p50ms: Math.round(pct(0.5) * 10) / 10, p95ms: Math.round(pct(0.95) * 10) / 10,
  };
}

export function table(title, groups) {
  const lines = [
    `### ${title}`,
    "",
    "| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const g of groups) {
    lines.push(`| ${g.key} | ${g.n} | ${g.exact} | ${g.approx} | ${g.miss} | ${g.wrong + g.error} | ${g.unsupported} | ${g.exactPct} | ${g.hitPct} | ${g.p50ms} | ${g.p95ms} |`);
  }
  return lines.join("\n") + "\n";
}
