import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect } from "@playwright/test";

if (!process.argv.includes("--consented")) {
  throw new Error("Проверка отправляет синтетические данные через текущий план ChatGPT. Для запуска укажите --consented.");
}

const executablePath = resolve(process.env.ORBIT_CANVAS_LIVE_EXECUTABLE ??
  "release-desktop/Orbit-darwin-arm64/Orbit.app/Contents/MacOS/Orbit");
const signedInProfile = process.env.ORBIT_CANVAS_LIVE_PROFILE ?? join(homedir(), "Library", "Application Support", "Orbit");
const authDirectory = await realpath(join(signedInProfile, "auth"));
const profile = await mkdtemp(join(tmpdir(), "orbit-canvas-data-live-"));
const title = "Портфель Orbit";
const files = ["portfolio-before.csv", "portfolio-after.csv"];
const exact = name => ({ name, exact: true });
const authorPrompt = `Создай новый холст «${title}» для сравнения двух выгрузок портфеля в рублях. Добавь stateDescription с контрактом JSON: {limitPct: number, before: {date: string, positions: [{issuer: string, security: string, valueRub: number}]}, after: {date: string, positions: [{issuer: string, security: string, valueRub: number}]}}. При пустых данных покажи фразу «Нет выгрузок», исходные данные и расчёты в код не встраивай. Читай актуальный persisted JSON через window.orbitCanvas.getState() при запуске. Сам сгруппируй позиции по issuer, суммируй стоимость и вычисли долю отдельно для каждой выгрузки. Выведи даты, процент лимита и по строке на эмитента с процентами до и после. Для превышения лимита покажи текст «Лимит превышен». Работай с реальными значениями, которые впоследствии запишет агент из чата. Покажи интерактивный предпросмотр.`;
const updatePrompt = `Прочитай сохранённые данные холста «${title}» и обнови его по двум приложенным файлам ${files.join(" и ")}. Прочитай обе выгрузки полностью. Сохрани фактические даты и все строки вложений в полях before и after, сопоставив value_rub → valueRub, и установи limitPct = 25. Обнови только данные, интерфейс не меняй. В ответе объясни, какой эмитент и за счёт каких бумаг пересёк лимит, с процентами до и после и ссылками на обе выгрузки.`;
const readPrompt = `Прочитай данные холста «${title}». Каким был и каким стал вес ALPHA, какой лимит сохранён? Одна строка с тремя процентами. Ничего не меняй.`;

