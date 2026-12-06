import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { AgentRunInput } from "../src/agent/index.js";
import { createWorkspace } from "../src/desktop/worker/workspace.js";
import { defaultCanvas } from "../src/shared/canvas.js";
import type { RunEvent } from "../src/shared/contracts.js";

const owner = "portfolio-owner";
const tab = {
  id: randomUUID(), title: "Радар портфеля", html: "<h1>Портфель</h1>", css: "", js: "",
  stateVersion: 1, stateDescription: "{limitPct, before, after}. Each snapshot has date and positions with issuer, security and valueRub.",
};
const request = (canvasTabId?: string) => ({
  requestId: randomUUID(), model: "fixture-model", web: false, prompt: "Обнови портфель по двум CSV и объясни превышение.",
  ...(canvasTabId ? { canvasTabId } : {}),
});
const agentContext = async () => ({ instructions: "", tools: [] });
const filename = (period: string) => `portfolio-${period}.csv`;
const fixture = (period: string) => resolve("tests/fixtures", filename(period));

function snapshot(period: string) {
  const rows = readFileSync(fixture(period), "utf8").trim().split(/\r?\n/u).slice(1).map(row => row.split(","));
  return { date: rows[0][0], positions: rows.map(([, issuer, security, rub]) => ({ issuer, security, valueRub: Number(rub) })) };
}

function result(output: unknown[]) {
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function call(namespace: string, name: string, id: string, args: object) {
  return { type: "function_call", namespace, name, call_id: id, arguments: JSON.stringify(args) };
}

function answer(text: string) {
  return result([{ type: "message", phase: "final_answer", content: [{ type: "output_text", text, annotations: [] }] }]);
}

test("the default chat finds both owned canvases and reads or updates them without a selector", { timeout: 5000 }, async (t) => {
  const notes = { ...tab, id: randomUUID(), title: "Заметки", html: "<article>Заметки</article>",
    css: "article { color: inherit; }", js: "window.onload = () => {};" };
  const foreign = { ...tab, id: randomUUID(), title: "Чужой холст" };
  const status = { ...tab, id: randomUUID(), title: "Статус", nativeComponent: "status" as const };
  const portfolioState = { balance: 100_000 };
  const notesState = { note: "Сверить итог" };
  const updatedNotes = { note: "Итог сверен" };
  const terminal = Promise.withResolvers<Extract<RunEvent, { type: "run.finished" }>>();
  const workspace = createWorkspace(":memory:", {
    agentContext, publish(_owner, { event }) { if (event.type === "run.finished") terminal.resolve(event); },
  });
  let turn = 0;
  let advertisedTools: string[] = [];
  let outputs: Record<string, unknown> = {};
  let stagedNotes: unknown;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    outputs = Object.fromEntries(body.input.filter((item: { type?: string }) => item.type === "function_call_output")
      .map((item: { call_id: string; output: string }) => [item.call_id, JSON.parse(item.output)]));
    switch (++turn) {
      case 1:
        advertisedTools = body.tools.find(({ name }: { name: string }) => name === "canvas")?.tools
          .map(({ name }: { name: string }) => name) ?? [];
        return advertisedTools.includes("list") ? result([call("canvas", "list", "list", {})]) : answer("Модель не увидела список холстов.");
      case 2:
        return result([
          call("canvas", "read", "portfolio", { tabId: tab.id, includeSource: false }),
          call("canvas", "read", "notes", { tabId: notes.id, includeSource: true }),
          call("canvas", "read", "foreign", { tabId: foreign.id, includeSource: true }),
        ]);
      case 3:
        return result([call("canvas", "update", "write", { tabId: notes.id, expectedVersion: 1, valueJson: JSON.stringify(updatedNotes) })]);
      default:
        stagedNotes = workspace.canvas.getTabState(owner, notes.id, 1);
        return answer("Сравнил данные и обновил заметку.");
    }
  });
  try {
    workspace.canvas.read(owner, { ...defaultCanvas, tabs: [tab, notes, status] });
    workspace.canvas.read("different-owner", { ...defaultCanvas, tabs: [foreign] });
    workspace.canvas.setTabState(owner, tab.id, 1, 0, portfolioState);
    workspace.canvas.setTabState(owner, notes.id, 1, 0, notesState);
    workspace.canvas.setTabState("different-owner", foreign.id, 1, 0, { private: "Чужие данные" });
    const chat = workspace.create(owner);
    workspace.start(owner, chat.id, "fixture-token", { ...request(), prompt: "Сравни «Радар портфеля» и «Заметки». Обнови заметку после сверки." });

    const finished = await terminal.promise;
    assert.ok(advertisedTools.includes("list"), "В обычном чате доступна команда canvas.list");
    assert.equal(finished.status, "completed");
    assert.equal(finished.canvasTabId, notes.id);
    const listed = outputs.list as { tabs: { id: string; title: string }[] };
    assert.deepEqual(listed.tabs.map(({ id, title }) => ({ id, title })), [tab, notes].map(({ id, title }) => ({ id, title })));
    assert.deepEqual(outputs.portfolio, { title: tab.title, stateVersion: 1, stateDescription: tab.stateDescription, value: portfolioState, version: 1 });
    assert.deepEqual(outputs.notes, { title: notes.title, stateVersion: 1, stateDescription: notes.stateDescription, value: notesState, version: 1,
      source: { html: notes.html, css: notes.css, js: notes.js } });
    assert.match((outputs.foreign as { error: string }).error, /недоступ|не найд/i);
    assert.deepEqual(outputs.write, { status: "staged" });
    assert.deepEqual(stagedNotes, { value: notesState, version: 1 });
    assert.deepEqual(workspace.canvas.getTabState(owner, notes.id, 1), { value: updatedNotes, version: 2 });
    assert.deepEqual(workspace.canvas.getTabState(owner, tab.id, 1), { value: portfolioState, version: 1 });
  } finally { await workspace.close(); }
});

