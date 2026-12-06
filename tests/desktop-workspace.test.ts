import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { agentError } from "../src/agent/provider.js";
import { createWorkspace } from "../src/desktop/worker/workspace.js";
import { approveProjectRoot } from "../src/desktop/worker/project-files.js";
import { createChatStore } from "../src/server/store.js";
import { canvasAppearance } from "../src/shared/canvas-appearance.js";
import type { DesktopRunRequest, RunRecord } from "../src/shared/desktop.js";

const request = (prompt = "Подготовь выжимку."): DesktopRunRequest => ({
  requestId: randomUUID(), prompt, web: false, model: "fixture-model", skills: ["summary"],
});
const agentContext = async () => ({ instructions: "", tools: [] });

test("the number generator request receives the actual Orbit Paper palette", { timeout: 5000 }, async (t) => {
  const prompt = "Генератор чисел под дизайн orbit";
  const tab = {
    id: randomUUID(), title: "Генератор чисел", html: "<button>Сгенерировать</button>",
    css: "body { background:#151023; color:#f0eefa; }", js: "const next = () => Math.random();", stateVersion: 2,
  };
  const css = "body { background:var(--orbit-bg); color:var(--orbit-ink); }";
  const payloads: { instructions: string; input: { role: string; content: string }[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    payloads.push(JSON.parse(String(init.body)));
    const output = payloads.length === 1 ? [{
      type: "function_call", namespace: "orbit", name: "author_interface", call_id: "call_layout", arguments: "{}",
    }] : [{
      type: "message", phase: "final_answer", content: [{ type: "output_text", annotations: [], text: JSON.stringify({
        status: "draft", summary: "Генератор использует тему Orbit.",
        operations: [{ type: "replaceTabContent", id: tab.id, html: tab.html, css, js: tab.js, stateVersion: tab.stateVersion }],
      }) }],
    }];
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const completed = Promise.withResolvers<void>();
  const workspace = createWorkspace(":memory:", {
    agentContext, publish(_owner, record) { if (record.event.type === "run.finished") completed.resolve(); },
  });
  try {
    const owner = "owner-paper";
    workspace.canvas.read(owner, { theme: { preset: "paper" }, background: null, tabs: [tab] });
    const chat = workspace.create(owner);
    const { runId } = workspace.start(owner, chat.id, "fixture-token", request(prompt));
    await completed.promise;
    assert.equal(payloads.length, 2);
    const input = JSON.parse(payloads[1].input.at(-1)!.content);
    assert.equal(input.request, prompt);
    assert.equal(input.currentDesign.tabs[0].css, tab.css);
    assert.equal(input.currentAppearance?.colorScheme, "light");
    assert.equal(input.currentAppearance.tokens.bg, "#fcfbf7");
    assert.equal(input.currentAppearance.tokens.ink, "#1c302c");
    assert.equal(input.currentAppearance.tokens.accent, "#096554");
    assert.match(payloads[1].instructions, /var\(--orbit-bg\)/u);
    assert.match(payloads[1].instructions, /entire Orbit workspace/u);
    assert.match(payloads[1].instructions, /getEnvironment\(\)\.preview/u);
    assert.match(payloads[1].instructions, /Native JavaScript dialogs are disabled/u);
    const draftId = workspace.get(owner, chat.id).canvasDrafts?.[runId]?.id;
    assert.ok(draftId);
    assert.deepEqual(workspace.canvas.preview(owner, draftId).design.tabs[0], { ...tab, css });
    assert.deepEqual(workspace.canvas.read(owner).design.tabs[0], tab);
  } finally { await workspace.close(); }
});

test("interface authoring can finish after the ordinary chat deadline", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms).unref();
    return controller.signal;
  });
  const authoring = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    let output: unknown[] = [{
      type: "function_call", namespace: "orbit", name: "author_interface", call_id: "call_layout", arguments: "{}",
    }];
    if (body.text?.format.type === "json_object") {
      assert.ok(init.signal);
      authoring.resolve(init.signal);
      await release.promise;
      output = [{
        type: "message", phase: "final_answer", content: [{ type: "output_text", text: JSON.stringify({
          status: "draft", summary: "Черновик готов.",
          operations: [{ type: "createTab", title: "Портфель", html: "<h1>Портфель</h1>", css: "", js: "", stateVersion: 1 }],
        }) }],
      }];
    }
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const completed = Promise.withResolvers<void>();
  const workspace = createWorkspace(":memory:", {
    agentContext, publish(_owner, record) { if (record.event.type === "run.finished") completed.resolve(); },
  });
  try {
    const owner = "owner";
    const chat = workspace.create(owner);
    const { runId } = workspace.start(owner, chat.id, "fixture-token", request("Создай вкладку с портфелем"));
    const signal = await authoring.promise;
    t.mock.timers.tick(130_000);
    assert.equal(signal.aborted, false);
    release.resolve();
    await completed.promise;
    const final = workspace.events(owner, runId).at(-1)?.event;
    assert.equal(final?.type === "run.finished" && final.status, "completed");
    assert.ok(workspace.get(owner, chat.id).canvasDrafts?.[runId]);
  } finally {
    release.resolve();
    await workspace.close();
  }
});

