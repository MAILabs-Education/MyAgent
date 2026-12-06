import { Worker } from "node:worker_threads";

const MAX_BYTES = 24 * 1024;
const WORKER_DEADLINE_MS = 2500;

function executionError() {
  return new Error("Не удалось выполнить скрипт навыка. Проверьте код, формат JSON и лимиты выполнения.");
}

function encodeInput(input: unknown): string {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(input, (_key, value: unknown) => {
      if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return value;
      if (typeof value === "object" && (Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value)))) return value;
      throw new Error("Expected a JSON value");
    });
  } catch {
    throw new Error("Передайте скрипту корректный JSON.");
  }
  if (!encoded || Buffer.byteLength(encoded) > MAX_BYTES) throw new Error("Входные данные скрипта превышают 24 КБ.");
  return encoded;
}

export function createSkillScriptRunner(workerUrl = new URL("./skill-script-worker.mjs", import.meta.url)) {
  return async (source: string, input: unknown, signal: AbortSignal): Promise<unknown> => {
    signal.throwIfAborted();
    if (typeof source !== "string" || !source.trim() || Buffer.byteLength(source) > MAX_BYTES) {
      throw new Error("Укажите непустой JavaScript до 24 КБ.");
    }
    const data = encodeInput(input);
    signal.throwIfAborted();

    return new Promise((resolve, reject) => {
      let worker: Worker;
      try {
        worker = new Worker(workerUrl, {
          workerData: { source, data },
          execArgv: [],
          env: {},
          stdout: true,
          stderr: true,
          resourceLimits: { maxYoungGenerationSizeMb: 8, maxOldGenerationSizeMb: 32, stackSizeMb: 2 },
        });
      } catch {
        reject(executionError());
        return;
      }

      let finished = false;
      function finish(complete: () => void) {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        void worker.terminate().catch(() => undefined);
        complete();
      }
      const cancel = () => finish(() => reject(signal.reason));
      const fail = () => finish(() => reject(executionError()));
      const timeout = setTimeout(fail, WORKER_DEADLINE_MS);
      signal.addEventListener("abort", cancel, { once: true });
      worker.on("error", fail);
      worker.once("exit", fail);
      worker.once("message", (encoded: unknown) => {
        if (typeof encoded !== "string" || Buffer.byteLength(encoded) > MAX_BYTES) return fail();
        try {
          const value: unknown = JSON.parse(encoded);
          finish(() => resolve(value));
        } catch { fail(); }
      });
      if (signal.aborted) cancel();
    });
  };
}

export const runSkillScript = createSkillScriptRunner();