test("the chat reads two attached CSVs, commits the selected tab and reads it from a new chat", { timeout: 5000 }, async (t) => {
  const before = snapshot("before");
  const after = snapshot("after");
  const data = { limitPct: 25, before, after };
  const initial = { limitPct: 25 };
  let terminal = Promise.withResolvers<Extract<RunEvent, { type: "run.finished" }>>();
  const workspace = createWorkspace(":memory:", {
    agentContext, publish(_owner, { event }) { if (event.type === "run.finished") terminal.resolve(event); },
  });
  let turn = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const output = (id: string) => JSON.parse(body.input.findLast((item: { call_id?: string; type?: string }) =>
      item.call_id === id && item.type === "function_call_output").output);
    switch (++turn) {
      case 1:
        assert.ok(body.tools.some(({ name }: { name: string }) => name === "canvas"));
        assert.match(body.instructions, /portfolio-before\.csv.*portfolio-after\.csv/u);
        return result([
          call("canvas", "read", "canvas_read", {}),
          call("documents", "read", "before", { name: filename("before"), startLine: 1 }),
          call("documents", "read", "after", { name: filename("after"), startLine: 1 }),
        ]);
      case 2:
        assert.deepEqual(output("canvas_read"), { value: initial, version: 1, title: tab.title, stateVersion: 1,
          stateDescription: tab.stateDescription });
        for (const period of ["before", "after"]) {
          assert.equal(output(period).source.name, filename(period));
          assert.equal(output(period).source.excerpt, readFileSync(fixture(period), "utf8").trimEnd());
          assert.equal(output(period).nextLine, null);
        }
        return result([call("canvas", "update", "write", { expectedVersion: 1, valueJson: JSON.stringify(data) })]);
      case 3:
        assert.deepEqual(output("write"), { status: "staged" });
        assert.deepEqual(workspace.canvas.getTabState(owner, tab.id, 1), { value: initial, version: 1 });
        return answer("ALPHA: 22% [D1] → 28% [D2]. Лимит 25% превышен на 3 п. п.");
      case 4:
        return result([call("canvas", "read", "fresh_read", {})]);
      case 5:
        assert.deepEqual(output("fresh_read").value, data);
        assert.equal(output("fresh_read").version, 2);
        return answer("Прочитал сохранённый результат.");
      default:
        assert.ok(!body.tools.some(({ name }: { name: string }) => name === "canvas"));
        return answer("Обычный ответ без выбранной вкладки.");
    }
  });
  try {
    workspace.canvas.read(owner, { ...defaultCanvas, tabs: [tab] });
    workspace.canvas.setTabState(owner, tab.id, 1, 0, initial);
    const chat = workspace.create(owner);
    for (const period of ["before", "after"]) await workspace.attach(owner, chat.id, fixture(period));
    workspace.start(owner, chat.id, "fixture-token", request(tab.id));
    const saved = await terminal.promise;
    assert.equal(saved.status, "completed");
    assert.equal(saved.canvasTabId, tab.id);
    assert.deepEqual(saved.message?.tools.map(step => step.tool), ["canvas.read", "documents.read", "documents.read", "canvas.update"]);
    assert.deepEqual(saved.message?.sources.map(source => source.type === "document" ? source.name : null),
      [filename("before"), filename("after")]);
    assert.deepEqual(workspace.canvas.getTabState(owner, tab.id, 1), { value: data, version: 2 });
    assert.deepEqual(workspace.canvas.read(owner).design.tabs, [tab]);

    terminal = Promise.withResolvers();
    workspace.start(owner, workspace.create(owner).id, "fixture-token", request(tab.id));
    assert.equal((await terminal.promise).canvasTabId, undefined);
    assert.equal(workspace.canvas.getTabState(owner, tab.id, 1).version, 2);

    terminal = Promise.withResolvers();
    const otherOwner = "other-owner";
    const otherChat = workspace.create(otherOwner);
    assert.throws(() => workspace.start(otherOwner, otherChat.id, "fixture-token", request(tab.id)), /вкладка недоступна/iu);
    workspace.start(otherOwner, otherChat.id, "fixture-token", request());
    assert.equal((await terminal.promise).status, "completed");
  } finally { await workspace.close(); }
});

