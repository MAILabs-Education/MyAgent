import { randomInt } from "node:crypto";
import { Worker } from "node:worker_threads";
import { z } from "zod";

export const backgroundInput = z.strictObject({
  elapsedMs: z.number().min(0).max(86_400_000),
  viewport: z.strictObject({ width: z.number().int().min(1).max(8192), height: z.number().int().min(1).max(8192) }),
});
export const backgroundFrame = z.strictObject({
  state: z.json(),
  glyphs: z.array(z.strictObject({
    x: z.number().min(0).max(1), y: z.number().min(0).max(1), glyph: z.string().regex(/^[!-~]$/u),
    color: z.enum(["ink", "muted", "accent"]), size: z.number().min(8).max(24),
  })).max(256),
});

export function createBackground(source: string, url = new URL("./canvas-frame-worker.mjs", import.meta.url)) {
  const worker = new Worker(url, { workerData: { source }, execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 32 } });
  const seed = randomInt(2 ** 31);
  let state: unknown = null;
  let closed = false;
  let lastFrame = -Infinity;
  let pending: { resolve(value: z.infer<typeof backgroundFrame>["glyphs"]): void; reject(error: Error): void; timer: NodeJS.Timeout } | undefined;

  function close() {
    if (closed) return;
    closed = true;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Не удалось построить кадр фона. Проверьте программу и лимиты выполнения."));
      pending = undefined;
    }
    void worker.terminate().catch(() => undefined);
  }
  worker.on("error", close);
  worker.on("exit", close);
  worker.on("message", (encoded: unknown) => {
    if (!pending) return;
    try {
      if (typeof encoded !== "string") throw new Error();
      const frame = backgroundFrame.parse(JSON.parse(encoded));
      clearTimeout(pending.timer);
      state = frame.state;
      pending.resolve(frame.glyphs);
      pending = undefined;
    } catch { close(); }
  });

  return {
    frame(input: z.infer<typeof backgroundInput>) {
      if (closed) throw new Error("Фон остановлен.");
      if (pending || performance.now() - lastFrame < 75) return Promise.resolve(null);
      lastFrame = performance.now();
      return new Promise<z.infer<typeof backgroundFrame>["glyphs"]>((resolve, reject) => {
        pending = { resolve, reject, timer: setTimeout(close, 2500) };
        worker.postMessage(JSON.stringify({ ...input, seed, state }));
      });
    },
    close,
  };
}
