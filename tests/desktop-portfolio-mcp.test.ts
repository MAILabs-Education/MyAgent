import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createExtensions } from "../src/desktop/extensions/index.js";
import { createPortfolioRefresh } from "../src/desktop/worker/portfolio-refresh.js";
import { createWorkspace } from "../src/desktop/worker/workspace.js";
import { defaultCanvas, type PortfolioRefreshEvent } from "../src/shared/canvas.js";
import type { RunEvent } from "../src/shared/contracts.js";

type Snapshot = { date: string; positions: { issuer: string; security: string; valueRub: number }[] };
type Portfolio = { limitPct: number; before: Snapshot; after: Snapshot };
type Finished = Extract<RunEvent, { type: "run.finished" }>;

const limitPct = 25;

async function fixture(period: "before" | "after"): Promise<Snapshot> {
  const csv = await readFile(new URL(`./fixtures/portfolio-${period}.csv`, import.meta.url), "utf8");
  const rows = csv.trim().split(/\r?\n/u).slice(1).map(row => row.split(","));
  return { date: rows[0][0], positions: rows.map(([, issuer, security, value]) => ({ issuer, security, valueRub: Number(value) })) };
}

function alphaWeight(snapshot: Snapshot) {
  const total = snapshot.positions.reduce((sum, item) => sum + item.valueRub, 0);
  const alpha = snapshot.positions.filter(item => item.issuer === "ALPHA").reduce((sum, item) => sum + item.valueRub, 0);
  return 100 * alpha / total;
}

function call(namespace: string, name: string, args: object) {
  return { type: "function_call", namespace, name, call_id: `test_${name}`, arguments: JSON.stringify(args) };
}