for (const reason of ["cancel", "conflict"] as const) {
  test(`staged canvas data is discarded on ${reason}`, { timeout: 5000 }, async () => {
    const staged = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<Extract<RunEvent, { type: "run.finished" }>>();
    const generate = async ({ canvasData }: AgentRunInput) => {
      assert.ok(canvasData);
      assert.throws(() => canvasData.update(0, { changed: true }), /Сначала прочитайте/u);
      const { version } = canvasData.read();
      assert.throws(() => canvasData.update(version, "x".repeat(65_536)), /64 КиБ/u);
      canvasData.update(version, { staged: true });
      staged.resolve();
      await resume.promise;
      return { text: "Готово.", sources: [] };
    };
    const workspace = createWorkspace(":memory:", { agentContext, generate,
      publish(_owner, { event }) { if (event.type === "run.finished") completed.resolve(event); } });
    try {
      workspace.canvas.read(owner, { ...defaultCanvas, tabs: [tab] });
      const chat = workspace.create(owner);
      const { runId } = workspace.start(owner, chat.id, "fixture-token", request(tab.id));
      await staged.promise;
      assert.deepEqual(workspace.canvas.getTabState(owner, tab.id, 1), { value: null, version: 0 });
      if (reason === "conflict") workspace.canvas.setTabState(owner, tab.id, 1, 0, { manual: true });
      else workspace.cancel(owner, runId);
      resume.resolve();
      const result = await completed.promise;
      assert.equal(result.status, reason === "cancel" ? "cancelled" : "failed");
      assert.equal(result.canvasTabId, undefined);
      assert.equal(result.error?.code, reason === "conflict" ? "canvas_data_conflict" : undefined);
      assert.equal(workspace.get(owner, chat.id).activeRunId, undefined);
      assert.equal(workspace.get(owner, chat.id).retry?.settings?.canvasTabId, tab.id);
      assert.deepEqual(workspace.canvas.getTabState(owner, tab.id, 1),
        reason === "conflict" ? { value: { manual: true }, version: 1 } : { value: null, version: 0 });
    } finally { resume.resolve(); await workspace.close(); }
  });
}

test("a canvas grant and its retry cannot read a newer incompatible data format", { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<Extract<RunEvent, { type: "run.finished" }>>();
  const generate = async ({ canvasData }: AgentRunInput) => {
    assert.ok(canvasData);
    entered.resolve();
    await resume.promise;
    assert.throws(() => canvasData.read(), /Формат данных вкладки изменился/u);
    throw new Error("Cannot finish an update for a changed canvas.");
  };
  const workspace = createWorkspace(":memory:", { agentContext, generate,
    publish(_owner, { event }) { if (event.type === "run.finished") completed.resolve(event); } });
  try {
    workspace.canvas.read(owner, { ...defaultCanvas, tabs: [tab] });
    const chat = workspace.create(owner);
    const { runId } = workspace.start(owner, chat.id, "fixture-token", request(tab.id));
    await entered.promise;
    const draft = workspace.canvas.prepare(owner, 0, [{
      type: "replaceTabContent", id: tab.id, stateVersion: 2, html: tab.html, css: tab.css, js: tab.js,
    }], "Новая схема");
    workspace.canvas.commitLocalDraft(owner, draft);
    workspace.canvas.apply(owner, draft.id);
    workspace.canvas.setTabState(owner, tab.id, 2, 0, { newShape: true });
    resume.resolve();
    assert.equal((await completed.promise).status, "failed");
    assert.equal(workspace.get(owner, chat.id).retry?.settings?.canvasStateVersion, 1);
    assert.throws(() => workspace.retry(owner, chat.id, runId, "fixture-token", randomUUID()), /Формат данных вкладки изменился/u);
    assert.deepEqual(workspace.canvas.getTabState(owner, tab.id, 2), { value: { newShape: true }, version: 1 });
  } finally { resume.resolve(); await workspace.close(); }
});
