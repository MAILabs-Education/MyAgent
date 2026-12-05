import assert from "node:assert/strict";
import { test } from "node:test";
import { listModels, runAgent, type AgentRunInput } from "../src/agent/index.js";
import type { AgentEvent, DocumentSource } from "../src/shared/contracts.js";

const sampleSource: DocumentSource = {
  type: "document",
  id: "42",
  documentId: "draft",
  name: "draft.md",
  location: "строка 1",
  excerpt: "Видео не записано.",
};

function makeInput(overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  return {
    accessToken: "fixture-token",
    model: "fixture-model",
    history: [{ role: "user", text: "Предыдущий вопрос" }],
    prompt: "Сверь черновик с требованиями",
    web: true,
    signal: new AbortController().signal,
    searchDocuments: () => [sampleSource],
    emit: () => undefined,
    ...overrides,
  };
}

function stream(...events: unknown[]): Response {
  const data = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(data, { headers: { "content-type": "text/event-stream" } });
}

const functionCall = {
  type: "function_call",
  name: "search",
  namespace: "documents",
  call_id: "call_1",
  arguments: '{"query":"видео"}',
};

test("lists visible OAuth models in provider order", async (t) => {
  t.mock.method(globalThis, "fetch", async (target: string, init?: RequestInit) => {
    assert.equal(String(target), "https://api.openai.com/v1/models");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
    return Response.json({ models: [
      { visibility: "list", slug: "model-z", display_name: "First" },
      { visibility: "hidden", slug: "model-hidden", display_name: "Hidden" },
      { visibility: "list", slug: "model-a", display_name: "Second" },
    ] });
  });

  assert.deepEqual(await listModels("fixture-token"), [
    { slug: "model-z", displayName: "First" },
    { slug: "model-a", displayName: "Second" },
  ]);
});

test("runs a local search, passes its output back to the model, and returns verified sources", async (t) => {
  const submissions: Record<string, unknown>[] = [];
  const final = "🌐 Видео требуется [D1].";
  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    assert.equal(String(target), "https://api.openai.com/v1/responses");
    submissions.push(JSON.parse(String(init.body)));
    if (submissions.length === 1) {
      return stream({ type: "response.completed", response: { output: [functionCall] } });
    }
    return stream(
      { type: "response.web_search_call.in_progress", item_id: "web1" },
      { type: "response.web_search_call.searching", item_id: "web1" },
      { type: "response.web_search_call.completed", item_id: "web1" },
      { type: "response.output_text.delta", delta: "🌐 Видео ", item_id: "message1" },
      { type: "response.output_text.delta", delta: "требуется [D1].", item_id: "message1" },
      { type: "response.completed", response: { output: [
        { type: "web_search_call", id: "web1", status: "completed", action: { type: "search" } },
        { type: "message", id: "message1", phase: "final_answer", content: [{
          type: "output_text", text: final, annotations: [
            { type: "url_citation", url: "https://example.org/rules", title: "Rules", start_index: 2, end_index: 7 },
            { type: "url_citation", url: "javascript:alert(1)", title: "Unsafe", start_index: 2, end_index: 7 },
          ],
        }] },
      ] } },
    );
  });

  const events: AgentEvent[] = [];
  const result = await runAgent(makeInput({ emit: (event) => events.push(event) }));
  assert.equal(submissions.length, 2);
  assert.equal(submissions[0].store, false);
  assert.equal(submissions[0].stream, true);
  assert.equal(submissions[0].previous_response_id, undefined);
  assert.equal(submissions[1].previous_response_id, undefined);
  assert.match(JSON.stringify(submissions[1].input), /Предыдущий вопрос/);
  assert.match(JSON.stringify(submissions[1].input), /function_call_output.*call_1.*Видео не записано/);
  assert.deepEqual(events.map((event) => event.type), [
    "tool.started", "tool.finished", "tool.started", "tool.finished", "text.delta", "text.delta",
  ]);
  assert.equal(result.text, final);
  assert.deepEqual(result.sources.find((source) => source.type === "document"), { ...sampleSource, id: "D1" });
  const webSources = result.sources.filter((source) => source.type === "web");
  assert.equal(webSources.length, 1);
  assert.equal(final.slice(webSources[0].start, webSources[0].end), "Видео");
});

test("rejects a provider stream that closes early and never enables web search implicitly", async (t) => {
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    assert.doesNotMatch(String(init.body), /"type":"web_search"/);
    return stream({ type: "response.output_text.delta", delta: "часть", item_id: "message1" });
  });
  await assert.rejects(runAgent(makeInput({ web: false })), { code: "PROVIDER_STREAM_INTERRUPTED" });
});

test("maps plan limits and cannot mark an aborted run as complete", async (t) => {
  t.mock.method(globalThis, "fetch", async () => stream({
    type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
  }));
  await assert.rejects(runAgent(makeInput()), { code: "USAGE_LIMIT" });
  const signal = AbortSignal.abort();
  await assert.rejects(runAgent(makeInput({ signal })), { name: "AbortError" });
});

test("maps a genuine web-tool capability error without exposing provider diagnostics", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: {
    code: "subscription_sharing_unsupported_capability",
    param: "tools[1].type",
    message: "Hidden diagnostic text",
  } }, { status: 400 }));
  await assert.rejects(runAgent(makeInput()), (error: Error) => {
    assert.equal("code" in error && error.code, "WEB_SEARCH_UNAVAILABLE");
    assert.doesNotMatch(error.message, /Hidden diagnostic text/);
    return true;
  });
});

test("rejects further requests when the model asks for more than five iterations", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => stream({
    type: "response.completed", response: { output: [{ ...functionCall, call_id: `call_${++requests}` }] },
  }));
  await assert.rejects(runAgent(makeInput()), { code: "ITERATION_LIMIT" });
  assert.equal(requests, 5);
});
