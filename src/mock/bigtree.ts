import type { MockFile } from "./fixtures";

/**
 * Opt-in large folder for tree-motion measurement and e2e (`?bigtree=1`).
 * `bulk/` holds 1300 direct files plus three nested folders of 100 files each,
 * so expanding it renders ~1300 rows and collapsing it exercises the
 * off-screen path. Off by default so existing tree-count expectations hold.
 */
export const BIG_TREE_DIR = "bulk";

let cached: MockFile[] | null = null;

export function bigTreeFiles(): MockFile[] {
  if (cached) return cached;
  const files: MockFile[] = [];
  const pad = (value: number) => String(value).padStart(4, "0");
  for (const sub of ["alpha", "beta", "gamma"]) {
    for (let index = 0; index < 100; index += 1) {
      files.push({ path: `${BIG_TREE_DIR}/${sub}/${sub}-${pad(index)}.ts`, content: `export const ${sub}${index} = ${index};\n` });
    }
  }
  for (let index = 0; index < 1300; index += 1) {
    files.push({ path: `${BIG_TREE_DIR}/entry-${pad(index)}.md`, content: `# Entry ${index}\n` });
  }
  cached = files;
  return files;
}
