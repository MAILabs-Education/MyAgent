import { parentPort, workerData } from "node:worker_threads";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";

const port = parentPort;
if (!port || typeof workerData?.source !== "string" || Buffer.byteLength(workerData.source) > 24 * 1024) {
  throw new Error("Invalid canvas worker input");
}

const quickJS = await newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-singlefile-cjs-release-sync"));
const runtime = quickJS.newRuntime();
runtime.setMemoryLimit(12 * 1024 * 1024);
runtime.setMaxStackSize(512 * 1024);
let deadline = performance.now() + 150;
runtime.setInterruptHandler(() => performance.now() >= deadline);
const context = runtime.newContext();
const entry = context.unwrapResult(context.evalCode(
  `(() => { const parse = JSON.parse; const encode = JSON.stringify; return function initialise() {\n${workerData.source}\n` +
  "if (typeof frame !== 'function') throw new TypeError('Expected frame'); return input => encode(frame(parse(input))); }; })()",
  "background.js", { type: "global" },
));
const render = context.unwrapResult(context.callFunction(entry, context.undefined));
entry.dispose();
if (runtime.hasPendingJob()) throw new Error("Asynchronous background initialization");

port.on("message", (encoded: unknown) => {
  if (typeof encoded !== "string" || Buffer.byteLength(encoded) > 68 * 1024) {
    port.postMessage(null);
    return;
  }
  deadline = performance.now() + 24;
  try {
    using input = context.newString(encoded);
    const result = context.callFunction(render, context.undefined, input);
    if (result.error) { result.error.dispose(); port.postMessage(null); return; }
    using output = result.value;
    if (runtime.hasPendingJob() || context.typeof(output) !== "string") { port.postMessage(null); return; }
    const json = context.getString(output);
    port.postMessage(Buffer.byteLength(json) <= 64 * 1024 ? json : null);
  } catch { port.postMessage(null); }
});