test("the chat repairs invalid interface source once and stores an unapplied draft", { timeout: 5000 }, async (t) => {
  let completed = Promise.withResolvers<void>();
  const priorMessage = "Предыдущее личное сообщение";
  const prompt = "Добавь анимированный узор на фон и вкладку с полем для заметки.";
  const draftRequest = {
    status: "draft", summary: "В черновике фон с узором и вкладка для заметки.",
    operations: [{
      type: "setBackground",
      background: { program: 'function frame({elapsedMs}) { return { state: null, glyphs: [{ x: 0.3, y: (elapsedMs % 1000) / 1000, glyph: "+", color: "accent", size: 12 }] }; }' },
    }, {
      type: "createTab", title: "Заметка", html: '<label>Текст <input id="note"></label>', css: "input { display: block; }",
      js: 'const note = document.querySelector("#note"); note.addEventListener("change", async () => { const {version} = await window.orbitCanvas.getState(); await window.orbitCanvas.setState({value:note.value, expectedVersion:version}); });', stateVersion: 1,
    }],
  };
  const requests: { input: { role: string; content: string }[]; text?: { format: { type: string } }; tools: unknown[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_target: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const send = (output: unknown[]) => new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
    const message = (text: string) => ({
      type: "message", phase: "final_answer", content: [{ type: "output_text", text, annotations: [] }],
    });
    if (requests.length === 1) return send([message("Обычный ответ.")]);
    if (requests.length === 2) return send([{
      type: "function_call", namespace: "orbit", name: "author_interface", call_id: "call_layout", arguments: "{}",
    }]);
    const invalid = { ...draftRequest, operations: [{ ...draftRequest.operations[1], stateVersion: "1" }] };
    const repaired = { ...draftRequest, summary: `${draftRequest.summary}\n${"Можно открыть и применить после проверки. ".repeat(12)}` };
    return send([message(JSON.stringify(requests.length === 3 ? invalid : repaired))]);
  });
  const workspace = createWorkspace(":memory:", {
    agentContext, publish(_owner, record) { if (record.event.type === "run.finished") completed.resolve(); },
  });
  try {
    workspace.canvas.read("owner-a", {
      theme: { preset: "paper", colors: { surface: "#fffafa", ink: "#17212b", muted: "#465568", accent: "#214d80", onAccent: "#ffffff" } },
      background: null, tabs: [],
    });
    const chat = workspace.create("owner-a");
    workspace.start("owner-a", chat.id, "fixture-token", request(priorMessage));
    await completed.promise;
    assert.equal(requests.length, 1);
    completed = Promise.withResolvers<void>();
    const { runId } = workspace.start("owner-a", chat.id, "fixture-token", request(prompt));
    assert.equal(workspace.get("owner-a", chat.id).canvasDrafts, undefined);
    await completed.promise;
    assert.equal(workspace.get("owner-a", chat.id).activeRunId, undefined);
    assert.equal(requests.length, 4);
    assert.match(JSON.stringify(requests[1].input), /Предыдущее личное сообщение/u);
    assert.deepEqual(requests[2].text, { format: { type: "json_object" } });
    assert.deepEqual(requests[2].tools, []);
    assert.equal(requests[2].input[0].role, "developer");
    assert.match(requests[2].input[0].content, /JSON/u);
    const currentDesign = workspace.canvas.read("owner-a").design;
    const userInput = { request: prompt, currentDesign, currentAppearance: canvasAppearance(currentDesign.theme) };
    assert.equal(JSON.parse(requests[2].input[1].content).currentAppearance.tokens.accent, "#214d80");
    assert.deepEqual(requests[2].input.slice(1), [{ role: "user", content: JSON.stringify(userInput) }]);
    assert.deepEqual(requests[3].tools, []);
    assert.equal(requests[3].input[1].role, "user");
    const { validationFeedback, rejectedDraft, ...repairContext } = JSON.parse(requests[3].input[1].content);
    assert.deepEqual(repairContext, userInput);
    assert.match(validationFeedback, /operations\[0\]\.stateVersion/u);
    assert.equal(rejectedDraft.operations[0].stateVersion, "1");
    const final = workspace.events("owner-a", runId).at(-1)?.event;
    assert.equal(final?.type, "run.finished");
    assert.equal(final?.type === "run.finished" && final.status, "completed");
    const ref = workspace.get("owner-a", chat.id).canvasDrafts?.[runId];
    assert.ok(ref);
    assert.deepEqual(workspace.canvas.read("owner-a").design.tabs, []);
    assert.throws(() => workspace.canvas.preview("owner-b", ref.id), /Черновик недоступен/u);
    const preview = workspace.canvas.preview("owner-a", ref.id);
    assert.ok(preview.summary.startsWith(draftRequest.summary));
    assert.ok(preview.summary.length <= 280);
    assert.doesNotMatch(preview.summary, /\n/u);
    assert.equal(preview.design.tabs[0].title, "Заметка");
    assert.match(preview.design.tabs[0].js, /window\.orbitCanvas\.setState/u);
    assert.match(preview.design.background?.program ?? "", /function frame/u);
  } finally { await workspace.close(); }
});

