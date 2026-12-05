import { PassThrough } from "node:stream";
import type { runAgent } from "../agent/index.js";
import type { ApiError, ChatMessage, RunEvent, ToolStep } from "../shared/contracts.js";
import type { createChatStore, RunRow } from "./store.js";

type Entry = { id: number; event: RunEvent };
type ActiveRun = {
  run: RunRow;
  controller: AbortController;
  entries: Entry[];
  subscribers: Set<(entry: Entry) => void>;
  done: Promise<void>;
};

const timeoutReason = Symbol("timeout");
const cancelledReason = Symbol("cancelled");

function failure(error: unknown): ApiError {
  const code = error && typeof error === "object" && "code" in error ? String(error.code).toLowerCase() : "";
  if (code === "subscription_sharing_usage_limit_exceeded" || code === "rate_limit_exceeded" || code === "usage_limit") {
    return { code: "usage_limit", message: "Достигнут лимит ChatGPT. Проверьте раздел использования в настройках ChatGPT." };
  }
  if (code === "subscription_sharing_usage_unavailable" || code === "plan_disabled" || code === "plan_unavailable") {
    return { code: "plan_disabled", message: "План ChatGPT недоступен для этого приложения. Проверьте доступ в настройках ChatGPT." };
  }
  if (code === "web_search_unavailable" || code === "web_unavailable") {
    return { code: "web_unavailable", message: "Веб-поиск недоступен для выбранной модели. Можно выбрать другую модель или отключить веб-поиск." };
  }
  if (code === "model_not_found" || code === "model_unavailable" || code === "model_capability_unavailable") {
    return { code: "model_unavailable", message: "Выбранная модель недоступна. Выберите другую модель из списка." };
  }
  if (code === "context_length_exceeded") {
    return { code, message: "Контекст диалога слишком большой. Начните новый диалог." };
  }
  if (code === "agent_limit" || code === "iteration_limit") {
    return { code: "iteration_limit", message: "Агент достиг предела шагов. Попробуйте уточнить запрос." };
  }
  if (code === "authentication_error" || code === "invalid_api_key" || code === "provider_auth_required" || (error && typeof error === "object" && "status" in error && error.status === 401)) {
    return { code: "auth_required", message: "Сессия ChatGPT истекла. Войдите снова и отправьте запрос." };
  }
  return { code: "response_failed", message: "Ответ прервался. Можно отправить запрос снова." };
}

function encode({ id, event }: Entry): string {
  return `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function createRunManager(store: ReturnType<typeof createChatStore>, generate: typeof runAgent) {
  const active = new Map<string, ActiveRun>();

  function start(run: RunRow, input: Omit<Parameters<typeof runAgent>[0], "signal" | "emit">) {
    const controller = new AbortController();
    const entries: Entry[] = [];
    const subscribers = new Set<(entry: Entry) => void>();
    const tools = new Map<string, ToolStep>();
    let text = "";

    function emit(event: RunEvent) {
      const entry = { id: entries.length + 1, event };
      entries.push(entry);
      for (const subscriber of subscribers) subscriber(entry);
    }

    async function execute() {
      const timer = setTimeout(() => controller.abort(timeoutReason), 120_000);
      timer.unref();
      let error: ApiError | undefined;
      const message: ChatMessage = { id: run.id, role: "assistant", text: "", sources: [], tools: [], status: "failed" };
      try {
        const answer = await generate({
          ...input,
          signal: controller.signal,
          emit: (event) => {
            if (controller.signal.aborted) return;
            if (event.type === "text.delta") text += event.delta;
            else tools.set(event.step.id, event.step);
            emit(event);
          },
        });
        controller.signal.throwIfAborted();
        Object.assign(message, answer, { status: "completed" });
      } catch (reason) {
        message.text = text;
        if (controller.signal.reason === cancelledReason) message.status = "cancelled";
        else if (controller.signal.reason === timeoutReason) {
          error = { code: "timeout", message: "Достигнуто время ожидания. Разбейте запрос на несколько шагов." };
        } else error = failure(reason);
      } finally {
        clearTimeout(timer);
      }
      message.tools = [...tools.values()].map((tool) => tool.status === "running" ? { ...tool, status: "failed" } : tool);
      try {
        store.finish(run, message, entries.length + 1, error);
      } catch {
        message.status = "failed";
        error = { code: "storage_failed", message: "Не удалось сохранить ответ в локальной истории." };
      }
      emit({ type: "run.finished", status: message.status!, message, ...(error ? { error } : {}) });
      active.delete(run.id);
    }

    emit({ type: "run.started", runId: run.id });
    const done = Promise.resolve().then(execute);
    active.set(run.id, { run, controller, entries, subscribers, done });
  }

  return {
    start,
    cancel(runId: string) {
      active.get(runId)?.controller.abort(cancelledReason);
    },
    cancelOwner(accountId: string) {
      for (const item of active.values()) {
        if (item.run.owner_id === accountId) item.controller.abort(cancelledReason);
      }
    },
    async stop() {
      const pending = [...active.values()];
      for (const item of pending) item.controller.abort(cancelledReason);
      await Promise.allSettled(pending.map((item) => item.done));
    },
    events(run: RunRow, after: number) {
      const stream = new PassThrough();
      const entry = active.get(run.id);
      if (!entry) {
        const persisted = store.getRun(run.owner_id, run.id) ?? run;
        const message = store.messages(run.chat_id).find(({ id }) => id === run.id);
        const error = persisted.error_json ? JSON.parse(persisted.error_json) as ApiError : undefined;
        const event: RunEvent = {
          type: "run.finished",
          status: persisted.status === "running" ? "failed" : persisted.status,
          ...(message ? { message } : {}),
          ...(error ? { error } : {}),
        };
        if (persisted.event_id > after || persisted.status === "running") {
          stream.end(encode({ id: Math.max(1, persisted.event_id), event }));
        } else stream.end();
        return stream;
      }
      const ping = setInterval(() => stream.write(": keepalive\n\n"), 15_000);
      ping.unref();
      function onEntry(next: Entry) {
        if (next.id > after) stream.write(encode(next));
        if (next.event.type === "run.finished") stream.end();
      }
      entry.subscribers.add(onEntry);
      stream.on("close", () => {
        clearInterval(ping);
        entry.subscribers.delete(onEntry);
      });
      for (const previous of entry.entries) onEntry(previous);
      return stream;
    },
  };
}

export { failure };
