import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createSkillScriptRunner } from "../src/desktop/extensions/script-runner.js";

const run = createSkillScriptRunner(new URL("../src/desktop/extensions/skill-script-worker.ts", import.meta.url));
const identity = "export default function(input) { return input; }";
const signal = () => new AbortController().signal;

test("runs synchronous ES modules with JSON inputs and results", async () => {
  const result = await run(`
    function count(entries) { return entries.filter((entry) => entry.done).length; }
    export default function (input) {
      return { label: input.label, done: count(input.entries), items: input.entries.map(({ name }) => name), note: null };
    }
  `, { label: "Готово", entries: [{ name: "Раз", done: true }, { name: "Два", done: false }] }, signal());

  assert.deepEqual(result, { label: "Готово", done: 1, items: ["Раз", "Два"], note: null });
  assert.equal(await run(identity, false, signal()), false);
  assert.equal(await run(identity, null, signal()), null);
});

test("exposes no host, process, file, network or spawning capabilities", async () => {
  const unavailable = ["process", "require", "Buffer", "fetch", "XMLHttpRequest", "WebSocket", "Deno", "Bun",
    "Worker", "importScripts", "setTimeout", "navigator", "document", "window", "os", "std"];
  const result = await run(`export default function (input) {
    return input.filter((name) => typeof globalThis[name] !== "undefined");
  }`, unavailable, signal());
  assert.deepEqual(result, []);
});

test("rejects imports, a malformed module and guest errors without exposing implementation text", async () => {
  for (const source of [
    'import value from "./unavailable.mjs"; export default function() { return value; }',
    'export default function() { void import("./unavailable.mjs"); return 0; }',
    "const value = await Promise.resolve(1); export default function() { return value; }",
    "export default function { sensitive-unpublished-source }",
    'export default function() { throw new Error("sensitive-unpublished-source"); }',
    "export default 42;",
    "export const value = 42;",
  ]) {
    await assert.rejects(run(source, {}, signal()), (reason: Error) => {
      assert.doesNotMatch(reason.message, /sensitive-unpublished-source|unavailable\.mjs|SyntaxError/);
      return true;
    });
  }
});

test("rejects unsupported inputs and results and bounds byte sizes", async () => {
  const cyclic: { value?: unknown } = {};
  cyclic.value = cyclic;
  for (const invalid of [cyclic, undefined, { dropped: undefined }, { number: Infinity }, 1n, { text: "я".repeat(12_300) }]) {
    await assert.rejects(run(identity, invalid, signal()));
  }
  await assert.rejects(run(`${identity} /*${"я".repeat(12_300)}*/`, {}, signal()));
  for (const source of [
    "export default async function() { return 1; }",
    "export default function() { return { dropped: undefined }; }",
    "export default function() { return 1n; }",
    "export default function() { return new Map([[1, 2]]); }",
    "export default function() { return NaN; }",
    'export default function() { return "я".repeat(12_300); }',
  ]) {
    await assert.rejects(run(source, {}, signal()));
  }
});

test("limits execution and can run a fresh program after a deadline or memory bound", async () => {
  await assert.rejects(run("export default function() { while (true) {} }", {}, signal()));
  await assert.rejects(run("export default function() { const a = []; for (let n = 0; n < 100; n++) a.push(Array(50_000).fill(n)); return a; }", {}, signal()));
  assert.deepEqual(await run(identity, [1, 2, 3], signal()), [1, 2, 3]);
});

test("terminates cancelled workers and isolates the next invocation", async () => {
  await assert.rejects(run(identity, {}, AbortSignal.abort()), { name: "AbortError" });
  const cancel = new AbortController();
  const result = run("export default function() { while (true) {} }", {}, cancel.signal);
  cancel.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(await run("globalThis.session = 4; export default function() { return session; }", {}, signal()), 4);
  assert.equal(await run("export default function() { return typeof session; }", {}, signal()), "undefined");
});

test("runs a bundled ESM worker with embedded QuickJS WASM", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orbit-skill-worker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outfile = join(directory, "skill-script-worker.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../src/desktop/extensions/skill-script-worker.ts", import.meta.url))],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  });

  const bundled = createSkillScriptRunner(pathToFileURL(outfile));
  assert.deepEqual(await bundled(identity, { local: true }, signal()), { local: true });
});
