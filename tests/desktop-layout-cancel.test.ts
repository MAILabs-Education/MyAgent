import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BrowserWindow } from "electron";
import { createLayoutHandlers } from "../src/desktop/layout/index.js";

test("cancels the layout request, including the underlying model call, and permits a retry", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orbit-layout-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const started = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  const handlers = createLayoutHandlers(directory, {
    identity: async () => "test-owner", accessToken: async () => "synthetic-token",
  }, async (input) => {
    if (++calls > 1) return input.layout;
    const { signal } = input;
    started.resolve(signal);
    if (!signal) throw new Error("Missing proposal abort signal.");
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return input.layout;
  });
  const owner = {} as BrowserWindow;
  const draft = handlers.proposeLayout(owner, "Новый вид", "fixture-model");
  void draft.catch(() => undefined);
  const signal = await started.promise;
  await assert.rejects(handlers.proposeLayout(owner, "Ещё новый вид", "fixture-model"), /уже создаётся/);
  handlers.cancelLayoutProposal(owner);
  await assert.rejects(draft, /Создание черновика отменено/);
  assert.equal(signal.aborted, true);
  assert.equal((await handlers.layout()).active.rev, 0);
  assert.equal((await handlers.proposeLayout(owner, "Повторить", "fixture-model")).baseRev, 0);
});

test("cancelling while acquiring credentials prevents a model request", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orbit-layout-cancel-auth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checking = Promise.withResolvers<void>();
  const token = Promise.withResolvers<string>();
  const handlers = createLayoutHandlers(directory, {
    identity: async () => "test-owner",
    async accessToken() { checking.resolve(); return token.promise; },
  }, async () => assert.fail("A cancelled proposal must not reach the model"));
  const owner = {} as BrowserWindow;
  const proposal = handlers.proposeLayout(owner, "Измени оформление", "fixture-model");
  await checking.promise;
  handlers.cancelLayoutProposal(owner);
  token.resolve("fixture-only");
  await assert.rejects(proposal, /Создание черновика отменено/);
});
