import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import { build } from "esbuild";
import { createChatStore } from "../../src/server/store.ts";

const sharedUrl = "https://orbit.example.test/history";
const earlier = {
  prompt: "Проверка локальной истории Orbit",
  text: "Ранний ответ Orbit.",
  sourceTitle: "Раннее описание источника",
  tool: { id: "history-mcp", tool: "mcp.fixture.echo", status: "completed", summary: "MCP прочитал ранний отчёт" },
};
const latest = {
  prompt: "Проверь этот источник через веб-поиск",
  text: "Последний ответ Orbit.",
  sourceTitle: "Последнее описание источника",
  tool: { id: "history-web", tool: "web_search", status: "completed", summary: "Веб-поиск проверил последний отчёт" },
};
const canvasTitle = "Счётчик";
const canvasCode = `
  const output = document.querySelector("output");
  const button = document.querySelector("button");
  button.addEventListener("click", async () => {
    const {value, version} = await orbitCanvas.getState();
    const next = (value ?? 0) + 1;
    await orbitCanvas.setState({value: next, expectedVersion: version});
    output.textContent = String(next);
  });
`;

function seedHistory(profile, ownerId, createCanvasStore) {
  const db = new DatabaseSync(join(profile, "orbit.sqlite"));
  try {
    const store = createChatStore(db, { persistentEvents: true });
    const canvases = createCanvasStore(db);
    const { id } = store.create(ownerId);
    for (const { prompt, text, sourceTitle, tool } of [earlier, latest]) {
      const chat = store.get(ownerId, id);
      assert.ok(chat);
      const run = store.start(chat, ownerId, randomUUID(), prompt);
      const started = store.appendEvent(run, { type: "tool.started", step: { ...tool, status: "running" } });
      run.event_id = started.seq;
      const finished = store.appendEvent(run, { type: "tool.finished", step: tool });
      const draft = tool === latest.tool ? canvases.prepare(ownerId, 0, [{
        type: "createTab", title: canvasTitle, html: "<button>Увеличить</button><output>0</output>", css: "", js: canvasCode, stateVersion: 1,
      }], "Добавлен счётчик") : undefined;
      assert.ok(store.finish(run, {
        id: run.id, role: "assistant", text, status: "completed", tools: [tool],
        sources: [{ type: "web", id: "W1", url: sharedUrl, title: sourceTitle, start: 0, end: text.length }],
      }, finished.seq + 1, undefined, draft && (() => canvases.commitDraft(ownerId, id, run.id, draft))));
    }
    return id;
  } finally { db.close(); }
}

