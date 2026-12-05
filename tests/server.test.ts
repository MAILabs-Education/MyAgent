import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { buildApp } from "../src/server/app.js";
import type { ChatDetail, RunEvent } from "../src/shared/contracts.js";

async function setup(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), "orbit-test-"));
  await mkdir(join(parent, "data"));
  const app = await buildApp({
    dataDir: join(parent, "data"),
    assetsDir: false,
    installAuth: async () => ({
      requireAccount: async (request) => ({ id: String(request.headers["x-test-account"] ?? "local-test"), accessToken: "test-token" }),
    }),
    models: async () => [{ slug: "test", displayName: "Test" }],
    generate: async ({ prompt, searchDocuments, emit, signal }) => {
      if (prompt === "Wait") {
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      const sources = searchDocuments("checklist");
      emit({ type: "text.delta", delta: "Answer" });
      return { text: "Answer [D1]", sources };
    },
  });
  t.after(async () => {
    await app.close();
    await rm(parent, { recursive: true, force: true });
  });
  const headers = { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" };
  return { app, headers };
}

function eventData(body: string): RunEvent[] {
  return body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
}

test("rejects foreign origins, invalid prompts, and unsupported uploads", async (t) => {
  const { app, headers } = await setup(t);
  const foreign = await app.inject({ method: "POST", url: "/api/chats", headers: { ...headers, origin: "https://example.com" } });
  assert.equal(foreign.statusCode, 403);
  const created = await app.inject({ method: "POST", url: "/api/chats", headers });
  const chat = created.json<ChatDetail>();
  const invalid = await app.inject({
    method: "POST", url: `/api/chats/${chat.id}/runs`, headers,
    payload: { requestId: randomUUID(), prompt: " ", model: "test", web: false },
  });
  assert.equal(invalid.statusCode, 400);
  const invalidUpload = await app.inject({
    method: "POST", url: `/api/chats/${chat.id}/documents`,
    headers: { ...headers, "content-type": "multipart/form-data; boundary=orbit" },
    payload: "--orbit\r\nContent-Disposition: form-data; name=\"file\"; filename=\"file.exe\"\r\n\r\ninvalid\r\n--orbit--\r\n",
  });
  assert.equal(invalidUpload.statusCode, 415);
});

test("persists one result per request and replays completed SSE", async (t) => {
  const { app, headers } = await setup(t);
  const { id } = (await app.inject({ method: "POST", url: "/api/chats", headers })).json<ChatDetail>();
  const upload = await app.inject({
    method: "POST", url: `/api/chats/${id}/documents`,
    headers: { ...headers, "content-type": "multipart/form-data; boundary=orbit" },
    payload: "--orbit\r\nContent-Disposition: form-data; name=\"file\"; filename=\"checklist.md\"\r\n\r\nA real checklist\r\n--orbit--\r\n",
  });
  assert.equal(upload.statusCode, 201);
  const request = { method: "POST" as const, url: `/api/chats/${id}/runs`, headers, payload: { requestId: randomUUID(), prompt: "Check it", model: "test", web: false } };
  const first = await app.inject(request);
  assert.equal(first.statusCode, 202);
  const { runId } = first.json<{ runId: string }>();
  assert.deepEqual((await app.inject(request)).json(), { runId });
  const replay = await app.inject({ method: "GET", headers, url: `/api/runs/${runId}/events` });
  const events = eventData(replay.body);
  assert.equal(events.at(-1)?.type, "run.finished");
  const detail = (await app.inject({ method: "GET", headers, url: `/api/chats/${id}` })).json<ChatDetail>();
  assert.equal(detail.messages.length, 2);
  assert.equal(detail.messages[1].sources[0]?.type, "document");
});

test("cancels the active run and permits a later turn", async (t) => {
  const { app, headers } = await setup(t);
  const { id } = (await app.inject({ method: "POST", url: "/api/chats", headers })).json<ChatDetail>();
  const start = () => app.inject({ method: "POST", headers, url: `/api/chats/${id}/runs`, payload: { requestId: randomUUID(), prompt: "Wait", model: "test", web: false } });
  const { runId } = (await start()).json<{ runId: string }>();
  assert.equal((await start()).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", headers, url: `/api/runs/${runId}/cancel` })).statusCode, 204);
  const events = eventData((await app.inject({ method: "GET", headers, url: `/api/runs/${runId}/events` })).body);
  const terminal = events.at(-1);
  assert.equal(terminal?.type === "run.finished" && terminal.status, "cancelled");
});

test("keeps chat history and run events scoped to the signed-in account", async (t) => {
  const { app, headers } = await setup(t);
  const { id } = (await app.inject({ method: "POST", url: "/api/chats", headers })).json<ChatDetail>();
  const { runId } = (await app.inject({
    method: "POST", url: `/api/chats/${id}/runs`, headers,
    payload: { requestId: randomUUID(), prompt: "Check it", model: "test", web: false },
  })).json<{ runId: string }>();
  const foreign = { ...headers, "x-test-account": "another-account" };
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/chats", headers: foreign })).json(), { chats: [] });
  assert.equal((await app.inject({ method: "GET", url: `/api/chats/${id}`, headers: foreign })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: `/api/runs/${runId}/events`, headers: foreign })).statusCode, 404);
});

test("restores history and completed output after closing the server", async () => {
  const parent = await mkdtemp(join(tmpdir(), "orbit-restart-"));
  const headers = { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" };
  const makeApp = () => buildApp({
    dataDir: parent,
    assetsDir: false,
    installAuth: async () => ({
      requireAccount: async () => ({ id: "local-test", accessToken: "test-token" }),
    }),
    generate: async () => ({ text: "Persistent answer", sources: [] }),
  });
  let app = await makeApp();
  try {
    const { id } = (await app.inject({ method: "POST", url: "/api/chats", headers })).json<ChatDetail>();
    const { runId } = (await app.inject({
      method: "POST", url: `/api/chats/${id}/runs`, headers,
      payload: { requestId: randomUUID(), prompt: "Remember the answer", model: "test", web: false },
    })).json<{ runId: string }>();
    await app.inject({ method: "GET", headers, url: `/api/runs/${runId}/events` });
    await app.close();

    app = await makeApp();
    const reloaded = (await app.inject({ method: "GET", headers, url: `/api/chats/${id}` })).json<ChatDetail>();
    assert.equal(reloaded.title, "Remember the answer");
    assert.equal(reloaded.messages.at(-1)?.text, "Persistent answer");
    assert.equal(reloaded.messages.at(-1)?.status, "completed");
  } finally {
    await app.close();
    await rm(parent, { recursive: true, force: true });
  }
});