for (const { name, stale, code, callCount } of [
  { name: "interface authoring never retries a stale draft", stale: true, code: "canvas_draft_stale", callCount: 1 },
  { name: "interface authoring stops after one failed repair", stale: false, code: "canvas_draft_rejected", callCount: 2 },
]) {
  test(name, { timeout: 5000 }, async (t) => {
    const completed = Promise.withResolvers<void>();
    const workspace = createWorkspace(":memory:", {
      agentContext, publish(_owner, record) { if (record.event.type === "run.finished") completed.resolve(); },
      async generate({ signal, authorInterface }) {
        await authorInterface?.(signal);
        throw new Error("Unreachable");
      },
    });
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      if (stale) workspace.canvas.change("owner-a", "reset");
      const output = [{
        type: "message", phase: "final_answer", content: [{ type: "output_text", annotations: [], text: "Invalid JSON" }],
      }];
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    try {
      const chat = workspace.create("owner-a");
      const { runId } = workspace.start("owner-a", chat.id, "fixture-token", request("Поменяй тему Orbit на тёмную"));
      await completed.promise;
      const final = workspace.events("owner-a", runId).at(-1)?.event;
      assert.equal(final?.type === "run.finished" && final.error?.code, code);
      assert.equal(fetch.mock.callCount(), callCount);
      assert.equal(workspace.get("owner-a", chat.id).canvasDrafts, undefined);
    } finally { await workspace.close(); }
  });
}

test("a run cancelled after authoring does not publish its staged interface draft", { timeout: 5000 }, async (t) => {
  const staged = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const output = [{
    type: "message", phase: "final_answer", content: [{ type: "output_text", annotations: [], text: JSON.stringify({
      status: "draft", summary: "Черновик тёмной темы.", operations: [{ type: "setTheme", theme: { preset: "graphite" } }],
    }) }],
  }];
  t.mock.method(globalThis, "fetch", async () => new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  }));
  const workspace = createWorkspace(":memory:", {
    agentContext, publish(_owner, record) { if (record.event.type === "run.finished") completed.resolve(); },
    async generate({ signal, authorInterface }) {
      const report = await authorInterface?.(signal);
      if (report?.status === "draft") staged.resolve();
      await wait(60_000, undefined, { signal });
      throw new Error("Unreachable");
    },
  });
  try {
    const chat = workspace.create("owner-a");
    const { runId } = workspace.start("owner-a", chat.id, "fixture-token", request("Поменяй тему Orbit на тёмную"));
    await staged.promise;
    workspace.cancel("owner-a", runId);
    await completed.promise;
    const final = workspace.events("owner-a", runId).at(-1)?.event;
    assert.equal(final?.type === "run.finished" && final.status, "cancelled");
    assert.equal(workspace.get("owner-a", chat.id).canvasDrafts, undefined);
    assert.equal(workspace.canvas.read("owner-a").design.theme.preset, "paper");
  } finally { await workspace.close(); }
});

