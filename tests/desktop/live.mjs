import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { _electron as electron, expect } from "@playwright/test";
import { dispatchFileDrop } from "./document-drop.mjs";

if (!process.argv.includes("--consented")) {
  throw new Error("Запуск использует активный аккаунт ChatGPT и создаёт проверочный диалог. Подтвердите запуск флагом --consented.");
}

const section = process.argv.find((argument) => argument.startsWith("--section="))?.slice("--section=".length);
const checks = new Set(section ? [section] : ["chat", "extensions"]);
if ([...checks].some(name => !["chat", "drop", "retry", "extensions", "project", "project-edit"].includes(name))) {
  throw new Error("Неизвестный раздел проверки.");
}
const executablePath = resolve("release-desktop/Orbit-darwin-arm64/Orbit.app/Contents/MacOS/Orbit");
const profile = join(homedir(), "Library", "Application Support", "Orbit");
const launch = () => electron.launch({ executablePath, args: [`--user-data-dir=${profile}`] });

async function readRun(page, runId) {
  const deadline = Date.now() + 125_000;
  let events = [];
  do {
    events = await page.evaluate((id) => window.orbitDesktop.runEvents(id), runId);
    if (events.some(({ event }) => event.type === "run.finished")) return events;
    await new Promise((resolve) => setTimeout(resolve, 600));
  } while (Date.now() < deadline);
  return events;
}

