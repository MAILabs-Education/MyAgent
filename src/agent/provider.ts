import OpenAI from "openai";
import type { Response, ResponseInput, ResponseOutputItem, ResponseTextConfig, Tool } from "openai/resources/responses/responses.js";
import type { AgentEvent, ModelInfo, ToolStep } from "../shared/contracts.js";

const BASE_URL = "https://api.openai.com/v1";

export class AgentProviderError extends Error {
  constructor(message: string, readonly code: string, readonly statusCode: number) { super(message); }
}

export function agentError(code: string, message: string, statusCode = 502) {
  return new AgentProviderError(message, code, statusCode);
}

function classifyProviderError(status: number | undefined, code: string | null | undefined, param: string | null | undefined, web: boolean) {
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
  if (code === "model_not_found" || status === 404) {
    return agentError("MODEL_UNAVAILABLE", "OpenAI не нашёл выбранную модель. Выберите другую модель из каталога.", 404);
  }
  if (code === "context_length_exceeded") {
    return agentError("CONTEXT_LENGTH_EXCEEDED", "Контекст запроса превышает предел модели. Сократите запрос или начните новый диалог.", 400);
  }
  if (status === 400 || status === 422) {
    return agentError("PROVIDER_REQUEST_INVALID", "OpenAI не принял формат запроса Orbit.", status);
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

function providerError(status: number | undefined, code: string | null | undefined, param: string | null | undefined, web: boolean) {
  const classified = classifyProviderError(status, code, param, web);
  const safeCode = code && /^(?:subscription_sharing_[a-z0-9_]{1,60}|model_not_found|invalid_request_error|invalid_api_key|invalid_value|unsupported_value|unknown_parameter|invalid_type|rate_limit_exceeded|context_length_exceeded|server_error|authentication_error|permission_denied|service_unavailable)$/.test(code) ? code : undefined;
  const safeParam = param && /^(?:(?:tools|input|model|store|stream|instructions|include|reasoning|text)(?:\[[0-9]{1,3}\]|\.[a-z_]{1,36}|\.[0-9]{1,3}){0,7}|web_search)$/.test(param) ? param : undefined;
  const safeStatus = typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
  const diagnostic = [safeStatus && `HTTP ${safeStatus}`, safeCode, safeParam].filter(Boolean).join(" · ");
  if (diagnostic) classified.message += ` (OpenAI: ${diagnostic})`;
  return classified;
}

function connectionError(error: Error) {
  const direct = error.cause;
  const cause = direct instanceof Error ? direct.cause ?? direct : direct;
  const code = cause && typeof cause === "object" && "code" in cause ? String(cause.code) : "";
  const safe = /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)$/.test(code);
  return agentError("PROVIDER_CONNECTION_FAILED", "Не удалось подключиться к OpenAI." + (safe ? ` (${code})` : ""), 503);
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
  textFormat?: ResponseTextConfig["format"];
  reasoningEffort?: "low";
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
      ...(input.textFormat ? { text: { format: input.textFormat } } : {}),
      ...(input.reasoningEffort ? { reasoning: { effort: input.reasoningEffort } } : {}),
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
    if (error instanceof OpenAI.APIConnectionError) throw connectionError(error);
    if (error instanceof OpenAI.APIError) throw providerError(error.status, error.code, error.param, input.web);
    if (error instanceof Error && "statusCode" in error) throw error;
    throw agentError("PROVIDER_STREAM_INTERRUPTED", "Соединение с моделью прервалось. Попробуйте ещё раз.");
  } finally {
    if (!completed) {
      for (const id of webSteps.keys()) finishWeb(id, "failed");
    }
  }

  if (!completed) throw agentError("PROVIDER_STREAM_INTERRUPTED", "Соединение с моделью прервалось до завершения ответа.");

  // A sparse terminal event can omit items that were emitted in full in output_item.done.
  const finalItems = completed.output.length ? completed.output : [...completedItems.values()];
  for (const item of finalItems) {
    if (item.type === "web_search_call") finishWeb(item.id, item.status === "completed" ? "completed" : "failed");
  }
  for (const id of webSteps.keys()) finishWeb(id, "failed");

  return finalItems.map((item) => {
    const done = item.id ? completedItems.get(item.id) : undefined;
    return item.type === "reasoning" && done?.type === "reasoning" && done.encrypted_content ? done : item;
  });
}
