import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";
import { leanBuild } from "./scripts/vite-plugin-lean-build";
import { texmathSharedKatex } from "./scripts/vite-plugin-texmath";

export default defineConfig({
  plugins: [react(), texmathSharedKatex(), ...leanBuild()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  clearScreen: false,
  server: {
    port: 5183,
    strictPort: true,
    host: "127.0.0.1",
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    target: "safari15",
    chunkSizeWarningLimit: 2500,
  },
});
