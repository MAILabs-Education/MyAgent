import OpenAI from "openai";
import type { Response, ResponseInput, ResponseOutputItem, Tool } from "openai/resources/responses/responses.js";
import type { AgentEvent, ModelInfo, ToolStep } from "../shared/contracts.js";

const BASE_URL = "https://api.openai.com/v1";

export function agentError(code: string, message: string, statusCode = 502) {
  return Object.assign(new Error(message), { code, statusCode });
}

function providerError(status: number | undefined, code: string | null | undefined, param: string | null | undefined, web: boolean) {
  if (status === 429 || code === "subscription_sharing_usage_limit_exceeded") {
    return agentError("USAGE_LIMIT", "Достигнут лимит использования плана ChatGPT. Проверьте лимиты в настройках ChatGPT.", 429);
  }
  if (code === "subscription_sharing_unsupported_capability" || status === 400) {
    if (web && (param === "web_search" || param?.startsWith("tools[1]") || param?.startsWith("tools.1") || param === "tools")) {
      return agentError("WEB_SEARCH_UNAVAILABLE", "Веб-поиск недоступен для этой модели или рабочего пространства. Выберите другую модель или отключите веб-поиск.", 400);
    }
    if (code === "subscription_sharing_unsupported_capability") {
      return agentError("MODEL_CAPABILITY_UNAVAILABLE", "Выбранная модель не поддерживает запрошенный инструмент или режим. Попробуйте другую модель.", 400);
    }
  }
  if (code === "subscription_sharing_user_not_eligible" || status === 403) {
    return agentError("PLAN_UNAVAILABLE", "Этот аккаунт или рабочее пространство не разрешает такой запрос через план ChatGPT.", 403);
  }
  if (status === 401 || code === "subscription_sharing_invalid_user") {
    return agentError("PROVIDER_AUTH_REQUIRED", "OpenAI не принял авторизацию. Войдите в ChatGPT ещё раз.", 401);
  }
  if (status === 503 || code === "subscription_sharing_usage_unavailable" || code === "subscription_sharing_user_unavailable") {
    return agentError("PROVIDER_UNAVAILABLE", "Проверить доступность плана ChatGPT пока не удалось. Попробуйте позже.", 503);
  }
  return agentError("PROVIDER_ERROR", "Не удалось получить ответ от OpenAI. Попробуйте ещё раз.");
}

export async function listModels(accessToken: string): Promise<ModelInfo[]> {
  let response: globalThis.Response;
  try {
    response = await fetch(`${BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw agentError("PROVIDER_UNAVAILABLE", "Не удалось связаться с каталогом моделей ChatGPT.", 503);
  }

  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = body && typeof body === "object" && "error" in body ? body.error : undefined;
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
    throw providerError(response.status, code, undefined, false);
  }
  if (!body || typeof body !== "object" || !("models" in body) || !Array.isArray(body.models)) {
    throw agentError("PROVIDER_ERROR", "OpenAI вернул неизвестный формат каталога моделей.");
  }

  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const candidate of body.models) {
    const model: unknown = candidate;
    if (!model || typeof model !== "object" || !("visibility" in model) || model.visibility !== "list") continue;
    if (!("slug" in model) || typeof model.slug !== "string" || !model.slug || seen.has(model.slug)) continue;
    if (!("display_name" in model) || typeof model.display_name !== "string" || !model.display_name) continue;
    seen.add(model.slug);
    models.push({ slug: model.slug, displayName: model.display_name });
  }
  return models;
}

export function createClient(accessToken: string): OpenAI {
  return new OpenAI({ apiKey: accessToken, baseURL: BASE_URL, maxRetries: 0 });
}

type StreamInput = {
  client: OpenAI;
  model: string;
  history: ResponseInput;
  instructions: string;
  tools: Tool[];
  web: boolean;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
};

export async function streamModel(input: StreamInput): Promise<ResponseOutputItem[]> {
  const webSteps = new Map<string, ToolStep>();
  const commentary = new Set<string>();
  const completedItems = new Map<string, ResponseOutputItem>();
  let completed: Response | undefined;

  function startWeb(id: string) {
    if (!input.web || webSteps.has(id)) return;
    const step: ToolStep = { id, tool: "web_search", summary: "Поиск в интернете", status: "running" };
    webSteps.set(id, step);
    input.emit({ type: "tool.started", step });
  }

  function finishWeb(id: string, status: "completed" | "failed") {
    startWeb(id);
    const previous = webSteps.get(id);
    if (previous?.status !== "running") return;
    const step = { ...previous, status };
    webSteps.set(id, step);
    input.emit({ type: "tool.finished", step });
  }

  try {
    input.signal.throwIfAborted();
    const stream = await input.client.responses.create({
      model: input.model,
      input: input.history,
      instructions: input.instructions,
      tools: input.tools,
      stream: true,
      store: false,
    }, { signal: input.signal });

    for await (const event of stream) {
      input.signal.throwIfAborted();
      switch (event.type) {
        case "response.output_item.added":
          if (event.item.type === "message" && event.item.phase === "commentary") commentary.add(event.item.id);
          if (event.item.type === "web_search_call") startWeb(event.item.id);
          break;
        case "response.output_text.delta":
        case "response.refusal.delta":
          if (!commentary.has(event.item_id)) input.emit({ type: "text.delta", delta: event.delta });
          break;
        case "response.web_search_call.in_progress":
        case "response.web_search_call.searching":
          startWeb(event.item_id);
          break;
        case "response.web_search_call.completed":
          finishWeb(event.item_id, "completed");
          break;
        case "response.output_item.done":
          if (event.item.id) completedItems.set(event.item.id, event.item);
          if (event.item.type === "web_search_call") finishWeb(event.item.id, event.item.status === "completed" ? "completed" : "failed");
          break;
        case "response.completed":
          completed = event.response;
          break;
        case "response.failed":
          throw providerError(undefined, event.response.error?.code, undefined, input.web);
        case "response.incomplete":
          throw agentError("PROVIDER_STREAM_INTERRUPTED", "OpenAI вернул неполный ответ.");
        case "error":
          throw providerError(undefined, event.code, event.param, input.web);
      }
      if (completed) break;
    }
  } catch (error) {
    input.signal.throwIfAborted();
    if (error instanceof OpenAI.APIError) throw providerError(error.status, error.code, error.param, input.web);
    if (error instanceof Error && "statusCode" in error) throw error;
    throw agentError("PROVIDER_STREAM_INTERRUPTED", "Соединение с моделью прервалось. Попробуйте ещё раз.");
  } finally {
    if (!completed) {
      for (const id of webSteps.keys()) finishWeb(id, "failed");
    }
  }

  if (!completed) throw agentError("PROVIDER_STREAM_INTERRUPTED", "Соединение с моделью прервалось до завершения ответа.");

  for (const item of completed.output) {
    if (item.type === "web_search_call") finishWeb(item.id, item.status === "completed" ? "completed" : "failed");
  }
  for (const id of webSteps.keys()) finishWeb(id, "failed");

  return completed.output.map((item) => {
    const done = item.id ? completedItems.get(item.id) : undefined;
    return item.type === "reasoning" && done?.type === "reasoning" && done.encrypted_content ? done : item;
  });
}
