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

const authorInterfaceCall = {
  type: "function_call", namespace: "orbit", name: "author_interface", call_id: "call_layout", arguments: "{}",
};

test("Orbit can author a draft as the sole tool of the first response", async (t) => {
  const events: AgentEvent[] = [];
  let submissions = 0;
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    submissions++;
    const body = JSON.parse(String(init.body));
    const tool = body.tools.find(({ name }: { name: string }) => name === "orbit").tools[0];
    assert.deepEqual(tool.parameters, { type: "object", properties: {}, required: [], additionalProperties: false });
    return stream({ type: "response.completed", response: { output: [authorInterfaceCall] } });
  });
  const result = await runAgent(makeInput({
    prompt: "Поменяй тему Orbit", web: false, emit: (event) => events.push(event),
    authorInterface: t.mock.fn(async () => ({ status: "draft", summary: "Черновик темы готов к предпросмотру." } as const)),
  }));
  assert.equal(submissions, 1);
  assert.equal(result.text, "Черновик темы готов к предпросмотру.");
  assert.deepEqual(result.sources, []);
  assert.deepEqual(events.map((event) => event.type), ["tool.started", "tool.finished", "text.delta"]);
  assert.ok(events[1].type === "tool.finished" && events[1].step.tool === "orbit.author_interface");
});

test("Orbit blocks mixed and late interface calls following retrieval", async (t) => {
  const responses = [[functionCall, authorInterfaceCall], [authorInterfaceCall], [{
    type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Черновик проверен.", annotations: [] }],
  }]];
  let submissions = 0;
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    const output = responses[submissions];
    assert.ok(output);
    if (submissions++) {
      assert.doesNotMatch(JSON.stringify(JSON.parse(String(init.body)).tools), /"name":"orbit"/u);
      assert.match(String(init.body), /sole tool of the first response/u);
    }
    return stream({ type: "response.completed", response: { output } });
  });
  const authorInterface = t.mock.fn(async () => ({ status: "draft", summary: "Unreachable" } as const));
  const result = await runAgent(makeInput({ authorInterface }));
  assert.equal(result.text, "Черновик проверен.");
  assert.equal(submissions, 3);
  assert.equal(authorInterface.mock.callCount(), 0);
});

test("Orbit blocks interface authoring when hosted search has started in the same response", async (t) => {
  let submissions = 0;
  t.mock.method(globalThis, "fetch", async () => ++submissions === 1 ? stream(
    { type: "response.web_search_call.in_progress", item_id: "search_1" },
    { type: "response.completed", response: { output: [authorInterfaceCall] } },
  ) : stream({ type: "response.completed", response: { output: [{
    type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Поиск завершён.", annotations: [] }],
  }] } }));
  const authorInterface = t.mock.fn(async () => ({ status: "draft", summary: "Unreachable" } as const));
  assert.equal((await runAgent(makeInput({ authorInterface }))).text, "Поиск завершён.");
  assert.equal(authorInterface.mock.callCount(), 0);
});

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

test("uses a completed message item when the terminal event omits its output", async (t) => {
  t.mock.method(globalThis, "fetch", async () => stream(
    { type: "response.output_item.done", item: {
      type: "message", id: "msg_1", status: "completed", phase: "final_answer",
      content: [{ type: "output_text", text: "Complete answer", annotations: [] }],
    } },
    { type: "response.completed", response: { output: [] } },
  ));

  assert.equal((await runAgent(makeInput({ web: false }))).text, "Complete answer");
});

test("resumes after a completed hosted search without a final message", async (t) => {
  const submissions: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    submissions.push(JSON.parse(String(init.body)));
    if (submissions.length === 1) return stream({ type: "response.completed", response: { output: [{
      type: "web_search_call", id: "web_1", status: "completed", action: { type: "search", query: "Orbit" },
    }] } });

    return stream({ type: "response.completed", response: { output: [{
      type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Orbit", annotations: [] }],
    }] } });
  });

  const events: AgentEvent[] = [];
  const result = await runAgent(makeInput({ emit: (event) => events.push(event) }));
  assert.equal(result.text, "Orbit");
  assert.equal(submissions.length, 2);
  assert.match(JSON.stringify(submissions[1].input), /web_search_call.*web_1/);
  assert.deepEqual(events.map((event) => event.type), ["tool.started", "tool.finished"]);
});

