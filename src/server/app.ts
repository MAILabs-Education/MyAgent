import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Fastify, { type FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import staticFiles from "@fastify/static";
import { z } from "zod";
import { listModels, runAgent } from "../agent/index.js";
import { createDocumentStore } from "../documents/index.js";
import type { ChatDetail, ChatSummary } from "../shared/contracts.js";
import { registerAuth } from "./auth/index.js";
import { createChatStore } from "./store.js";
import { createRunManager, failure } from "./runs.js";

const maxFileSize = 10 * 1024 * 1024;
const defaultOrigin = "http://127.0.0.1:4173";
const requestSchema = z.object({
  requestId: z.uuid(),
  model: z.string().trim().min(1).max(128),
  prompt: z.string().trim().min(1).max(20_000),
  web: z.boolean(),
});

function httpError(statusCode: number, code: string, message: string) {
  return Object.assign(new Error(message), { statusCode, code });
}

export async function buildApp(options: {
  dataDir?: string;
  assetsDir?: string | false;
  origin?: string;
  installAuth?: typeof registerAuth;
  models?: typeof listModels;
  generate?: typeof runAgent;
} = {}) {
  const origin = options.origin ?? defaultOrigin;
  const host = new URL(origin).host;
  const dataDir = options.dataDir ?? join(homedir(), "Library", "Application Support", "MyAgent");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const app = Fastify({ logger: false, bodyLimit: 160 * 1024 });
  const db = new DatabaseSync(join(dataDir, "orbit.sqlite"));
  const documents = createDocumentStore(db);
  const store = createChatStore(db);
  const runs = createRunManager(store, options.generate ?? runAgent);

  app.addHook("onRequest", async (request, reply) => {
    if (request.headers.host !== host || (request.headers.origin && request.headers.origin !== origin)
        || (request.method === "POST" && request.headers.origin !== origin)) {
      throw httpError(403, "invalid_origin", "Откройте приложение через его локальный адрес.");
    }
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (request.url.startsWith("/api/") || request.url.startsWith("/auth/")) reply.header("Cache-Control", "no-store");
  });

  app.setErrorHandler((error: unknown, _request, reply) => {
    const details = error && typeof error === "object" ? error : {};
    const status = "statusCode" in details && typeof details.statusCode === "number" ? details.statusCode : undefined;
    const code = "code" in details && typeof details.code === "string" ? details.code : "request_failed";
    if (status && status >= 400 && status < 500) {
      const message = error instanceof Error ? error.message : "Не удалось выполнить запрос.";
      if (code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.code(413).send({ code: "file_too_large", message: "Лимит файла — 10 МБ." });
      }
      return reply.code(status).send({ code, message });
    }
    if (status && status >= 500 && error instanceof Error && /^auth_/i.test(code)) {
      return reply.code(status).send({ code, message: error.message });
    }
    return reply.code(500).send({ code: "internal_error", message: "Не удалось выполнить запрос. Попробуйте снова." });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ code: "not_found", message: "Страница не найдена." }));
  app.addHook("preClose", () => runs.stop());
  app.addHook("onClose", async () => { db.close(); });

  await app.register(multipart, { attachFieldsToBody: false, limits: { fileSize: maxFileSize, files: 1, parts: 1 } });
  const auth = await (options.installAuth ?? registerAuth)(app, { dataDir, origin, onSignOut: runs.cancelOwner });

  function ownedChat(ownerId: string, chatId: string) {
    const chat = store.get(ownerId, chatId);
    if (!chat) throw httpError(404, "chat_not_found", "Диалог не найден.");
    return chat;
  }

  function detail(chat: ChatSummary): ChatDetail {
    const activeRunId = store.activeRun(chat.id)?.id;
    return {
      ...chat,
      documents: documents.list(chat.id),
      messages: store.messages(chat.id),
      ...(activeRunId ? { activeRunId } : {}),
    };
  }

  app.get("/api/models", async (request) => {
    const { accessToken } = await auth.requireAccount(request);
    try {
      return { models: await (options.models ?? listModels)(accessToken) };
    } catch (error) {
      const safe = failure(error);
      throw httpError(safe.code === "auth_required" ? 401 : 503, "auth_" + safe.code, safe.message);
    }
  });

  app.get("/api/chats", async (request) => {
    const account = await auth.requireAccount(request);
    return { chats: store.list(account.id) };
  });
  app.post("/api/chats", async (request, reply) => {
    const account = await auth.requireAccount(request);
    return reply.code(201).send(detail(store.create(account.id)));
  });
  app.get<{ Params: { id: string } }>("/api/chats/:id", async (request) => {
    const account = await auth.requireAccount(request);
    return detail(ownedChat(account.id, request.params.id));
  });
  app.post<{ Params: { id: string } }>("/api/chats/:id/documents", async (request, reply) => {
    const account = await auth.requireAccount(request);
    const chat = ownedChat(account.id, request.params.id);
    const file = await request.file();
    if (!file || file.fieldname !== "file") throw httpError(400, "file_required", "Выберите один файл для загрузки.");
    if (!/\.(?:pdf|md|txt)$/iu.test(file.filename)) {
      file.file.resume();
      throw httpError(415, "unsupported_file", "Поддерживаются PDF с текстом, Markdown и TXT.");
    }
    const document = await documents.add(chat.id, file.filename, await file.toBuffer());
    return reply.code(201).send(document);
  });

  app.post<{ Params: { id: string } }>("/api/chats/:id/runs", async (request, reply) => {
    const account = await auth.requireAccount(request);
    const chat = ownedChat(account.id, request.params.id);
    const parsed = requestSchema.safeParse(request.body);
    if (!parsed.success) throw httpError(400, "invalid_request", "Проверьте текст сообщения и выбор модели.");
    const { requestId, prompt, model, web } = parsed.data;
    const duplicate = store.findRequest(chat.id, requestId);
    if (duplicate) return reply.code(202).send({ runId: duplicate.id });
    if (store.activeRun(chat.id)) throw httpError(409, "active_run", "В этом диалоге уже выполняется запрос.");
    const history = store.messages(chat.id)
      .filter(({ role, status }) => role === "user" || status === "completed")
      .map(({ role, text }) => ({ role, text }));
    const run = store.start(chat, account.id, requestId, prompt);
    runs.start(run, {
      accessToken: account.accessToken, model, history, prompt, web,
      searchDocuments: (query) => documents.search(chat.id, query),
    });
    return reply.code(202).send({ runId: run.id });
  });

  async function ownedRun(request: FastifyRequest<{ Params: { id: string } }>) {
    const account = await auth.requireAccount(request);
    const run = store.getRun(account.id, request.params.id);
    if (!run) throw httpError(404, "run_not_found", "Запрос не найден.");
    return run;
  }

  app.get<{ Params: { id: string } }>("/api/runs/:id/events", async (request, reply) => {
    const run = await ownedRun(request);
    const lastId = Number(request.headers["last-event-id"] ?? 0);
    return reply.type("text/event-stream; charset=utf-8")
      .header("X-Accel-Buffering", "no")
      .send(runs.events(run, Number.isSafeInteger(lastId) && lastId >= 0 ? lastId : 0));
  });
  app.post<{ Params: { id: string } }>("/api/runs/:id/cancel", async (request, reply) => {
    const run = await ownedRun(request);
    runs.cancel(run.id);
    return reply.code(204).send();
  });

  if (options.assetsDir !== false) await app.register(staticFiles, { root: options.assetsDir ?? resolve("dist") });
  return app;
}
