import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const project = fileURLToPath(new URL("../", import.meta.url));
const stage = join(project, "dist-desktop");
const desktop = join(stage, "desktop");
const platform = `${process.platform}-${process.arch}`;
if (platform !== "darwin-arm64") throw new Error("Сборка прототипа Orbit рассчитана на Apple Silicon.");

await mkdir(desktop, { recursive: true });
const settings = {
  absWorkingDir: project,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  external: ["electron", "pdfjs-dist"],
  logLevel: "info",
  banner: { js: 'import { createRequire as orbitCreateRequire } from "node:module"; const require = orbitCreateRequire(import.meta.url);' },
};

await Promise.all([
  build({ ...settings, entryPoints: ["src/desktop/main.ts"], outfile: join(desktop, "main.mjs") }),
  build({ ...settings, entryPoints: ["src/desktop/worker/index.ts"], outfile: join(desktop, "worker.mjs") }),
  build({ ...settings, entryPoints: ["src/desktop/extensions/skill-script-worker.ts"], outfile: join(desktop, "skill-script-worker.mjs") }),
  build({ ...settings, entryPoints: ["src/desktop/canvas/frame-worker.ts"], outfile: join(desktop, "canvas-frame-worker.mjs") }),
  cp(join(project, "src/desktop/canvas/guest-preload.cjs"), join(desktop, "canvas-guest-preload.cjs")),
  cp(join(project, "src/desktop/preload.cjs"), join(desktop, "preload.cjs")),
  cp(join(project, "LICENSE"), join(stage, "LICENSE")),
  ...["pdfjs-dist", "@napi-rs/canvas", `@napi-rs/canvas-${platform}`].map((name) =>
    cp(join(project, "node_modules", name), join(stage, "node_modules", name), { recursive: true })),
]);

const { version } = JSON.parse(await readFile(join(project, "package.json"), "utf8"));
await writeFile(join(stage, "package.json"), JSON.stringify({
  name: "myagent-orbit-desktop",
  productName: "Orbit",
  version,
  private: true,
  type: "module",
  main: "desktop/main.mjs",
  license: "MIT",
}, null, 2) + "\n");