test("persists owner-scoped pins and groups chats by their current folder without exposing paths", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "orbit-history-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "workspace.sqlite");
  const projectPath = join(temp, "a", "project");
  const otherPath = join(temp, "b", "project");
  await Promise.all([mkdir(projectPath, { recursive: true }), mkdir(otherPath, { recursive: true })]);
  const project = await approveProjectRoot(projectPath);
  const otherProject = await approveProjectRoot(otherPath);
  const launch = () => createWorkspace(file, { agentContext, publish: () => undefined });

  const store = launch();
  let firstId: string;
  let secondId: string;
  let folderId: string | undefined;
  try {
    const first = store.create("owner-a");
    const second = store.create("owner-a");
    const third = store.create("owner-a");
    const foreign = store.create("owner-b");
    firstId = first.id;
    secondId = second.id;
    store.changeProjectFolder("owner-a", first.id, project);
    store.changeProjectFolder("owner-a", second.id, project);
    store.changeProjectFolder("owner-a", third.id, otherProject);
    store.changeProjectFolder("owner-b", foreign.id, project);
    assert.throws(() => store.setChatPinned("owner-b", first.id, true), /Диалог не найден/);
    store.setChatPinned("owner-a", first.id, true);
    store.setChatPinned("owner-a", first.id, true);

    const history = store.list("owner-a");
    const byId = new Map(history.map((chat) => [chat.id, chat]));
    folderId = byId.get(first.id)?.project?.id;
    assert.ok(folderId);
    assert.deepEqual(byId.get(first.id), {
      id: first.id, title: first.title, updatedAt: first.updatedAt, pinned: true,
      project: { id: folderId, name: "project" },
    });
    assert.equal(byId.get(second.id)?.project?.id, folderId);
    assert.notEqual(byId.get(third.id)?.project?.id, folderId);
    assert.equal(byId.get(third.id)?.project?.name, "project");
    const foreignHistory = store.list("owner-b");
    assert.equal(foreignHistory.length, 1);
    assert.notEqual(foreignHistory[0].project?.id, folderId);
    assert.equal(foreignHistory[0].pinned, undefined);
    assert.ok(!JSON.stringify([...history, ...foreignHistory]).includes(temp));
  } finally { await store.close(); }

  const reopened = launch();
  try {
    assert.equal(reopened.list("owner-a").find((chat) => chat.id === firstId)?.pinned, true);
    assert.equal(reopened.list("owner-a").find((chat) => chat.id === secondId)?.project?.id, folderId);
    assert.throws(() => reopened.setChatPinned("owner-b", firstId, false), /Диалог не найден/);
    reopened.setChatPinned("owner-a", firstId, false);
    reopened.setChatPinned("owner-a", firstId, false);
    reopened.changeProjectFolder("owner-a", firstId);
    const cleared = reopened.list("owner-a").find((chat) => chat.id === firstId);
    assert.ok(cleared);
    assert.equal(cleared.pinned, undefined);
    assert.equal(cleared.project, undefined);
  } finally { await reopened.close(); }
});

test("persists one account's run, selected skills, source access, and contiguous events", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "orbit-runtime-test-"));
  const file = join(temp, "workspace.sqlite");
  const markdown = join(temp, "README.md");
  await writeFile(markdown, "# Orbit index\nThe verification document is local.\n");
  const sent: RunRecord[] = [];
  let started = 0;
  let receivedSkills: string[] | undefined;
  const completed = Promise.withResolvers<void>();
  const first = createWorkspace(file, {
    agentContext: async (owner, selected) => {
      assert.equal(owner, "account-a");
      receivedSkills = selected;
      return { instructions: "Show only the essential findings.", tools: [] };
    },
    publish(owner, record) {
      assert.equal(owner, "account-a");
      sent.push(record);
      if (record.event.type === "run.finished") completed.resolve();
    },
    generate: async ({ searchDocuments, emit, skillInstructions, history }) => {
      started += 1;
      assert.deepEqual(history, []);
      assert.match(skillInstructions ?? "", /essential findings/);
      const note = { id: "doc-1", tool: "documents.search", summary: "Ищу в файлах", status: "running" } as const;
      emit({ type: "tool.started", step: note });
      const sources = searchDocuments("verification");
      assert.equal(sources[0].name, "README.md");
      emit({ type: "tool.finished", step: { ...note, status: "completed" } });
      emit({ type: "text.delta", delta: "Готов" });
      emit({ type: "text.delta", delta: "о." });
      return { text: "Готово.", sources: [...sources, {
        type: "web", id: "W1", title: "Orbit", url: "https://example.org/orbit", start: 0, end: 6,
      }] };
    },
  });
  t.after(() => rm(temp, { recursive: true, force: true }));
  try {
    const chat = first.create("account-a");
    const payload = request();
    assert.deepEqual(first.list("account-b"), []);
    assert.throws(() => first.get("account-b", chat.id), /Диалог не найден/);
    await assert.rejects(first.attach("account-b", chat.id, markdown), /Диалог не найден/);
    const attached = await first.attach("account-a", chat.id, markdown);
    assert.equal(attached.name, "README.md");
    const { runId } = first.start("account-a", chat.id, "token", payload);
    assert.deepEqual(first.start("account-a", chat.id, "token", payload), { runId });
    assert.throws(() => first.start("account-a", chat.id, "token", request()), /активный ответ/);
    assert.throws(() => first.events("account-b", runId), /Запуск не найден/);
    assert.throws(() => first.cancel("account-b", runId), /Запуск не найден/);
    await completed.promise;

    assert.equal(started, 1);
    assert.deepEqual(receivedSkills, ["summary"]);
    assert.deepEqual(sent.map((entry) => entry.seq), [1, 2, 3, 4, 5]);
    assert.deepEqual(sent.map((entry) => entry.event.type), ["run.started", "tool.started", "tool.finished", "text.delta", "run.finished"]);
    assert.deepEqual(first.events("account-a", runId, 3), sent.slice(3));
    assert.equal(first.hasSource("account-a", "https://example.org/orbit"), true);
    assert.equal(first.hasSource("account-b", "https://example.org/orbit"), false);
    await first.close();

    const reopened = createWorkspace(file, { agentContext, publish: () => undefined });
    try {
      assert.deepEqual(reopened.events("account-a", runId), sent);
      const result = reopened.get("account-a", chat.id);
      assert.equal(result.activeRunId, undefined);
      assert.deepEqual(result.messages.map(({ role, text }) => [role, text]), [["user", payload.prompt], ["assistant", "Готово."]]);
      assert.equal(result.documents.length, 1);
    } finally { await reopened.close(); }
  } catch (problem) {
    await first.close().catch(() => undefined);
    throw problem;
  }
});