function response(...output: unknown[]) {
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

test("applying an authored portfolio draft starts its approved MCP refresh without settings", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orbit-portfolio-draft-"));
  const database = join(directory, "orbit.sqlite");
  const path = join(directory, "portfolio.json");
  const audit = join(directory, "audit.ndjson");
  const extensions = createExtensions(join(directory, "extensions"));
  const owner = "demo-owner";
  const serverId = "fixture-portfolio";
  const toolName = "get_portfolio";
  const serverName = "Тестовый портфель";
  const finished = Promise.withResolvers<Finished>();
  let refreshed = Promise.withResolvers<PortfolioRefreshEvent>();
  const workspace = createWorkspace(database, {
    agentContext: (_owner, skills, signal) => extensions.agentContext(skills, signal),
    publish(_owner, { event }) { if (event.type === "run.finished") finished.resolve(event); },
  });
  const service = createPortfolioRefresh(database, {
    fetchSnapshot: (_owner, rule, signal) => extensions.readPortfolio(rule.serverId, rule.toolName, signal),
    publish(_owner, event) { if (event.updated) refreshed.resolve(event); },
  });
  t.after(async () => {
    await service.close();
    await workspace.close();
    await extensions.close();
    await rm(directory, { recursive: true, force: true });
  });
  const first = await fixture("before");
  await writeFile(path, JSON.stringify(first));
  await extensions.saveMcp({ id: serverId, name: serverName, enabled: true,
    transport: { type: "stdio", command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/portfolio-mcp.mjs", import.meta.url)), path, audit] } });
  await extensions.setMcpTool(serverId, toolName, true);
  const sources = [{ serverId, toolName, serverName }];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (!body.text) return response(call("orbit", "author_interface", {}));
    assert.deepEqual(JSON.parse(body.input.at(-1).content).portfolioSources, sources);
    return response({ type: "message", phase: "final_answer", content: [{ type: "output_text", text: JSON.stringify({
      status: "draft", summary: "Портфель с автообновлением.", operations: [{
        type: "createTab", title: "Радар портфеля", stateVersion: 1, dataKind: "portfolio",
        html: "<h1>Портфель</h1>", css: "", js: "",
        refresh: { serverId, toolName, intervalSeconds: 5, limitPct },
      }],
    }) }] });
  });
  service.activate(owner);
  const chat = workspace.create(owner);
  const { runId } = workspace.start(owner, chat.id, "fixture-token", { requestId: randomUUID(), model: "fixture-model", web: false,
    prompt: "Создай холст «Радар портфеля». Обновляй из тестового MCP каждые 5 секунд и сообщай о пересечении лимита 25%." });
  const result = await finished.promise;
  assert.equal(result.status, "completed", result.error?.message);
  const ref = workspace.get(owner, chat.id).canvasDrafts?.[runId];
  assert.ok(ref);
  const draft = workspace.canvas.preview(owner, ref.id);
  const [tab] = draft.design.tabs;
  assert.deepEqual(draft.portfolioRefresh, [{ tabId: tab.id, serverId, toolName, serverName, intervalSeconds: 5, limitPct }]);
  assert.deepEqual(service.list(owner), []);
  await assert.rejects(readFile(audit), { code: "ENOENT" });

  const readSources = (ids: ReadonlySet<string>) => extensions.portfolioSources(ids);
  await extensions.setMcpTool(serverId, toolName, false);
  await assert.rejects(service.applyDraft(owner, workspace.canvas, ref.id, readSources), /источник MCP|доступ к/i);
  assert.deepEqual(workspace.canvas.read(owner).design.tabs, []);
  assert.deepEqual(service.list(owner), []);
  await extensions.setMcpTool(serverId, toolName, true);

  const applied = await service.applyDraft(owner, workspace.canvas, ref.id, readSources);
  assert.deepEqual(applied.design.tabs, [tab]);
  const baseline = await refreshed.promise;
  assert.deepEqual(baseline.alerts, []);
  assert.equal(alphaWeight((workspace.canvas.readTabData(owner, tab.id).value as Portfolio).after), 22);
  assert.equal((await service.applyDraft(owner, workspace.canvas, ref.id, readSources)).rev, applied.rev);

  const after = await fixture("after");
  refreshed = Promise.withResolvers();
  await writeFile(path, JSON.stringify(after));
  assert.deepEqual((await refreshed.promise).alerts, [{ issuer: "ALPHA", beforePct: 22, afterPct: 28, limitPct }]);
});

test("timed Orbit runs refresh the portfolio via local MCP and detect one threshold crossing", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orbit-portfolio-mcp-"));
  const snapshotFile = join(directory, "snapshot.json");
  const auditFile = join(directory, "mcp-audit.ndjson");
  const database = join(directory, "orbit.sqlite");
  const extensions = createExtensions(join(directory, "extensions"));
  const ownerId = "synthetic-portfolio-owner";
  const tab = {
    id: randomUUID(), title: "Тестовый портфель", html: "<h1>Портфель</h1>", css: "", js: "",
    stateVersion: 1, stateDescription: "{limitPct, before, after}. Snapshots have date and positions with issuer, security, valueRub.",
  };
  let finished = Promise.withResolvers<Finished>();
  const options = {
    agentContext: (_owner: string, skills: string[] | undefined, signal: AbortSignal) => extensions.agentContext(skills, signal),
    publish(_owner: string, { event }: { event: RunEvent }) { if (event.type === "run.finished") finished.resolve(event); },
  };
  let workspace = createWorkspace(database, options);
  t.after(async () => {
    try { await workspace.close(); }
    finally {
      try { await extensions.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    }
  });

  // Only model inference is replaced. Tool discovery, stdio calls, the agent loop and storage are the production implementations.
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(String(url), "https://api.openai.com/v1/responses");
    const body = JSON.parse(String(init.body));
    const tools = body.tools.find(({ name }: { name: string }) => name === "extensions").tools as { name: string }[];
    const [portfolioTool] = tools;
    assert.match(portfolioTool.name, /^mcp_.+_get_portfolio$/u);
    const find = (name: string) => {
      const item = body.input.findLast((entry: { type?: string; call_id?: string }) =>
        entry.type === "function_call_output" && entry.call_id === `test_${name}`);
      return item && JSON.parse(item.output);
    };
    const prior = find("read");
    if (!prior) return response(call("canvas", "read", {}), call("extensions", portfolioTool.name, {}));

    const mcp = find(portfolioTool.name);
    assert.equal(mcp?.status, "success");
    const fetched = JSON.parse(mcp.output).structuredContent as Snapshot;
    assert.ok(fetched?.date, "Expected positions from the actual MCP response");
    const data: Portfolio = { limitPct, before: prior.value?.after ?? fetched, after: fetched };
    if (!find("update")) return response(call("canvas", "update", {
      expectedVersion: prior.version, valueJson: JSON.stringify(data),
    }));

    assert.deepEqual(find("update"), { status: "staged" });
    const before = alphaWeight(data.before);
    const after = alphaWeight(data.after);
    const crossing = before <= limitPct && after > limitPct;
    const text = crossing
      ? `ALPHA вырос с ${before}% до ${after}% за счёт двух бумаг эмитента и превысил лимит ${limitPct}% на ${after - limitPct} п. п.`
      : `ALPHA: ${before}% → ${after}%, лимит ${limitPct}%.`;
    return response({ type: "message", phase: "final_answer", content: [{ type: "output_text", text, annotations: [] }] });
  });

  const id = "portfolio-fixture";
  const connected = await extensions.saveMcp({
    id, name: "Synthetic portfolio", enabled: true,
    transport: { type: "stdio", command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/portfolio-mcp.mjs", import.meta.url)), snapshotFile, auditFile] },
  });
  assert.equal(connected.servers[0].connected, true, connected.servers[0].error);
  await extensions.setMcpTool(id, "get_portfolio", true);
  workspace.canvas.read(ownerId, { ...defaultCanvas, tabs: [tab] });
  const chat = workspace.create(ownerId);
  const [before, after] = await Promise.all([fixture("before"), fixture("after")]);
  const repeat = { ...after, date: "2026-12-05" };
  const snapshots = [before, after, repeat];
  const alerts = [];
  const readings = [];

  for (const [index, snapshot] of snapshots.entries()) {
    await writeFile(snapshotFile, JSON.stringify(snapshot));
    await wait(20); // External test timer. A run is completed before the next refresh is scheduled.
    finished = Promise.withResolvers();
    workspace.start(ownerId, chat.id, "fixture-token", {
      canvasTabId: tab.id, requestId: randomUUID(), model: "fixture-model", web: false,
      prompt: "Обнови портфель из MCP и объясни пересечение лимита.",
    });
    const run = await finished.promise;
    assert.equal(run.status, "completed", run.error?.message);
    assert.equal(run.canvasTabId, tab.id);
    assert.match(run.message!.tools[1].tool, /^mcp\..+_get_portfolio$/u);
    assert.deepEqual(run.message!.tools.map(step => step.status), ["completed", "completed", "completed"]);
    assert.equal(run.message!.tools[0].tool, "canvas.read");
    assert.equal(run.message!.tools[2].tool, "canvas.update");

    const state = workspace.canvas.readTabData(ownerId, tab.id);
    const expected = { limitPct, before: snapshots[Math.max(0, index - 1)], after: snapshot };
    assert.equal(state.version, index + 1);
    assert.deepEqual(state.value, expected);
    const portfolio = state.value as Portfolio;
    const from = alphaWeight(portfolio.before);
    const to = alphaWeight(portfolio.after);
    readings.push([from, to]);
    // Detect a crossing from the persisted numbers independently of the model's answer.
    if (from <= portfolio.limitPct && to > portfolio.limitPct) alerts.push({ from, to, explanation: run.message?.text });
  }
  const audit = (await readFile(auditFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(audit, snapshots.map(({ date }) => ({ date, tool: "get_portfolio" })));
  assert.deepEqual(readings, [[22, 22], [22, 28], [28, 28]]);
  assert.deepEqual(alerts, [{ from: 22, to: 28, explanation: "ALPHA вырос с 22% до 28% за счёт двух бумаг эмитента и превысил лимит 25% на 3 п. п." }]);
  assert.deepEqual(workspace.get(ownerId, chat.id).documents, []);

  await workspace.close();
  workspace = createWorkspace(database, options);
  assert.deepEqual(workspace.canvas.getTabState(ownerId, tab.id, 1),
    { version: 3, value: { limitPct, before: after, after: repeat } });
  t.diagnostic(JSON.stringify({ mcpCalls: audit.length, readings, limitPct, notifications: alerts.length, persistedAfterRestart: true }));
});
