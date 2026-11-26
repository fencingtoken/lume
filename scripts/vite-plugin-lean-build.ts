import fs from "node:fs";
import path from "node:path";
import type { Plugin, ResolvedConfig } from "vite";

/**
 * Build-size trims for Lume.
 *
 * - KaTeX: WebKit (and every browser the dev server targets) loads woff2, so
 *   the woff/ttf fallbacks in katex.min.css are dropped and Vite never emits
 *   those font files. Applies to dev and build so both render the same way.
 * - Tauri builds (`tauri build` sets TAURI_ENV_PLATFORM for beforeBuildCommand):
 *   public/demo/** (browser-mock fixtures) is not copied and src/mock/index.ts
 *   is replaced by a stub, so the mock and its fixtures stay out of the app.
 *   The dev server and plain `vite build` keep both for the browser/e2e flow.
 */

const KATEX_CSS = /[\\/]katex[\\/]dist[\\/]katex(?:\.min)?\.css$/;
const LEGACY_FONT = /,\s*url\(\s*["']?[^)"']+\.(?:woff|ttf)["']?\s*\)\s*format\(\s*["'](?:woff|truetype)["']\s*\)/g;
const DEMO_DIR = "demo";
const DEMO_FETCH = /["'`]\/demo\//;
// fileUrl() in src/lib/ipc.ts maps paths to /demo/<name> only in its !isTauri
// branch; inside the app every file URL goes through lume://.
const DEMO_ALLOWED = path.join("src", "lib", "ipc.ts");

// ipc.ts only loads the mock when window.__TAURI_INTERNALS__ is missing, which
// never happens inside the app. Keep the two entry points so imports resolve.
const MOCK_STUB = `const unavailable = () => {
  throw new Error("Lume: the browser mock is not bundled in Tauri builds");
};
export const mockInvoke = unavailable;
export const mockPickFolder = unavailable;
`;

export function katexWoff2Only(): Plugin {
  return {
    name: "lume:katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!KATEX_CSS.test(id.split("?")[0])) return null;
      const out = code.replace(LEGACY_FONT, "");
      if (/\.(?:woff|ttf)["')]/.test(out)) this.error("katex css still references woff/ttf fonts");
      return { code: out, map: null };
    },
  };
}

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

function tauriLean(): Plugin {
  let config: ResolvedConfig;
  let mockEntry = "";
  return {
    name: "lume:tauri-lean",
    enforce: "pre",
    apply: (_, env) => env.command === "build" && Boolean(process.env.TAURI_ENV_PLATFORM),
    config: () => ({ build: { copyPublicDir: false } }),
    configResolved(resolved) {
      config = resolved;
      mockEntry = path.join(resolved.root, "src", "mock", "index.ts");
    },
    load(id) {
      return path.normalize(id.split("?")[0]) === mockEntry ? MOCK_STUB : null;
    },
    transform(code, id) {
      const file = path.normalize(id.split("?")[0]);
      const src = path.join(config.root, "src") + path.sep;
      if (!file.startsWith(src) || file.endsWith(DEMO_ALLOWED) || !DEMO_FETCH.test(code)) return null;
      this.error(path.relative(config.root, file) + " references /demo/, which Tauri builds do not ship");
    },
    generateBundle() {
      const publicDir = config.publicDir;
      if (!publicDir || !fs.existsSync(publicDir)) return;
      for (const rel of listFiles(publicDir)) {
        if (rel === DEMO_DIR || rel.startsWith(DEMO_DIR + "/")) continue;
        this.emitFile({ type: "asset", fileName: rel, source: fs.readFileSync(path.join(publicDir, rel)) });
      }
    },
  };
}

export function leanBuild(): Plugin[] {
  return [katexWoff2Only(), tauriLean()];
}
