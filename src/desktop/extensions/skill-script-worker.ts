import { parentPort, workerData } from "node:worker_threads";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSHandle } from "quickjs-emscripten-core";

const MAX_BYTES = 24 * 1024;
const HEAP_BYTES = 12 * 1024 * 1024;
const STACK_BYTES = 512 * 1024;
const GUEST_DEADLINE_MS = 150;

// Capture the original JSON intrinsics before guest code can modify its own global object.
const codecSource = `(() => {
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const isArray = Array.isArray;
  const isFinite = Number.isFinite;
  const getPrototype = Object.getPrototypeOf;
  const objectPrototype = Object.prototype;
  function jsonValue(value) {
    if (value === null || typeof value === "string" || typeof value === "boolean" || isFinite(value)) return value;
    if (typeof value === "object") {
      const prototype = getPrototype(value);
      if (isArray(value) || prototype === null || prototype === objectPrototype) return value;
    }
    throw new TypeError("Expected a JSON value");
  }
  return {
    parse,
    serialize(value) {
      const text = stringify(jsonValue(value), (_key, part) => jsonValue(part));
      if (text.length > ${MAX_BYTES}) throw new RangeError("Result too large");
      return text;
    },
  };
})()`;

function value(result: ReturnType<QuickJSContext["evalCode"]>): QuickJSHandle {
  if (result.error) {
    result.error.dispose();
    throw new Error("Guest execution failed");
  }
  return result.value;
}

async function execute(source: string, data: string): Promise<string> {
  if (typeof source !== "string" || typeof data !== "string" ||
      Buffer.byteLength(source) > MAX_BYTES || Buffer.byteLength(data) > MAX_BYTES) {
    throw new Error("Invalid invocation");
  }
  const quickJS = await newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-singlefile-cjs-release-sync"));
  using runtime = quickJS.newRuntime();
  runtime.setMemoryLimit(HEAP_BYTES);
  runtime.setMaxStackSize(STACK_BYTES);
  const until = performance.now() + GUEST_DEADLINE_MS;
  runtime.setInterruptHandler(() => performance.now() >= until);
  using context = runtime.newContext();
  using codec = value(context.evalCode(codecSource, "codec.js", { type: "global" }));
  using parse = context.getProp(codec, "parse");
  using serialize = context.getProp(codec, "serialize");
  using encodedInput = context.newString(data);
  using input = value(context.callFunction(parse, context.undefined, encodedInput));
  using module = value(context.evalCode(source, "skill.js", { type: "module" }));
  using entry = context.getProp(module, "default");
  if (context.typeof(entry) !== "function" || runtime.hasPendingJob()) throw new Error("Expected a synchronous module");
  using output = value(context.callFunction(entry, context.undefined, input));
  using encodedOutput = value(context.callFunction(serialize, context.undefined, output));
  if (runtime.hasPendingJob() || performance.now() >= until) throw new Error("Guest execution did not finish within its limits");
  const json = context.getString(encodedOutput);
  if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Result too large");
  return json;
}

if (parentPort) {
  try { parentPort.postMessage(await execute(workerData?.source, workerData?.data)); }
  catch { parentPort.postMessage(null); }
}