test("cancel interrupts an active tool and keeps the assistant's partial text", async () => {
  const finished = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  const first = createWorkspace(":memory:", {
    agentContext,
    publish(_owner, record) {
      if (record.event.type === "tool.started") running.resolve();
      if (record.event.type === "run.finished") finished.resolve();
    },
    generate: async ({ emit, signal }) => {
      emit({ type: "text.delta", delta: "Сначала проверю." });
      emit({ type: "tool.started", step: { id: "step", tool: "web_search", summary: "Поиск", status: "running" } });
      await wait(60_000, undefined, { signal });
      throw new Error("Unreachable");
    },
  });
  try {
    const chat = first.create("owner");
    const { runId } = first.start("owner", chat.id, "token", request());
    await running.promise;
    first.cancel("owner", runId);
    await finished.promise;
    const final = first.events("owner", runId).at(-1)?.event;
    assert.equal(final?.type, "run.finished");
    if (final?.type !== "run.finished") assert.fail("Cancelled run has no final event");
    assert.equal(final.status, "cancelled");
    assert.equal(final.message?.text, "Сначала проверю.");
    assert.equal(final.message?.tools[0].status, "failed");
  } finally { await first.close(); }
});

test("recovering a worker after interruption preserves partial events without rerunning", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "orbit-runtime-reopen-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "workspace.sqlite");
  const db = new DatabaseSync(file);
  const old = createChatStore(db, { persistentEvents: true });
  const chat = old.create("owner");
  const payload = request();
  const settings = { model: payload.model, web: payload.web };
  const run = old.start(chat, "owner", payload.requestId, payload.prompt, { settings });
  const appended = old.appendEvent(run, { type: "text.delta", delta: "Уже записанная часть." });
  assert.equal(appended.seq, 2);
  db.close();

  const reopened = createWorkspace(file, {
    agentContext, publish: () => undefined, generate: async () => assert.fail("A previous request must not execute twice"),
  });
  try {
    assert.equal(reopened.get("owner", chat.id).activeRunId, undefined);
    assert.deepEqual(reopened.get("owner", chat.id).retry, { runId: run.id, settings, error: {
      code: "interrupted", message: "Приложение перезапустилось во время ответа. Можно отправить запрос снова.",
    } });
    assert.deepEqual(reopened.start("owner", chat.id, "unused", payload), { runId: run.id });
    const recovered = reopened.events("owner", run.id, 2);
    assert.equal(recovered.length, 1);
    const event = recovered[0].event;
    if (event.type !== "run.finished") assert.fail("Interrupted run was not finalized");
    assert.equal(event.message?.text, "Уже записанная часть.");
    assert.equal(event.error?.code, "interrupted");
  } finally { await reopened.close(); }
});

test("cancellation finalizes even if the provider has not reacted to the signal", async () => {
  const running = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const provider = Promise.withResolvers<{ text: string; sources: [] }>();
  const workspace = createWorkspace(":memory:", {
    agentContext,
    publish(_owner, record) {
      if (record.event.type === "run.finished") done.resolve();
    },
    generate: async ({ signal }) => {
      running.resolve();
      const answer = await provider.promise;
      assert.equal(signal.aborted, true);
      return answer;
    },
  });
  try {
    const chat = workspace.create("owner");
    const { runId } = workspace.start("owner", chat.id, "token", request());
    await running.promise;
    workspace.cancel("owner", runId);
    await done.promise;
    assert.equal(workspace.get("owner", chat.id).messages.at(-1)?.status, "cancelled");
    provider.resolve({ text: "Late result", sources: [] });
    await provider.promise;
    const final = workspace.events("owner", runId).filter(({ event }) => event.type === "run.finished");
    assert.equal(final.length, 1);
    assert.equal(workspace.get("owner", chat.id).messages.at(-1)?.text, "");
  } finally { await workspace.close(); }
});

test("supports a new renderer reading already committed events after delivery failure", async () => {
  const terminal = Promise.withResolvers<RunRecord>();
  const workspace = createWorkspace(":memory:", {
    agentContext,
    publish(_owner, record) {
      if (record.event.type !== "run.finished") throw new Error("Renderer disconnected");
      terminal.resolve(record);
    },
    generate: async ({ emit }) => {
      emit({ type: "text.delta", delta: "Answer survives." });
      return { text: "Answer survives.", sources: [] };
    },
  });
  try {
    const chat = workspace.create("owner");
    const { runId } = workspace.start("owner", chat.id, "token", request());
    await terminal.promise;
    const events = workspace.events("owner", runId);
    assert.deepEqual(events.map(({ seq }) => seq), [1, 2, 3]);
    const terminalEvent = events.at(-1)?.event;
    assert.equal(terminalEvent?.type === "run.finished" && terminalEvent.status, "completed");
  } finally { await workspace.close(); }
});