test("describes a commentary-only output without disclosing its text", async (t) => {
  t.mock.method(globalThis, "fetch", async () => stream({ type: "response.completed", response: { output: [{
    type: "message", phase: "commentary", status: "completed",
    content: [{ type: "output_text", text: "Do not surface: private commentary", annotations: [] }],
  }] } }));

  await assert.rejects(runAgent(makeInput()), (error: Error) => {
    assert.equal("code" in error && error.code, "EMPTY_RESPONSE");
    assert.match(error.message, /message\/completed\/commentary\/output_text/);
    assert.doesNotMatch(error.message, /private commentary/);
    return true;
  });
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

test("journals a workspace read and retains only citations backed by its returned excerpt", async (t) => {
  const submissions: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    submissions.push(JSON.parse(String(init.body)));
    if (submissions.length === 1) return stream({ type: "response.completed", response: { output: [{
      type: "function_call", namespace: "workspace", name: "read", call_id: "call_read", arguments: '{"path":"release/notes.md"}',
    }] } });
    return stream({ type: "response.completed", response: { output: [{
      type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Релиз во вторник [D1]. [D99]", annotations: [] }],
    }] } });
  });
  const events: AgentEvent[] = [];
  const source = { type: "document" as const, documentId: "workspace:release/notes.md", name: "release/notes.md", location: "строка 7", excerpt: "Релиз во вторник" };
  const result = await runAgent(makeInput({ web: false, emit: event => events.push(event), projectTools: [{
    name: "read", description: "Read lines", schema: {},
    async execute(args) {
      assert.deepEqual(args, { path: "release/notes.md" });
      return { data: { path: source.name, text: source.excerpt }, source };
    },
  }] }));
  assert.match(JSON.stringify(submissions[0].tools), /"name":"workspace"/);
  assert.match(JSON.stringify(submissions[1].input), /function_call_output.*call_read.*Релиз во вторник.*D1/);
  assert.deepEqual(events.map(event => event.type === "text.delta" ? event.type : [event.type, event.step.tool]), [
    ["tool.started", "workspace.read"], ["tool.finished", "workspace.read"],
  ]);
  assert.deepEqual(result.sources, [{ ...source, id: "D1" }]);
});

test("does not expose workspace tools without a folder grant", async (t) => {
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    assert.doesNotMatch(String(init.body), /"name":"workspace"/);
    return stream({ type: "response.completed", response: { output: [{
      type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Ответ", annotations: [] }],
    }] } });
  });
  assert.equal((await runAgent(makeInput({ web: false }))).text, "Ответ");
});

test("uses a registered extension and returns its real result to the model", async (t) => {
  const submitted: Record<string, unknown>[] = [];
  let called = 0;
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    submitted.push(JSON.parse(String(init.body)));
    if (submitted.length === 1) {
      return stream({ type: "response.completed", response: { output: [{
        type: "function_call", namespace: "extensions", name: "mcp_notes_find",
        call_id: "call_mcp", arguments: '{"query":"index"}',
      }] } });
    }
    return stream({ type: "response.completed", response: { output: [{
      type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Index found", annotations: [] }],
    }] } });
  });

  const events: AgentEvent[] = [];
  const result = await runAgent(makeInput({
    web: false,
    skillInstructions: "Always summarize the exact title.",
    externalTools: [{
      name: "mcp_notes_find",
      description: "Search the connected index",
      schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      execute: async (args, signal) => {
        signal.throwIfAborted();
        assert.deepEqual(args, { query: "index" });
        called += 1;
        return '{"title":"Orbit index"}';
      },
    }],
    emit: (event) => events.push(event),
  }));
  assert.equal(called, 1);
  assert.match(JSON.stringify(submitted[0].tools), /mcp_notes_find/);
  assert.match(String(submitted[0].instructions), /summarize the exact title/);
  assert.match(JSON.stringify(submitted[1].input), /Orbit index/);
  assert.equal(result.text, "Index found");
  assert.deepEqual(events.map((event) => event.type === "text.delta" ? null : [event.step.tool, event.step.status]), [
    ["mcp.notes_find", "running"], ["mcp.notes_find", "completed"],
  ]);
});

test("does not execute malformed extension arguments", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => ++requests === 1
    ? stream({ type: "response.completed", response: { output: [{
      type: "function_call", namespace: "extensions", name: "skills_read", call_id: "call_skill", arguments: "[]",
    }] } })
    : stream({ type: "response.completed", response: { output: [{
      type: "message", phase: "final_answer", content: [{ type: "output_text", text: "No result", annotations: [] }],
    }] } }));
  await runAgent(makeInput({
    web: false,
    externalTools: [{
      name: "skills_read", description: "Read a skill", schema: { type: "object" },
      execute: async () => assert.fail("Malformed inputs must be rejected before invocation"),
    }],
  }));
  assert.equal(requests, 2);
});
