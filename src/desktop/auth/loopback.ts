import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type Callback = { code: string; clientId?: string };

export async function openOAuthCallback(state: string, signal: AbortSignal) {
  const cancelError = () => new Error("Вход через ChatGPT отменён.");
  if (signal.aborted) throw cancelError();
  const credentials = Promise.withResolvers<Callback>();
  void credentials.promise.catch(() => undefined);
  const expected = Buffer.from(state);
  let settled = false;
  let uri: URL | undefined;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (request, reply) => {
    const raw = request.url ?? "";
    if (!uri || request.headers.host !== uri.host || request.method !== "GET" || !raw.startsWith("/") || raw.startsWith("//")) {
      reply.writeHead(400).end();
      return;
    }
    const incoming = URL.parse(raw, uri);
    if (!incoming || incoming.origin !== uri.origin || incoming.pathname !== uri.pathname) {
      reply.writeHead(404).end();
      return;
    }
    const states = incoming.searchParams.getAll("state");
    const provided = Buffer.from(states[0] ?? "");
    if (settled || states.length !== 1 || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      reply.writeHead(400).end("Invalid callback.");
      return;
    }

    reply.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      Connection: "close",
    }).end("Вернитесь в Orbit. Результат входа появится в приложении.");
    const codes = incoming.searchParams.getAll("code");
    const clients = incoming.searchParams.getAll("client_id");
    const errors = incoming.searchParams.getAll("error");
    if (errors.length === 1 && errors[0] === "access_denied") finish(cancelError());
    else if (errors.length || codes.length !== 1 || !codes[0] || clients.length > 1) {
      finish(new Error("OpenAI вернул неполные данные входа."));
    } else finish(undefined, { code: codes[0], clientId: clients[0] });
  });

  function onAbort() { finish(cancelError()); }
  const timer = setTimeout(() => finish(new Error("Время ожидания входа истекло.")), 5 * 60_000);
  timer.unref();

  function finish(error?: Error, value?: Callback) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    server.close();
    if (error) credentials.reject(error);
    else if (value) credentials.resolve(value);
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch {
    const error = new Error("Не удалось открыть локальный порт для входа в ChatGPT.");
    finish(error);
    throw error;
  }
  uri = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/callback`);
  server.on("error", () => finish(new Error("Соединение для входа было прервано.")));
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();

  return { uri, result: credentials.promise, close: onAbort };
}