test("retries the latest failed run after a restart with its original settings, keeping the partial attempt", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orbit-retry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "orbit.sqlite");
  const firstDone = Promise.withResolvers<void>();
  const first = createWorkspace(database, {
    agentContext,
    publish(_owner, record) { if (record.event.type === "run.finished") firstDone.resolve(); },
    generate: async ({ emit }) => {
      emit({ type: "text.delta", delta: "Промежуточный текст." });
      throw agentError("PROVIDER_UNAVAILABLE", "Временный сбой модели.");
    },
  });
  const settings = { model: "repro-model", web: true, skills: ["summary", "report"] };
  const payload = { ...request("Исходный запрос с исходными настройками."), ...settings };
  const problem = { code: "provider_unavailable", message: "Временный сбой модели." };
  const chat = first.create("owner");
  const other = first.create("owner");
  const original = first.start("owner", chat.id, "expired-fixture-token", payload).runId;
  try { await firstDone.promise; }
  finally { await first.close(); }

  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  let submissions = 0;
  const second = createWorkspace(database, {
    async agentContext(ownerId, selected) {
      assert.equal(ownerId, "owner");
      assert.deepEqual(selected, settings.skills);
      return { instructions: "Current skill revision", tools: [] };
    },
    publish(_owner, record) { if (record.event.type === "run.finished") completed.resolve(); },
    async generate({ accessToken, prompt, model, web, skillInstructions, history }) {
      submissions++;
      assert.equal(accessToken, "fresh-fixture-token");
      assert.equal(prompt, payload.prompt);
      assert.equal(model, settings.model);
      assert.equal(web, settings.web);
      assert.equal(skillInstructions, "Current skill revision");
      assert.deepEqual(history, []);
      ready.resolve();
      await finish.promise;
      return { text: "Повтор завершён.", sources: [] };
    },
  });
  const requestId = randomUUID();
  let retried = "";
  try {
    const saved = second.get("owner", chat.id);
    assert.deepEqual(saved.retry, { runId: original, settings, error: problem });
    assert.equal(saved.messages.at(-1)?.text, "Промежуточный текст.");
    assert.throws(() => second.retry("foreign", chat.id, original, "token", requestId), /Диалог не найден/);
    assert.throws(() => second.retry("owner", other.id, original, "token", requestId), /повтори/i);
    assert.throws(() => second.retry("owner", chat.id, original, "token", payload.requestId), /запрос.*занят|идентификатор/i);
    retried = second.retry("owner", chat.id, original, "fresh-fixture-token", requestId).runId;
    assert.notEqual(retried, original);
    assert.deepEqual(second.retry("owner", chat.id, original, "unused-token", requestId), { runId: retried });
    assert.throws(() => second.retry("owner", chat.id, retried, "token", requestId), /запрос.*занят|идентификатор/i);
    assert.throws(() => second.retry("owner", chat.id, original, "token", randomUUID()), /активн|повтори/i);
    assert.equal(second.get("owner", chat.id).retry, undefined);
    await ready.promise;
    finish.resolve();
    await completed.promise;
    assert.equal(submissions, 1);
  } finally { finish.resolve(); await second.close(); }

  const third = createWorkspace(database, { agentContext, publish: () => undefined, generate: async () => assert.fail("No extra retry should start") });
  try {
    const restored = third.get("owner", chat.id);
    assert.deepEqual(restored.messages.map(({ role, status, text }) => [role, status, text]), [
      ["user", undefined, payload.prompt], ["assistant", "failed", "Промежуточный текст."],
      ["user", undefined, payload.prompt], ["assistant", "completed", "Повтор завершён."],
    ]);
    assert.deepEqual(restored.messages.filter(({ role }) => role === "assistant").map(({ id }) => id), [original, retried]);
    assert.equal(restored.retry, undefined);
    assert.deepEqual(third.retry("owner", chat.id, original, "unused-token", requestId), { runId: retried });
    assert.throws(() => third.retry("owner", chat.id, original, "token", randomUUID()), /повтори/i);
    assert.throws(() => third.retry("owner", chat.id, retried, "token", randomUUID()), /повтори/i);
  } finally { await third.close(); }
});

