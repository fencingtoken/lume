import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";
import { katexWoff2Only } from "./scripts/vite-plugin-lean-build";
import { texmathSharedKatex } from "./scripts/vite-plugin-texmath";

/**
 * Test build for the e2e suites (scripts/build-e2e.mjs).
 *
 * Differences from the app build:
 * - mode "e2e" and DEV forced on, so the browser mock and the test-only seams
 *   the suites drive (window.__lumeE2e readiness probe, dev harness modules)
 *   are bundled exactly as the dev server provides them. No Tauri env is set,
 *   so scripts/vite-plugin-lean-build.ts does not replace src/mock with the
 *   stub: this build must keep the mock backend.
 * - Suites keep importing source paths (import("/src/store/appStore.ts")). A
 *   dev server treats those as the app's own modules; a static build must map
 *   them onto the same module instances, not a second copy of the store. One
 *   virtual entry imports every such module dynamically (so the bundler emits
 *   them as chunks shared with the app graph, not as extra entries, which
 *   would duplicate the code), and e2e-modules.json records module -> chunk.
 *   tests/e2e/serve-dist.mjs redirects those requests to the chunk. Module
 *   instances are the app's: window.__lumeE2e.ready() and a suite's store read
 *   the same state.
 */
const E2E_MODULES = [
  "src/store/appStore.ts",
  "src/store/persistence.ts",
  "src/lib/defaults.ts",
  "src/lib/ipc.ts",
  "src/mock/index.ts",
  "src/features/viewer/markdown/markdown.ts",
  "src/features/viewer/markdown/sanitize.ts",
  "src/features/viewer/markdown/live/devHarness.ts",
  "src/features/explorer/nativeDrop.ts",
];

const REGISTRY = "virtual:lume-e2e-modules";

function e2eModuleRegistry(): Plugin {
  let root = "";
  const bySource = new Map<string, string>();
  return {
    name: "lume:e2e-module-registry",
    config(config) {
      root = path.resolve(config.root ?? process.cwd());
      const body = E2E_MODULES.map(
        (module) => "  " + JSON.stringify("/" + module) + ": () => import(" + JSON.stringify("/" + module) + "),",
      ).join("\n");
      return {
        build: {
          rollupOptions: {
            input: { index: path.join(root, "index.html"), e2e: REGISTRY },
          },
        },
      };
    },
    resolveId(id) {
      return id === REGISTRY ? "\0" + REGISTRY : null;
    },
    load(id) {
      if (id !== "\0" + REGISTRY) return null;
      return (
        "// Test-only: one dynamic import per source module suites load by path,\n" +
        "// so the bundler emits them as chunks shared with the app graph.\n" +
        "export const loaders = {\n" +
        E2E_MODULES.map((module) => "  " + JSON.stringify("/" + module) + ": () => import(" + JSON.stringify("/" + module) + "),").join("\n") +
        "\n};\n"
      );
    },
    generateBundle(_, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk") continue;
        for (const moduleId of output.moduleIds) {
          if (moduleId.includes("\0" + REGISTRY)) continue;
          const relative = path.relative(root, moduleId.split("?")[0]).split(path.sep).join("/");
          // A module reached from several chunks lives in one of them; the
          // first chunk that lists it is the one the app imports.
          if (!bySource.has(relative)) bySource.set(relative, "/" + fileName);
        }
      }
      const manifest: Record<string, string> = {};
      for (const module of E2E_MODULES) {
        const chunk = bySource.get(module);
        if (chunk) manifest["/" + module] = chunk;
      }
      this.emitFile({ type: "asset", fileName: "e2e-modules.json", source: JSON.stringify(manifest, null, 2) });
    },
  };
}

export default defineConfig({
  mode: "e2e",
  plugins: [react(), texmathSharedKatex(), katexWoff2Only(), e2eModuleRegistry()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  define: {
    // Vite's build pipeline sets NODE_ENV=production, which would otherwise
    // turn every DEV-gated browser seam off. The dev server has DEV=true, so
    // the test build must match it.
    "import.meta.env.DEV": "true",
  },
  clearScreen: false,
  build: {
    outDir: "dist-e2e",
    emptyOutDir: true,
    target: "safari15",
    chunkSizeWarningLimit: 2500,
    sourcemap: false,
  },
});
