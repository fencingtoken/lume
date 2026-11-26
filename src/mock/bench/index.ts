import type { MockFile } from "../fixtures";

/**
 * Opt-in real-world file trees for tree benchmarks (`?bench=<name>`), built
 * from real directory listings by gen-fixtures.mjs (paths only, no contents).
 * The JSON lives in ./fixtures (gitignored) and is fetched synchronously the
 * first time the atlas tree is listed, so it never ships with normal runs.
 * A missing fixture falls back to an empty tree with a console error.
 */
const cache = new Map<string, MockFile[]>();

export function benchTreeFiles(name: string): MockFile[] {
  const hit = cache.get(name);
  if (hit) return hit;
  let files: MockFile[] = [];
  if (/^[a-z0-9-]+$/.test(name)) {
    try {
      const request = new XMLHttpRequest();
      request.open("GET", new URL("./fixtures/" + name + ".json", import.meta.url).href, false);
      request.send();
      if (request.status !== 200) throw new Error("HTTP " + request.status);
      const data = JSON.parse(request.responseText) as { files: string[] };
      files = data.files.map((path) => ({ path, content: "" }));
    } catch (error) {
      console.error("bench fixture " + name + " unavailable; run node src/mock/bench/gen-fixtures.mjs", error);
    }
  }
  cache.set(name, files);
  return files;
}
interface BenchNode {
  name: string;
  path: string;
  relPath: string;
  kind: "file" | "dir";
  size: number;
  isSymlink: boolean;
  hidden: boolean;
}

const indexes = new Map<string, Map<string, BenchNode[]>>();

/**
 * Fast fs_list_dir for ?bench: children per folder from a one-time index, same
 * node shape and order as the mock's buildChildren (folders first, then
 * case-insensitive name). The generic mock rebuilds its inventory on every
 * call (~11 ms per listing on GOROOT), which would swamp the tree being
 * measured; the real backend lists off the main thread. The create/rename
 * overlay is not applied here.
 */
export function benchListDir(name: string, root: string, relPath: string, hide: (name: string) => boolean): BenchNode[] {
  let index = indexes.get(name + "\0" + root);
  if (!index) {
    index = new Map();
    const seenDirs = new Set<string>();
    const add = (parent: string, node: BenchNode) => {
      const list = index!.get(parent);
      if (list) list.push(node);
      else index!.set(parent, [node]);
    };
    for (const file of benchTreeFiles(name)) {
      const parts = file.path.split("/");
      for (let depth = 0; depth < parts.length; depth += 1) {
        const rel = parts.slice(0, depth + 1).join("/");
        const isDir = depth < parts.length - 1;
        if (isDir && seenDirs.has(rel)) continue;
        if (isDir) seenDirs.add(rel);
        const entry = parts[depth];
        add(parts.slice(0, depth).join("/"), {
          name: entry,
          path: root + "/" + rel,
          relPath: rel,
          kind: isDir ? "dir" : "file",
          size: 0,
          isSymlink: false,
          hidden: entry.startsWith("."),
        });
      }
    }
    for (const list of index.values()) {
      list.sort((a, b) => (a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.toLowerCase().localeCompare(b.name.toLowerCase())));
    }
    indexes.set(name + "\0" + root, index);
  }
  const key = relPath.replace(/\/+$/, "");
  return (index.get(key) ?? []).filter((node) => !hide(node.name)).map((node) => ({ ...node }));
}
/**
 * Test seam for fs-change benchmarks: add or remove one file in every built
 * bench index, so a following lume:fs-change re-lists a folder that changed.
 */
function exposeBenchFs() {
  if (typeof window === "undefined") return;
  const byName = (a: BenchNode, b: BenchNode) =>
    a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  window.__lumeBenchFs = {
    add(rel: string) {
      const cut = rel.lastIndexOf("/");
      const parent = cut < 0 ? "" : rel.slice(0, cut);
      const name = rel.slice(cut + 1);
      for (const [key, index] of indexes) {
        const root = key.slice(key.indexOf("\0") + 1);
        const list = index.get(parent) ?? [];
        if (list.some((node) => node.relPath === rel)) continue;
        list.push({ name, path: root + "/" + rel, relPath: rel, kind: "file", size: 0, isSymlink: false, hidden: name.startsWith(".") });
        list.sort(byName);
        index.set(parent, list);
      }
    },
    remove(rel: string) {
      const cut = rel.lastIndexOf("/");
      const parent = cut < 0 ? "" : rel.slice(0, cut);
      for (const index of indexes.values()) {
        const list = index.get(parent);
        if (list) index.set(parent, list.filter((node) => node.relPath !== rel));
      }
    },
  };
}
exposeBenchFs();

declare global {
  interface Window {
    /** Bench helper: change a ?bench listing before dispatching lume:fs-change. */
    __lumeBenchFs?: { add: (rel: string) => void; remove: (rel: string) => void };
  }
}