export async function verifyHistory(executablePath, profile) {
  await mkdir(profile, { mode: 0o700 });
  const launch = () => electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, "--use-mock-keychain", "--disable-background-networking"],
    env: { ...process.env, PATH: "/usr/bin:/bin" },
  });
  const clientId = "fixture-history-client";
  const subject = "fixture-history-subject";
  const ownerId = createHash("sha256").update(clientId + "\0" + subject).digest("base64url");
  const account = {
    id: ownerId, clientId, subject, profile: {},
    tokens: { scope: "", accessToken: "fixture-account-only", expiresAt: Date.now() + 3600000 },
  };
  const storeEntry = join(profile, "canvas-fixture.mjs");
  await build({ entryPoints: ["src/desktop/canvas/store.ts"], outfile: storeEntry, bundle: true, platform: "node", format: "esm" });
  const { createCanvasStore } = await import(pathToFileURL(storeEntry).href);
  const chatId = seedHistory(profile, ownerId, createCanvasStore);

  let app;
  try {
    app = await launch();
    await expect((await app.firstWindow()).getByTestId("harness-shell")).toBeVisible();
    await app.evaluate(async ({ app, safeStorage }, { profile, account }) => {
      const { realpath, writeFile } = process.getBuiltinModule("node:fs/promises");
      const { join } = process.getBuiltinModule("node:path");
      if (await realpath(app.getPath("userData")) !== await realpath(profile)) throw new Error("Wrong history test profile");
      const sealed = await safeStorage.encryptStringAsync(JSON.stringify({ activeId: account.id, registrations: [account] }));
      await writeFile(join(profile, "auth", "accounts.encrypted"), sealed, { mode: 0o600, flag: "wx" });
    }, { profile, account });
    await app.close();
    app = undefined;

    app = await launch();
    const page = await app.firstWindow();
    const { authenticated, planEnabled } = await page.evaluate(() => window.orbitDesktop.session());
    assert.equal(authenticated, true);
    assert.equal(planEnabled, false);

    await assert.rejects(() => page.evaluate(([chat, run, request]) => window.orbitDesktop.retryRun(chat, run, request),
      [chatId, randomUUID(), randomUUID()]), /план ChatGPT/);
    await assert.rejects(() => page.evaluate(([chat, request]) => window.orbitDesktop.retryRun(chat, "invalid", request),
      [chatId, randomUUID()]), /Некорректные параметры Orbit/);

    const history = await page.evaluate(id => window.orbitDesktop.getChat(id), chatId);
    assert.equal(history.title, earlier.prompt);
    const replies = history.messages.filter(message => message.role === "assistant");
    assert.deepEqual(replies.map(({ status, tools, sources }) => ({ status, tools, sources })), [earlier, latest].map(reply => ({
      status: "completed", tools: [reply.tool],
      sources: [{ type: "web", id: "W1", url: sharedUrl, title: reply.sourceTitle, start: 0, end: reply.text.length }],
    })));
    await expect(page.getByRole("combobox", { name: "Модель" })).toBeDisabled();
    const list = page.getByRole("navigation", { name: "История диалогов" });
    await expect(list.getByRole("button", { name: earlier.prompt, exact: true })).toHaveAttribute("aria-current", "page");
    await list.getByRole("button", { name: `Закрепить чат «${earlier.prompt}»`, exact: true }).click();
    await expect(list.getByRole("region", { name: "Закреплённые", exact: true }).getByRole("button", { name: earlier.prompt, exact: true })).toBeVisible();

    const trace = page.getByRole("dialog", { name: "Трасса", exact: true });
    const archivedReply = page.getByRole("article").filter({ hasText: earlier.text });
    const firstTrace = archivedReply.getByRole("button", { name: "Трасса ответа 01", exact: true });
    const firstTool = trace.getByRole("button", { name: `Показать вызов ${earlier.tool.tool}`, exact: true });
    const secondTool = trace.getByRole("button", { name: `Показать вызов ${latest.tool.tool}`, exact: true });

    await page.getByRole("button", { name: "Трасса ответа 02", exact: true }).click();
    await expect(secondTool).toBeVisible();
    await trace.getByRole("button", { name: "Закрыть", exact: true }).click();
    await firstTrace.click();
    await expect(trace.getByRole("heading", { name: "Ответ 01", exact: true })).toBeFocused();
    await firstTool.click();
    await expect(trace.getByText(earlier.tool.summary, { exact: true })).toBeVisible();
    await expect(trace.locator("summary")).toBeFocused();
    await expect(secondTool).toHaveCount(0);

    await trace.getByRole("button", { name: "Закрыть", exact: true }).click();
    const source = page.getByRole("dialog", { name: "Источник", exact: true });
    await archivedReply.getByRole("button", { name: "1", exact: true }).click();
    await expect(page.getByRole("region", { name: earlier.sourceTitle, exact: true })).toBeFocused();
    await source.getByRole("button", { name: "Закрыть", exact: true }).click();
    await firstTrace.click();
    await trace.getByRole("button", { name: "К текущему ответу", exact: true }).click();
    await expect(trace.getByRole("heading", { name: "Текущий ответ", exact: true })).toBeFocused();
    await secondTool.click();
    await expect(trace.getByText(latest.tool.summary, { exact: true })).toBeVisible();
    await expect(trace.locator("summary")).toBeFocused();
    await expect(firstTool).toHaveCount(0);
    await trace.getByRole("button", { name: "Закрыть", exact: true }).click();

    const latestReply = page.getByRole("article").filter({ hasText: latest.text });
    await latestReply.getByRole("button", { name: "1", exact: true }).click();
    await expect(page.getByRole("region", { name: latest.sourceTitle, exact: true })).toBeFocused();
    await app.close();
    app = await launch();
    const restored = await app.firstWindow();
    assert.equal((await restored.evaluate(() => window.orbitDesktop.listChats())).find(chat => chat.id === chatId)?.pinned, true);
    await expect(restored.getByRole("region", { name: "Закреплённые", exact: true }).getByRole("button", { name: earlier.prompt, exact: true })).toBeVisible();
    const rail = restored.getByRole("navigation", { name: "Левая навигация", exact: true });
    const newCanvas = rail.getByRole("button", { name: canvasTitle, exact: true });
    const card = restored.getByRole("article").filter({ hasText: latest.text }).locator(".canvas-draft-card");
    const guest = source => app.evaluate(({ webContents }, script) => {
      const widget = webContents.getAllWebContents().find(view => /^orbit-widget:\/\/[^/]+\/$/u.test(view.getURL()));
      return widget?.executeJavaScript(script);
    }, source);
    await expect(newCanvas).toHaveCount(0);
    await card.getByRole("button", { name: "Посмотреть изменения" }).click();
    await expect(card.getByTestId("canvas-guest-host")).toBeInViewport();
    const apply = card.getByRole("button", { name: "Применить", exact: true });
    await expect(apply).toBeEnabled();
    assert.equal(await guest("orbitCanvas.getEnvironment().then(environment => environment.preview)"), true);
    await guest("document.querySelector('button').click()");
    await expect.poll(() => guest("document.querySelector('output').textContent")).toBe("1");
    await apply.click();
    await expect(card).toHaveCount(0);
    await newCanvas.click();
    await expect(restored.getByRole("region", { name: canvasTitle, exact: true })).toBeVisible();
    await expect.poll(() => guest("orbitCanvas.getEnvironment().then(environment => environment.preview)")).toBe(false);
    assert.deepEqual(await guest("orbitCanvas.getState()"), { value: null, version: 0 });
  } finally { await app?.close(); }
}