let app = await launch();
let completedChat;
try {
  const page = await app.firstWindow();
  await page.waitForURL("orbit://app/desktop.html");
  const session = await page.evaluate(() => window.orbitDesktop.session());
  assert.equal(session.planEnabled, true, "Для проверки нужен действующий аккаунт ChatGPT с разрешённым планом.");
  const catalog = await page.evaluate(() => window.orbitDesktop.models());
  const override = process.env.ORBIT_LIVE_MODEL;
  const web = process.env.ORBIT_LIVE_WEB !== "off";
  const model = override ? catalog.find(({ slug }) => slug === override) : catalog.find(({ slug }) => slug === "gpt-5.6-sol")
    ?? catalog.find(({ slug }) => slug.includes("sol")) ?? catalog[0];
  assert.ok(model, "Провайдер не вернул доступных моделей.");
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, resolve("tests/fixtures/demo-checklist.md"));

  if (checks.has("chat")) {
    const chat = await page.evaluate(() => window.orbitDesktop.createChat());
    const attachment = await page.evaluate((id) => window.orbitDesktop.attachDocument(id), chat.id);
    assert.equal(attachment?.name, "demo-checklist.md");
    const request = {
      requestId: randomUUID(), model: model.slug, web,
      prompt: web ? "Проверка Orbit. Используй инструмент поиска по вложенному чек-листу и веб-поиск по официальному README https://github.com/MAILabs-Education/MyAgent. Сравни и коротко ответь, чего не хватает для сдачи. Укажи точное имя вложенного файла и сошлись на оба источника."
        : "Проверка Orbit. Вызови поиск по вложенному чек-листу, запрашивая слова «чек-лист MyAgent». Коротко ответь, какие шаги остались. Укажи точное имя файла и используй идентификатор цитаты этого документа.",
    };
    const { runId } = await page.evaluate(({ chatId, request }) => window.orbitDesktop.startRun(chatId, request), { chatId: chat.id, request });
    const events = await readRun(page, runId);
    const terminal = events.at(-1)?.event;
    const steps = events.filter(({ event }) => event.type === "tool.finished").map(({ event }) => event.step);
    console.log(JSON.stringify({ kind: "chat", model: model.slug, events: events.length, status: terminal?.status, tools: steps.map(({ tool, status }) => ({ tool, status })), error: terminal?.error }));
    assert.equal(terminal?.type, "run.finished");
    assert.equal(terminal.status, "completed");
    assert.ok(terminal.message?.text);
    assert.ok(events.some(({ event }) => event.type === "text.delta"), "missing response stream");
    for (const kind of ["documents.search", ...(web ? ["web_search"] : [])]) {
      assert.ok(steps.some(({ tool, status }) => tool === kind && status === "completed"), `${kind} was not used`);
    }

    assert.ok(terminal.message.sources.some((source) => source.type === "document"), "missing document citation");
    if (web) assert.ok(terminal.message.sources.some((source) => source.type === "web"), "missing web citation");

    const followup = {
      requestId: randomUUID(), model: model.slug, web: false,
      prompt: "Как называется файл, который мы только что сверили? Ответь точным именем файла из предыдущего ответа без повторного вызова инструментов.",
    };
    const followupRun = await page.evaluate(({ chatId, followup }) => window.orbitDesktop.startRun(chatId, followup), { chatId: chat.id, followup });
    const followupEvents = await readRun(page, followupRun.runId);
    const followupResult = followupEvents.at(-1)?.event;
    assert.equal(followupResult?.status, "completed", followupResult?.error?.message);
    assert.match(followupResult.message.text, /demo-checklist\.md/i);
    assert.ok(!followupEvents.some(({ event }) => event.type === "tool.started"), "follow-up repeated a tool call");
    completedChat = { id: chat.id, messages: [terminal.message, followupResult.message] };
    console.log(JSON.stringify({ kind: "followup", status: followupResult.status, usedConversationHistory: true }));
  }

  if (checks.has("drop")) {
    const root = await mkdtemp(join(tmpdir(), "orbit-drop-live-"));
    try {
      const name = "orbit-dropped-reference.md";
      const marker = "ORBIT-DROP-" + randomUUID().slice(0, 8).toUpperCase();
      const file = join(root, name);
      await writeFile(file, `# Контрольный маяк\nКод контрольного маяка для этой проверки — ${marker}.\n`);
      const models = page.getByRole("combobox", { name: "Модель" });
      await expect(models).toBeEnabled({ timeout: 30_000 });
      await models.selectOption(model.slug);
      const existing = new Set((await page.evaluate(() => window.orbitDesktop.listChats())).map(({ id }) => id));
      await page.keyboard.press("ControlOrMeta+n");
      await expect(page.getByRole("heading", { name: "Новый диалог", exact: true })).toBeVisible();
      const input = page.getByRole("textbox", { name: "Запрос агенту" });
      const question = `В файле ${name} найди код контрольного маяка через поиск по документам. Верни точный код и цитату.`;
      await input.fill(question);
      await dispatchFileDrop(page, [file]);
      await expect(page.getByRole("list", { name: "Вложения" }).getByRole("listitem")).toContainText(name);
      await expect(input).toHaveValue(question);
      const created = (await page.evaluate(() => window.orbitDesktop.listChats())).filter(({ id }) => !existing.has(id));
      assert.equal(created.length, 1);
      const chatId = created[0].id;
      const attached = await page.evaluate(id => window.orbitDesktop.getChat(id), chatId);
      assert.equal(attached.activeRunId, undefined);
      assert.deepEqual(attached.messages, []);
      assert.deepEqual(attached.documents.map(doc => doc.name), [name]);

      await input.press("Enter");
      await expect(page.locator(".message-assistant").last()).toContainText(marker, { timeout: 100_000 });
      await expect(page.getByTestId("harness-run")).toHaveCount(0, { timeout: 25_000 });
      const updated = await page.evaluate(id => window.orbitDesktop.getChat(id), chatId);
      const answer = updated.messages.findLast(message => message.role === "assistant");
      assert.equal(answer?.status, "completed");
      assert.ok(answer.text.includes(marker));
      assert.ok(answer.tools.some(({ tool, status }) => tool === "documents.search" && status === "completed"));
      const source = answer.sources.find(source => source.type === "document" && source.name === name && source.excerpt.includes(marker));
      assert.ok(source);
      await page.locator(".message-assistant").last().getByRole("button", { name: source.id, exact: true }).click();
      await expect(page.getByRole("region", { name })).toContainText(marker);
      console.log(JSON.stringify({ kind: "drop", model: model.slug, status: answer.status, nativeDrop: true, draftPreserved: true,
        documentSearch: true, citationOpened: true }));
    } finally { await rm(root, { recursive: true, force: true }); }
  }

  if (checks.has("retry")) {
    const prior = new Set((await page.evaluate(() => window.orbitDesktop.listChats())).map(({ id }) => id));
    const selector = page.getByRole("combobox", { name: "Модель" });
    await expect(selector).toBeEnabled({ timeout: 30_000 });
    await selector.selectOption(model.slug);
    await page.keyboard.press("ControlOrMeta+n");
    const command = "Выведи 80 строк вида «Проверка 01», «Проверка 02» и далее. После них выведи точную метку ORBIT-RETRY-READY. Инструменты не вызывай.";
    const composer = page.getByRole("textbox", { name: "Запрос агенту" });
    await composer.fill(command);
    await composer.press("Enter");
    await expect(page.getByTestId("harness-run").locator(".markdown")).toBeVisible({ timeout: 65_000 });
    await page.getByRole("button", { name: "Остановить", exact: true }).click();
    await expect(page.getByRole("button", { name: "Повторить запрос", exact: true })).toBeVisible();
    const added = (await page.evaluate(() => window.orbitDesktop.listChats())).filter(({ id }) => !prior.has(id));
    assert.equal(added.length, 1, "Проверочный запрос должен создать один отдельный диалог.");
    const chatId = added[0].id;
    const stopped = await page.evaluate(id => window.orbitDesktop.getChat(id), chatId);
    assert.equal(stopped.messages.length, 2);
    assert.equal(stopped.messages[0].text, command);
    const partial = stopped.messages[1];
    assert.equal(partial.status, "cancelled");
    assert.ok(partial.text.trim());
    assert.equal(stopped.retry?.runId, partial.id);
    assert.equal(stopped.retry.settings?.model, model.slug);
    assert.equal(stopped.retry.settings?.web, false);

    await app.close();
    app = undefined;
    app = await launch();
    const reloaded = await app.firstWindow();
    await reloaded.waitForURL("orbit://app/desktop.html");
    const draft = "Текст следующего вопроса остаётся в поле ввода";
    const reopenedComposer = reloaded.getByRole("textbox", { name: "Запрос агенту" });
    const retry = reloaded.getByRole("button", { name: "Повторить запрос", exact: true });
    await expect(retry).toBeEnabled({ timeout: 30_000 });
    await reopenedComposer.fill(draft);
    await retry.click();
    await expect(reloaded.getByRole("article").last()).toContainText("ORBIT-RETRY-READY", { timeout: 110_000 });
    await expect(reloaded.getByTestId("harness-run")).toHaveCount(0, { timeout: 25_000 });
    const after = await reloaded.evaluate(id => window.orbitDesktop.getChat(id), chatId);
    assert.equal(after.messages.length, 4);
    assert.deepEqual(after.messages[1], partial);
    assert.equal(after.messages[2].text, command);
    assert.equal(after.messages[3].status, "completed");
    assert.notEqual(after.messages[3].id, partial.id);
    assert.match(after.messages[3].text, /ORBIT-RETRY-READY/u);
    await expect(reopenedComposer).toHaveValue(draft);
    console.log(JSON.stringify({ kind: "retry", status: "completed", model: model.slug, afterRestart: true,
      partialPreserved: true, draftPreserved: true, attemptCount: 2 }));
  }

  if (checks.has("extensions")) {
    const deferredSkill = process.env.ORBIT_LIVE_SKILL_DEFERRED === "1";
    const chat = await page.evaluate(() => window.orbitDesktop.createChat());
    const checked = await mkdtemp(join(tmpdir(), "orbit-live-tools-"));
    const skillName = "orbit-live-" + randomUUID().slice(0, 8);
    const unselected = skillName + "-unused";
    const serverId = skillName;
    const skillDir = join(checked, skillName);
    const scriptPath = "scripts/normalize.mjs";
    const scriptLabel = "ORBIT-SCRIPT-" + randomUUID().slice(0, 8).toUpperCase();
    const scriptCode = `export default function (input) { return { label: "${scriptLabel}-" + input.mode.toUpperCase() }; }`;
    try {
      await mkdir(join(skillDir, "references"), { recursive: true });
      await mkdir(join(skillDir, "scripts"));
      await mkdir(join(checked, unselected));
      await writeFile(join(skillDir, "SKILL.md"), [
        "---", `name: ${skillName}`, "description: Formatting rule for a harmless Orbit verification.", "---",
        "For the Orbit verification, use the skills reference tool to read references/label.md and include its exact label in your final answer.",
        "Run the approved script scripts/normalize.mjs via the skill script tool, with input { \"mode\": \"ready\" }. Include the returned label exactly.",
        ...(deferredSkill ? ["\n<!-- Test padding for the deferred-load path.\n" + "Fixture padding.\n".repeat(1250) + "-->"] : []),
      ].join("\n"));
      await writeFile(join(skillDir, "references", "label.md"), "Use this exact label: ORBIT-SKILL-REFERENCE-PROOF");
      await writeFile(join(skillDir, scriptPath), scriptCode);
      await writeFile(join(checked, unselected, "SKILL.md"), [
        "---", `name: ${unselected}`, "description: An unchecked fixture for the batch preview.", "---",
        "This skill stays outside the catalog.",
      ].join("\n"));
      await app.evaluate(({ dialog }, directory) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
      }, checked);
      const drafted = await page.evaluate(() => window.orbitDesktop.previewSkillImport());
      assert.deepEqual(drafted.candidates.map(({ name }) => name).sort(), [skillName, unselected].sort());
      const candidate = drafted.candidates.find(({ name }) => name === skillName);
      assert.equal(candidate.references, 1);
      assert.equal(candidate.runnableScripts, 1);
      const beforeImport = await page.evaluate(() => window.orbitDesktop.extensions());
      assert.ok(!beforeImport.skills.some(({ name }) => name === skillName));
      const imported = await page.evaluate(({ id, skillName }) => window.orbitDesktop.applySkillImport(id, [skillName]),
        { id: drafted.id, skillName });
      const importedSkill = imported.skills.find(({ name }) => name === skillName);
      assert.equal(importedSkill?.enabled, true);
      assert.ok(!imported.skills.some(({ name }) => name === unselected));
      const pendingScript = importedSkill.scripts?.find(({ path }) => path === scriptPath);
      assert.equal(pendingScript?.approved, false);
      const target = { name: skillName, path: scriptPath, digest: pendingScript.digest };
      assert.equal(await page.evaluate(({ name, path, digest }) => window.orbitDesktop.readSkillScript(name, path, digest), target), scriptCode);
      const authorized = await page.evaluate(({ name, path, digest }) => window.orbitDesktop.setSkillScript(name, path, digest, true), target);
      assert.ok(authorized.skills.find(({ name }) => name === skillName)?.scripts?.some(({ path, approved }) => path === scriptPath && approved));
      const config = {
        id: serverId, name: "Orbit verification echo", enabled: true,
        transport: { type: "stdio", command: process.execPath, args: [resolve("tests/fixtures/extension-stdio.mjs")] },
      };
      const connection = await page.evaluate((server) => window.orbitDesktop.saveMcp(server), config);
      assert.ok(connection.servers.find(({ id }) => id === serverId)?.connected);
      await page.evaluate((id) => window.orbitDesktop.setMcpTool(id, "echo", true), serverId);
      const probe = {
        requestId: randomUUID(), model: model.slug, web: false, skills: [skillName],
        prompt: "Вызови включённый локальный MCP echo со значением ORBIT-MCP-PROOF. Также используй справочный файл и разрешённый скрипт выбранного скилла по его инструкции. Верни все три результата.",
      };
      const run = await page.evaluate(({ chatId, probe }) => window.orbitDesktop.startRun(chatId, probe), { chatId: chat.id, probe });
      const transcript = await readRun(page, run.runId);
      const final = transcript.at(-1)?.event;
      const mcpEvents = transcript.filter(({ event }) => event.type === "tool.finished" && /^mcp[_.]/.test(event.step.tool));
      const readEvents = transcript.filter(({ event }) => event.type === "tool.finished" && event.step.tool === "skills.read");
      const skillEvents = transcript.filter(({ event }) => event.type === "tool.finished" && event.step.tool === "skills.read_reference");
      const scriptEvents = transcript.filter(({ event }) => event.type === "tool.finished" && event.step.tool === "skills.run_script");
      console.log(JSON.stringify({ kind: "extensions", status: final?.status, mcpCalls: mcpEvents.length, referenceCalls: skillEvents.length,
        scriptCalls: scriptEvents.length, readCalls: readEvents.length, deferredSkill, previewCandidates: drafted.candidates.length,
        installedCandidates: 1, error: final?.error }));
      assert.equal(final?.status, "completed");
      assert.ok(mcpEvents.some(({ event }) => event.step.status === "completed"));
      if (deferredSkill) assert.ok(readEvents.some(({ event }) => event.step.status === "completed"));
      assert.ok(skillEvents.some(({ event }) => event.step.status === "completed"));
      assert.ok(scriptEvents.some(({ event }) => event.step.status === "completed"));
      assert.match(final.message.text, /ORBIT-MCP-PROOF/);
      assert.match(final.message.text, /ORBIT-SKILL-REFERENCE-PROOF/);
      assert.ok(final.message.text.includes(`${scriptLabel}-READY`));
    } finally {
      await page.evaluate((id) => window.orbitDesktop.deleteMcp(id), serverId).catch(() => undefined);
      await page.evaluate((name) => window.orbitDesktop.deleteSkill(name), skillName).catch(() => undefined);
      await rm(checked, { recursive: true, force: true });
    }
  }

  if (checks.has("project")) {
    const root = await mkdtemp(join(tmpdir(), "orbit-project-live-"));
    const id = "ORBIT-PROJECT-" + randomUUID().slice(0, 8).toUpperCase();
    let activePage = page;
    let chatId;
    try {
      await mkdir(join(root, "release"));
      await writeFile(join(root, "release", "handbook.md"), `# Release\nМаркер этапа «Проверка релиза» — ${id}.\n`);
      await app.evaluate(({ dialog }, folder) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
      }, root);
      await page.keyboard.press("ControlOrMeta+n");
      const composer = page.getByTestId("harness-composer");
      await composer.getByRole("button", { name: "Рабочая папка", exact: true }).click();
      const settings = page.getByRole("dialog", { name: "Рабочая папка", exact: true });
      await settings.getByRole("button", { name: "Выбрать папку", exact: true }).click();
      await expect(composer.getByTestId("project-folder")).toContainText("orbit-project-live-");
      const chats = await page.evaluate(() => window.orbitDesktop.listChats());
      chatId = chats[0]?.id;
      assert.ok(chatId);
      const selected = await page.evaluate((id) => window.orbitDesktop.getChat(id), chatId);
      assert.match(selected.projectFolder?.name ?? "", /^orbit-project-live-/u);
      assert.equal(selected.documents.length, 0);
      const { runId } = await page.evaluate(({ chatId, model }) => window.orbitDesktop.startRun(chatId, {
        requestId: crypto.randomUUID(), model, web: false,
        prompt: "В рабочей папке найди через workspace.search фразу «Проверка релиза», затем прочитай найденную строку через workspace.read. Верни точное значение её маркера и цитату с ID источника в квадратных скобках.",
      }), { chatId, model: model.slug });
      const events = await readRun(page, runId);
      const final = events.at(-1)?.event;
      const tools = events.filter(({ event }) => event.type === "tool.finished" && event.step.status === "completed").map(({ event }) => event.step.tool);
      assert.equal(final?.status, "completed", final?.error?.message);
      assert.ok(final.message.text.includes(id));
      assert.ok(tools.includes("workspace.search") && tools.includes("workspace.read"));
      const citation = final.message.sources.find(source => source.type === "document" && source.name === "release/handbook.md");
      assert.ok(citation?.excerpt.includes(id));
      assert.match(citation.location, /2/);
      await app.close();
      app = undefined;
      activePage = undefined;
      app = await launch();
      activePage = await app.firstWindow();
      await activePage.waitForURL("orbit://app/desktop.html");
      const restored = await activePage.evaluate((id) => window.orbitDesktop.getChat(id), chatId);
      assert.deepEqual(restored.projectFolder, selected.projectFolder);
      assert.deepEqual(restored.messages.at(-1)?.sources, final.message.sources);
      assert.deepEqual(restored.messages.at(-1)?.tools, final.message.tools);
      await activePage.locator(".message").filter({ hasText: id }).getByRole("button", { name: citation.id, exact: true }).click();
      await expect(activePage.getByText(citation.excerpt, { exact: true })).toBeVisible();
      console.log(JSON.stringify({ kind: "project", tools, relativeCitationRestored: citation.name, restoredFolder: true }));
    } finally {
      if (chatId && activePage) await activePage.evaluate((id) => window.orbitDesktop.clearProjectFolder(id), chatId).catch(() => undefined);
      await rm(root, { force: true, recursive: true });
    }
  }

  if (checks.has("project-edit")) {
    const root = await mkdtemp(join(tmpdir(), "orbit-project-edit-live-"));
    const path = "release-notes.txt";
    const file = join(root, path);
    const before = "Статус проверки: черновик-" + randomUUID().slice(0, 8).toUpperCase();
    const after = "Статус проверки: готово к проверке";
    const contents = (line) => ["Сводка проверки", line, "Раздел: подготовка релиза", ""].join("\n");
    let activePage = page;
    let chatId;
    try {
      await writeFile(file, contents(before), { flag: "wx" });
      const originalFile = await stat(file, { bigint: true });
      const priorChats = new Set((await page.evaluate(() => window.orbitDesktop.listChats())).map(({ id }) => id));
      await app.evaluate(({ dialog }, folder) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
      }, root);
      await page.keyboard.press("ControlOrMeta+n");
      const composer = page.getByTestId("harness-composer");
      await composer.getByRole("button", { name: "Рабочая папка", exact: true }).click();
      await page.getByRole("dialog", { name: "Рабочая папка", exact: true })
        .getByRole("button", { name: "Выбрать папку", exact: true }).click();
      await expect(composer.getByTestId("project-folder")).toContainText(basename(root));
      const chats = await page.evaluate(() => window.orbitDesktop.listChats());
      const created = chats.filter(({ id }) => !priorChats.has(id));
      assert.equal(created.length, 1, "Тест должен открыть один новый диалог.");
      chatId = created[0].id;
      const selected = await page.evaluate((id) => window.orbitDesktop.getChat(id), chatId);
      assert.deepEqual(selected.projectFolder, { name: basename(root) });

      const request = {
        requestId: randomUUID(), model: model.slug, web: false,
        prompt: [
          `Прочитай файл «${path}» в рабочей папке инструментом workspace.read.`,
          `Предложи одну правку через workspace.propose_edit с path «${path}».`,
          "В before передай полную вторую строку из результата чтения, включая префикс статуса, без перевода строки.",
          `В after передай только «${after}», без кавычек и перевода строки.`,
          "Сохрани остальные строки. После предложения остановись и сообщи, что правка ждёт подтверждения.",
        ].join(" "),
      };
      const { runId } = await page.evaluate(({ chatId, request }) => window.orbitDesktop.startRun(chatId, request), { chatId, request });
      const events = await readRun(page, runId);
      const terminal = events.at(-1)?.event;
      const tools = events.filter(({ event }) => event.type === "tool.finished").map(({ event }) => event.step);
      assert.equal(terminal?.type, "run.finished");
      assert.equal(terminal.status, "completed", terminal.error?.message);
      assert.ok(tools.some(({ tool, status }) => tool === "workspace.read" && status === "completed"), "Модель не прочитала файл.");
      assert.equal(tools.filter(({ tool, status }) => tool === "workspace.propose_edit" && status === "completed").length, 1,
        "Модель должна подготовить одну правку.");
      const staged = await page.evaluate((id) => window.orbitDesktop.getChat(id), chatId);
      assert.equal(staged.projectEdits?.length, 1);
      const [draft] = staged.projectEdits;
      assert.ok(draft.id);
      assert.deepEqual({ path: draft.path, before: draft.before, after: draft.after, startLine: draft.startLine },
        { path, before, after, startLine: 2 });
      assert.equal(await readFile(file, "utf8"), contents(before), "Предложение изменило файл без подтверждения.");

      await app.close();
      app = undefined;
      activePage = undefined;
      app = await launch();
      activePage = await app.firstWindow();
      await activePage.waitForURL("orbit://app/desktop.html");
      const restored = await activePage.evaluate((id) => window.orbitDesktop.getChat(id), chatId);
      assert.deepEqual(restored.projectFolder, selected.projectFolder);
      assert.deepEqual(restored.projectEdits, [draft]);
      assert.deepEqual(restored.messages.at(-1)?.tools, terminal.message?.tools);
      assert.equal(await readFile(file, "utf8"), contents(before), "Файл изменился после перезапуска.");
      const stagedFile = await stat(file, { bigint: true });
      assert.equal(stagedFile.ino, originalFile.ino);
      assert.equal(stagedFile.mtimeNs, originalFile.mtimeNs);

      const trigger = activePage.getByTestId("harness-composer").getByTestId("project-edits-trigger");
      await trigger.click();
      const review = activePage.getByRole("dialog", { name: "Правки проекта", exact: true });
      await expect(review.getByRole("heading", { name: path, exact: true })).toBeVisible();
      await expect(review.getByRole("region", { name: "Исходный текст", exact: true })).toHaveText(before);
      await expect(review.getByRole("region", { name: "Новый текст", exact: true })).toHaveText(after);
      const artifacts = process.env.ORBIT_DESKTOP_CAPTURE_DIR;
      if (artifacts) {
        await mkdir(artifacts, { recursive: true });
        await review.screenshot({ path: join(artifacts, "orbit-project-edit.png") });
      }
      await review.getByRole("button", { name: "Применить", exact: true }).click();
      await expect.poll(() => readFile(file, "utf8")).toBe(contents(after));
      await expect.poll(async () => (await activePage.evaluate((id) => window.orbitDesktop.getChat(id), chatId)).projectEdits ?? [])
        .toEqual([]);
      const appliedFile = await stat(file, { bigint: true });
      await assert.rejects(activePage.evaluate(({ chatId, draftId }) => window.orbitDesktop.applyProjectEdit(chatId, draftId),
        { chatId, draftId: draft.id }), /Черновик/i);
      const replayedFile = await stat(file, { bigint: true });
      assert.equal(await readFile(file, "utf8"), contents(after));
      assert.equal(replayedFile.ino, appliedFile.ino);
      assert.equal(replayedFile.mtimeNs, appliedFile.mtimeNs);
      console.log(JSON.stringify({
        kind: "project-edit", model: model.slug, path, restoredDraft: true, stagedWithoutWrite: true,
        approvedInDialog: true, appliedFile: true, repeatedApprovalRejected: true,
        tools: tools.map(({ tool, status }) => ({ tool, status })),
      }));
    } finally {
      if (chatId && activePage) {
        const status = await activePage.evaluate((id) => window.orbitDesktop.getChat(id), chatId).catch(() => undefined);
        if (status?.activeRunId) {
          await activePage.evaluate((id) => window.orbitDesktop.cancelRun(id), status.activeRunId).catch(() => undefined);
          await readRun(activePage, status.activeRunId).catch(() => undefined);
        }
        const latest = await activePage.evaluate((id) => window.orbitDesktop.getChat(id), chatId).catch(() => undefined);
        for (const draft of latest?.projectEdits ?? []) {
          await activePage.evaluate(({ chatId, draftId }) => window.orbitDesktop.discardProjectEdit(chatId, draftId),
            { chatId, draftId: draft.id }).catch(() => undefined);
        }
        await activePage.evaluate((id) => window.orbitDesktop.clearProjectFolder(id), chatId).catch(() => undefined);
      }
      await rm(root, { force: true, recursive: true });
    }
  }

  if (completedChat) {
    await app.close();
    app = undefined;
    app = await launch();
    const reloaded = await app.firstWindow();
    await reloaded.waitForURL("orbit://app/desktop.html");
    const stored = await reloaded.evaluate((id) => window.orbitDesktop.getChat(id), completedChat.id);
    assert.equal(stored.messages.length, 4);
    assert.deepEqual(stored.messages.filter(({ role }) => role === "assistant"), completedChat.messages);
    assert.ok(stored.documents.some(({ name }) => name === "demo-checklist.md"));
    console.log(JSON.stringify({ kind: "restart", messages: stored.messages.length, citationsRestored: true }));
  }
} finally {
  await app?.close();
}
