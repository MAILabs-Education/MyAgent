import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    outDir: "dist-desktop/renderer",
    rollupOptions: { input: fileURLToPath(new URL("./desktop.html", import.meta.url)) },
  },
});