test("offers a manual fallback for pre-migration history and allows only the latest cancelled run to retry", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orbit-retry-legacy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "orbit.sqlite");
  const db = new DatabaseSync(database);
  const old = createChatStore(db, { persistentEvents: true });
  const chat = old.create("owner");
  const older = old.start(chat, "owner", randomUUID(), "Старый запрос до обновления.");
  const error = { code: "legacy_failure", message: "Старая ошибка." };
  old.finish(older, { id: older.id, role: "assistant", text: "Частичный старый ответ.", sources: [], tools: [], status: "failed" }, 2, error);
  db.exec("DROP TABLE IF EXISTS desktop_run_inputs");
  db.close();

  const stopped = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  let attempts = 0;
  const workspace = createWorkspace(database, {
    agentContext,
    publish(_owner, record) {
      if (record.event.type !== "run.finished") return;
      if (record.event.status === "cancelled") stopped.resolve();
      if (record.event.status === "completed") completed.resolve();
    },
    async generate({ prompt, emit, signal }) {
      assert.equal(prompt, "Запрос перед отменой.");
      if (++attempts === 1) {
        emit({ type: "text.delta", delta: "Частичный ответ перед отменой." });
        await wait(60_000, undefined, { signal });
      }
      return { text: "Повтор отменённого запроса.", sources: [] };
    },
  });
  try {
    assert.deepEqual(workspace.get("owner", chat.id).retry, { runId: older.id, error });
    assert.throws(() => workspace.retry("owner", chat.id, older.id, "token", randomUUID()), /параметр/i);
    const settings = { model: "fixture-model", web: false, skills: [] };
    const cancelled = workspace.start("owner", chat.id, "token", { ...request("Запрос перед отменой."), ...settings }).runId;
    await wait(0);
    workspace.cancel("owner", cancelled);
    await stopped.promise;
    assert.deepEqual(workspace.get("owner", chat.id).retry, { runId: cancelled, settings });
    assert.throws(() => workspace.retry("owner", chat.id, older.id, "token", randomUUID()), /последн/i);
    workspace.retry("owner", chat.id, cancelled, "token", randomUUID());
    await completed.promise;
    assert.equal(attempts, 2);
  } finally { await workspace.close(); }
});

test("keeps local history readable when optional retry metadata is damaged", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orbit-retry-corrupt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "orbit.sqlite");
  const db = new DatabaseSync(database);
  const store = createChatStore(db, { persistentEvents: true });
  const chat = store.create("owner");
  const payload = request("Локальный исходный запрос.");
  const run = store.start(chat, "owner", payload.requestId, payload.prompt, { settings: { model: payload.model, web: false } });
  const problem = { code: "retry_fixture", message: "Локальная ошибка." };
  store.finish(run, { id: run.id, role: "assistant", text: "Часть ответа.", sources: [], tools: [], status: "failed" }, 2, problem);
  db.exec("PRAGMA ignore_check_constraints = ON");
  db.prepare("UPDATE desktop_run_inputs SET settings_json = '{invalid' WHERE run_id = ?").run(run.id);
  db.close();

  const workspace = createWorkspace(database, { agentContext, publish: () => undefined, generate: async () => assert.fail("Bad metadata must not start a run") });
  try {
    const restored = workspace.get("owner", chat.id);
    assert.deepEqual(restored.messages.map(({ text }) => text), [payload.prompt, "Часть ответа."]);
    assert.deepEqual(restored.retry, { runId: run.id, error: problem });
    assert.throws(() => workspace.retry("owner", chat.id, run.id, "unused", randomUUID()), /параметр/i);
  } finally { await workspace.close(); }
});

test("scopes the project folder to one chat and preserves and revokes its grant across restarts", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "orbit-project-workspace-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "workspace.sqlite");
  const project = join(temp, "Release notes");
  await mkdir(project);
  await writeFile(join(project, "plan.md"), "План\nПроверка среды\n");
  const folder = await approveProjectRoot(project);
  const first = createWorkspace(file, { agentContext, publish: () => undefined });
  const main = first.create("owner");
  const other = first.create("owner");
  try {
    assert.throws(() => first.changeProjectFolder("another-owner", main.id, folder), /Диалог не найден/);
    first.changeProjectFolder("owner", main.id, folder);
    assert.deepEqual(first.get("owner", main.id).projectFolder, { name: folder.name });
    assert.equal(first.get("owner", other.id).projectFolder, undefined);
  } finally { await first.close(); }

  const invoked: (string[] | undefined)[] = [];
  let terminal = Promise.withResolvers<void>();
  const reopened = createWorkspace(file, {
    agentContext,
    publish(_owner, record) { if (record.event.type === "run.finished") terminal.resolve(); },
    async generate({ projectTools, signal }) {
      invoked.push(projectTools?.map(tool => tool.name));
      if (projectTools) {
        const result = await projectTools.find(tool => tool.name === "read")!.execute({ path: "plan.md", start: 2, count: 1 }, signal);
        assert.ok("data" in result);
        assert.equal(result.source?.excerpt, "Проверка среды");
        assert.equal(result.source?.location, "строка 2");
        assert.doesNotMatch(JSON.stringify(result), /orbit-project-workspace-/);
        await writeFile(join(project, "plan.md"), "План\nПроверка пройдена\n");
        const revised = await projectTools.find(tool => tool.name === "read")!.execute({ path: "plan.md", start: 2, count: 1 }, signal);
        assert.ok("data" in revised);
        assert.equal(revised.source?.excerpt, "Проверка пройдена");
        assert.notEqual(revised.source?.documentId, result.source?.documentId);
      }
      return { text: "Готово", sources: [] };
    },
  });
  try {
    assert.deepEqual(reopened.get("owner", main.id).projectFolder, { name: folder.name });
    const active = reopened.start("owner", main.id, "unused", request());
    assert.throws(() => reopened.changeProjectFolder("owner", main.id), /Остановите ответ/);
    await terminal.promise;
    assert.equal(reopened.get("owner", main.id).messages.at(-1)?.status, "completed");
    assert.ok(reopened.events("owner", active.runId).length);
    reopened.changeProjectFolder("owner", main.id);
    assert.equal(reopened.get("owner", main.id).projectFolder, undefined);
    terminal = Promise.withResolvers<void>();
    reopened.start("owner", main.id, "unused", request());
    await terminal.promise;
    assert.deepEqual(invoked, [["list", "search", "read", "propose_edit"], undefined]);
  } finally { await reopened.close(); }
});