let application;
try {
  // Keep the registered ChatGPT session while isolating chat, documents and canvases.
  await symlink(authDirectory, join(profile, "auth"), "dir");
  application = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`] });
  const page = await application.firstWindow();
  const actualProfile = await application.evaluate(({ app }) => app.getPath("userData"));
  assert.equal(await realpath(actualProfile), await realpath(profile), "Открыт неверный профиль Orbit.");
  await page.waitForURL("orbit://app/desktop.html");
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1320, 900));
  assert.equal((await page.evaluate(() => window.orbitDesktop.session())).planEnabled, true,
    "Нужен авторизованный ChatGPT с доступом к моделям.");
  const modelSelect = page.getByRole("combobox", exact("Модель"));
  await expect(modelSelect).toBeEnabled({ timeout: 30_000 });
  const models = await page.evaluate(() => window.orbitDesktop.models());
  const slug = process.env.ORBIT_LIVE_MODEL;
  const model = slug ? models.find(item => item.slug === slug) : models.find(item => item.slug.includes("sol")) ?? models[0];
  assert.ok(model, "Модель проверки недоступна.");
  await modelSelect.selectOption(model.slug);

  const canvas = () => page.evaluate(() => window.orbitDesktop.canvasRead());
  const listChats = () => page.evaluate(() => window.orbitDesktop.listChats());
  const chat = id => page.evaluate(id => window.orbitDesktop.getChat(id), id);
  const composer = page.getByRole("textbox", exact("Запрос агенту"));
  const rail = page.getByRole("navigation", exact("Левая навигация"));

  async function submit(prompt, previous = new Set(), existingChatId, whileRunning) {
    await composer.fill(prompt);
    await composer.press("Enter");
    let chatId = existingChatId;
    if (!chatId) {
      await expect.poll(async () => {
        const created = (await listChats()).filter(item => !previous.has(item.id));
        if (created.length === 1) chatId = created[0].id;
        return created.length;
      }, { timeout: 15_000 }).toBe(1);
    }
    if (whileRunning) {
      await expect.poll(async () => (await chat(chatId)).activeRunId, { timeout: 15_000 }).toBeTruthy();
      await whileRunning();
    }
    await expect.poll(async () => {
      const { messages } = await chat(chatId);
      const answer = messages.at(-1);
      return messages.at(-2)?.text === prompt && answer?.role === "assistant" ? answer.status : undefined;
    }, { timeout: 130_000 }).toMatch(/^(completed|failed|cancelled)$/u);
    const detail = await chat(chatId);
    const answer = detail.messages.at(-1);
    assert.equal(answer.status, "completed", detail.retry?.error?.message);
    return { detail, answer };
  }

  async function newChat() {
    const previous = new Set((await listChats()).map(item => item.id));
    await page.keyboard.press("ControlOrMeta+n");
    await expect(page.getByRole("heading", exact("Новый диалог"))).toBeVisible();
    return previous;
  }

  async function guest() {
    return application.evaluate(async ({ webContents }) => {
      const widget = webContents.getAllWebContents().find(view => /^orbit-widget:\/\/[^/]+\/$/u.test(view.getURL()));
      return widget?.executeJavaScript(`(async () => ({ text: document.body.innerText, state: await window.orbitCanvas.getState() }))()`);
    });
  }

  async function openPortfolio() {
    await rail.getByRole("button", exact(title)).click();
    await expect(page.getByRole("region", exact(title)).getByTestId("canvas-guest-host")).toBeInViewport();
  }

  const baseline = await canvas();
  assert.deepEqual(baseline.design.tabs, [], "Для проверки нужен чистый профиль Orbit.");
  assert.deepEqual(await listChats(), []);
  const author = await submit(authorPrompt);
  assert.ok(author.answer.tools.some(step => step.tool === "orbit.author_interface" && step.status === "completed"));
  assert.ok(author.detail.canvasDrafts?.[author.answer.id], "Ответ должен содержать сгенерированный черновик.");
  await expect.poll(canvas).toEqual(baseline);
  const card = page.locator(".message-assistant .canvas-draft-card").last();
  await card.getByRole("button", exact("Посмотреть изменения")).click();
  const apply = card.getByRole("button", exact("Применить"));
  await expect(apply).toBeEnabled({ timeout: 20_000 });
  await apply.click();
  await expect.poll(async () => (await canvas()).rev).toBe(baseline.rev + 1);
  const applied = await canvas();
  const tab = applied.design.tabs.find(item => item.title === title);
  assert.ok(tab?.html && tab.js && tab.stateDescription?.includes("limitPct"),
    "Нужен сгенерированный холст с описанием формата данных.");

  await openPortfolio();
  await expect.poll(async () => (await guest())?.text, { timeout: 15_000 }).toContain("Нет выгрузок");
  assert.equal((await guest()).state.value, null);
  console.log(JSON.stringify({ kind: "canvas-data-author", model: model.slug, canvasTitle: tab.title, applied: true, initialData: null }));

  const previous = await newChat();
  const attachments = page.getByRole("list", exact("Вложения"));
  for (const name of files) {
    const file = fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
    await application.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async (_window, options) => {
        if (!options.filters?.some(filter => filter.extensions.includes("csv"))) throw new Error("В списке форматов нет CSV.");
        return { canceled: false, filePaths: [file] };
      };
    }, file);
    await page.getByRole("button", exact("Файл")).click();
    await expect(attachments).toContainText(name);
  }
  const created = (await listChats()).filter(item => !previous.has(item.id));
  assert.equal(created.length, 1, "Обе выгрузки должны попасть в один новый чат.");
  const update = await submit(updatePrompt, previous, created[0].id, openPortfolio);
  const tools = update.answer.tools.filter(step => step.status === "completed").map(step => step.tool);
  assert.equal(tools.filter(tool => tool === "documents.read").length, files.length);
  assert.ok(tools.includes("canvas.read") && tools.includes("canvas.update"));
  assert.deepEqual(new Set(update.answer.sources.filter(source => source.type === "document").map(source => source.name)), new Set(files));
  const terminal = (await page.evaluate(id => window.orbitDesktop.runEvents(id), update.answer.id)).at(-1)?.event;
  assert.equal(terminal?.type, "run.finished");
  assert.equal(terminal.canvasTabId, tab.id, "Сценарий должен подтверждать запись данных, а не только вызов инструмента.");
  assert.match(update.answer.text, /ALPHA/iu);
  for (const percentage of [22, 28, 25]) assert.match(update.answer.text, new RegExp(`\\b${percentage}(?:[.,]0+)?\\s*%`, "u"));
  assert.deepEqual(await canvas(), applied, "Запись данных не должна менять оформление холста.");

  await expect.poll(async () => (await guest())?.text, { timeout: 15_000 }).toContain("Лимит превышен");
  const result = await guest();
  for (const percentage of [22, 28, 25]) assert.match(result.text, new RegExp(`\\b${percentage}(?:[.,]0+)?\\s*%`, "u"));
  assert.equal(result.state.version, 1);
  assert.equal(result.state.value.limitPct, 25);
  assert.equal(result.state.value.before.date, "2026-12-01");
  assert.equal(result.state.value.after.date, "2026-12-04");
  for (const [snapshot, alpha] of [[result.state.value.before, 22_000], [result.state.value.after, 28_000]]) {
    assert.equal(snapshot.positions.length, 6);
    assert.equal(snapshot.positions.reduce((sum, item) => sum + item.valueRub, 0), 100_000);
    assert.equal(snapshot.positions.filter(item => item.issuer === "ALPHA").reduce((sum, item) => sum + item.valueRub, 0), alpha);
  }

  const existing = await newChat();
  const reread = await submit(readPrompt, existing);
  assert.deepEqual(reread.detail.documents, []);
  assert.ok(reread.answer.tools.some(step => step.tool === "canvas.read" && step.status === "completed"));
  assert.ok(!reread.answer.tools.some(step => step.tool === "canvas.update"));
  for (const percentage of [22, 28, 25]) assert.match(reread.answer.text, new RegExp(`\\b${percentage}(?:[.,]0+)?\\s*%`, "u"));
  await openPortfolio();
  await expect.poll(async () => (await guest())?.state, { timeout: 15_000 }).toEqual(result.state);
  console.log(JSON.stringify({ kind: "canvas-data-live", model: model.slug, canvasTitle: tab.title, files,
    tools, beforePct: 22, afterPct: 28, limitPct: 25, openGuestUpdated: true, separateChatRead: true }));
} finally {
  try { await application?.close(); }
  finally { await rm(profile, { recursive: true, force: true }); }
}