test("persists only finished proposals and applies them through the chat owner after a restart", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "orbit-project-edit-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const database = join(temp, "workspace.sqlite");
  const folder = join(temp, "Описания");
  const target = join(folder, "release.txt");
  await mkdir(folder);
  await writeFile(target, "План\nСтатус: черновик\n");

  let terminal = Promise.withResolvers<void>();
  const first = createWorkspace(database, {
    agentContext,
    publish(_owner, record) { if (record.event.type === "run.finished") terminal.resolve(); },
    async generate({ prompt, projectTools, signal }) {
      const tool = projectTools?.find(item => item.name === "propose_edit");
      assert.ok(tool);
      const proposal = await tool.execute({ path: "release.txt", before: "Статус: черновик", after: "Статус: готов" }, signal);
      assert.ok("data" in proposal);
      assert.equal(proposal.data.status, "awaiting_approval");
      if (prompt === "Проверка сбоя") throw new Error("Failure after preparing edit");
      return { text: "Правка готова к проверке.", sources: [] };
    },
  });
  const chat = first.create("owner");
  try {
    first.changeProjectFolder("owner", chat.id, await approveProjectRoot(folder));
    first.start("owner", chat.id, "unused", request("Проверка сбоя"));
    await terminal.promise;
    assert.equal(first.get("owner", chat.id).projectEdits, undefined);
    terminal = Promise.withResolvers<void>();
    first.start("owner", chat.id, "unused", request("Исправь статус"));
    await terminal.promise;
    assert.equal(first.get("owner", chat.id).projectEdits?.length, 1);
    assert.equal(await readFile(target, "utf8"), "План\nСтатус: черновик\n");
  } finally { await first.close(); }

  const second = createWorkspace(database, { agentContext, publish: () => undefined });
  try {
    const [draft] = second.get("owner", chat.id).projectEdits ?? [];
    assert.deepEqual(draft, { id: draft.id, path: "release.txt", before: "Статус: черновик", after: "Статус: готов", startLine: 2 });
    await assert.rejects(second.applyProjectEdit("other-owner", chat.id, draft.id), /Диалог не найден/);
    const other = second.create("owner");
    await assert.rejects(second.applyProjectEdit("owner", other.id, draft.id), /Черновик/);
    await second.applyProjectEdit("owner", chat.id, draft.id);
    assert.equal(second.get("owner", chat.id).projectEdits, undefined);
    assert.equal(await readFile(target, "utf8"), "План\nСтатус: готов\n");
    await assert.rejects(second.applyProjectEdit("owner", chat.id, draft.id), /Черновик/);
  } finally { await second.close(); }
});

test("prevents project grants from overlapping the application profile", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "orbit-profile-root-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const parent = join(temp, "AppData");
  const profile = join(parent, "Orbit");
  const inside = join(profile, "preferences");
  const project = join(temp, "my-project");
  await Promise.all([mkdir(inside, { recursive: true }), mkdir(project)]);
  const profilePath = (await approveProjectRoot(profile)).path;
  const workspace = createWorkspace(":memory:", { agentContext, publish: () => undefined, profilePath });
  try {
    const chat = workspace.create("owner");
    for (const path of [parent, profile, inside]) {
      const grant = await approveProjectRoot(path);
      assert.throws(() => workspace.changeProjectFolder("owner", chat.id, grant), /вне хранилища Orbit/);
    }
    const approved = await approveProjectRoot(project);
    workspace.changeProjectFolder("owner", chat.id, approved);
    assert.deepEqual(workspace.get("owner", chat.id).projectFolder, { name: approved.name });
  } finally { await workspace.close(); }
});
